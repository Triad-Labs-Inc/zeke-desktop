import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  slackAccounts,
  slackChannelMembers,
  slackChannelReads,
  slackChannels,
  slackWorkspaces,
} from "./schema.ts";
import {
  freshRead,
  isSlackIdShape,
  type SlackChannelInput,
  SlackChannelsNotConnected,
  unlinkNowPrivateLinks,
  upsertChannels,
} from "./slackChannels.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  lockActor,
  type NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Reading a connected Slack workspace's channels from Slack into
 * `slack_channels` and `slack_channel_members` (the server pages Slack's
 * methods), and the read's state (`slack_channel_reads`). What the rows
 * hold, the events between reads and the Channels tab are
 * `slackChannels.ts`.
 *
 * A read is `due` once the workspace connects or someone connects their
 * own account ({@link markSlackChannelsReadDue}), on Refresh
 * ({@link requestSlackChannelsRefresh}), once a day for every connected
 * workspace ({@link listDueSlackChannelsReads}), and when an event names a
 * channel Zeke does not know. It has two phases:
 *
 * 1. `list`: `conversations.list` with one token, every public channel not
 *    archived (and that person's private ones), with Slack's member count
 *    ({@link saveSlackChannelsListPage}).
 * 2. `members`: `users.conversations` for each connected person in turn,
 *    by Slack user id: every channel they are in, private and archived
 *    ones included. That is both who of them is in which channel and the
 *    private channels nobody else can see ({@link saveSlackChannelsMemberPage}).
 *
 * One run at a time holds the lease ({@link claimSlackChannelsRead}) and
 * saves each page with its place in one transaction, so a run cut short
 * goes on where it stopped; Slack's `Retry-After` pauses it
 * ({@link pauseSlackChannelsRead}). Each read has its own `read_id`,
 * stamped on every row it sees: once a person's channels are read, their
 * membership rows the read did not see go, and at the end
 * ({@link endSlackChannelsRead}) every channel it did not see is `gone`,
 * unless a person's channels could not be read (`skipped`). A read made
 * due afresh while a run holds the lease ends that lease too: the run's
 * next save finds another `read_id` and saves nothing, and the next run
 * starts from the first page.
 *
 * Exceptions to design decision 1 (an operation on a workspace's data
 * takes a `WorkspaceMember`), each acting only on our own rows: every step
 * but {@link requestSlackChannelsRefresh} acts for nobody on a workspace id
 * read from a connected `slack_workspaces` row, and saves only while that
 * row is still connected to the lease's Slack team. They answer ids only.
 *
 * A page that finds a linked Slack channel private while its Zeke channel
 * is public unlinks it in the same transaction (`unlinkNowPrivateLinks`
 * in `slackChannels.ts` says why), and says so (`linksChanged`), as it
 * does when it renames a linked channel: the channel list shows both.
 *
 * Lock order: the one list in the header of `slackConnections.ts`. A save
 * takes the workspace's Slack lock, then the `slack_channel_reads` row,
 * then `slack_channels` rows, `slack_channel_members` rows and last the
 * `slack_links` rows it unlinks. The lease's
 * one-statement steps (claim, pause, release, skip, the sweep's due reads)
 * take a `slack_channel_reads` row alone.
 */

/** How long after a read finished the hourly sweep reads the channels again. */
const rereadAfterHours = 24;

/**
 * A read of the workspace's channels is due, from the first page: inside
 * the transaction that connects the workspace, or someone's own account
 * (`finishSlackConnect`), whose channels then need reading. A run holding
 * the lease loses it here: its next save finds another `read_id` and
 * saves nothing (and gives the lease back), so the next run starts at
 * once instead of waiting for that lease to run out.
 */
export const markSlackChannelsReadDue = (tx: Transaction, workspaceId: string) =>
  tx
    .insert(slackChannelReads)
    .values({ workspaceId, due: true, phase: "list" })
    .onConflictDoUpdate({
      target: slackChannelReads.workspaceId,
      set: { ...freshRead, leaseId: null, leaseUntil: null },
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Refresh from Slack: an owner or admin (`canManageSlack`) makes a read of
 * the channels due. A read already under way goes on where it is;
 * otherwise the next one starts from the first page.
 */
export const requestSlackChannelsRefresh = (
  member: WorkspaceMember,
): Effect.Effect<
  void,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | SlackChannelsNotConnected | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        if (!(yield* isConnected(tx, member.workspaceId))) {
          return yield* new SlackChannelsNotConnected();
        }
        return yield* tx
          .insert(slackChannelReads)
          .values({ workspaceId: member.workspaceId, due: true, phase: "list" })
          .onConflictDoUpdate({
            target: slackChannelReads.workspaceId,
            set: freshRead,
            // A read still under way keeps its place.
            setWhere: sql`not ${slackChannelReads.due}`,
          })
          .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
      }),
    );
  }).pipe(Effect.withSpan("requestSlackChannelsRefresh"));

