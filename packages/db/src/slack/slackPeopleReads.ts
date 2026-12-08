import { canMatchSlackPeople } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  slackAccounts,
  slackPeople,
  slackPeopleReads,
  slackWorkspaces,
  workspaceMembers,
} from "../schema.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  distinctRows,
  SlackPeopleNotConnected,
  type SlackPersonInput,
  upsertPeople,
} from "./slackPeople.ts";
import { rematch } from "./slackPeopleMatches.ts";
import {
  activeMember,
  lockActor,
  type NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "../workspaces.ts";

/**
 * Reading a connected Slack workspace's people into `slack_people` (the
 * server pages `users.list`), and the read's state (`slack_people_reads`).
 * What a person's row holds and how people are matched to members is
 * `slackPeople.ts`.
 *
 * A read is `due` once the workspace connects ({@link markSlackPeopleReadDue}),
 * on Refresh ({@link requestSlackPeopleRefresh}), and once a day for every
 * connected workspace ({@link listDueSlackPeopleReads}). One run at a time
 * holds its lease ({@link claimSlackPeopleRead}) and saves each page with
 * the next cursor in one transaction ({@link saveSlackPeoplePage}), so a
 * run cut short goes on where it stopped; Slack's `Retry-After` pauses it
 * ({@link pauseSlackPeopleRead}). The tokens it calls Slack with are the
 * connected accounts of active members ({@link listSlackReadTokens}).
 *
 * Exceptions to design decision 1 (an operation on a workspace's data
 * takes a `WorkspaceMember`), each acting only on our own rows: every step
 * here but {@link requestSlackPeopleRefresh} acts for nobody on a
 * workspace id read from a connected `slack_workspaces` row, and saves
 * only while that row is still connected to the same Slack team. They
 * answer ids and encrypted tokens only.
 *
 * Locks: a page's save takes the workspace's Slack lock, then the
 * `slack_people_reads` row, then `slack_people` rows (the lock order in
 * the header of `slackConnections.ts`). The lease's one-statement steps
 * (claim, pause, release, the sweep's due reads) take a
 * `slack_people_reads` row alone.
 */

/** How long after a read finished the hourly sweep reads the people again. */
const rereadAfterHours = 24;

/**
 * A read of the workspace's people is due, from the first page: inside
 * the transaction that connects the workspace (`finishSlackConnect`).
 */
export const markSlackPeopleReadDue = (tx: Transaction, workspaceId: string) =>
  tx
    .insert(slackPeopleReads)
    .values({ workspaceId, due: true, cursor: null })
    .onConflictDoUpdate({
      target: slackPeopleReads.workspaceId,
      set: { due: true, cursor: null, startedAt: sql`now()` },
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Refresh from Slack: an owner or admin (`canMatchSlackPeople`) makes a
 * read of the people due. A read already under way goes on where it is;
 * otherwise the next one starts from the first page.
 */
export const requestSlackPeopleRefresh = (
  member: WorkspaceMember,
): Effect.Effect<
  void,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | SlackPeopleNotConnected | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canMatchSlackPeople(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const [connected] = yield* tx
          .select({ workspaceId: slackWorkspaces.workspaceId })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.workspaceId, member.workspaceId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (connected === undefined) {
          return yield* new SlackPeopleNotConnected();
        }
        return yield* tx
          .insert(slackPeopleReads)
          .values({ workspaceId: member.workspaceId, due: true, cursor: null })
          .onConflictDoUpdate({
            target: slackPeopleReads.workspaceId,
            set: {
              due: true,
              // Keeps the cursor of a read still under way.
              cursor: sql`case when ${slackPeopleReads.due} then ${slackPeopleReads.cursor} end`,
              startedAt: sql`case when ${slackPeopleReads.due} then ${slackPeopleReads.startedAt} else now() end`,
            },
          })
          .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
      }),
    );
  }).pipe(Effect.withSpan("requestSlackPeopleRefresh"));

/** A run's hold on a workspace's read, and where it starts. */
export interface SlackPeopleLease {
  readonly workspaceId: string;
  readonly leaseId: string;
  /** The connected Slack workspace, read with the lease. */
  readonly teamId: string;
  /** `null` for the first page. */
  readonly cursor: string | null;
}

/**
 * Takes the lease of the workspace's read for `seconds`, if a read is due,
 * no other run holds it, Slack's pause is over and the workspace is still
 * connected. One statement. `undefined` otherwise.
 */
