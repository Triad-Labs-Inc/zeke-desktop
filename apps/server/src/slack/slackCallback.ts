import {
  findReadySlackBotOfTeam,
  holdSlackConnectResult,
  type SlackBotGrant,
  spendSlackConnectState,
} from "@zeke/db";
import { Effect, Option, Redacted } from "effect";
import { generateOneTimeValue, hashOneTimeValue } from "../oneTimeValues.ts";
import {
  type SlackApi,
  type SlackCallFailure,
  SlackMissingScope,
  SlackNotInChannel,
  SlackRateLimited,
  SlackRefused,
  SlackTokenRevoked,
  SlackUnavailable,
} from "./slackApi.ts";
import { slackRedirectUri } from "./slackOAuth.ts";
import type { EncryptedSlackToken } from "@zeke/db";
import type { SlackTokenUnreadable, TokenOwner } from "./slackTokens.ts";
import { logSlackFailure } from "./slackTokenVault.ts";
import type { RunDatabase, SlackCallbackOutcome, SlackSetUp } from "./slackTypes.ts";

/**
 * Slack OAuth callback handling: spends the one-time state, exchanges the
 * authorization code, validates user and bot grants, encrypts tokens, and
 * holds the connect result for the desktop finish step.
 */

/** The longest `state` or `code` the callback reads from the address; Slack's are far shorter. */
const callbackValueMaxLength = 1024;

/** The name shown when Slack named no workspace in either answer. */
const unnamedTeam = "Your Slack workspace";

/**
 * What the callback page says for a failed Slack call: `unavailable` when
 * trying again later can help, `refused` otherwise. Every kind is named,
 * so a new kind of failure does not compile until it is placed here.
 */
const callbackOutcomeOf = (failure: SlackCallFailure): "unavailable" | "refused" => {
  if (failure instanceof SlackUnavailable || failure instanceof SlackRateLimited) {
    return "unavailable";
  }
  if (
    failure instanceof SlackRefused ||
    failure instanceof SlackTokenRevoked ||
    failure instanceof SlackMissingScope ||
    failure instanceof SlackNotInChannel
  ) {
    return "refused";
  }
  return failure satisfies never;
};

/** A failed query of the callback, logged by category: the page says try later. */
const callbackQueryFailed = (what: string) =>
  Effect.logWarning(`A Slack connection query failed: ${what}`).pipe(
    Effect.as({ kind: "unavailable" } as const),
  );

export interface SlackCallbackDeps {
  readonly run: RunDatabase;
  readonly setUp: SlackSetUp | undefined;
  readonly publicOrigin: string;
  readonly slackApi: SlackApi;
  readonly encryptToken: (token: string, owner: TokenOwner) => Effect.Effect<EncryptedSlackToken>;
  readonly decryptToken: (
    stored: EncryptedSlackToken,
    owner: TokenOwner,
  ) => Effect.Effect<string, SlackTokenUnreadable>;
  readonly queueGrant: (
    owner: TokenOwner,
    grant: { readonly teamId: string | null; readonly slackUserId: string },
    token: Redacted.Redacted,
  ) => Effect.Effect<void>;
}

