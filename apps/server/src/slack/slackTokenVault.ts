import {
  type ClaimedSlackRevoke,
  claimSlackTokensToRevoke,
  type EncryptedSlackToken,
  ensureSlackIcon,
  findSlackAccountToken,
  findSlackBotToken,
  findSlackJobAuthorName,
  findSlackJobToken,
  findWorkspaceMember,
  markSlackAccountDead,
  markSlackBotDead,
  queueSlackTokenRevoke,
  settleSlackTokenRevoke,
  type SlackJob,
  type SlackReadToken,
  slackRevokeGiveUpDays,
  type WorkspaceMember,
} from "@zeke/db";
import type { WorkspacesUnavailable } from "@zeke/shared";
import { slackBotUsername } from "@zeke/shared/slackBot";
import { slackIconPath } from "@zeke/shared/slackIcons";
import { Effect, Option, Redacted } from "effect";
import type { Rooms } from "../Rooms.ts";
import { databaseFailures } from "../Workspaces.ts";
import {
  type SlackApi,
  type SlackCallFailure,
  slackFailureName,
  type SlackPostIdentity,
  SlackRateLimited,
  SlackTokenRevoked,
} from "./slackApi.ts";
import {
  decryptToken,
  encryptToken,
  importTokenKey,
  SlackTokenUnreadable,
  type TokenKey,
  type TokenOwner,
  type UserTokenOwner,
} from "./slackTokens.ts";
import { tokenKeyringOf } from "./slackSetUp.ts";
import type { RunDatabase, SlackSetUp } from "./slackTypes.ts";

/**
 * Encrypted Slack token lifecycle: Web Crypto key import, token revocation
 * queueing and retries, dead-token marking, scoped Slack API execution
 * (`withAccountToken`, `withBotToken`, `withReadToken`, `withJobToken`),
 * and bot post identity resolution.
 */

/** How long a try to revoke a token waits before the next, after its `tries`-th failure. */
export const revokeRetrySeconds = (tries: number) =>
  Math.min(60 * 2 ** Math.max(tries - 1, 0), 6 * 60 * 60);

/** Logs a failed Slack call by its tag only (never a token, name or id). */
export const logSlackFailure = (what: string, failure: SlackCallFailure) =>
  Effect.logWarning(`${what} failed at Slack: ${slackFailureName(failure)}.`);

export interface SlackTokenVaultDeps {
  readonly run: RunDatabase;
  readonly setUp: SlackSetUp | undefined;
  readonly publicOrigin: string;
  readonly slackApi: SlackApi;
  readonly inBackground: Rooms["Service"]["inBackground"];
  readonly tellChanged: (workspaceId: string, linksChanged: boolean) => Effect.Effect<void>;
  readonly tellBotChanged: (workspaceId: string) => Effect.Effect<void>;
  readonly sweepOnly?: ReadonlyArray<string> | undefined;
}