/** Whether the workspace is connected to Slack now. */
const isConnected = (tx: Transaction, workspaceId: string) =>
  tx
    .select({ workspaceId: slackWorkspaces.workspaceId })
    .from(slackWorkspaces)
    .where(
      and(eq(slackWorkspaces.workspaceId, workspaceId), eq(slackWorkspaces.status, "connected")),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.length > 0),
    );

/** A run's hold on a workspace's read of its channels, and where it starts. */
export interface SlackChannelsLease {
  readonly workspaceId: string;
  readonly leaseId: string;
  /** The connected Slack workspace, read with the lease. */
  readonly teamId: string;
  readonly readId: string;
  readonly phase: "list" | "members";
  /** The next page of the phase, or `null` for its first. */
  readonly cursor: string | null;
  /**
   * In the `members` phase: the person whose channels are being read
   * (with `cursor`), or the last one done (`cursor` `null`); `null`
   * before the first.
   */
  readonly memberSlackUserId: string | null;
}

/**
 * Takes the lease of the workspace's read for `seconds`, if a read is due,
 * no other run holds it, Slack's pause is over and the workspace is still
 * connected. One statement. `undefined` otherwise.
 */
export const claimSlackChannelsRead = (input: {
  readonly workspaceId: string;
  readonly seconds: number;
}): Effect.Effect<SlackChannelsLease | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(slackChannelReads)
      .set({
        leaseId: sql`gen_random_uuid()`,
        leaseUntil: sql`now() + make_interval(secs => ${input.seconds})`,
      })
      .from(slackWorkspaces)
      .where(
        and(
          eq(slackChannelReads.workspaceId, input.workspaceId),
          eq(slackChannelReads.due, true),
          or(isNull(slackChannelReads.leaseUntil), lt(slackChannelReads.leaseUntil, sql`now()`)),
          or(isNull(slackChannelReads.pausedUntil), lte(slackChannelReads.pausedUntil, sql`now()`)),
          eq(slackWorkspaces.workspaceId, slackChannelReads.workspaceId),
          eq(slackWorkspaces.status, "connected"),
        ),
      )
      .returning({
        leaseId: slackChannelReads.leaseId,
        readId: slackChannelReads.readId,
        phase: slackChannelReads.phase,
        cursor: slackChannelReads.cursor,
        memberSlackUserId: slackChannelReads.memberSlackUserId,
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
      readId: row.readId,
      phase: row.phase,
      cursor: row.cursor,
      memberSlackUserId: row.memberSlackUserId,
    };
  }).pipe(Effect.withSpan("claimSlackChannelsRead"));

/**
 * Inside a step's transaction: takes the Slack lock and checks that the
 * run still holds its lease and the workspace is still connected to the
 * lease's team, locking the read's row. `false` when it no longer may save.
 */
