import {
  canInviteSlackBot,
  type Database,
  findSlackBotTarget,
  findSlackBotToken,
  markSlackBotJoined,
  markSlackBotJoinFailed,
  markSlackBotTried,
  pauseSlackMethod,
  saveSlackBotChannels,
  slackBotCheckStart,
  type SlackBotJoinFailure,
  type SlackBotTarget,
  slackPauseLeft,
  type WorkspaceMember,
} from "@zeke/db";
import { Effect, Option, type Redacted, Result } from "effect";
import {
  type SlackApi,
  type SlackCallFailure,
  type SlackChannelsAnswer,
  SlackRateLimited,
  SlackTokenRevoked,
  SlackUnavailable,
} from "./slackApi.ts";

/**
 * Putting the Zeke Sync bot in linked Slack channels, and reading where it
 * is (`slackBotMembership.ts` in `@zeke/db` says the rules). Nothing here
 * runs with `SLACK_BOT=off` (`botOn` false): no join, no invite, no read
 * with the bot's token, no write.
 *
 * - A public channel: `conversations.join` with the bot's token
 *   (`withBotToken`); `already_in_channel` is a success.
 * - A private one: `conversations.invite` of the bot's Slack user with the
 *   token of the person who acts (`withAccountToken`), only when their
 *   own connected account is in it with a scope that invites
 *   (`canInviteSlackBot`); with nobody acting, or nobody able, the try is
 *   noted `no-inviter` and the Channels tab asks for it by hand. Never a
 *   bystander's token.
 * - Not while the bot was taken out (`botRemoved`), unless `force`: an
 *   owner's or admin's "Add Zeke Sync".
 * - Slack's `Retry-After` for either method pauses it for the whole
 *   workspace (`slack_pauses`, as every consumer does): a paused method
 *   is not called, and the try is noted `rate-limited` (the sweep tries a
 *   public one again).
 * - The read of the bot's own channels (`users.conversations` with its
 *   token) runs at the end of a whole read of the workspace's channels.
 *
 * Every failure is logged as a fixed sentence: never a token, a name or an id.
 */

/** How many pages of the bot's own channels one read takes: it is only in linked ones. */
const botChannelPagesAtMost = 10;

/** What one try did. */
export interface BotTry {
  /** The Channels tab shows something else now. */
  readonly changed: boolean;
  /** Slack asked the workspace to wait for this method: the caller tries no more of it now. */
  readonly paused: boolean;
}

const nothing: BotTry = { changed: false, paused: false };

export interface BotMembership {
  /**
   * Puts the bot in the target's channel if it is not there: `actor` is
   * the person who acts (who linked, approved, or pressed "Add Zeke
   * Sync"), whose token alone may invite it to a private channel; `null`
   * for the sweep. `force`: "Add Zeke Sync", which puts back a bot taken
   * out. `recheck`: try even where Zeke saw it last (after an approval:
   * a bot approved again may not be there). Never fails.
   */
  readonly ensure: (
    target: SlackBotTarget,
    actor: WorkspaceMember | null,
    options?: { readonly force?: boolean; readonly recheck?: boolean },
  ) => Effect.Effect<BotTry>;
  /**
   * Reads the bot's own channels and saves where it is. Answers whether
   * anything changed. Never fails.
   */
  readonly readBotChannels: (workspaceId: string) => Effect.Effect<boolean>;
}

