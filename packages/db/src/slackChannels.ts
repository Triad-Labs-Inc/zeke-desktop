import { canManageSlack, canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, isNull, lt, lte, or, type SQL, sql } from "drizzle-orm";
import type { PgSelect } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  channelMembers,
  channels,
  slackAccounts,
  slackChannelMembers,
  slackChannelNameMaxLength,
  slackChannelReads,
  slackChannels,
  slackLinks,
  slackWorkspaces,
} from "./schema.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  lockActor,
  type NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * The channels of a connected Slack workspace (`slack_channels`), which
 * people who connected their own Slack account are in each
 * (`slack_channel_members`), and reading them from Slack
 * (`slack_channel_reads`). The links between them and Zeke's channels are
 * `slackLinks.ts`.
 *
 * Reading the channels from Slack (the server pages Slack's methods): a
 * read is `due` once the workspace connects or someone connects their own
 * account ({@link markSlackChannelsReadDue}), on Refresh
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
 * unless a person's channels could not be read (`skipped`).
 *
 * The events (`applySlackChannelEvent`) keep the rows in step between
 * reads: a rename, an archive, a delete, a share, a channel id that
 * changed, and connected people joining or leaving.
 *
 * Exceptions to design decision 1 (an operation on a workspace's data
 * takes a `WorkspaceMember`), each acting only on our own rows: the read's
 * steps act for nobody on a workspace id read from a connected
 * `slack_workspaces` row, and save only while that row is still connected
 * to the lease's Slack team; {@link applySlackChannelEvent} acts for a
 * signed Slack event, whose team only finds the connected row. They answer
 * ids only.
 *
 * Every write that changes these rows takes the workspace's Slack lock
 * (`lockSlackOf`) first, after the actor's member row if any, then the
 * `slack_channel_reads` row, `slack_channels` rows and
 * `slack_channel_members` rows in that order (the one list in the header
 * of `slackConnections.ts`). The lease's one-statement steps (claim,
 * pause, release, the sweep's due reads) take a `slack_channel_reads` row
 * alone.
 */

/** A channel as the server read it from Slack, before it is stored. */
export interface SlackChannelInput {
  readonly slackChannelId: string;
  readonly name: string;
  readonly isPrivate: boolean;
  /** Shared with another company (Slack Connect). */
  readonly isShared: boolean;
  readonly isArchived: boolean;
  /** Slack's `num_members`, or `null` when the answer did not say. */
  readonly memberCount: number | null;
}

/**
 * Why an active link needs attention, worked out from our rows when it is
 * read, in this order: the Slack channel was deleted, it is archived, the
 * last complete read did not see it, or nobody who connected their own
 * Slack account is in it (so Slack sends Zeke none of its events).
 */
export type SlackLinkAttention = "deleted" | "archived" | "unreadable" | "no-member";

/** One row of the Channels tab. */
export interface SlackChannelRow {
  readonly id: string;
  readonly name: string;
  readonly isPrivate: boolean;
  readonly isShared: boolean;
  readonly isArchived: boolean;
  readonly memberCount: number | null;
  readonly link: {
    readonly id: string;
    /**
     * The Zeke channel, or `null` when the person asking cannot see it
     * (a private channel they are not in): its name is not theirs to know.
     */
    readonly channel: {
      readonly id: string;
      readonly name: string;
      readonly visibility: "public" | "private";
    } | null;
    readonly attention: SlackLinkAttention | null;
  } | null;
}

/** Where the Channels tab's next page starts: after this channel in its order. */
export interface SlackChannelsCursor {
  readonly name: string;
  readonly id: string;
}

/** The workspace is not connected to Slack. */
export class SlackChannelsNotConnected extends Schema.TaggedError<
  SlackChannelsNotConnected,
  { readonly brand: unique symbol }
>()("SlackChannelsNotConnected", {}) {}

/** How long after a read finished the hourly sweep reads the channels again. */
const rereadAfterHours = 24;

/** A Slack id as Zeke keeps it: Slack's are short uppercase words. */
const slackIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether `id` can be a Slack id: anything else matches nothing and is never sent. */
export const isSlackIdShape = (id: string) => slackIdPattern.test(id);

/** Text Postgres can store, at most `max` code points, as Postgres counts them. */
const cleanText = (text: string, max: number) =>
  Array.from(text.replaceAll("\u0000", "").trim()).slice(0, max).join("");

/** What a channel's row holds, from what the server read; `undefined` for one that cannot be kept. */
const toChannelRow = (
  workspaceId: string,
  teamId: string,
  readId: string,
  channel: SlackChannelInput,
) => {
  if (!isSlackIdShape(channel.slackChannelId)) {
    return undefined;
  }
  const name = cleanText(channel.name, slackChannelNameMaxLength) || channel.slackChannelId;
  return {
    workspaceId,
    slackTeamId: teamId,
    slackChannelId: channel.slackChannelId,
    name,
    isPrivate: channel.isPrivate,
    isShared: channel.isShared,
    isArchived: channel.isArchived,
    isDeleted: false,
    memberCount:
      channel.memberCount === null || !Number.isSafeInteger(channel.memberCount)
        ? null
        : Math.max(0, Math.min(channel.memberCount, 2_000_000_000)),
    readId,
    gone: false,
  };
};

/**
 * Inserts or updates the channels of one page (one row per Slack id),
 * stamping them with the read. A page without a member count keeps the
 * count a page with one read. One statement.
 */
const upsertChannels = (
  tx: Transaction,
  workspaceId: string,
  teamId: string,
  readId: string,
  input: ReadonlyArray<SlackChannelInput>,
) => {
  const rows = new Map<string, NonNullable<ReturnType<typeof toChannelRow>>>();
  for (const channel of input) {
    const row = toChannelRow(workspaceId, teamId, readId, channel);
    if (row !== undefined) {
      rows.set(row.slackChannelId, row);
    }
  }
  if (rows.size === 0) {
    return Effect.succeed<ReadonlyArray<string>>([]);
  }
  return tx
    .insert(slackChannels)
    .values([...rows.values()])
    .onConflictDoUpdate({
      target: [slackChannels.workspaceId, slackChannels.slackChannelId],
      set: {
        slackTeamId: sql`excluded.slack_team_id`,
        name: sql`excluded.name`,
        isPrivate: sql`excluded.is_private`,
        isShared: sql`excluded.is_shared`,
        isArchived: sql`excluded.is_archived`,
        isDeleted: false,
        memberCount: sql`coalesce(excluded.member_count, ${slackChannels.memberCount})`,
        readId: sql`excluded.read_id`,
        gone: false,
        updatedAt: sql`now()`,
      },
    })
    .returning({ slackChannelId: slackChannels.slackChannelId })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((written) => written.map((row) => row.slackChannelId)),
    );
};

