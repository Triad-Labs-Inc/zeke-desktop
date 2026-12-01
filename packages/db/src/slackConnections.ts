import { canManageSlack } from "@zeke/shared/workspacePermissions";
import {
  type AnyColumn,
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  slackAccounts,
  slackAttemptLifetimeMinutes,
  slackOAuthAttempts,
  slackWorkspaces,
  users,
} from "./schema.ts";
import {
  lockActor,
  type NotAWorkspaceMember,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * A Zeke workspace's connection to a Slack workspace, and its members'
 * own Slack accounts (`slack_workspaces`, `slack_accounts`), and the
 * attempts that make them (`slack_oauth_attempts`).
 *
 * Connecting takes three steps, each its own operation:
 *
 * 1. {@link startSlackConnectAttempt}: an owner or admin
 *    (`canManageSlack`) starts; the server keeps only the SHA-256 of the
 *    `state` it sends to Slack.
 * 2. {@link spendSlackConnectState}, then {@link holdSlackConnectResult}:
 *    Slack sends the browser back with that state. The state is spent at
 *    once, whatever happens next, and what Slack gave (the token encrypted
 *    by the server) is held on the attempt with the hash of a new finish
 *    code. Nothing is connected yet: the browser proves nothing about who
 *    is asking.
 * 3. {@link findSlackConnectFinish}, then {@link finishSlackConnect}: the
 *    starter's own app sends the finish code with its session. Only the
 *    attempt's own person, still an owner or admin of its workspace, may
 *    finish; then the workspace and the person's own account are
 *    connected, and the attempt keeps no token.
 *
 * Each one-time value works for `slackAttemptLifetimeMinutes` from its
 * own start, and only once.
 *
 * Exceptions to design decision 1 (an operation on a workspace's data
 * takes a `WorkspaceMember`), each acting only on our own rows:
 *
 * - {@link spendSlackConnectState} and {@link holdSlackConnectResult} start
 *   from the state, which is the capability (as an invite code is), and
 *   touch only that attempt.
 * - {@link findSlackConnectFinish} is keyed by the finish code's hash and
 *   the session's user id, and answers only the attempt's workspace id, so
 *   the server can check membership with `findWorkspaceMember` before
 *   {@link finishSlackConnect}, which takes the `WorkspaceMember`.
 * - {@link markSlackTokensRevoked} and {@link markSlackAppUninstalled} act
 *   for Slack's signed events: the Slack ids in an event are only lookup
 *   keys, they touch only rows of the workspace whose connected row has
 *   that Slack team, and they answer ids only.
 * - {@link sweepSlackConnectAttempts} acts for nobody, on expired attempts.
 *
 * Lock order, extending the one beside `lockMemberRows`: a member row
 * first (`lockActor`), then the workspace's Slack lock
 * ({@link lockSlackOf}, an advisory lock), then at most one
 * `slack_oauth_attempts` row, then the workspace's `slack_workspaces` row,
 * then `slack_accounts` rows. The Slack lock is there because the first
 * connection has no `slack_workspaces` row to lock: two admins finishing
 * at once for two Slack workspaces would each find none, and the second
 * would take the workspace over. The events skip the member row and the
 * Slack lock, and keep the rest of that order. A member's leaving or
 * removal ({@link takeSlackTokensOf}) holds that person's member row, so
 * no other write here can wait on the rows it deletes; only the sweep
 * can, which locks attempts alone, and both lock attempts in `id` order.
 *
 * A token that leaves our rows is answered to the server, which revokes
 * it at Slack (`auth.revoke`, best effort, in the background): a
 * disconnect's, a refused finish's ({@link endSlackConnectAttempt}), an
 * expired attempt's (the sweep), and a member's who leaves or is removed
 * ({@link takeSlackTokensOf}, in `members.ts`). Slack adds the new scopes
 * to the grant the person already gave
 * (https://docs.slack.dev/authentication/installing-with-oauth#appending_scopes),
 * so a token may be the same grant as one still in use, and revoking it
 * could end that one. So connecting the same Slack workspace again
 * replaces the person's token in place and revokes nothing, and every
 * other path answers a token only while no other connected account, in
 * any workspace, is the same Slack user of the same Slack team
 * ({@link noOtherConnectedAccount}); the token's columns are emptied
 * either way.
 */

/** A token as the server encrypted it (`slackTokens.ts` in `apps/server`). */
export interface EncryptedSlackToken {
  readonly ciphertext: Uint8Array;
  readonly iv: Uint8Array;
  readonly keyVersion: number;
}

/**
 * The space of the workspaces' Slack locks, apart from any other advisory
 * lock: the first key of `pg_advisory_xact_lock(int, int)` (the upload
 * limits use 7301).
 */
const slackLockSpace = 7302;

/**
 * Takes the workspace's Slack lock for the rest of the transaction `tx`: a
 * Postgres advisory lock keyed by the workspace id (its `hashtext`; two
 * workspaces whose ids share a hash only take turns). It locks no row, so
 * it holds back only the workspace's other Slack writes. Taken after the
 * actor's member row and before any Slack row (the lock order above).
 */
const lockSlackOf = (tx: Transaction, workspaceId: string) =>
  tx
    .execute(sql`select pg_advisory_xact_lock(${slackLockSpace}, hashtext(${workspaceId}))`)
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * True while no connected Slack account, in any workspace, is the Slack
 * user of the same team as the `source` row of the statement (an attempt,
 * or an account other than that row): only then may a token of that Slack
 * user leave without ending a token still in use (see the header). One
 * `not exists` through `slack_accounts_connected_team_user_idx`. A
 * subquery of a `delete ... returning` still sees the rows the statement
 * deletes, hence an account leaves out its own workspace's row.
 */
const noOtherConnectedAccount = (source: typeof slackAccounts | typeof slackOAuthAttempts) => {
  // Named with its table: Drizzle leaves the table out in a statement of
  // one table, where the subquery would read it as its own column.
  const outer = (column: AnyColumn) => sql`${source}.${sql.identifier(column.name)}`;
  const notItself =
    source === slackAccounts
      ? sql` and held.workspace_id <> ${outer(slackAccounts.workspaceId)}`
      : sql``;
  return sql<boolean>`not exists (select 1 from ${slackAccounts} as held where held.status = 'connected' and held.slack_team_id = ${outer(source.slackTeamId)} and held.slack_user_id = ${outer(source.slackUserId)}${notItself})`;
};

/** The columns of a stored token, as one value, or `undefined` when a row holds none. */
const tokenOf = (row: {
  readonly ciphertext: Uint8Array | null;
  readonly iv: Uint8Array | null;
  readonly keyVersion: number | null;
}): EncryptedSlackToken | undefined =>
  row.ciphertext === null || row.iv === null || row.keyVersion === null
    ? undefined
    : { ciphertext: row.ciphertext, iv: row.iv, keyVersion: row.keyVersion };

/** A workspace's Slack connection as one member sees it. */
export interface SlackConnectionDetails {
  readonly workspace: {
    readonly teamName: string;
    readonly status: "connected" | "disconnected";
    readonly connectedByName: string | null;
    readonly connectedAt: Date;
    readonly disconnectedBy: "admin" | "slack" | null;
  } | null;
  readonly account: {
    readonly status: "connected" | "revoked";
    readonly connectedAt: Date;
  } | null;
}

/** The finish code is unknown, used, expired, or another person's. One error for all. */
export class SlackFinishNotFound extends Schema.TaggedError<
  SlackFinishNotFound,
  { readonly brand: unique symbol }
>()("SlackFinishNotFound", {}) {}

/** That Slack workspace is connected to another Zeke workspace. */
export class SlackTeamInUse extends Schema.TaggedError<
  SlackTeamInUse,
  { readonly brand: unique symbol }
>()("SlackTeamInUse", {}) {}

/** This Zeke workspace is connected to another Slack workspace. */
export class SlackWorkspaceOnOtherTeam extends Schema.TaggedError<
  SlackWorkspaceOnOtherTeam,
  { readonly brand: unique symbol }
>()("SlackWorkspaceOnOtherTeam", {}) {}

/** That Slack account is connected for another member of this workspace. */
export class SlackAccountInUse extends Schema.TaggedError<
  SlackAccountInUse,
  { readonly brand: unique symbol }
>()("SlackAccountInUse", {}) {}

/** The workspace's Slack connection and the member's own account, as they see them. */
export const findSlackConnection = (
  member: WorkspaceMember,
): Effect.Effect<SlackConnectionDetails, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [workspace] = yield* drizzle
      .select({
        teamName: slackWorkspaces.slackTeamName,
        status: slackWorkspaces.status,
        connectedByName: users.name,
        connectedAt: slackWorkspaces.connectedAt,
        disconnectedBy: slackWorkspaces.disconnectReason,
      })
      .from(slackWorkspaces)
      .leftJoin(users, eq(users.id, slackWorkspaces.connectedBy))
      .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    const [account] = yield* drizzle
      .select({ status: slackAccounts.status, connectedAt: slackAccounts.connectedAt })
      .from(slackAccounts)
      .where(
        and(
          eq(slackAccounts.workspaceId, member.workspaceId),
          eq(slackAccounts.userId, member.userId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return { workspace: workspace ?? null, account: account ?? null };
  }).pipe(Effect.withSpan("findSlackConnection"));

/**
 * Starts connecting the member's workspace to Slack: records an attempt
 * with the hash of the `state` the server sends to Slack. Only an owner or
 * admin (`canManageSlack`), by the role locked now.
 */
export const startSlackConnectAttempt = (
  member: WorkspaceMember,
  input: {
    readonly purpose: "workspace";
    readonly desktopBuild: "installed" | "development";
    readonly stateHash: string;
  },
): Effect.Effect<void, NotAWorkspaceMember | WorkspaceRoleNotAllowed | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        return yield* tx
          .insert(slackOAuthAttempts)
          .values({
            workspaceId: member.workspaceId,
            userId: member.userId,
            purpose: input.purpose,
            desktopBuild: input.desktopBuild,
            stateHash: input.stateHash,
          })
          .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
      }),
    );
  }).pipe(Effect.withSpan("startSlackConnectAttempt"));