export const makeSlackTokenVault = (deps: SlackTokenVaultDeps) => {
  const { run, setUp, publicOrigin, slackApi, inBackground, tellChanged, tellBotChanged } = deps;

  const keyring = setUp === undefined ? undefined : tokenKeyringOf(setUp);
  const tokenKeys = new Map<number, Promise<TokenKey>>();

  // Imported once per key version, on first use: Web Crypto keys are made asynchronously.
  const keyForVersion = (version: number): Effect.Effect<Option.Option<TokenKey>> => {
    const bytes = keyring?.keys.get(version);
    if (bytes === undefined) {
      return Effect.succeed(Option.none());
    }
    let pending = tokenKeys.get(version);
    if (pending === undefined) {
      pending = importTokenKey(bytes);
      tokenKeys.set(version, pending);
    }
    const resolved = pending;
    return Effect.promise(() => resolved).pipe(Effect.map(Option.some));
  };

  const encrypt = (token: string, owner: TokenOwner): Effect.Effect<EncryptedSlackToken> =>
    Effect.gen(function* () {
      if (keyring === undefined) {
        return yield* Effect.die(new Error("Slack token keyring is not configured."));
      }
      const key = yield* keyForVersion(keyring.activeVersion);
      if (Option.isNone(key)) {
        return yield* Effect.die(
          new Error(
            `Active Slack token key version ${keyring.activeVersion} is missing from the keyring.`,
          ),
        );
      }
      return yield* encryptToken(key.value, token, owner, keyring.activeVersion);
    });

  const decrypt = (
    stored: EncryptedSlackToken,
    owner: TokenOwner,
  ): Effect.Effect<string, SlackTokenUnreadable> =>
    Effect.gen(function* () {
      const key = yield* keyForVersion(stored.keyVersion);
      if (Option.isNone(key)) {
        return yield* new SlackTokenUnreadable();
      }
      return yield* decryptToken(key.value, stored, owner, stored.keyVersion);
    });

  /**
   * Revokes one claimed token at Slack, apart from every other, and
   * settles its row: gone once Slack revoked it or says it was dead
   * already; otherwise due again after Slack's `Retry-After`, or after a
   * backoff that grows with its tries. A token that does not decrypt
   * (the key was changed) waits the same backoff: putting the old key
   * back before the claim gives up on it (`slackRevokeGiveUpDays`) lets
   * it be revoked. Never fails.
   */
  const revokeOne = (row: ClaimedSlackRevoke): Effect.Effect<void> =>
    Effect.gen(function* () {
      const owner: TokenOwner =
        row.kind === "bot"
          ? { kind: "bot", workspaceId: row.workspaceId, slackTeamId: row.slackTeamId }
          : { workspaceId: row.workspaceId, userId: row.userId };
      const token = yield* decrypt(row.token, owner).pipe(Effect.option);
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
        claimSlackTokensToRevoke(
          ids !== undefined
            ? { ids }
            : deps.sweepOnly === undefined
              ? {}
              : { onlyWorkspaceIds: deps.sweepOnly },
        ),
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
      yield* Effect.forEach(claimed, (row) => revokeOne(row), {
        concurrency: "unbounded",
        discard: true,
      });
    }).pipe(
      Effect.catchTags({
        DatabaseError: (error) =>
          Effect.logWarning(`Claiming Slack tokens to revoke failed: ${error.reason} failed`),
        TimeoutError: () => Effect.logWarning("Claiming Slack tokens to revoke failed: timed out"),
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
      const encrypted = yield* encrypt(Redacted.value(token), owner);
      const id = yield* run(
        queueSlackTokenRevoke(
          owner.kind === "bot"
            ? {
                kind: "bot",
                workspaceId: owner.workspaceId,
                userId: "",
                slackTeamId: owner.slackTeamId,
                slackUserId: grant.slackUserId,
                token: encrypted,
              }
            : {
                workspaceId: owner.workspaceId,
                userId: owner.userId,
                slackTeamId: grant.teamId,
                slackUserId: grant.slackUserId,
                token: encrypted,
              },
        ),
      );
      yield* revokeQueuedSoon([id]);
    }).pipe(
      Effect.catchTags({
        DatabaseError: (error) =>
          Effect.logWarning(`Queueing a Slack token to revoke failed: ${error.reason} failed`),
        TimeoutError: () => Effect.logWarning("Queueing a Slack token to revoke failed: timed out"),
      }),
    );

  /**
   * Marks the account whose token `token` is dead (`markSlackAccountDead`),
   * logs it in a fixed sentence and tells the room. Never fails.
   */
  const accountTokenDead = (
    owner: UserTokenOwner,
    tokenIv: Uint8Array,
    reason: "slack" | "unreadable",
  ) =>
    run(
      markSlackAccountDead({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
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
            ).pipe(
              // A workspace's last token: every link was turned off with it.
              Effect.andThen(tellChanged(owner.workspaceId, changed.workspaceDisconnected)),
              // The bot's token, queued with the workspace's last one.
              Effect.andThen(
                changed.workspaceDisconnected ? revokeQueuedSoon(changed.queued) : Effect.void,
              ),
            ),
      ),
      Effect.catchTags({
        DatabaseError: (error) =>
          Effect.logWarning(`Marking a dead Slack token failed: ${error.reason} failed`),
        TimeoutError: () => Effect.logWarning("Marking a dead Slack token failed: timed out"),
      }),
    );

  /**
   * Marks the workspace's bot token dead (`markSlackBotDead`, by its IV):
   * the bot turns `revoked`, its token is queued (revoked soon, or kept
   * for the old key when unreadable), a fixed sentence is logged and the
   * room told. The workspace stays connected. Never fails.
   */
  const botTokenDead = (workspaceId: string, tokenIv: Uint8Array, reason: "slack" | "unreadable") =>
    run(markSlackBotDead({ workspaceId, tokenIv })).pipe(
      Effect.flatMap((changed) =>
        !changed.botRevoked
          ? Effect.void
          : Effect.logWarning(
              reason === "unreadable"
                ? "A stored Slack bot token no longer decrypts; the bot is marked revoked."
                : "Slack said a stored Slack bot token is dead; the bot is marked revoked.",
            ).pipe(
              Effect.andThen(tellBotChanged(workspaceId)),
              Effect.andThen(reason === "slack" ? revokeQueuedSoon(changed.queued) : Effect.void),
            ),
      ),
      Effect.catchTags({
        DatabaseError: (error) =>
          Effect.logWarning(`Marking a dead Slack bot token failed: ${error.reason} failed`),
        TimeoutError: () => Effect.logWarning("Marking a dead Slack bot token failed: timed out"),
      }),
    );

  /**
   * Runs `call` with one stored token, read from its row (`owner`: an
   * account's, or the workspace's bot's): a token that no longer
   * decrypts, or that Slack answers is dead, marks that account
   * (`accountTokenDead`) or bot (`botTokenDead`) and fails with
   * `SlackTokenRevoked`. Only for a server with the Slack app set up.
   */
  const withStoredToken = <A, E = SlackCallFailure>(
    owner: TokenOwner,
    stored: EncryptedSlackToken,
    call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | SlackTokenRevoked> =>
    Effect.gen(function* () {
      const dead = (reason: "slack" | "unreadable") =>
        owner.kind === "bot"
          ? botTokenDead(owner.workspaceId, stored.iv, reason)
          : accountTokenDead(owner, stored.iv, reason);
      const token = yield* decrypt(stored, owner).pipe(Effect.option);
      if (Option.isNone(token)) {
        yield* dead("unreadable");
        return yield* new SlackTokenRevoked();
      }
      return yield* call(Redacted.make(token.value)).pipe(
        Effect.tapError((failure) =>
          failure instanceof SlackTokenRevoked ? dead("slack") : Effect.void,
        ),
      );
    });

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
      return Option.some(yield* withStoredToken(member, stored.token, call));
    });

  const withBotToken = <A, E = SlackCallFailure>(
    workspaceId: string,
    call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
  ): Effect.Effect<Option.Option<A>, E | SlackTokenRevoked | WorkspacesUnavailable> =>
    Effect.gen(function* () {
      // With `SLACK_BOT=off` no call is made as the bot, whatever is stored.
      if (setUp === undefined || !setUp.botOn) {
        return Option.none();
      }
      const stored = yield* run(findSlackBotToken(workspaceId)).pipe(
        Effect.catchTags(databaseFailures),
      );
      if (stored === undefined) {
        return Option.none();
      }
      return Option.some(
        yield* withStoredToken(
          { kind: "bot", workspaceId, slackTeamId: stored.slackTeamId },
          stored.token,
          call,
        ),
      );
    });

  /** A connected account's token for a read that acts for nobody (`listSlackReadTokens`). */
  const withReadToken = <A, E = SlackCallFailure>(
    workspaceId: string,
    entry: SlackReadToken,
    call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | SlackTokenRevoked> =>
    setUp === undefined
      ? Effect.fail(new SlackTokenRevoked())
      : withStoredToken({ workspaceId, userId: entry.userId }, entry.token, call);

  /**
   * Runs `call` with a job's author's own stored token
   * (`findSlackJobToken`): `None` without a connected account as the
   * job's Slack user, or without the Slack app set up.
   */
  const withJobToken = <A>(
    job: SlackJob,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) =>
    Effect.gen(function* () {
      if (setUp === undefined) {
        return Option.none<A>();
      }
      // With `SLACK_BOT=off` no call is made as the bot, whatever is stored.
      if (job.poster === "bot" && !setUp.botOn) {
        return Option.none<A>();
      }
      const stored = yield* run(findSlackJobToken(job));
      if (stored === undefined) {
        return Option.none<A>();
      }
      return Option.some(
        yield* withStoredToken(
          stored.kind === "bot"
            ? { kind: "bot", workspaceId: job.workspaceId, slackTeamId: stored.slackTeamId }
            : { workspaceId: job.workspaceId, userId: job.userId },
          stored.token,
          call,
        ),
      );
    });

  /**
   * Who a bot post of `job` is shown as: its author's Zeke name made safe,
   * and their picture's icon address (`ensureSlackIcon`, each write a
   * statement of its own, outside any transaction). A picture that cannot
   * be read now (a database failure, a member no longer active) leaves
   * the address out: never a failed post.
   */
  const botPostIdentity = (job: SlackJob) =>
    Effect.gen(function* () {
      const name = yield* run(findSlackJobAuthorName(job));
      // No icon token is made for a post that cannot go: with
      // `SLACK_BOT=off`, or no ready bot of the job's Slack user.
      const canGo = setUp?.botOn === true && (yield* run(findSlackJobToken(job)))?.kind === "bot";
      const token = !canGo
        ? null
        : yield* run(
            findWorkspaceMember({ workspaceId: job.workspaceId, userId: job.userId }).pipe(
              Effect.flatMap(ensureSlackIcon),
            ),
          ).pipe(
            Effect.catch(() =>
              Effect.logInfo("A bot post's picture could not be read; it goes without.").pipe(
                Effect.as(null),
              ),
            ),
          );
      const identity: SlackPostIdentity = {
        username: slackBotUsername(name ?? ""),
        iconUrl: token === null ? null : `${publicOrigin}${slackIconPath(token)}`,
      };
      return identity;
    });

  return {
    encrypt,
    decrypt,
    revokeQueued,
    revokeQueuedSoon,
    queueGrant,
    accountTokenDead,
    botTokenDead,
    withStoredToken,
    withAccountToken,
    withBotToken,
    withReadToken,
    withJobToken,
    botPostIdentity,
  };
};

export type SlackTokenVault = ReturnType<typeof makeSlackTokenVault>;