/** A fresh read, from the first page of its first phase. */
const freshRead = {
  due: true,
  readId: sql`gen_random_uuid()`,
  phase: "list" as const,
  cursor: null,
  memberSlackUserId: null,
  skipped: false,
  startedAt: sql`now()`,
};

/**
 * A read of the workspace's channels is due, from the first page: inside
 * the transaction that connects the workspace, or someone's own account
 * (`finishSlackConnect`), whose channels then need reading.
 */
export const markSlackChannelsReadDue = (tx: Transaction, workspaceId: string) =>
  tx
    .insert(slackChannelReads)
    .values({ workspaceId, due: true, phase: "list" })
    .onConflictDoUpdate({ target: slackChannelReads.workspaceId, set: freshRead })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Inside the transaction that connects the workspace to another Slack
 * workspace than before: the old one's channels go, with the read's
 * state, who is in each and their links (`slack_channel_members` and
 * `slack_links` cascade from `slack_channels`). Unlinking first would
 * change nothing: the rows go either way. The next read starts afresh.
 */
export const forgetSlackChannelsOf = (tx: Transaction, workspaceId: string) =>
  Effect.gen(function* () {
    yield* tx.delete(slackChannelReads).where(eq(slackChannelReads.workspaceId, workspaceId));
    yield* tx.delete(slackChannels).where(eq(slackChannels.workspaceId, workspaceId));
  }).pipe(Effect.mapError(toDatabaseError));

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