/** An attempt whose state Slack just sent back. */
export interface SpentSlackAttempt {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly purpose: "workspace" | "own";
  readonly desktopBuild: "installed" | "development";
}

/**
 * Spends the state whose hash is `stateHash`, in one statement: only an
 * attempt not spent and not expired, and only once, whatever happens
 * after. `undefined` for any other state.
 */
export const spendSlackConnectState = (
  stateHash: string,
): Effect.Effect<SpentSlackAttempt | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(slackOAuthAttempts)
      .set({ stateUsedAt: sql`now()` })
      .where(
        and(
          eq(slackOAuthAttempts.stateHash, stateHash),
          isNull(slackOAuthAttempts.stateUsedAt),
          gt(slackOAuthAttempts.expiresAt, sql`now()`),
        ),
      )
      .returning({
        attemptId: slackOAuthAttempts.id,
        workspaceId: slackOAuthAttempts.workspaceId,
        userId: slackOAuthAttempts.userId,
        purpose: slackOAuthAttempts.purpose,
        desktopBuild: slackOAuthAttempts.desktopBuild,
      })
      .pipe(Effect.mapError(toDatabaseError));
    return row;
  }).pipe(Effect.withSpan("spendSlackConnectState"));

/**
 * Holds what Slack gave on the attempt just spent, with the hash of the
 * finish code the page shows, which works for
 * `slackAttemptLifetimeMinutes`. Answers `false` when the attempt is gone
 * (its person left meanwhile) or already holds a result.
 */
