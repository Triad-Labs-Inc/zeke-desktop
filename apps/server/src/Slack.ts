import {
  type ClaimedSlackRevoke,
  claimSlackTokensToRevoke,
  type Database,
  disconnectSlackWorkspace,
  endSlackConnectAttempt,
  findSlackAccountToken,
  findSlackConnectFinish,
  findSlackConnection,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  markSlackAccountDead,
  markSlackAppUninstalled,
  markSlackTokensRevoked,
  queueSlackTokenRevoke,
  settleSlackTokenRevoke,
  type SlackConnectionDetails,
  slackRevokeGiveUpDays,
  spendSlackConnectState,
  startSlackConnectAttempt,
  sweepSlackConnectAttempts,
  type WorkspaceMember,
} from "@zeke/db";
import {
  type DesktopBuild,
  SlackAlreadyConnected,
  type SlackConnection,
  SlackConnectNotFound,
  type SlackConnectStarted,
  SlackNotSetUp,
  SlackTeamTaken,
  SlackTooManyAttempts,
  type StartSlackConnectRequest,
  WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared";
import { Context, DateTime, Effect, Option, Redacted } from "effect";
import type { SignedInUser } from "./Auth.ts";
import {
  makeSlackApi,
  type SlackCallFailure,
  slackFailureName,
  SlackMissingScope,
  SlackNotInChannel,
  SlackRateLimited,
  SlackRefused,
  SlackTokenRevoked,
  SlackUnavailable,
} from "./slack/slackApi.ts";
import { generateOneTimeValue, hashOneTimeValue } from "./oneTimeValues.ts";
import { slackAuthorizeUrl, slackRedirectUri, slackUserScopesToAsk } from "./slack/slackOAuth.ts";
import { isSlackSigned } from "./slack/slackSignature.ts";
import {
  decryptToken,
  encryptToken,
  importTokenKey,
  type TokenKey,
  type TokenOwner,
} from "./slack/slackTokens.ts";
import {
  databaseFailures,
  runOn,
  workspaceActionNotAllowed,
  workspacesUnavailable,
  writeFailures,
} from "./Workspaces.ts";

/**
 * What a server with the Slack app set up holds: the app's three secrets,
 * the token key's 32 bytes, and whether it asks for the optional scopes of
 * read marks (`slackSetUp.ts` reads them).
 */
export interface SlackSetUp {
  readonly clientId: Redacted.Redacted;
  readonly clientSecret: Redacted.Redacted;
  readonly signingSecret: Redacted.Redacted;
  readonly tokenKeyBytes: Uint8Array;
  readonly askReadMarks: boolean;
}

/**
 * How Slack's return to the callback page ended, for the page to say:
 *
 * - `ready`: the connection is held; the page shows `finishCode` and the
 *   Zeke workspace's name, and opens the app of `desktopBuild` with the
 *   code and the attempt's id.
 * - `expired`: the state is unknown, spent or expired (or the attempt's
 *   person left meanwhile).
 * - `refused`: the person cancelled at Slack, or Slack refused the code.
 * - `unavailable`: Slack or the database could not be reached.
 * - `not-set-up`: this server has no Slack app.
 */
export type SlackCallbackOutcome =
  | {
      readonly kind: "ready";
      readonly finishCode: string;
      readonly attemptId: string;
      readonly desktopBuild: DesktopBuild;
      /** The Zeke workspace the code connects, so a person can tell it is not theirs. */
      readonly workspaceName: string;
    }
  | { readonly kind: "expired" | "refused" | "unavailable" | "not-set-up" };

const notSetUp = new SlackNotSetUp({ message: "Slack is not set up on this server." });

const connectNotFound = new SlackConnectNotFound({
  message: "This code does not work. Start connecting Slack again.",
});

const teamTaken = new SlackTeamTaken({
  message: "That Slack workspace is connected to another Zeke workspace.",
});

const alreadyConnected = new SlackAlreadyConnected({
  message: "This workspace is connected to another Slack workspace. Disconnect it first.",
});

const accountInUse = new WorkspaceActionNotAllowed({
  message: "That Slack account is already connected for another person in this workspace.",
});

const tooManyAttempts = new SlackTooManyAttempts({
  message:
    "Several Slack connections are waiting to finish. Finish one, or start again in ten minutes.",
});

/** How long a try to revoke a token waits before the next, after its `tries`-th failure. */
export const revokeRetrySeconds = (tries: number) =>
  Math.min(60 * 2 ** Math.max(tries - 1, 0), 6 * 60 * 60);

/** The longest `state` or `code` the callback reads from the address; Slack's are far shorter. */
const callbackValueMaxLength = 1024;

/** The name shown when Slack named no workspace in either answer. */
const unnamedTeam = "Your Slack workspace";

/** The answer's shape from our rows. */
const toConnection = (available: boolean, details: SlackConnectionDetails): SlackConnection => ({
  _tag: "SlackConnection",
  available,
  workspace:
    details.workspace === null
      ? null
      : {
          ...details.workspace,
          connectedAt: DateTime.fromDateUnsafe(details.workspace.connectedAt),
        },
  account:
    details.account === null
      ? null
      : { ...details.account, connectedAt: DateTime.fromDateUnsafe(details.account.connectedAt) },
});

/** Logs a failed Slack call by its tag only (never a token, name or id). */
const logSlackFailure = (what: string, failure: SlackCallFailure) =>
  Effect.logWarning(`${what} failed at Slack: ${slackFailureName(failure)}.`);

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

/**
 * The Slack bridge's server side: a workspace's connection and the steps
 * that make and end it (`slackConnections.ts` in `@zeke/db` says the
 * rules), Slack's signed events, and the sweep. `Server.ts` picks the
 * implementation, and tests provide their own Slack (`test/fakeSlack.ts`).
 * Failed queries are logged by category only (`databaseFailures`), failed
 * Slack calls by tag.
 */
export class Slack extends Context.Service<
  Slack,
  {
    /** Whether this server has the Slack app set up. */
    readonly available: boolean;

    /** The workspace's connection and the member's own account. */
    readonly connection: (
      member: WorkspaceMember,
    ) => Effect.Effect<SlackConnection, WorkspacesUnavailable>;

    /**
     * Starts connecting: an owner or admin only. Answers Slack's authorize
     * address, with a new state whose hash only is stored.
     */
    readonly startConnect: (
      member: WorkspaceMember,
      request: StartSlackConnectRequest,
    ) => Effect.Effect<
      SlackConnectStarted,
      | SlackNotSetUp
      | SlackTooManyAttempts
      | WorkspaceNotFound
      | WorkspaceActionNotAllowed
      | WorkspacesUnavailable
    >;

    /**
     * Slack sent the browser back: spends the state, exchanges the code,
     * and holds the connection for the starter's finish. Never fails: the
     * outcome is for the page to say.
     */
    readonly completeCallback: (input: {
      readonly code: string | null;
      readonly state: string | null;
      readonly error: string | null;
    }) => Effect.Effect<SlackCallbackOutcome>;

    /**
     * Finishes with the finish code, for the session's own person only,
     * still an owner or admin of the attempt's workspace. Answers which
     * workspace and its connection now. A refused finish ends the attempt,
     * and its token is queued and revoked at Slack in the background.
     */
    readonly finish: (
      user: SignedInUser,
      code: string,
    ) => Effect.Effect<
      { readonly workspaceId: string; readonly connection: SlackConnection },
      | SlackNotSetUp
      | SlackConnectNotFound
      | SlackTeamTaken
      | SlackAlreadyConnected
      | WorkspaceActionNotAllowed
      | WorkspacesUnavailable
    >;

    /**
     * Disconnects the workspace: an owner or admin only. Its tokens leave
     * our rows at once for the revocation queue, and are revoked at Slack
     * in the background.
     */
    readonly disconnect: (
      member: WorkspaceMember,
    ) => Effect.Effect<void, WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable>;

    /**
     * Revokes at Slack, in the background, the queued tokens `ids` names
     * (a member's leaving or removal queues theirs: `leaveWorkspace`,
     * `removeWorkspaceMember`), each apart from the others. Returns at once
     * and never fails; the hourly sweep tries again what is left.
     */
    readonly revokeQueuedSoon: (ids: ReadonlyArray<string>) => Effect.Effect<void>;

    /**
     * Runs `call` with the member's own Slack token: the one way any call
     * to Slack as a person starts. `None` when the member has no connected
     * account. A token that no longer decrypts, or that Slack answers is
     * dead, turns the account `revoked` (`markSlackAccountDead`), the
     * workspace too for its last token, with a fixed log line, and the
     * workspace's room is told; the call then fails with
     * `SlackTokenRevoked`.
     */
    readonly withAccountToken: <A>(
      member: WorkspaceMember,
      call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
    ) => Effect.Effect<Option.Option<A>, SlackCallFailure | WorkspacesUnavailable>;

    /** Whether a request to the events address is Slack's (`slackSignature.ts`). */
    readonly isSigned: (input: {
      readonly timestamp: string | undefined;
      readonly signature: string | undefined;
      readonly body: Uint8Array;
    }) => Effect.Effect<boolean>;

    /** Slack's `tokens_revoked`: answers the Zeke workspaces it changed. */
    readonly tokensRevoked: (
      teamId: string,
      slackUserIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, WorkspacesUnavailable>;

    /** Slack's `app_uninstalled`: answers the Zeke workspace it disconnected, if any. */
    readonly appUninstalled: (
      teamId: string,
    ) => Effect.Effect<string | undefined, WorkspacesUnavailable>;

    /**
     * The hourly sweep: deletes expired attempts (queueing the tokens of
     * those approved and never finished), then revokes what the queue
     * holds that is due, at most `revokesPerClaim` a run, and gives up on
     * tokens queued `slackRevokeGiveUpDays` ago. Logs a failure; never
     * fails.
     */
    readonly sweep: Effect.Effect<void>;
  }
>()("@zeke/server/Slack") {
  /** For a server without a database: nothing is set up, and nothing can be read. */
  static readonly unavailable = Slack.of({
    available: false,
    connection: () => Effect.fail(workspacesUnavailable),
    startConnect: () => Effect.fail(notSetUp),
    completeCallback: () => Effect.succeed({ kind: "not-set-up" }),
    finish: () => Effect.fail(notSetUp),
    disconnect: () => Effect.fail(workspacesUnavailable),
    revokeQueuedSoon: () => Effect.void,
    withAccountToken: () => Effect.fail(workspacesUnavailable),
    isSigned: () => Effect.succeed(false),
    tokensRevoked: () => Effect.fail(workspacesUnavailable),
    appUninstalled: () => Effect.fail(workspacesUnavailable),
    sweep: Effect.void,
  });

  /**
   * For a server with a database. `setUp` is `undefined` when the Slack
   * app's secrets are not set: the connection still reads (as not
   * available), and nobody can connect. `fetch` reaches Slack.
   * `inBackground` runs work after the current request (`Rooms.inBackground`),
   * and `tellChanged` tells a workspace's room `SlackChanged` (for a change
   * no route made: a token found dead).
   */
  static readonly fromDatabase = (
    database: Database["Service"],
    options: {
      readonly publicOrigin: string;
      readonly setUp: SlackSetUp | undefined;
      readonly fetch: typeof globalThis.fetch;
      readonly inBackground: (work: Effect.Effect<void>) => Effect.Effect<void>;
      readonly tellChanged: (workspaceId: string) => Effect.Effect<void>;
    },
  ) => {
    const run = runOn(database);
    const { setUp, inBackground, tellChanged } = options;
    const slackApi = makeSlackApi(options.fetch);
    const redirectUri = slackRedirectUri(options.publicOrigin);
    let tokenKey: Promise<TokenKey> | undefined;
    // Imported once, on first use: Web Crypto keys are made asynchronously.
    const keyOf = (bytes: Uint8Array) => Effect.promise(() => (tokenKey ??= importTokenKey(bytes)));

    /**
     * Revokes one claimed token at Slack, apart from every other, and
     * settles its row: gone once Slack revoked it or says it was dead
     * already; otherwise due again after Slack's `Retry-After`, or after a
     * backoff that grows with its tries. A token that does not decrypt
     * (the key was changed) waits the same backoff: putting the old key
     * back before the claim gives up on it (`slackRevokeGiveUpDays`) lets
     * it be revoked. Never fails.
     */
    const revokeOne = (key: TokenKey, row: ClaimedSlackRevoke): Effect.Effect<void> =>
      Effect.gen(function* () {
        const owner = { workspaceId: row.workspaceId, userId: row.userId };
        const token = yield* decryptToken(key, row.token, owner).pipe(Effect.option);
        if (Option.isNone(token)) {
          yield* Effect.logWarning(
            "A queued Slack token could not be read with this key; it is kept for a later try.",
          );
          yield* run(
            settleSlackTokenRevoke(row.id, {
              kind: "retry",
              retryInSeconds: revokeRetrySeconds(row.tries),
            }),
          );
          return;
        }
        type Outcome =
          { readonly kind: "done" } | { readonly kind: "retry"; readonly retryInSeconds: number };
        const done: Outcome = { kind: "done" };
        const outcome = yield* slackApi.revoke(Redacted.make(token.value)).pipe(
          Effect.as(done),
          Effect.catch((failure): Effect.Effect<Outcome> => {
            if (failure instanceof SlackTokenRevoked) {
              return Effect.succeed(done);
            }
            const retryInSeconds =
              failure instanceof SlackRateLimited
                ? failure.retryAfterSeconds
                : revokeRetrySeconds(row.tries);
            return logSlackFailure("Revoking a Slack token", failure).pipe(
              Effect.as<Outcome>({ kind: "retry", retryInSeconds }),
            );
          }),
        );
        yield* run(settleSlackTokenRevoke(row.id, outcome));
      }).pipe(
        Effect.catchTags({
          DatabaseError: (error) =>
            Effect.logWarning(`Settling a Slack token's revocation failed: ${error.reason} failed`),
          TimeoutError: () =>
            Effect.logWarning("Settling a Slack token's revocation failed: timed out"),
        }),
      );

    /**
     * Claims the queued tokens to revoke now (those `ids` names, or every
     * one due for the sweep) and revokes each at Slack apart from the
     * others, all at once: one slow answer never holds back the rest, and
     * each call has its own timeout. Never fails.
     */
    const revokeQueued = (ids?: ReadonlyArray<string>): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (setUp === undefined) {
          return;
        }
        const { claimed, forgotten, gaveUp } = yield* run(
          claimSlackTokensToRevoke(ids === undefined ? {} : { ids }),
        );
        if (gaveUp > 0) {
          yield* Effect.logWarning(
            `Zeke gave up revoking ${gaveUp} Slack tokens after ${slackRevokeGiveUpDays} days of trying.`,
          );
        }
        if (forgotten > 0) {
          yield* Effect.logInfo(
            `${forgotten} queued Slack tokens were kept at Slack: their accounts are connected again.`,
          );
        }
        if (claimed.length === 0) {
          return;
        }
        const key = yield* keyOf(setUp.tokenKeyBytes);
        yield* Effect.forEach(claimed, (row) => revokeOne(key, row), {
          concurrency: "unbounded",
          discard: true,
        });
      }).pipe(
        Effect.catchTags({
          DatabaseError: (error) =>
            Effect.logWarning(`Claiming Slack tokens to revoke failed: ${error.reason} failed`),
          TimeoutError: () =>
            Effect.logWarning("Claiming Slack tokens to revoke failed: timed out"),
        }),
      );

    /** {@link revokeQueued} of `ids`, after the current request. */
    const revokeQueuedSoon = (ids: ReadonlyArray<string>) =>
      ids.length === 0 ? Effect.void : inBackground(revokeQueued(ids));

    /**
     * Queues for revocation a token Slack gave the callback that Zeke will
     * not keep, encrypted for the attempt's row, then revokes it after the
     * page is answered. The claim leaves it at Slack while that Slack user
     * is live (Slack hands the same grant back on every authorization).
     * Never fails: a token that cannot be queued is logged and left.
     */
    const queueGrant = (
      owner: TokenOwner,
      grant: { readonly teamId: string | null; readonly slackUserId: string },
      token: Redacted.Redacted,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (setUp === undefined) {
          return;
        }
        const encrypted = yield* encryptToken(
          yield* keyOf(setUp.tokenKeyBytes),
          Redacted.value(token),
          owner,
        );
        const id = yield* run(
          queueSlackTokenRevoke({
            ...owner,
            slackTeamId: grant.teamId,
            slackUserId: grant.slackUserId,
            token: encrypted,
          }),
        );
        yield* revokeQueuedSoon([id]);
      }).pipe(
        Effect.catchTags({
          DatabaseError: (error) =>
            Effect.logWarning(`Queueing a Slack token to revoke failed: ${error.reason} failed`),
          TimeoutError: () =>
            Effect.logWarning("Queueing a Slack token to revoke failed: timed out"),
        }),
      );

    /**
     * Marks the account whose token `token` is dead (`markSlackAccountDead`),
     * logs it in a fixed sentence and tells the room. Never fails.
     */
    const accountTokenDead = (
      member: WorkspaceMember,
      tokenIv: Uint8Array,
      reason: "slack" | "unreadable",
    ) =>
      run(
        markSlackAccountDead({
          workspaceId: member.workspaceId,
          userId: member.userId,
          tokenIv,
          reason,
        }),
      ).pipe(
        Effect.flatMap((changed) =>
          !changed.accountRevoked
            ? Effect.void
            : Effect.logWarning(
                reason === "unreadable"
                  ? "A stored Slack token no longer decrypts; its account is marked disconnected."
                  : changed.workspaceDisconnected
                    ? "Slack said a workspace's last Slack token is dead; the workspace is marked disconnected."
                    : "Slack said a stored Slack token is dead; its account is marked disconnected.",
              ).pipe(Effect.andThen(tellChanged(member.workspaceId))),
        ),
        Effect.catchTags({
          DatabaseError: (error) =>
            Effect.logWarning(`Marking a dead Slack token failed: ${error.reason} failed`),
          TimeoutError: () => Effect.logWarning("Marking a dead Slack token failed: timed out"),
        }),
      );

    /**
     * The workspace's connection as `member` sees it. Their own connected
     * account is what the view says "Connected" or "Connect again" about
     * (the workspace's row holds no token), so its token is decrypted
     * first, here, with Web Crypto: no call to Slack, and nothing kept. A
     * token that no longer decrypts (the key was changed) turns the account
     * `revoked` as `unreadable` before the answer is read, so the view never
     * shows "Connected" for a token Zeke cannot use. The cost: one more
     * primary-key read and one AES-GCM decrypt per view load, only for a
     * person with a connected account on a server with Slack set up.
     */
    const connection = (member: WorkspaceMember) =>
      Effect.gen(function* () {
        if (setUp !== undefined) {
          const stored = yield* run(findSlackAccountToken(member));
          if (stored !== undefined) {
            const key = yield* keyOf(setUp.tokenKeyBytes);
            const readable = yield* decryptToken(key, stored.token, member).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
            if (!readable) {
              yield* accountTokenDead(member, stored.token.iv, "unreadable");
            }
          }
        }
        const details = yield* run(findSlackConnection(member));
        return toConnection(setUp !== undefined, details);
      }).pipe(Effect.catchTags(databaseFailures));

    const withAccountToken = <A>(
      member: WorkspaceMember,
      call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
    ): Effect.Effect<Option.Option<A>, SlackCallFailure | WorkspacesUnavailable> =>
      Effect.gen(function* () {
        if (setUp === undefined) {
          return Option.none();
        }
        const stored = yield* run(findSlackAccountToken(member)).pipe(
          Effect.catchTags(databaseFailures),
        );
        if (stored === undefined) {
          return Option.none();
        }
        const key = yield* keyOf(setUp.tokenKeyBytes);
        const token = yield* decryptToken(key, stored.token, member).pipe(Effect.option);
        if (Option.isNone(token)) {
          yield* accountTokenDead(member, stored.token.iv, "unreadable");
          return yield* new SlackTokenRevoked();
        }
        const answer = yield* call(Redacted.make(token.value)).pipe(
          Effect.tapError((failure) =>
            failure instanceof SlackTokenRevoked
              ? accountTokenDead(member, stored.token.iv, "slack")
              : Effect.void,
          ),
        );
        return Option.some(answer);
      });

    const completeCallback = (input: {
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
        // Every path below that keeps no token queues it instead of
        // revoking it here: the same grant may be connected already.
        const giveUpGrant = queueGrant(owner, grant, grant.token);
        if (grant.teamId === null) {
          // An install for a whole Enterprise organisation, which Zeke
          // does not take: it connects one Slack workspace.
          yield* giveUpGrant;
          return { kind: "refused" } as const;
        }
        const who = yield* slackApi.testAuth(grant.token).pipe(Effect.tapError(() => giveUpGrant));
        if (who.teamId !== grant.teamId || who.slackUserId !== grant.slackUserId) {
          yield* giveUpGrant;
          return { kind: "refused" } as const;
        }
        const token = yield* encryptToken(
          yield* keyOf(setUp.tokenKeyBytes),
          Redacted.value(grant.token),
          owner,
        );
        const finishCode = yield* generateOneTimeValue;
        const held = yield* run(
          holdSlackConnectResult(attempt.attemptId, {
            slackTeamId: grant.teamId,
            slackTeamName: grant.teamName ?? who.teamName ?? unnamedTeam,
            slackUserId: grant.slackUserId,
            scopes: grant.scopes,
            token,
            finishCodeHash: yield* hashOneTimeValue(finishCode),
          }),
        ).pipe(Effect.tapError(() => giveUpGrant));
        if (!held) {
          yield* giveUpGrant;
          return { kind: "expired" } as const;
        }
        return {
          kind: "ready",
          finishCode,
          attemptId: attempt.attemptId,
          desktopBuild: attempt.desktopBuild,
          workspaceName: attempt.workspaceName,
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

    return Slack.of({
      available: setUp !== undefined,

      connection,

      startConnect: (member, request) =>
        Effect.gen(function* () {
          if (setUp === undefined) {
            return yield* notSetUp;
          }
          const state = yield* generateOneTimeValue;
          const attemptId = yield* run(
            startSlackConnectAttempt(member, {
              purpose: request.purpose,
              desktopBuild: request.desktopBuild,
              stateHash: yield* hashOneTimeValue(state),
            }),
          ).pipe(
            Effect.catchTags({
              ...writeFailures,
              SlackAttemptsWaiting: () => Effect.fail(tooManyAttempts),
            }),
          );
          return {
            _tag: "SlackConnectStarted" as const,
            authorizeUrl: slackAuthorizeUrl({
              clientId: Redacted.value(setUp.clientId),
              state,
              redirectUri,
              scopes: slackUserScopesToAsk(setUp.askReadMarks),
            }),
            attemptId,
          };
        }),

      completeCallback,

      finish: (user, code) =>
        Effect.gen(function* () {
          if (setUp === undefined) {
            return yield* notSetUp;
          }
          const codeHash = yield* hashOneTimeValue(code);
          const found = yield* run(findSlackConnectFinish(codeHash, user.id)).pipe(
            Effect.catchTags(databaseFailures),
          );
          if (found === undefined) {
            return yield* connectNotFound;
          }
          const member = yield* run(
            findWorkspaceMember({ workspaceId: found.workspaceId, userId: user.id }),
          ).pipe(
            Effect.catchTags({
              ...databaseFailures,
              NotAWorkspaceMember: () => Effect.fail(connectNotFound),
            }),
          );
          /**
           * A refusal that ends the attempt: its code stops working, and
           * the token Slack gave it is queued and revoked after the
           * answer, unless that Slack account is live by then (the claim).
           */
          const refuse = <E>(answer: E) =>
            run(endSlackConnectAttempt(member, codeHash)).pipe(
              Effect.flatMap((queued) =>
                queued === undefined ? Effect.void : revokeQueuedSoon([queued]),
              ),
              // The sweep revokes it within the hour if this failed.
              Effect.catchTags(databaseFailures),
              Effect.ignore,
              Effect.andThen(Effect.fail(answer)),
            );
          const queued = yield* run(finishSlackConnect(member, codeHash)).pipe(
            Effect.catchTags({
              ...databaseFailures,
              // Removed meanwhile: the code no longer works for them.
              NotAWorkspaceMember: () => Effect.fail(connectNotFound),
              SlackFinishNotFound: () => Effect.fail(connectNotFound),
              WorkspaceRoleNotAllowed: () => refuse(workspaceActionNotAllowed),
              SlackTeamInUse: () => refuse(teamTaken),
              SlackWorkspaceOnOtherTeam: () => refuse(alreadyConnected),
              SlackAccountInUse: () => refuse(accountInUse),
            }),
          );
          yield* revokeQueuedSoon(queued);
          return { workspaceId: member.workspaceId, connection: yield* connection(member) };
        }),

      disconnect: (member) =>
        Effect.gen(function* () {
          const queued = yield* run(disconnectSlackWorkspace(member)).pipe(
            Effect.catchTags(writeFailures),
          );
          yield* revokeQueuedSoon(queued);
        }),

      revokeQueuedSoon,

      withAccountToken,

      isSigned: ({ timestamp, signature, body }) =>
        setUp === undefined
          ? Effect.succeed(false)
          : Effect.gen(function* () {
              const nowSeconds = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
              return yield* isSlackSigned({
                signingSecret: Redacted.value(setUp.signingSecret),
                timestamp,
                signature,
                body,
                nowSeconds,
              });
            }),

      tokensRevoked: (teamId, slackUserIds) =>
        run(markSlackTokensRevoked({ teamId, slackUserIds })).pipe(
          Effect.catchTags(databaseFailures),
        ),

      appUninstalled: (teamId) =>
        run(markSlackAppUninstalled({ teamId })).pipe(Effect.catchTags(databaseFailures)),

      sweep: run(sweepSlackConnectAttempts()).pipe(
        Effect.tap(({ deleted }) =>
          deleted === 0
            ? Effect.void
            : Effect.logInfo(`The Slack sweep removed ${deleted} expired attempts.`),
        ),
        Effect.catchTags(databaseFailures),
        Effect.ignore,
        // The attempts' failure never skips the queue: it holds what earlier
        // paths queued as well.
        Effect.andThen(revokeQueued()),
      ),
    });
  };
}