const holdsLease = (tx: Transaction, lease: SlackChannelsLease) =>
  Effect.gen(function* () {
    yield* lockSlackOf(tx, lease.workspaceId);
    const [held] = yield* tx
      .select({ workspaceId: slackChannelReads.workspaceId })
      .from(slackChannelReads)
      .innerJoin(slackWorkspaces, eq(slackWorkspaces.workspaceId, slackChannelReads.workspaceId))
      .where(
        and(
          eq(slackChannelReads.workspaceId, lease.workspaceId),
          eq(slackChannelReads.leaseId, lease.leaseId),
          eq(slackChannelReads.readId, lease.readId),
          eq(slackChannelReads.due, true),
          eq(slackWorkspaces.status, "connected"),
          eq(slackWorkspaces.slackTeamId, lease.teamId),
        ),
      )
      .for("update", { of: slackChannelReads })
      .pipe(Effect.mapError(toDatabaseError));
    return held !== undefined;
  });

/** What saving a page did. */
export interface SlackChannelsPageSaved {
  /** Whether the run still held its lease, so the page was saved. */
  readonly saved: boolean;
  /**
   * Whether what the channel list says of a link changed: a linked Slack
   * channel renamed, or unlinked because it became private.
   */
  readonly linksChanged: boolean;
}

const notSaved: SlackChannelsPageSaved = { saved: false, linksChanged: false };

/**
 * Inside a page's save, after its other rows: unlinks the linked channels
 * the page found private ({@link unlinkNowPrivateLinks}), and answers the
 * save.
 */
const savedPage = (
  tx: Transaction,
  workspaceId: string,
  upserted: { readonly linkedRenamed: boolean; readonly linkedPrivate: ReadonlyArray<string> },
) =>
  unlinkNowPrivateLinks(tx, workspaceId, upserted.linkedPrivate).pipe(
    Effect.map((unlinked): SlackChannelsPageSaved => ({
      saved: true,
      linksChanged: upserted.linkedRenamed || unlinked.length > 0,
    })),
  );

/**
 * Saves one page of the `list` phase, in one transaction, while the run
 * holds its lease: the channels, and the next page's cursor. The last
 * page (`nextCursor` `null`) moves the read to the `members` phase.
 */
export const saveSlackChannelsListPage = (input: {
  readonly lease: SlackChannelsLease;
  readonly channels: ReadonlyArray<SlackChannelInput>;
  readonly nextCursor: string | null;
}): Effect.Effect<SlackChannelsPageSaved, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { lease } = input;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        if (!(yield* holdsLease(tx, lease))) {
          return notSaved;
        }
        const upserted = yield* upsertChannels(
          tx,
          lease.workspaceId,
          lease.teamId,
          lease.readId,
          input.channels,
        );
        yield* tx
          .update(slackChannelReads)
          .set(
            input.nextCursor === null
              ? { phase: "members", cursor: null, memberSlackUserId: null }
              : { cursor: input.nextCursor },
          )
          .where(eq(slackChannelReads.workspaceId, lease.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        return yield* savedPage(tx, lease.workspaceId, upserted);
      }),
    );
  }).pipe(Effect.withSpan("saveSlackChannelsListPage"));

/**
 * Saves one page of `slackUserId`'s channels in the `members` phase, in
 * one transaction, while the run holds its lease: the channels, that
 * person's membership of each, and the next page's cursor. Their last
 * page (`nextCursor` `null`) deletes their membership rows the read did
 * not see, and marks them done.
 */