export const holdSlackConnectResult = (
  attemptId: string,
  result: {
    readonly slackTeamId: string;
    readonly slackTeamName: string;
    readonly slackUserId: string;
    readonly scopes: string;
    readonly token: EncryptedSlackToken;
    readonly finishCodeHash: string;
  },
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(slackOAuthAttempts)
      .set({
        slackTeamId: result.slackTeamId,
        slackTeamName: result.slackTeamName,
        slackUserId: result.slackUserId,
        scopes: result.scopes,
        tokenCiphertext: result.token.ciphertext,
        tokenIv: result.token.iv,
        tokenKeyVersion: result.token.keyVersion,
        finishCodeHash: result.finishCodeHash,
        finishExpiresAt: sql`now() + interval '${sql.raw(String(slackAttemptLifetimeMinutes))} minutes'`,
      })
      .where(
        and(
          eq(slackOAuthAttempts.id, attemptId),
          isNotNull(slackOAuthAttempts.stateUsedAt),
          isNull(slackOAuthAttempts.finishCodeHash),
        ),
      )
      .returning({ id: slackOAuthAttempts.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  }).pipe(Effect.withSpan("holdSlackConnectResult"));

/** The condition of an attempt whose finish code still works. */
const finishable = (finishCodeHash: string) =>
  and(
    eq(slackOAuthAttempts.finishCodeHash, finishCodeHash),
    isNull(slackOAuthAttempts.finishedAt),
    gt(slackOAuthAttempts.finishExpiresAt, sql`now()`),
  );

/**
 * The workspace of the attempt whose finish code hashes to
 * `finishCodeHash`, if it still works and `userId` started it: the
 * session's own user id, never one from a request. `undefined` otherwise.
 */
export const findSlackConnectFinish = (
  finishCodeHash: string,
  userId: string,
): Effect.Effect<{ readonly workspaceId: string } | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ workspaceId: slackOAuthAttempts.workspaceId })
      .from(slackOAuthAttempts)
      .where(and(finishable(finishCodeHash), eq(slackOAuthAttempts.userId, userId)))
      .pipe(Effect.mapError(toDatabaseError));
    return row;
  }).pipe(Effect.withSpan("findSlackConnectFinish"));