export const claimSlackPeopleRead = (input: {
  readonly workspaceId: string;
  readonly seconds: number;
}): Effect.Effect<SlackPeopleLease | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(slackPeopleReads)
      .set({
        leaseId: sql`gen_random_uuid()`,
        leaseUntil: sql`now() + make_interval(secs => ${input.seconds})`,
      })
      .from(slackWorkspaces)
      .where(
        and(
          eq(slackPeopleReads.workspaceId, input.workspaceId),
          eq(slackPeopleReads.due, true),
          or(isNull(slackPeopleReads.leaseUntil), lt(slackPeopleReads.leaseUntil, sql`now()`)),
          or(isNull(slackPeopleReads.pausedUntil), lte(slackPeopleReads.pausedUntil, sql`now()`)),
          eq(slackWorkspaces.workspaceId, slackPeopleReads.workspaceId),
          eq(slackWorkspaces.status, "connected"),
        ),
      )
      .returning({
        leaseId: slackPeopleReads.leaseId,
        cursor: slackPeopleReads.cursor,
        teamId: slackWorkspaces.slackTeamId,
      })
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined || row.leaseId === null) {
      return undefined;
    }
    return {
      workspaceId: input.workspaceId,
      leaseId: row.leaseId,
      teamId: row.teamId,
      cursor: row.cursor,
    };
  }).pipe(Effect.withSpan("claimSlackPeopleRead"));

/** A connected account's token, for a read to call Slack with. */
export interface SlackReadToken {
  readonly userId: string;
  readonly slackUserId: string;
  /** The scopes Slack granted the account, comma-separated, as Slack said them. */
  readonly scopes: string;
  readonly token: {
    readonly ciphertext: Uint8Array;
    readonly iv: Uint8Array;
    readonly keyVersion: number;
  };
}

/**
 * The connected accounts of the workspace's active members (a guest whose
 * end date passed keeps their row, and their token stays unused), whoever
 * connected the workspace first, then the oldest: the tokens a read may
 * call Slack with, in that order. A read asks again before each page, so
 * a member who left or disconnected meanwhile is never called with.
 */
export const listSlackReadTokens = (
  workspaceId: string,
): Effect.Effect<ReadonlyArray<SlackReadToken>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        userId: slackAccounts.userId,
        slackUserId: slackAccounts.slackUserId,
        scopes: slackAccounts.scopes,
        ciphertext: slackAccounts.tokenCiphertext,
        iv: slackAccounts.tokenIv,
        keyVersion: slackAccounts.tokenKeyVersion,
        byConnector: sql<boolean>`(${slackAccounts.userId} = ${slackWorkspaces.connectedBy})`,
      })
      .from(slackAccounts)
      .innerJoin(slackWorkspaces, eq(slackWorkspaces.workspaceId, slackAccounts.workspaceId))
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, slackAccounts.workspaceId),
          eq(workspaceMembers.userId, slackAccounts.userId),
        ),
      )
      .where(
        and(
          eq(slackAccounts.workspaceId, workspaceId),
          activeMember,
          eq(slackAccounts.status, "connected"),
          eq(slackWorkspaces.status, "connected"),
          eq(slackAccounts.slackTeamId, slackWorkspaces.slackTeamId),
        ),
      )
      .orderBy(
        sql`(${slackAccounts.userId} = ${slackWorkspaces.connectedBy}) desc nulls last`,
        asc(slackAccounts.connectedAt),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.flatMap(({ userId, slackUserId, scopes, ciphertext, iv, keyVersion }) =>
      ciphertext === null || iv === null || keyVersion === null
        ? []
        : [{ userId, slackUserId, scopes, token: { ciphertext, iv, keyVersion } }],
    );
  }).pipe(Effect.withSpan("listSlackReadTokens"));

/**
 * The company names already kept for people of the given Slack teams in
 * the workspace, by team: a read asks Slack only for the others.
 */
export const knownSlackCompanyNames = (input: {
  readonly workspaceId: string;
  readonly teamIds: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyMap<string, string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const teamIds = input.teamIds.filter((id) => !id.includes("\u0000")).slice(0, 200);
    if (teamIds.length === 0) {
      return new Map();
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .selectDistinctOn([slackPeople.slackTeamId], {
        teamId: slackPeople.slackTeamId,
        companyName: slackPeople.companyName,
      })
      .from(slackPeople)
      .where(
        and(
          eq(slackPeople.workspaceId, input.workspaceId),
          eq(slackPeople.isExternal, true),
          isNotNull(slackPeople.companyName),
          sql`${slackPeople.slackTeamId} in ${teamIds}`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return new Map(
      rows.flatMap(({ teamId, companyName }) =>
        teamId === null || companyName === null ? [] : [[teamId, companyName] as const],
      ),
    );
  }).pipe(Effect.withSpan("knownSlackCompanyNames"));

/**
 * Saves one page of a read, in one transaction, while the run still holds
 * its lease and the workspace is still connected to the lease's Slack
 * team: the people, and the next page's cursor. The last page
 * (`nextCursor` `null`) ends the read: it is no longer due, the lease is
 * given back, and the email matches are worked out again. Answers whether
 * the page was saved, and whether the read ended.
 */
export const saveSlackPeoplePage = (input: {
  readonly lease: SlackPeopleLease;
  readonly people: ReadonlyArray<SlackPersonInput>;
  readonly nextCursor: string | null;
}): Effect.Effect<{ readonly saved: boolean; readonly ended: boolean }, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { lease } = input;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, lease.workspaceId);
        const [held] = yield* tx
          .select({ workspaceId: slackPeopleReads.workspaceId })
          .from(slackPeopleReads)
          .innerJoin(slackWorkspaces, eq(slackWorkspaces.workspaceId, slackPeopleReads.workspaceId))
          .where(
            and(
              eq(slackPeopleReads.workspaceId, lease.workspaceId),
              eq(slackPeopleReads.leaseId, lease.leaseId),
              eq(slackPeopleReads.due, true),
              eq(slackWorkspaces.status, "connected"),
              eq(slackWorkspaces.slackTeamId, lease.teamId),
            ),
          )
          .for("update", { of: slackPeopleReads })
          .pipe(Effect.mapError(toDatabaseError));
        if (held === undefined) {
          return { saved: false, ended: false };
        }
        // A page read before a `user_change` event and saved after it puts
        // the older copy back: that person stays stale until their next
        // event or the next daily read. Accepted: Slack's events carry no
        // version to compare, and a page holds 200 people read at once.
        yield* upsertPeople(tx, distinctRows(lease.workspaceId, input.people));
        const ended = input.nextCursor === null;
        yield* tx
          .update(slackPeopleReads)
          .set(
            ended
              ? {
                  due: false,
                  cursor: null,
                  completedAt: sql`now()`,
                  leaseId: null,
                  leaseUntil: null,
                  pausedUntil: null,
                }
              : { cursor: input.nextCursor },
          )
          .where(eq(slackPeopleReads.workspaceId, lease.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        if (ended) {
          yield* rematch(tx, lease.workspaceId);
        }
        return { saved: true, ended };
      }),
    );
  }).pipe(Effect.withSpan("saveSlackPeoplePage"));