/**
 * Saves one page of the `list` phase, in one transaction, while the run
 * holds its lease: the channels, and the next page's cursor. The last
 * page (`nextCursor` `null`) moves the read to the `members` phase.
 * Answers whether the page was saved.
 */
export const saveSlackChannelsListPage = (input: {
  readonly lease: SlackChannelsLease;
  readonly channels: ReadonlyArray<SlackChannelInput>;
  readonly nextCursor: string | null;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { lease } = input;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        if (!(yield* holdsLease(tx, lease))) {
          return false;
        }
        yield* upsertChannels(tx, lease.workspaceId, lease.teamId, lease.readId, input.channels);
        yield* tx
          .update(slackChannelReads)
          .set(
            input.nextCursor === null
              ? { phase: "members", cursor: null, memberSlackUserId: null }
              : { cursor: input.nextCursor },
          )
          .where(eq(slackChannelReads.workspaceId, lease.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        return true;
      }),
    );
  }).pipe(Effect.withSpan("saveSlackChannelsListPage"));

/**
 * Saves one page of `slackUserId`'s channels in the `members` phase, in
 * one transaction, while the run holds its lease: the channels, that
 * person's membership of each, and the next page's cursor. Their last
 * page (`nextCursor` `null`) deletes their membership rows the read did
 * not see, and marks them done. Answers whether the page was saved.
 */