export const makeBotMembership = (deps: {
  /** `SLACK_BOT=on`: nothing here runs without it. */
  readonly botOn: boolean;
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, unknown>;
  readonly slackApi: SlackApi;
  readonly withBotToken: <A>(
    workspaceId: string,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<Option.Option<A>, unknown>;
  readonly withAccountToken: <A>(
    member: WorkspaceMember,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<Option.Option<A>, unknown>;
}): BotMembership => {
  const { run, slackApi } = deps;

  /** A try with no answer: only when, so the sweep takes others first next time. */
  const tried = (target: SlackBotTarget) =>
    run(
      markSlackBotTried({
        workspaceId: target.workspaceId,
        linkId: target.linkId,
        activation: target.activation,
      }),
    ).pipe(Effect.as(nothing));

  const fail = (target: SlackBotTarget, failure: SlackBotJoinFailure) =>
    run(
      markSlackBotJoinFailed({
        workspaceId: target.workspaceId,
        linkId: target.linkId,
        activation: target.activation,
        failure,
      }),
    );

  /** One call that may put the bot in, and what its answer means. */
  const attempt = (
    target: SlackBotTarget,
    method: "conversations.join" | "conversations.invite",
    force: boolean,
    call: Effect.Effect<Option.Option<void>, unknown>,
  ) =>
    Effect.gen(function* () {
      if ((yield* run(slackPauseLeft(target.workspaceId, method))) > 0) {
        return { changed: yield* fail(target, "rate-limited"), paused: true };
      }
      const startedAt = yield* run(slackBotCheckStart);
      // Asked again after the check started: a leave committed since the
      // list was read (a sweep's, an approval's) is never undone by itself.
      const now = yield* run(
        findSlackBotTarget({ workspaceId: target.workspaceId, linkId: target.linkId }),
      );
      if (now === undefined || now.activation !== target.activation || (now.botRemoved && !force)) {
        return nothing;
      }
      const answer = yield* call.pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        if (Option.isNone(answer.success)) {
          // No token to call with (the bot or the account went meanwhile).
          return method === "conversations.invite"
            ? { changed: yield* fail(target, "no-inviter"), paused: false }
            : yield* tried(target);
        }
        return {
          changed: yield* run(
            markSlackBotJoined({
              workspaceId: target.workspaceId,
              linkId: target.linkId,
              activation: target.activation,
              slackChannelId: target.slackChannelId,
              startedAt,
            }),
          ),
          paused: false,
        };
      }
      const failure = answer.failure;
      if (failure instanceof SlackRateLimited) {
        yield* run(pauseSlackMethod(target.workspaceId, method, failure.retryAfterSeconds));
        yield* Effect.logInfo(
          "Adding Zeke Sync to a linked Slack channel waits for Slack's rate limit.",
        );
        return { changed: yield* fail(target, "rate-limited"), paused: true };
      }
      if (failure instanceof SlackUnavailable) {
        // Tried again by the sweep (public) or the next press; noted as
        // tried, so the sweep's next run takes others first.
        yield* Effect.logWarning(
          "Adding Zeke Sync to a linked Slack channel failed: Slack was unavailable.",
        );
        return yield* tried(target);
      }
      if (failure instanceof SlackTokenRevoked) {
        // Marked by `withStoredToken`: the bot is revoked, or the person's account.
        return method === "conversations.invite"
          ? { changed: yield* fail(target, "no-inviter"), paused: false }
          : nothing;
      }
      yield* Effect.logWarning("Slack refused to add Zeke Sync to a linked Slack channel.");
      return { changed: yield* fail(target, "refused"), paused: false };
    });

  const ensure: BotMembership["ensure"] = (target, actor, options = {}) =>
    Effect.gen(function* () {
      if (!deps.botOn) {
        return nothing;
      }
      if (target.botMember && options.recheck !== true) {
        return nothing;
      }
      if (target.botRemoved && options.force !== true) {
        // Taken out in Slack: only "Add Zeke Sync" puts it back.
        return nothing;
      }
      if (!target.isPrivate) {
        return yield* attempt(
          target,
          "conversations.join",
          options.force === true,
          deps.withBotToken(target.workspaceId, (token) =>
            slackApi.joinChannel(token, target.slackChannelId),
          ),
        );
      }
      // A private channel: only the person who acts, through their own account in it.
      if (actor === null || !(yield* run(canInviteSlackBot(actor, target.slackChannelId)))) {
        // Seen there already (an approval's recheck): nothing to ask anyone.
        return target.botMember
          ? nothing
          : { changed: yield* fail(target, "no-inviter"), paused: false };
      }
      return yield* attempt(
        target,
        "conversations.invite",
        options.force === true,
        deps.withAccountToken(actor, (token) =>
          slackApi.inviteToChannel(token, {
            slackChannelId: target.slackChannelId,
            slackUserId: target.botUserId,
          }),
        ),
      );
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning(
          "Adding Zeke Sync to a linked Slack channel failed: a query failed.",
        ).pipe(Effect.as(nothing)),
      ),
    );

  const readBotChannels: BotMembership["readBotChannels"] = (workspaceId) =>
    Effect.gen(function* () {
      if (!deps.botOn) {
        return false;
      }
      const bot = yield* run(findSlackBotToken(workspaceId));
      if (bot === undefined) {
        return false;
      }
      if ((yield* run(slackPauseLeft(workspaceId, "users.conversations"))) > 0) {
        return false;
      }
      const startedAt = yield* run(slackBotCheckStart);
      const slackChannelIds: Array<string> = [];
      let cursor: string | null = null;
      for (let page = 0; page < botChannelPagesAtMost; page += 1) {
        const pageCursor: string | null = cursor;
        const answer: Result.Result<Option.Option<SlackChannelsAnswer>, unknown> = yield* deps
          .withBotToken(workspaceId, (token) =>
            slackApi.listOwnChannels(token, { cursor: pageCursor, limit: 200 }),
          )
          .pipe(Effect.result);
        if (Result.isFailure(answer)) {
          const failure = answer.failure;
          if (failure instanceof SlackRateLimited) {
            yield* run(
              pauseSlackMethod(workspaceId, "users.conversations", failure.retryAfterSeconds),
            );
          }
          yield* Effect.logWarning("Reading Zeke Sync's own Slack channels failed.");
          return false;
        }
        if (Option.isNone(answer.success)) {
          return false;
        }
        for (const raw of answer.success.value.channels) {
          const id = channelIdOf(raw);
          if (id !== undefined) {
            slackChannelIds.push(id);
          }
        }
        cursor = answer.success.value.nextCursor;
        if (cursor === null) {
          break;
        }
      }
      return yield* run(
        saveSlackBotChannels({
          workspaceId,
          botUserId: bot.botUserId,
          startedAt,
          slackChannelIds,
          complete: cursor === null,
        }),
      );
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning("Reading Zeke Sync's own Slack channels failed: a query failed.").pipe(
          Effect.as(false),
        ),
      ),
    );

  return { ensure, readBotChannels };
};

/** A conversation object's id, if it has one. */
const channelIdOf = (raw: unknown): string | undefined =>
  typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "string"
    ? raw.id
    : undefined;