/**
 * Slack's rate limit: the read waits `seconds` (Slack's `Retry-After`)
 * and gives its lease back, for the sweep or the next trigger to go on.
 */
export const pauseSlackPeopleRead = (input: {
  readonly lease: SlackPeopleLease;
  readonly seconds: number;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackPeopleReads)
      .set({
        pausedUntil: sql`now() + make_interval(secs => ${input.seconds})`,
        leaseId: null,
        leaseUntil: null,
      })
      .where(
        and(
          eq(slackPeopleReads.workspaceId, input.lease.workspaceId),
          eq(slackPeopleReads.leaseId, input.lease.leaseId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("pauseSlackPeopleRead"));

/**
 * Gives the lease back: the run's budget ran out, or Slack could not be
 * reached (the read stays due), or no token can read the people
 * (`stillDue` false: it waits for the next connect or Refresh).
 */
export const releaseSlackPeopleRead = (input: {
  readonly lease: SlackPeopleLease;
  readonly stillDue: boolean;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackPeopleReads)
      .set(
        input.stillDue
          ? { leaseId: null, leaseUntil: null }
          : { leaseId: null, leaseUntil: null, due: false, cursor: null },
      )
      .where(
        and(
          eq(slackPeopleReads.workspaceId, input.lease.workspaceId),
          eq(slackPeopleReads.leaseId, input.lease.leaseId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("releaseSlackPeopleRead"));

/**
 * For the hourly sweep: first makes a read due, from the first page, for
 * connected workspaces whose last read finished more than a day ago (or
 * never ran), then answers the workspaces whose read is due and free to
 * take now, at most `limit` of each. `onlyWorkspaceIds` keeps the answer
 * to those workspaces: tests share one Postgres, and a sweep of one test
 * must not take another's read.
 */
export const listDueSlackPeopleReads = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`insert into ${slackPeopleReads} (workspace_id, due, cursor)
          select ${slackWorkspaces.workspaceId}, true, null
          from ${slackWorkspaces}
          left join ${slackPeopleReads} on ${slackPeopleReads.workspaceId} = ${slackWorkspaces.workspaceId}
          where ${slackWorkspaces.status} = 'connected'
            and (${slackPeopleReads.workspaceId} is null or (
              not ${slackPeopleReads.due}
              and (${slackPeopleReads.completedAt} is null
                or ${slackPeopleReads.completedAt} < now() - make_interval(hours => ${rereadAfterHours}))
            ))
          limit ${input.limit}
          on conflict (workspace_id) do update
            set due = true, cursor = null, started_at = now()`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    const rows = yield* drizzle
      .select({ workspaceId: slackPeopleReads.workspaceId })
      .from(slackPeopleReads)
      .innerJoin(slackWorkspaces, eq(slackWorkspaces.workspaceId, slackPeopleReads.workspaceId))
      .where(
        and(
          eq(slackPeopleReads.due, true),
          or(isNull(slackPeopleReads.leaseUntil), lt(slackPeopleReads.leaseUntil, sql`now()`)),
          or(isNull(slackPeopleReads.pausedUntil), lte(slackPeopleReads.pausedUntil, sql`now()`)),
          eq(slackWorkspaces.status, "connected"),
          input.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackPeopleReads.workspaceId,
                input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              ),
        ),
      )
      .orderBy(asc(slackPeopleReads.startedAt))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.workspaceId);
  }).pipe(Effect.withSpan("listDueSlackPeopleReads"));