/**
 * Finishes the member's attempt whose finish code hashes to
 * `finishCodeHash`, in one transaction: connects the workspace to the
 * attempt's Slack workspace (`slack_workspaces`, as connected by the
 * member, now) and the member's own account with its token
 * (`slack_accounts`), spends the code and drops the attempt's token.
 *
 * Fails with {@link SlackFinishNotFound} when the code is not the member's
 * or no longer works, `WorkspaceRoleNotAllowed` when they are no longer an
 * owner or admin, {@link SlackWorkspaceOnOtherTeam} when the workspace is
 * connected to another Slack workspace, {@link SlackTeamInUse} when that
 * Slack workspace is connected to another Zeke workspace, and
 * {@link SlackAccountInUse} when that Slack account is connected for
 * another member here. After any of the last four the attempt still holds
 * its token: the server ends it with {@link endSlackConnectAttempt}.
 * Connecting the same Slack workspace again replaces the member's token
 * (see the header on why nothing is revoked). Accounts of another Slack
 * workspace left from an earlier connection (revoked ones, which hold no
 * token) are deleted.
 */
export const finishSlackConnect = (
  member: WorkspaceMember,
  finishCodeHash: string,
): Effect.Effect<
  void,
  | SlackFinishNotFound
  | SlackTeamInUse
  | SlackWorkspaceOnOtherTeam
  | SlackAccountInUse
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        yield* lockSlackOf(tx, member.workspaceId);
        const [attempt] = yield* tx
          .select({
            id: slackOAuthAttempts.id,
            purpose: slackOAuthAttempts.purpose,
            slackTeamId: slackOAuthAttempts.slackTeamId,
            slackTeamName: slackOAuthAttempts.slackTeamName,
            slackUserId: slackOAuthAttempts.slackUserId,
            scopes: slackOAuthAttempts.scopes,
            tokenCiphertext: slackOAuthAttempts.tokenCiphertext,
            tokenIv: slackOAuthAttempts.tokenIv,
            tokenKeyVersion: slackOAuthAttempts.tokenKeyVersion,
          })
          .from(slackOAuthAttempts)
          .where(
            and(
              finishable(finishCodeHash),
              eq(slackOAuthAttempts.workspaceId, member.workspaceId),
              eq(slackOAuthAttempts.userId, member.userId),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (
          attempt === undefined ||
          attempt.slackTeamId === null ||
          attempt.slackTeamName === null ||
          attempt.slackUserId === null ||
          attempt.scopes === null ||
          attempt.tokenCiphertext === null ||
          attempt.tokenIv === null ||
          attempt.tokenKeyVersion === null
        ) {
          return yield* new SlackFinishNotFound();
        }
        // Only a workspace connection exists so far (`purpose` `workspace`).
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const teamId = attempt.slackTeamId;

        const [current] = yield* tx
          .select({ slackTeamId: slackWorkspaces.slackTeamId, status: slackWorkspaces.status })
          .from(slackWorkspaces)
          .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (
          current !== undefined &&
          current.status === "connected" &&
          current.slackTeamId !== teamId
        ) {
          return yield* new SlackWorkspaceOnOtherTeam();
        }
        const [elsewhere] = yield* tx
          .select({ workspaceId: slackWorkspaces.workspaceId })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.slackTeamId, teamId),
              eq(slackWorkspaces.status, "connected"),
              ne(slackWorkspaces.workspaceId, member.workspaceId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (elsewhere !== undefined) {
          return yield* new SlackTeamInUse();
        }

        const connected = {
          slackTeamId: teamId,
          slackTeamName: attempt.slackTeamName,
          status: "connected" as const,
          connectedBy: member.userId,
          connectedAt: sql`now()`,
          disconnectedAt: null,
          disconnectReason: null,
        };
        yield* tx
          .insert(slackWorkspaces)
          .values({ workspaceId: member.workspaceId, ...connected })
          .onConflictDoUpdate({ target: slackWorkspaces.workspaceId, set: connected })
          .pipe(
            // Another workspace connected the same team at this moment.
            Effect.mapError(toDatabaseError),
            Effect.catchIf(
              (error) => isUniqueViolation(error, "slack_workspaces_connected_team_idx"),
              () => Effect.fail(new SlackTeamInUse()),
            ),
          );
        // What an earlier connection to another Slack workspace left.
        yield* tx
          .delete(slackAccounts)
          .where(
            and(
              eq(slackAccounts.workspaceId, member.workspaceId),
              ne(slackAccounts.slackTeamId, teamId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const account = {
          slackTeamId: teamId,
          slackUserId: attempt.slackUserId,
          tokenCiphertext: attempt.tokenCiphertext,
          tokenIv: attempt.tokenIv,
          tokenKeyVersion: attempt.tokenKeyVersion,
          scopes: attempt.scopes,
          status: "connected" as const,
          connectedAt: sql`now()`,
          revokedAt: null,
        };
        yield* tx
          .insert(slackAccounts)
          .values({ workspaceId: member.workspaceId, userId: member.userId, ...account })
          .onConflictDoUpdate({
            target: [slackAccounts.workspaceId, slackAccounts.userId],
            set: account,
          })
          .pipe(
            Effect.mapError(toDatabaseError),
            Effect.catchIf(
              (error) => isUniqueViolation(error, "slack_accounts_connected_slack_user_idx"),
              () => Effect.fail(new SlackAccountInUse()),
            ),
          );
        return yield* tx
          .update(slackOAuthAttempts)
          .set({ finishedAt: sql`now()`, ...noToken })
          .where(eq(slackOAuthAttempts.id, attempt.id))
          .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
      }),
    );
  }).pipe(Effect.withSpan("finishSlackConnect"));