export const makeSlackCallback = (deps: SlackCallbackDeps) => {
  const { run, setUp, publicOrigin, slackApi, encryptToken, decryptToken, queueGrant } = deps;
  const redirectUri = slackRedirectUri(publicOrigin);

  return (input: {
    readonly code: string | null;
    readonly state: string | null;
    readonly error: string | null;
  }): Effect.Effect<SlackCallbackOutcome> =>
    Effect.gen(function* () {
      if (setUp === undefined) {
        return { kind: "not-set-up" } as const;
      }
      const { state, code } = input;
      if (state === null || state === "" || state.length > callbackValueMaxLength) {
        return { kind: "expired" } as const;
      }
      const attempt = yield* run(spendSlackConnectState(yield* hashOneTimeValue(state)));
      if (attempt === undefined) {
        return { kind: "expired" } as const;
      }
      if (
        input.error !== null ||
        code === null ||
        code === "" ||
        code.length > callbackValueMaxLength
      ) {
        return { kind: "refused" } as const;
      }
      const grant = yield* slackApi.exchangeCode({
        code,
        redirectUri,
        clientId: setUp.clientId,
        clientSecret: setUp.clientSecret,
      });
      const owner = { workspaceId: attempt.workspaceId, userId: attempt.userId };
      const grantTeamId = grant.teamId;
      const botGrant = grant.bot;
      /** `auth.test` with the bot's token, asked at most once: whose bot it is. */
      let botIdentity:
        | Option.Option<{
            readonly teamId: string;
            readonly slackUserId: string;
            readonly botId: string | null;
          }>
        | undefined;
      const identifyBot = Effect.suspend(() =>
        botGrant === undefined
          ? Effect.succeed(Option.none())
          : botIdentity !== undefined
            ? Effect.succeed(botIdentity)
            : slackApi.testAuth(botGrant.token).pipe(
                Effect.option,
                Effect.tap((found) =>
                  Effect.sync(() => {
                    botIdentity = found;
                  }),
                ),
              ),
      );
      /** The bot's Slack user: Slack's `bot_user_id`, else `auth.test`'s. */
      const botUserIdOf = Effect.gen(function* () {
        if (botGrant === undefined) {
          return null;
        }
        if (botGrant.botUserId !== null) {
          return botGrant.botUserId;
        }
        const found = yield* identifyBot;
        return Option.isSome(found) ? found.value.slackUserId : null;
      });
      let botGivenUp = false;
      /**
       * The one way out for what the callback does not keep: the person's
       * token (`all`) and the bot's, queued for revocation, never revoked
       * here (the same grant may be connected already). The bot's is
       * queued once, encrypted for the workspace and the team, by its
       * Slack user; without a team (an Enterprise install) or a known bot
       * user it cannot be queued, and is revoked at once instead, unless
       * it is the very token the team's connected workspace's bot holds.
       */
      const giveUp = (what: "all" | "bot") =>
        Effect.gen(function* () {
          if (what === "all") {
            yield* queueGrant(owner, grant, grant.token);
          }
          if (botGrant === undefined || botGivenUp) {
            return;
          }
          botGivenUp = true;
          const botUserId = yield* botUserIdOf;
          if (grantTeamId === null || botUserId === null) {
            // The token the ready bot of the team's connected workspace
            // holds (this one or another) is left alone, as the queue's
            // claim would leave it.
            const held =
              grantTeamId === null ? undefined : yield* run(findReadySlackBotOfTeam(grantTeamId));
            if (held !== undefined && grantTeamId !== null) {
              const heldToken = yield* decryptToken(held.token, {
                kind: "bot",
                workspaceId: held.workspaceId,
                slackTeamId: grantTeamId,
              }).pipe(Effect.option);
              if (Option.contains(heldToken, Redacted.value(botGrant.token))) {
                return;
              }
            }
            // It cannot be queued (the queue keeps a token by its team
            // and Slack user), so it is revoked here, once, as a best
            // effort: `auth.revoke` with the token itself needs nothing
            // else. A failure leaves it at Slack.
            yield* Effect.logWarning(
              "A Slack bot token whose team or bot user is unknown cannot be queued; it is revoked at once.",
            );
            yield* slackApi
              .revoke(botGrant.token)
              .pipe(
                Effect.catch((failure) =>
                  logSlackFailure("Revoking a Slack bot token that cannot be queued", failure),
                ),
              );
            return;
          }
          yield* queueGrant(
            { kind: "bot", workspaceId: attempt.workspaceId, slackTeamId: grantTeamId },
            { teamId: grantTeamId, slackUserId: botUserId },
            botGrant.token,
          );
        });
      if (grantTeamId === null) {
        // An install for a whole Enterprise organisation, which Zeke
        // does not take: it connects one Slack workspace.
        yield* giveUp("all");
        return { kind: "refused" } as const;
      }
      if (grant.rotating || botGrant?.rotating === true) {
        // Token rotation is on for the app: its tokens expire, and Zeke
        // keeps no refresh token. Refused, and every token is queued.
        yield* Effect.logWarning(
          "Slack gave an expiring token (token rotation is on); the connection is refused.",
        );
        yield* giveUp("all");
        return { kind: "refused" } as const;
      }
      const who = yield* slackApi.testAuth(grant.token).pipe(Effect.tapError(() => giveUp("all")));
      if (who.teamId !== grantTeamId || who.slackUserId !== grant.slackUserId) {
        yield* giveUp("all");
        return { kind: "refused" } as const;
      }
      // The bot is kept only for a workspace connection with
      // `SLACK_BOT=on`, once `auth.test` says it is a bot of this team;
      // any other bot token is queued and the person's connection goes on.
      let bot: SlackBotGrant | undefined;
      if (botGrant !== undefined) {
        if (!setUp.botOn || attempt.purpose !== "workspace") {
          yield* giveUp("bot");
        } else {
          const found = yield* identifyBot;
          const botWho = Option.getOrUndefined(found);
          if (
            botWho === undefined ||
            botWho.teamId !== grantTeamId ||
            botWho.botId === null ||
            botGrant.appId === null ||
            (botGrant.botUserId !== null && botGrant.botUserId !== botWho.slackUserId)
          ) {
            yield* giveUp("all");
            return { kind: "refused" } as const;
          }
          bot = {
            token: yield* encryptToken(Redacted.value(botGrant.token), {
              kind: "bot",
              workspaceId: attempt.workspaceId,
              slackTeamId: grantTeamId,
            }),
            botUserId: botWho.slackUserId,
            botId: botWho.botId,
            appId: botGrant.appId,
            scopes: botGrant.scopes,
          };
        }
      }
      const token = yield* encryptToken(Redacted.value(grant.token), owner);
      const finishCode = yield* generateOneTimeValue;
      const held = yield* run(
        holdSlackConnectResult(attempt.attemptId, {
          slackTeamId: grantTeamId,
          slackTeamName: grant.teamName ?? who.teamName ?? unnamedTeam,
          slackUserId: grant.slackUserId,
          scopes: grant.scopes,
          token,
          finishCodeHash: yield* hashOneTimeValue(finishCode),
          ...(bot === undefined ? {} : { bot }),
        }),
      ).pipe(Effect.tapError(() => giveUp("all")));
      if (!held) {
        yield* giveUp("all");
        return { kind: "expired" } as const;
      }
      return {
        kind: "ready",
        finishCode,
        attemptId: attempt.attemptId,
        desktopBuild: attempt.desktopBuild,
        workspaceName: attempt.workspaceName,
        purpose: attempt.purpose,
      } as const;
    }).pipe(
      Effect.catchTags({
        DatabaseError: (error) => callbackQueryFailed(`${error.reason} failed`),
        TimeoutError: () => callbackQueryFailed("timed out"),
      }),
      // Every failure left is Slack's: `callbackOutcomeOf` places each tag.
      Effect.catch((failure: SlackCallFailure) =>
        logSlackFailure("Connecting Slack", failure).pipe(
          Effect.as({ kind: callbackOutcomeOf(failure) } as const),
        ),
      ),
    );
};