export const saveSlackChannelsMemberPage = (input: {
  readonly lease: SlackChannelsLease;
  readonly slackUserId: string;
  readonly channels: ReadonlyArray<SlackChannelInput>;
  readonly nextCursor: string | null;
}): Effect.Effect<SlackChannelsPageSaved, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { lease, slackUserId } = input;
    if (!isSlackIdShape(slackUserId)) {
      return notSaved;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        if (!(yield* holdsLease(tx, lease))) {
          return notSaved;
        }
        const upserted = yield* upsertChannels(
          tx,
          lease.workspaceId,
          lease.teamId,
          lease.readId,
          input.channels,
        );
        const { written } = upserted;
        if (written.length > 0) {
          yield* tx
            .insert(slackChannelMembers)
            .values(
              written.map((slackChannelId) => ({
                workspaceId: lease.workspaceId,
                slackChannelId,
                slackUserId,
                readId: lease.readId,
              })),
            )
            .onConflictDoUpdate({
              target: [
                slackChannelMembers.workspaceId,
                slackChannelMembers.slackChannelId,
                slackChannelMembers.slackUserId,
              ],
              set: { readId: sql`excluded.read_id` },
            })
            .pipe(Effect.mapError(toDatabaseError));
        }
        if (input.nextCursor === null) {
          yield* tx
            .delete(slackChannelMembers)
            .where(
              and(
                eq(slackChannelMembers.workspaceId, lease.workspaceId),
                eq(slackChannelMembers.slackUserId, slackUserId),
                sql`${slackChannelMembers.readId} is distinct from ${lease.readId}::uuid`,
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        yield* tx
          .update(slackChannelReads)
          .set({ memberSlackUserId: slackUserId, cursor: input.nextCursor })
          .where(eq(slackChannelReads.workspaceId, lease.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        return yield* savedPage(tx, lease.workspaceId, upserted);
      }),
    );
  }).pipe(Effect.withSpan("saveSlackChannelsMemberPage"));

/**
 * `slackUserId`'s channels could not be read (a scope they did not grant,
 * a token that does not decrypt): they count as done, and the read marks
 * nothing gone at its end. One statement, under the lease.
 */
export const skipSlackChannelsMember = (input: {
  readonly lease: SlackChannelsLease;
  readonly slackUserId: string;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackChannelReads)
      .set({ memberSlackUserId: input.slackUserId, cursor: null, skipped: true })
      .where(
        and(
          eq(slackChannelReads.workspaceId, input.lease.workspaceId),
          eq(slackChannelReads.leaseId, input.lease.leaseId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("skipSlackChannelsMember"));

/**
 * Ends the read, in one transaction, while the run holds its lease:
 * unless a person was skipped, every channel of the team the read did not
 * see turns `gone`, and those it saw stop being so; membership rows of
 * people who are not connected now go. The read is no longer due, and
 * the lease is given back. Answers whether it ended.
 */
export const endSlackChannelsRead = (input: {
  readonly lease: SlackChannelsLease;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { lease } = input;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        if (!(yield* holdsLease(tx, lease))) {
          return false;
        }
        const [read] = yield* tx
          .select({ skipped: slackChannelReads.skipped })
          .from(slackChannelReads)
          .where(eq(slackChannelReads.workspaceId, lease.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        if (read?.skipped !== true) {
          yield* tx
            .update(slackChannels)
            .set({
              gone: sql`${slackChannels.readId} is distinct from ${lease.readId}::uuid`,
              updatedAt: sql`now()`,
            })
            .where(
              and(
                eq(slackChannels.workspaceId, lease.workspaceId),
                eq(slackChannels.slackTeamId, lease.teamId),
                sql`${slackChannels.gone} = (${slackChannels.readId} is not distinct from ${lease.readId}::uuid)`,
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        yield* tx
          .delete(slackChannelMembers)
          .where(
            and(
              eq(slackChannelMembers.workspaceId, lease.workspaceId),
              sql`not exists (select 1 from ${slackAccounts}
                where ${slackAccounts.workspaceId} = ${slackChannelMembers.workspaceId}
                  and ${slackAccounts.slackUserId} = ${slackChannelMembers.slackUserId}
                  and ${slackAccounts.status} = 'connected')`,
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .update(slackChannelReads)
          .set({
            due: false,
            cursor: null,
            memberSlackUserId: null,
            completedAt: sql`now()`,
            leaseId: null,
            leaseUntil: null,
            pausedUntil: null,
          })
          .where(eq(slackChannelReads.workspaceId, lease.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        return true;
      }),
    );
  }).pipe(Effect.withSpan("endSlackChannelsRead"));

/**
 * Slack's rate limit: the read waits `seconds` (Slack's `Retry-After`)
 * and gives its lease back, for the sweep or the next trigger to go on.
 */
export const pauseSlackChannelsRead = (input: {
  readonly lease: SlackChannelsLease;
  readonly seconds: number;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackChannelReads)
      .set({
        pausedUntil: sql`now() + make_interval(secs => ${input.seconds})`,
        leaseId: null,
        leaseUntil: null,
      })
      .where(
        and(
          eq(slackChannelReads.workspaceId, input.lease.workspaceId),
          eq(slackChannelReads.leaseId, input.lease.leaseId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("pauseSlackChannelsRead"));

/**
 * Gives the lease back: the run's budget ran out, or Slack could not be
 * reached (the read stays due), or no token can list the channels
 * (`stillDue` false: it waits for the next connect or Refresh).
 */
export const releaseSlackChannelsRead = (input: {
  readonly lease: SlackChannelsLease;
  readonly stillDue: boolean;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackChannelReads)
      .set(
        input.stillDue
          ? { leaseId: null, leaseUntil: null }
          : { leaseId: null, leaseUntil: null, due: false, cursor: null },
      )
      .where(
        and(
          eq(slackChannelReads.workspaceId, input.lease.workspaceId),
          eq(slackChannelReads.leaseId, input.lease.leaseId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("releaseSlackChannelsRead"));

/**
 * For the hourly sweep: first makes a read due, from the first page, for
 * connected workspaces whose last read finished more than a day ago (or
 * never ran), then answers the workspaces whose read is due and free to
 * take now, at most `limit` of each. `onlyWorkspaceIds` keeps the answer
 * to those workspaces: tests share one Postgres, and one test's sweep must
 * not read another's channels with its own stand-in for Slack.
 */
export const listDueSlackChannelsReads = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`insert into ${slackChannelReads} (workspace_id, due, phase)
          select ${slackWorkspaces.workspaceId}, true, 'list'
          from ${slackWorkspaces}
          left join ${slackChannelReads} on ${slackChannelReads.workspaceId} = ${slackWorkspaces.workspaceId}
          where ${slackWorkspaces.status} = 'connected'
            and (${slackChannelReads.workspaceId} is null or (
              not ${slackChannelReads.due}
              and (${slackChannelReads.completedAt} is null
                or ${slackChannelReads.completedAt} < now() - make_interval(hours => ${rereadAfterHours}))
            ))
          limit ${input.limit}
          on conflict (workspace_id) do update
            set due = true, read_id = gen_random_uuid(), phase = 'list', cursor = null,
              member_slack_user_id = null, skipped = false, started_at = now()
            -- A read made due since the select keeps its place.
            where not ${slackChannelReads.due}`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    const rows = yield* drizzle
      .select({ workspaceId: slackChannelReads.workspaceId })
      .from(slackChannelReads)
      .innerJoin(slackWorkspaces, eq(slackWorkspaces.workspaceId, slackChannelReads.workspaceId))
      .where(
        and(
          eq(slackChannelReads.due, true),
          or(isNull(slackChannelReads.leaseUntil), lt(slackChannelReads.leaseUntil, sql`now()`)),
          or(isNull(slackChannelReads.pausedUntil), lte(slackChannelReads.pausedUntil, sql`now()`)),
          eq(slackWorkspaces.status, "connected"),
          input.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackChannelReads.workspaceId,
                input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              ),
        ),
      )
      .orderBy(asc(slackChannelReads.startedAt))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.workspaceId);
  }).pipe(Effect.withSpan("listDueSlackChannelsReads"));