/**
 * Ends the member's attempt whose finish code hashes to `finishCodeHash`
 * after its finish was refused: the code stops working and the attempt
 * drops its token, which it answers for the server to revoke at Slack.
 * `undefined` when no such attempt holds one, or when a connected account
 * is the same Slack user of the same team ({@link noOtherConnectedAccount}:
 * a refusal for a team or an account in use is often that very person's
 * grant). It locks only the attempt's row, after nothing, so it keeps the
 * lock order.
 */
export const endSlackConnectAttempt = (
  member: WorkspaceMember,
  finishCodeHash: string,
): Effect.Effect<EncryptedSlackToken | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [attempt] = yield* tx
          .select({
            id: slackOAuthAttempts.id,
            ciphertext: slackOAuthAttempts.tokenCiphertext,
            iv: slackOAuthAttempts.tokenIv,
            keyVersion: slackOAuthAttempts.tokenKeyVersion,
            revocable: noOtherConnectedAccount(slackOAuthAttempts),
          })
          .from(slackOAuthAttempts)
          .where(
            and(
              eq(slackOAuthAttempts.finishCodeHash, finishCodeHash),
              isNull(slackOAuthAttempts.finishedAt),
              eq(slackOAuthAttempts.workspaceId, member.workspaceId),
              eq(slackOAuthAttempts.userId, member.userId),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (attempt === undefined) {
          return undefined;
        }
        yield* tx
          .update(slackOAuthAttempts)
          .set({ finishedAt: sql`now()`, ...noToken })
          .where(eq(slackOAuthAttempts.id, attempt.id))
          .pipe(Effect.mapError(toDatabaseError));
        return attempt.revocable ? tokenOf(attempt) : undefined;
      }),
    );
  }).pipe(Effect.withSpan("endSlackConnectAttempt"));