export const saveSlackChannelsMemberPage = (input: {
  readonly lease: SlackChannelsLease;
  readonly slackUserId: string;
  readonly channels: ReadonlyArray<SlackChannelInput>;
  readonly nextCursor: string | null;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { lease, slackUserId } = input;
    if (!isSlackIdShape(slackUserId)) {
      return false;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        if (!(yield* holdsLease(tx, lease))) {
          return false;
        }
        const written = yield* upsertChannels(
          tx,
          lease.workspaceId,
          lease.teamId,
          lease.readId,
          input.channels,
        );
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
        return true;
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
              member_slack_user_id = null, skipped = false, started_at = now()`,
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

/** A channel event from Slack, as the server read it. Ids are lookup keys only. */
export type SlackChannelEvent =
  | { readonly kind: "renamed"; readonly slackChannelId: string; readonly name: string }
  | { readonly kind: "archived"; readonly slackChannelId: string; readonly archived: boolean }
  | { readonly kind: "deleted"; readonly slackChannelId: string }
  | { readonly kind: "shared"; readonly slackChannelId: string; readonly shared: boolean }
  | { readonly kind: "idChanged"; readonly oldChannelId: string; readonly newChannelId: string }
  | {
      readonly kind: "memberJoined" | "memberLeft";
      readonly slackChannelId: string;
      readonly slackUserId: string;
    };

/** What an event changed, for the server to tell and read. */
export interface SlackChannelEventOutcome {
  readonly workspaceId: string;
  /** Whether the Channels tab or a linked channel shows something else now. */
  readonly changed: boolean;
  /** Whether the event named a channel Zeke does not know: a read is due. */
  readonly readDue: boolean;
}

const channelOf = (workspaceId: string, slackChannelId: string) =>
  and(eq(slackChannels.workspaceId, workspaceId), eq(slackChannels.slackChannelId, slackChannelId));

/**
 * One channel event for the Zeke workspace connected to Slack workspace
 * `teamId` (the event's team only finds the connected row), in one
 * transaction under the Slack lock. Each kind is one or two statements by
 * the channel's unique key:
 *
 * - `renamed`, `archived`, `deleted`, `shared`: that row's field. An
 *   unknown channel makes a read due (a channel created since, or a
 *   private one someone connected was just added to).
 * - `idChanged` (Slack Connect gives a private channel a new id when its
 *   share starts): the row takes the new id, and its members and links
 *   follow through their foreign keys. If a read already stored the new
 *   id and nothing links to it, that row goes first.
 * - `memberJoined` and `memberLeft`: that person's membership, only for
 *   someone connected now; a join to a channel Zeke does not know makes a
 *   read due.
 *
 * `undefined` when no workspace is connected to that team.
 */
export const applySlackChannelEvent = (input: {
  readonly teamId: string;
  readonly event: SlackChannelEvent;
}): Effect.Effect<SlackChannelEventOutcome | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { event } = input;
    const ids =
      event.kind === "idChanged"
        ? [event.oldChannelId, event.newChannelId]
        : event.kind === "memberJoined" || event.kind === "memberLeft"
          ? [event.slackChannelId, event.slackUserId]
          : [event.slackChannelId];
    if (!isSlackIdShape(input.teamId) || !ids.every(isSlackIdShape)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [connected] = yield* tx
          .select({ workspaceId: slackWorkspaces.workspaceId })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.slackTeamId, input.teamId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (connected === undefined) {
          return undefined;
        }
        const { workspaceId } = connected;
        yield* lockSlackOf(tx, workspaceId);
        const outcome = (changed: boolean, readDue = false) => ({ workspaceId, changed, readDue });
        const setField = (
          slackChannelId: string,
          set: Partial<typeof slackChannels.$inferInsert>,
        ) =>
          tx
            .update(slackChannels)
            .set({ ...set, updatedAt: sql`now()` })
            .where(channelOf(workspaceId, slackChannelId))
            .returning({ id: slackChannels.id })
            .pipe(
              Effect.mapError(toDatabaseError),
              Effect.map((rows) => rows.length > 0),
            );
        const known = (changed: boolean) =>
          changed
            ? Effect.succeed(outcome(true))
            : markDue(tx, workspaceId).pipe(Effect.as(outcome(false, true)));
        switch (event.kind) {
          case "renamed": {
            const name = cleanText(event.name, slackChannelNameMaxLength);
            if (name === "") {
              return outcome(false);
            }
            return yield* known(yield* setField(event.slackChannelId, { name }));
          }
          case "archived":
            return yield* known(
              yield* setField(event.slackChannelId, { isArchived: event.archived }),
            );
          case "deleted":
            return outcome(yield* setField(event.slackChannelId, { isDeleted: true }));
          case "shared":
            return yield* known(yield* setField(event.slackChannelId, { isShared: event.shared }));
          case "idChanged": {
            const [old] = yield* tx
              .select({ id: slackChannels.id })
              .from(slackChannels)
              .where(channelOf(workspaceId, event.oldChannelId))
              .pipe(Effect.mapError(toDatabaseError));
            if (old === undefined) {
              // Unknown here: the read finds it under its new id. Marked
              // before any channel row is locked (the lock order).
              yield* markDue(tx, workspaceId);
              return outcome(false, true);
            }
            const [taken] = yield* tx
              .select({ id: slackChannels.id })
              .from(slackChannels)
              .where(channelOf(workspaceId, event.newChannelId))
              .pipe(Effect.mapError(toDatabaseError));
            if (taken !== undefined) {
              const [linked] = yield* tx
                .select({ id: slackLinks.id })
                .from(slackLinks)
                .where(
                  and(
                    eq(slackLinks.workspaceId, workspaceId),
                    eq(slackLinks.slackChannelId, event.newChannelId),
                  ),
                )
                .limit(1)
                .pipe(Effect.mapError(toDatabaseError));
              if (linked !== undefined) {
                // Both ids have links: the next read sorts out which one Slack still knows.
                return outcome(false, true);
              }
              yield* tx
                .delete(slackChannels)
                .where(channelOf(workspaceId, event.newChannelId))
                .pipe(Effect.mapError(toDatabaseError));
            }
            // Under the Slack lock the row read above is still there.
            return outcome(
              yield* setField(event.oldChannelId, {
                slackChannelId: event.newChannelId,
                isShared: true,
              }),
            );
          }
          default: {
            const [account] = yield* tx
              .select({ slackUserId: slackAccounts.slackUserId })
              .from(slackAccounts)
              .where(
                and(
                  eq(slackAccounts.workspaceId, workspaceId),
                  eq(slackAccounts.slackUserId, event.slackUserId),
                  eq(slackAccounts.status, "connected"),
                  eq(slackAccounts.slackTeamId, input.teamId),
                ),
              )
              .pipe(Effect.mapError(toDatabaseError));
            if (account === undefined) {
              return outcome(false);
            }
            if (event.kind === "memberLeft") {
              const left = yield* tx
                .delete(slackChannelMembers)
                .where(
                  and(
                    eq(slackChannelMembers.workspaceId, workspaceId),
                    eq(slackChannelMembers.slackChannelId, event.slackChannelId),
                    eq(slackChannelMembers.slackUserId, event.slackUserId),
                  ),
                )
                .returning({ slackUserId: slackChannelMembers.slackUserId })
                .pipe(Effect.mapError(toDatabaseError));
              return outcome(left.length > 0);
            }
            const [channel] = yield* tx
              .select({ id: slackChannels.id })
              .from(slackChannels)
              .where(channelOf(workspaceId, event.slackChannelId))
              .pipe(Effect.mapError(toDatabaseError));
            if (channel === undefined) {
              yield* markDue(tx, workspaceId);
              return outcome(false, true);
            }
            const [read] = yield* tx
              .select({ readId: slackChannelReads.readId })
              .from(slackChannelReads)
              .where(eq(slackChannelReads.workspaceId, workspaceId))
              .pipe(Effect.mapError(toDatabaseError));
            const joined = yield* tx
              .insert(slackChannelMembers)
              .values({
                workspaceId,
                slackChannelId: event.slackChannelId,
                slackUserId: event.slackUserId,
                // Stamped with the read under way, so its end keeps it.
                readId: read?.readId ?? null,
              })
              .onConflictDoNothing()
              .returning({ slackUserId: slackChannelMembers.slackUserId })
              .pipe(Effect.mapError(toDatabaseError));
            return outcome(joined.length > 0);
          }
        }
      }),
    );
  }).pipe(Effect.withSpan("applySlackChannelEvent"));

/** Makes a read due, keeping a read under way where it is. */
const markDue = (tx: Transaction, workspaceId: string) =>
  tx
    .insert(slackChannelReads)
    .values({ workspaceId, due: true, phase: "list" })
    .onConflictDoUpdate({
      target: slackChannelReads.workspaceId,
      set: freshRead,
      setWhere: sql`not ${slackChannelReads.due}`,
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/** `%text%` for `ilike`, with the pattern's own characters escaped. */
const containsPattern = (text: string) => `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/**
 * Whether someone connected now is in the Slack channel `slackChannels`
 * names: one primary-key range of `slack_channel_members` and the
 * accounts' unique index, per row.
 */
const hasConnectedMember = sql<boolean>`exists (
  select 1 from ${slackChannelMembers}
  join ${slackAccounts}
    on ${slackAccounts.workspaceId} = ${slackChannelMembers.workspaceId}
    and ${slackAccounts.slackUserId} = ${slackChannelMembers.slackUserId}
    and ${slackAccounts.status} = 'connected'
    and ${slackAccounts.slackTeamId} = ${slackChannels.slackTeamId}
  where ${slackChannelMembers.workspaceId} = ${slackChannels.workspaceId}
    and ${slackChannelMembers.slackChannelId} = ${slackChannels.slackChannelId})`;

/** Why a link needs attention, from the row's facts; `null` for none. */
const attentionOf = (row: {
  readonly isDeleted: boolean;
  readonly isArchived: boolean;
  readonly gone: boolean;
  readonly hasMember: boolean;
}): SlackLinkAttention | null => {
  if (row.isDeleted) return "deleted";
  if (row.isArchived) return "archived";
  if (row.gone) return "unreadable";
  if (!row.hasMember) return "no-member";
  return null;
};

/**
 * The channels the Channels tab lists for `member`: those of the Slack
 * workspace connected now, not deleted, archived or gone unless linked;
 * for anyone but an owner or admin, only the public ones and the private
 * ones linked to a Zeke channel they are in (a private Slack channel's
 * name is not every member's to know).
 */
const listedChannels = <T extends PgSelect>(
  query: T,
  member: WorkspaceMember,
  filter: SQL | undefined,
) =>
  query
    .innerJoin(
      slackWorkspaces,
      and(
        eq(slackWorkspaces.workspaceId, slackChannels.workspaceId),
        eq(slackWorkspaces.status, "connected"),
        eq(slackWorkspaces.slackTeamId, slackChannels.slackTeamId),
      ),
    )
    .leftJoin(
      slackLinks,
      and(
        eq(slackLinks.workspaceId, slackChannels.workspaceId),
        eq(slackLinks.slackChannelId, slackChannels.slackChannelId),
        eq(slackLinks.status, "active"),
      ),
    )
    .leftJoin(
      channels,
      and(
        eq(channels.id, slackLinks.channelId),
        eq(channels.workspaceId, slackChannels.workspaceId),
      ),
    )
    .leftJoin(
      channelMembers,
      and(
        eq(channelMembers.channelId, channels.id),
        eq(channelMembers.workspaceId, slackChannels.workspaceId),
        eq(channelMembers.userId, member.userId),
      ),
    )
    .where(
      and(
        eq(slackChannels.workspaceId, member.workspaceId),
        or(
          sql`${slackLinks.id} is not null`,
          and(
            eq(slackChannels.gone, false),
            eq(slackChannels.isDeleted, false),
            eq(slackChannels.isArchived, false),
          ),
        ),
        canManageSlack(member.role)
          ? undefined
          : or(eq(slackChannels.isPrivate, false), sql`${channelMembers.userId} is not null`),
        filter,
      ),
    );

/**
 * One page of the Channels tab, for everyone but guests
 * (`canSeeSlackPeople`, the People tab's rule): the channels
 * {@link listedChannels} lists, by name, after `after`, at most `limit`,
 * those whose name holds `query` when it is not empty, each with its
 * active link and why the link needs attention. The page walks
 * `slack_channels_listed_idx` in order; each row adds its link's and Zeke
 * channel's primary-key reads and one membership check. Also answers the
 * next page's cursor.
 */
export const listSlackChannels = (
  member: WorkspaceMember,
  input: {
    readonly query: string;
    readonly after: SlackChannelsCursor | null;
    readonly limit: number;
  },
): Effect.Effect<
  { readonly channels: ReadonlyArray<SlackChannelRow>; readonly next: SlackChannelsCursor | null },
  WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canSeeSlackPeople(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    const query = input.query.replaceAll("\u0000", "").trim();
    const after = input.after;
    const rows = yield* listedChannels(
      drizzle
        .select({
          id: slackChannels.id,
          name: slackChannels.name,
          isPrivate: slackChannels.isPrivate,
          isShared: slackChannels.isShared,
          isArchived: slackChannels.isArchived,
          isDeleted: slackChannels.isDeleted,
          gone: slackChannels.gone,
          memberCount: slackChannels.memberCount,
          linkId: slackLinks.id,
          channelId: channels.id,
          channelName: channels.name,
          channelVisibility: channels.visibility,
          inChannel: sql<boolean>`${channelMembers.userId} is not null`,
          hasMember: hasConnectedMember,
        })
        .from(slackChannels)
        .$dynamic(),
      member,
      and(
        query === "" ? undefined : sql`${slackChannels.name} ilike ${containsPattern(query)}`,
        after === null || !uuidShape.test(after.id)
          ? undefined
          : sql`(${slackChannels.name}, ${slackChannels.id}) > (${after.name}, ${after.id}::uuid)`,
      ),
    )
      .orderBy(asc(slackChannels.name), asc(slackChannels.id))
      .limit(input.limit + 1)
      .pipe(Effect.mapError(toDatabaseError));
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      channels: page.map((row) => ({
        id: row.id,
        name: row.name,
        isPrivate: row.isPrivate,
        isShared: row.isShared,
        isArchived: row.isArchived,
        memberCount: row.memberCount,
        link:
          row.linkId === null
            ? null
            : {
                id: row.linkId,
                channel:
                  row.channelId !== null &&
                  row.channelName !== null &&
                  row.channelVisibility !== null &&
                  (row.channelVisibility === "public" || row.inChannel)
                    ? {
                        id: row.channelId,
                        name: row.channelName,
                        visibility: row.channelVisibility,
                      }
                    : null,
                attention: attentionOf(row),
              },
      })),
      next:
        rows.length > input.limit && last !== undefined ? { name: last.name, id: last.id } : null,
    };
  }).pipe(Effect.withSpan("listSlackChannels"));

/**
 * How many channels the Channels tab lists for `member`, or `null` for a
 * guest, who does not see it. One count over the workspace's rows.
 */
export const countSlackChannels = (
  member: WorkspaceMember,
): Effect.Effect<number | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!canSeeSlackPeople(member.role)) {
      return null;
    }
    const drizzle = drizzleOf(yield* Database);
    const [counted] = yield* listedChannels(
      drizzle
        .select({ value: sql<number>`count(*)::int` })
        .from(slackChannels)
        .$dynamic(),
      member,
      undefined,
    ).pipe(Effect.mapError(toDatabaseError));
    return counted?.value ?? 0;
  }).pipe(Effect.withSpan("countSlackChannels"));