/** A row's token columns, emptied. */
const noToken = { tokenCiphertext: null, tokenIv: null, tokenKeyVersion: null };

/** A token taken out of our rows, for the server to revoke at Slack. */
export interface RemovedSlackToken {
  readonly userId: string;
  readonly token: EncryptedSlackToken;
}

/**
 * For a write that deletes `userId`'s member row (leaving, being removed),
 * inside its transaction and after it locked that row: deletes the
 * person's Slack account and all their attempts, which the row's foreign
 * keys would delete with it, and answers their tokens for the server to
 * revoke, each only while no other connected account is the same Slack
 * user of the same team ({@link noOtherConnectedAccount}). Two statements,
 * by the account's primary key and the attempts' member index; a person
 * with no Slack account and no attempt costs those two and nothing more.
 * The attempts are locked in `id` order first, as the sweep locks them,
 * so the two never wait on each other in a circle; deleting them all here
 * leaves none for the foreign key's cascade, which locks in no set order.
 */
export const takeSlackTokensOf = (tx: Transaction, workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const account = yield* tx
      .delete(slackAccounts)
      .where(and(eq(slackAccounts.workspaceId, workspaceId), eq(slackAccounts.userId, userId)))
      .returning({
        ciphertext: slackAccounts.tokenCiphertext,
        iv: slackAccounts.tokenIv,
        keyVersion: slackAccounts.tokenKeyVersion,
        revocable: noOtherConnectedAccount(slackAccounts),
      })
      .pipe(Effect.mapError(toDatabaseError));
    const lockedInOrder = tx
      .select({ id: slackOAuthAttempts.id })
      .from(slackOAuthAttempts)
      .where(
        and(eq(slackOAuthAttempts.workspaceId, workspaceId), eq(slackOAuthAttempts.userId, userId)),
      )
      .orderBy(asc(slackOAuthAttempts.id))
      .for("update");
    const attempts = yield* tx
      .delete(slackOAuthAttempts)
      .where(inArray(slackOAuthAttempts.id, lockedInOrder))
      .returning({
        ciphertext: slackOAuthAttempts.tokenCiphertext,
        iv: slackOAuthAttempts.tokenIv,
        keyVersion: slackOAuthAttempts.tokenKeyVersion,
        revocable: noOtherConnectedAccount(slackOAuthAttempts),
      })
      .pipe(Effect.mapError(toDatabaseError));
    return [...account, ...attempts].flatMap(
      ({ revocable, ...columns }): ReadonlyArray<RemovedSlackToken> => {
        const token = revocable ? tokenOf(columns) : undefined;
        return token === undefined ? [] : [{ userId, token }];
      },
    );
  });

/**
 * Disconnects the member's workspace from Slack: an owner or admin only,
 * by the role locked now. The workspace's row turns `disconnected`, and
 * every Slack account of the workspace is deleted with its token, which it
 * answers for the server to revoke at Slack. Nothing in Zeke is removed.
 * A workspace not connected changes nothing and answers no token.
 */