/**
 * The connected people's Slack ids that are in the Slack channel, with
 * the read's view of it: for linking (whose tokens can read it, and who
 * of the workspace's members to put in a new channel). Answers nothing
 * for a channel of another team, deleted, archived or gone.
 */
export const findSlackChannelForLink = (
  member: WorkspaceMember,
  slackChannelRowId: string,
): Effect.Effect<
  | {
      readonly slackChannelId: string;
      readonly name: string;
      readonly isPrivate: boolean;
      readonly teamId: string;
      readonly memberSlackUserIds: ReadonlyArray<string>;
    }
  | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(slackChannelRowId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        slackChannelId: slackChannels.slackChannelId,
        name: slackChannels.name,
        isPrivate: slackChannels.isPrivate,
        teamId: slackChannels.slackTeamId,
      })
      .from(slackChannels)
      .innerJoin(
        slackWorkspaces,
        and(
          eq(slackWorkspaces.workspaceId, slackChannels.workspaceId),
          eq(slackWorkspaces.status, "connected"),
          eq(slackWorkspaces.slackTeamId, slackChannels.slackTeamId),
        ),
      )
      .where(
        and(
          eq(slackChannels.id, slackChannelRowId),
          eq(slackChannels.workspaceId, member.workspaceId),
          eq(slackChannels.gone, false),
          eq(slackChannels.isDeleted, false),
          eq(slackChannels.isArchived, false),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return undefined;
    }
    const members = yield* drizzle
      .select({ slackUserId: slackChannelMembers.slackUserId })
      .from(slackChannelMembers)
      .innerJoin(
        slackAccounts,
        and(
          eq(slackAccounts.workspaceId, slackChannelMembers.workspaceId),
          eq(slackAccounts.slackUserId, slackChannelMembers.slackUserId),
          eq(slackAccounts.status, "connected"),
          eq(slackAccounts.slackTeamId, row.teamId),
        ),
      )
      .where(
        and(
          eq(slackChannelMembers.workspaceId, member.workspaceId),
          eq(slackChannelMembers.slackChannelId, row.slackChannelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return { ...row, memberSlackUserIds: members.map((entry) => entry.slackUserId) };
  }).pipe(Effect.withSpan("findSlackChannelForLink"));