export const disconnectSlackWorkspace = (
  member: WorkspaceMember,
): Effect.Effect<
  ReadonlyArray<RemovedSlackToken>,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const ended = yield* tx
          .update(slackWorkspaces)
          .set({ status: "disconnected", disconnectedAt: sql`now()`, disconnectReason: "admin" })
          .where(
            and(
              eq(slackWorkspaces.workspaceId, member.workspaceId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .returning({ workspaceId: slackWorkspaces.workspaceId })
          .pipe(Effect.mapError(toDatabaseError));
        if (ended.length === 0) {
          return [];
        }
        const removed = yield* tx
          .delete(slackAccounts)
          .where(eq(slackAccounts.workspaceId, member.workspaceId))
          .returning({
            userId: slackAccounts.userId,
            ciphertext: slackAccounts.tokenCiphertext,
            iv: slackAccounts.tokenIv,
            keyVersion: slackAccounts.tokenKeyVersion,
          })
          .pipe(Effect.mapError(toDatabaseError));
        return removed.flatMap(({ userId, ...columns }) => {
          const token = tokenOf(columns);
          return token === undefined ? [] : [{ userId, token }];
        });
      }),
    );
  }).pipe(Effect.withSpan("disconnectSlackWorkspace"));

/** The most Slack user ids one `tokens_revoked` event is read for. */
const revokedIdsPerEvent = 1000;

/**
 * Slack revoked the tokens of `slackUserIds` in Slack workspace `teamId`
 * (`tokens_revoked`): each such account of the Zeke workspace connected to
 * that Slack workspace turns `revoked` and keeps no token. Answers the
 * Zeke workspace changed, or none. One statement, through the connected
 * team's unique index and the accounts' one.
 */
export const markSlackTokensRevoked = (input: {
  readonly teamId: string;
  readonly slackUserIds: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const ids = input.slackUserIds
      .slice(0, revokedIdsPerEvent)
      .filter((id) => !id.includes("\u0000"));
    if (ids.length === 0 || input.teamId.includes("\u0000")) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    const connectedWorkspace = drizzle
      .select({ workspaceId: slackWorkspaces.workspaceId })
      .from(slackWorkspaces)
      .where(
        and(eq(slackWorkspaces.slackTeamId, input.teamId), eq(slackWorkspaces.status, "connected")),
      );
    const rows = yield* drizzle
      .update(slackAccounts)
      .set(revoked)
      .where(
        and(
          inArray(slackAccounts.workspaceId, connectedWorkspace),
          inArray(slackAccounts.slackUserId, ids),
          eq(slackAccounts.status, "connected"),
        ),
      )
      .returning({ workspaceId: slackAccounts.workspaceId })
      .pipe(Effect.mapError(toDatabaseError));
    return [...new Set(rows.map((row) => row.workspaceId))];
  }).pipe(Effect.withSpan("markSlackTokensRevoked"));

/** What a revoked account keeps: no token. */
const revoked = { status: "revoked" as const, revokedAt: sql`now()`, ...noToken };

/**
 * Slack uninstalled the app from Slack workspace `teamId`
 * (`app_uninstalled`): the Zeke workspace connected to it turns
 * `disconnected` (by Slack), and its accounts turn `revoked`. Answers that
 * workspace's id, or `undefined` when none was connected to it.
 */
export const markSlackAppUninstalled = (input: {
  readonly teamId: string;
}): Effect.Effect<string | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (input.teamId.includes("\u0000")) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [ended] = yield* tx
          .update(slackWorkspaces)
          .set({ status: "disconnected", disconnectedAt: sql`now()`, disconnectReason: "slack" })
          .where(
            and(
              eq(slackWorkspaces.slackTeamId, input.teamId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .returning({ workspaceId: slackWorkspaces.workspaceId })
          .pipe(Effect.mapError(toDatabaseError));
        if (ended === undefined) {
          return undefined;
        }
        yield* tx
          .update(slackAccounts)
          .set(revoked)
          .where(
            and(
              eq(slackAccounts.workspaceId, ended.workspaceId),
              eq(slackAccounts.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        return ended.workspaceId;
      }),
    );
  }).pipe(Effect.withSpan("markSlackAppUninstalled"));

/** The most attempts holding no token one sweep deletes; the next hour takes the rest. */
const attemptsPerSweep = 1000;

/**
 * The most attempts still holding a token one sweep deletes: each is one
 * `auth.revoke` call for the server, so a run stays well inside a
 * Worker's limit of calls out. Few attempts ever hold one: only those
 * whose person approved at Slack and never finished.
 */
const pendingTokensPerSweep = 50;

/** Whether an attempt's one-time values have both expired, and whether it holds a token. */
const isExpiredAttempt = (holdingToken: boolean) =>
  and(
    lt(slackOAuthAttempts.expiresAt, sql`now()`),
    or(
      isNull(slackOAuthAttempts.finishExpiresAt),
      lt(slackOAuthAttempts.finishExpiresAt, sql`now()`),
    ),
    holdingToken
      ? isNotNull(slackOAuthAttempts.tokenCiphertext)
      : isNull(slackOAuthAttempts.tokenCiphertext),
  );

/** An expired attempt's token, for the server to revoke at Slack. */
export interface ExpiredSlackToken {
  readonly workspaceId: string;
  readonly userId: string;
  readonly token: EncryptedSlackToken;
}

/**
 * Deletes attempts whose one-time values have both expired, oldest first:
 * at most {@link attemptsPerSweep} holding no token, and at most
 * {@link pendingTokensPerSweep} still holding one (approved at Slack and
 * never finished), whose tokens it answers for the server to revoke,
 * each only while no connected account is the same Slack user of the
 * same team ({@link noOtherConnectedAccount}). Answers how many it
 * deleted, and those tokens. Each delete locks its rows in `id` order
 * first, as {@link takeSlackTokensOf} does, so a sweep and a member's
 * removal never wait on each other in a circle.
 */
export const sweepSlackConnectAttempts = (): Effect.Effect<
  { readonly deleted: number; readonly tokens: ReadonlyArray<ExpiredSlackToken> },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    // The oldest `limit` expired attempts, locked in `id` order. The
    // condition is repeated on the locking select, since a row changed
    // meanwhile is checked again against it only.
    const expired = (holdingToken: boolean, limit: number) =>
      drizzle
        .select({ id: slackOAuthAttempts.id })
        .from(slackOAuthAttempts)
        .where(
          and(
            isExpiredAttempt(holdingToken),
            inArray(
              slackOAuthAttempts.id,
              drizzle
                .select({ id: slackOAuthAttempts.id })
                .from(slackOAuthAttempts)
                .where(isExpiredAttempt(holdingToken))
                .orderBy(asc(slackOAuthAttempts.expiresAt))
                .limit(limit),
            ),
          ),
        )
        .orderBy(asc(slackOAuthAttempts.id))
        .for("update");
    const plain = yield* drizzle
      .delete(slackOAuthAttempts)
      .where(inArray(slackOAuthAttempts.id, expired(false, attemptsPerSweep)))
      .returning({ id: slackOAuthAttempts.id })
      .pipe(Effect.mapError(toDatabaseError));
    const holding = yield* drizzle
      .delete(slackOAuthAttempts)
      .where(inArray(slackOAuthAttempts.id, expired(true, pendingTokensPerSweep)))
      .returning({
        workspaceId: slackOAuthAttempts.workspaceId,
        userId: slackOAuthAttempts.userId,
        ciphertext: slackOAuthAttempts.tokenCiphertext,
        iv: slackOAuthAttempts.tokenIv,
        keyVersion: slackOAuthAttempts.tokenKeyVersion,
        revocable: noOtherConnectedAccount(slackOAuthAttempts),
      })
      .pipe(Effect.mapError(toDatabaseError));
    const tokens = holding.flatMap(({ workspaceId, userId, revocable, ...columns }) => {
      const token = revocable ? tokenOf(columns) : undefined;
      return token === undefined ? [] : [{ workspaceId, userId, token }];
    });
    return { deleted: plain.length + holding.length, tokens };
  }).pipe(Effect.withSpan("sweepSlackConnectAttempts"));
