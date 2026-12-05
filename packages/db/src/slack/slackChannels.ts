import { grantsBotInvites, type SlackBotChannelState } from "@zeke/shared/slackBot";
import type { SlackUnlinkReason } from "@zeke/shared/slackChannelLimits";
import { canManageSlack, canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, ne, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { alias, type PgSelect, type PgUpdateSetSource } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  channelMembers,
  channels,
  type ChannelVisibility,
  isNamedSlackChannel,
  slackAccounts,
  slackChannelDepartures,
  slackChannelMembers,
  slackChannelPersonReads,
  slackChannelNameMaxLength,
  slackChannelReads,
  slackAutoSyncs,
  slackChannels,
  slackHistoryHolds,
  slackLinks,
  slackMessages,
  slackWorkspaces,
} from "../schema.ts";
import {
  historyStatusOf,
  latestHistoryOf,
  type SlackHistoryStatus,
  stopSlackHistoryCopies,
} from "../historyBand.ts";
import {
  acceptSharedInvitesForChannelInTx,
  latestSharedInviteOf,
  sharedInviteOf,
  type SlackSharedInviteDetails,
} from "./slackSharedInviteRows.ts";
import { lockSlackOf } from "./slackLock.ts";
import { clearAllSlackDmSyncsInTx } from "./slackDmSync.ts";
import { uuidShape, type WorkspaceMember, WorkspaceRoleNotAllowed } from "../workspaces.ts";
import { cleanSlackText } from "./slackNames.ts";
import {
  autoSyncOfRow,
  autoSyncStart,
  autoSyncStateOf,
  type SlackAutoSyncRowState,
} from "./slackAutoSyncRows.ts";

/**
 * The channels of a connected Slack workspace (`slack_channels`), which
 * people who connected their own Slack account are in each
 * (`slack_channel_members`), the events that keep them in step between
 * reads, and the Channels tab. Reading them from Slack, and the read's
 * state (`slack_channel_reads`), is `slackChannelReads.ts`; the links
 * between them and Zeke's channels are `slackLinks.ts`.
 *
 * The events (`applySlackChannelEvent`) keep the rows in step between
 * reads: a rename, an archive, a delete, a share, a channel id that
 * changed, a channel made private, and connected people joining or
 * leaving.
 *
 * A linked Slack channel that becomes private while its Zeke channel is
 * public is unlinked in the same write that learns it, a read's page or
 * the event ({@link unlinkNowPrivateLinks}): copying it on would show a
 * private channel to everyone who can join the public one. The link
 * keeps why (`unlinked_reason`), for the Channels tab to say.
 *
 * Who sees a private Slack channel: for everyone, owners and admins
 * included, the Channels tab, its count and the link dialog list a
 * private Slack channel only when the person's own connected Slack account
 * is in it in Slack (a `slack_channel_members` row of their Slack user),
 * or when it is linked to a Zeke channel they are in. Only someone in it
 * in Slack can link it (`slackLinks.ts`).
 *
 * Exception to design decision 1 (an operation on a workspace's data
 * takes a `WorkspaceMember`), acting only on our own rows:
 * {@link applySlackChannelEvent} acts for a signed Slack event, whose
 * team only finds the connected row. It answers ids only.
 *
 * Every write that changes these rows takes the workspace's Slack lock
 * (`lockSlackOf`) first, after the actor's member row if any, then the
 * `slack_channel_reads` row and `slack_channel_person_reads` rows,
 * `slack_channels` rows, `slack_channel_departures` and
 * `slack_channel_members` rows, and last `slack_links` rows, in that
 * order (the one list in the header of `slackConnections.ts`). An event
 * decides everything it will write first, then writes in that order
 * (`applySlackChannelEvent`). The one write of membership rows without
 * the Slack lock is {@link forgetSlackMembershipsOf}, which only deletes,
 * after the accounts that ended and before the links.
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
  /**
   * Slack's `created` (whole seconds, Slack's clock) and `creator` (a
   * Slack user id), when the answer said: auto-sync's "new"
   * (`slackAutoSync.ts`). Left out, the row keeps what it had.
   */
  readonly createdSeconds?: number | null;
  readonly creatorSlackUserId?: string | null;
}

/**
 * Why an active link needs attention, worked out from our rows when it is
 * read, in this order: the Slack channel was deleted, it is archived, the
 * last complete read did not see it, its newest message could not be read
 * when it was linked (the hourly sweep tries again), or nobody who
 * connected their own Slack account is in it (so Slack sends Zeke none of
 * its events).
 */
export type SlackLinkAttention = "deleted" | "archived" | "unreadable" | "not-read" | "no-member";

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
    /** How its history copy stands (`historyBand.ts`), or `null` for none. */
    readonly history: SlackHistoryStatus | null;
    /**
     * Where the Zeke Sync bot stands in it ({@link slackBotStateOf}), only
     * when asked for (`SLACK_BOT=on`) and the workspace's bot is ready.
     */
    readonly bot?: SlackBotChannelState;
    /**
     * The person asking may press "Add Zeke Sync": an owner or admin, the
     * bot not in it, and for a private channel their own connected account
     * in it with a scope that invites. Only beside `bot`.
     */
    readonly canAddBot?: true;
    /** Latest Slack Connect external invite sent from Zeke; left out when none exists. */
    readonly sharedInvite?: SlackSharedInviteDetails;
  } | null;
  /**
   * For a channel with no active link: why Zeke turned its link off
   * (it became private in Slack while linked to a public channel), or
   * `null` when nobody did.
   */
  readonly unlinkedReason: SlackUnlinkReason | null;
  /**
   * What auto-sync did with it, while the tab has something to say: held
   * because its name is taken, or linked by auto-sync, while that link is
   * on (`slackAutoSyncRows.ts`). Left out otherwise.
   */
  readonly autoSync?: SlackAutoSyncRowState;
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

/** A Slack id as Zeke keeps it: Slack's are short uppercase words. */
const slackIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether `id` can be a Slack id: anything else matches nothing and is never sent. */
export const isSlackIdShape = (id: string) => slackIdPattern.test(id);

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
  const name = cleanSlackText(channel.name, slackChannelNameMaxLength) || channel.slackChannelId;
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
    slackCreatedAt: createdAtOf(channel.createdSeconds),
    creatorSlackUserId:
      channel.creatorSlackUserId !== undefined &&
      channel.creatorSlackUserId !== null &&
      isSlackIdShape(channel.creatorSlackUserId)
        ? channel.creatorSlackUserId
        : null,
  };
};

/**
 * Slack's `created` as a time Postgres keeps, or `null` for none or
 * nonsense (not a whole number of seconds, or past the year 3000).
 */
const createdAtOf = (seconds: number | null | undefined) =>
  seconds === null ||
  seconds === undefined ||
  !Number.isSafeInteger(seconds) ||
  seconds <= 0 ||
  seconds > maxEventSeconds
    ? null
    : new Date(seconds * 1000);

/** What {@link upsertChannels} wrote, and what it means for the links. */
export interface UpsertedChannels {
  /** The Slack ids of the rows written. */
  readonly written: ReadonlyArray<string>;
  /** Whether a linked Slack channel's name changed: the channel list shows it. */
  readonly linkedRenamed: boolean;
  /**
   * The linked Slack channels the page says are private now, for
   * {@link unlinkNowPrivateLinks} once the write's other rows are saved
   * (the lock order puts `slack_links` last).
   */
  readonly linkedPrivate: ReadonlyArray<string>;
}

const nothingUpserted: UpsertedChannels = { written: [], linkedRenamed: false, linkedPrivate: [] };

/**
 * Inserts or updates the channels of one page (one row per Slack id),
 * stamping them with the read. A page without a member count keeps the
 * count a page with one read. `readStartedAt` is when the page's read
 * started (Postgres' text of it, read under the lock): what an event said
 * since then wins over the page ({@link pageKeepsEvent}). Two statements:
 * the page's linked rows as they were, through the active links' index,
 * then the upsert.
 */
export const upsertChannels = (
  tx: Transaction,
  workspaceId: string,
  teamId: string,
  read: { readonly readId: string; readonly readStartedAt: string },
  input: ReadonlyArray<SlackChannelInput>,
): Effect.Effect<UpsertedChannels, DatabaseError> => {
  const { readId, readStartedAt } = read;
  const rows = new Map<string, NonNullable<ReturnType<typeof toChannelRow>>>();
  for (const channel of input) {
    const row = toChannelRow(workspaceId, teamId, readId, channel);
    if (row !== undefined) {
      rows.set(row.slackChannelId, row);
    }
  }
  if (rows.size === 0) {
    return Effect.succeed(nothingUpserted);
  }
  return Effect.gen(function* () {
    const linked = yield* tx
      .select({ slackChannelId: slackChannels.slackChannelId, name: slackChannels.name })
      .from(slackLinks)
      .innerJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackLinks.workspaceId),
          eq(slackChannels.slackChannelId, slackLinks.slackChannelId),
        ),
      )
      .where(
        and(
          eq(slackLinks.workspaceId, workspaceId),
          eq(slackLinks.status, "active"),
          inArray(slackLinks.slackChannelId, [...rows.keys()]),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const written = yield* writeChannelRows(tx, [...rows.values()], readStartedAt);
    // The name stored now: a rename Slack's event said since the read started stays.
    const writtenNames = new Map(written.map((row) => [row.slackChannelId, row.name]));
    return {
      written: written.map((row) => row.slackChannelId),
      linkedRenamed: linked.some(
        (row) =>
          writtenNames.has(row.slackChannelId) && writtenNames.get(row.slackChannelId) !== row.name,
      ),
      linkedPrivate: linked
        .filter((row) => rows.get(row.slackChannelId)?.isPrivate === true)
        .map((row) => row.slackChannelId),
    };
  });
};

/**
 * Whether what an event said of a row (when `markedAt`, Zeke's clock)
 * wins over a page: the event came at or after the page's read started
 * (Zeke's clock too), so the page may have been fetched before the change;
 * a tie keeps the event. A private channel stays private, a deleted or
 * archived one so, a rename and a share or unshare stand, until a read
 * that started after the event says otherwise. A read an event makes due
 * starts strictly after its marks (`readStartsNow`), so it is such a read.
 */
const pageKeepsEvent = (markedAt: SQLWrapper, readStartedAt: string) =>
  sql`coalesce(${markedAt} >= ${readStartedAt}::timestamptz, false)`;

const writeChannelRows = (
  tx: Transaction,
  rows: ReadonlyArray<NonNullable<ReturnType<typeof toChannelRow>>>,
  readStartedAt: string,
) =>
  tx
    .insert(slackChannels)
    .values([...rows])
    .onConflictDoUpdate({
      target: [slackChannels.workspaceId, slackChannels.slackChannelId],
      set: {
        slackTeamId: sql`excluded.slack_team_id`,
        name: sql`case when ${pageKeepsEvent(slackChannels.renamedMarkedAt, readStartedAt)}
          then ${slackChannels.name} else excluded.name end`,
        isPrivate: sql`excluded.is_private or ${pageKeepsEvent(slackChannels.markedPrivateAt, readStartedAt)}`,
        isShared: sql`case when ${pageKeepsEvent(slackChannels.sharedMarkedAt, readStartedAt)}
          then ${slackChannels.isShared} else excluded.is_shared end`,
        isArchived: sql`case when ${pageKeepsEvent(slackChannels.archiveMarkedAt, readStartedAt)}
          then ${slackChannels.isArchived} else excluded.is_archived end`,
        isDeleted: sql`${slackChannels.isDeleted} and ${pageKeepsEvent(slackChannels.deletedMarkedAt, readStartedAt)}`,
        memberCount: sql`coalesce(excluded.member_count, ${slackChannels.memberCount})`,
        slackCreatedAt: sql`coalesce(excluded.slack_created_at, ${slackChannels.slackCreatedAt})`,
        creatorSlackUserId: sql`coalesce(excluded.creator_slack_user_id, ${slackChannels.creatorSlackUserId})`,
        readId: sql`excluded.read_id`,
        gone: false,
        updatedAt: sql`now()`,
      },
    })
    .returning({ slackChannelId: slackChannels.slackChannelId, name: slackChannels.name })
    .pipe(Effect.mapError(toDatabaseError));

/**
 * Inside a write that holds the workspace's Slack lock and found the Slack
 * channels `slackChannelIds` private: turns off each one's active link to
 * a public Zeke channel, keeping the Zeke channel and its messages as an
 * admin's unlink does, with `unlinked_reason` `now-private`. A private
 * Slack channel is only for the people in it, and anyone could join the
 * public channel. So its history copies still to do stop for good,
 * `failed` with `now-private`: no step copies more of it, even should the
 * pair be linked again. Two statements: the links through the active
 * links' index, then their copies through `slack_history_copies_link_idx`
 * (steps 12 and 13 of the lock order). Answers the Zeke channels unlinked.
 */
export const unlinkNowPrivateLinks = (
  tx: Transaction,
  workspaceId: string,
  slackChannelIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  Effect.gen(function* () {
    if (slackChannelIds.length === 0) {
      return [];
    }
    const unlinked = yield* tx
      .update(slackLinks)
      .set({ status: "unlinked", unlinkedAt: sql`now()`, unlinkedReason: "now-private" })
      .where(
        and(
          eq(slackLinks.workspaceId, workspaceId),
          eq(slackLinks.status, "active"),
          inArray(slackLinks.slackChannelId, [...slackChannelIds]),
          sql`exists (select 1 from ${slackChannels}
            where ${slackChannels.workspaceId} = ${slackLinks.workspaceId}
              and ${slackChannels.slackChannelId} = ${slackLinks.slackChannelId}
              and ${slackChannels.isPrivate})`,
          sql`exists (select 1 from ${channels}
            where ${channels.id} = ${slackLinks.channelId}
              and ${channels.workspaceId} = ${slackLinks.workspaceId}
              and ${channels.visibility} = 'public')`,
        ),
      )
      .returning({ id: slackLinks.id, channelId: slackLinks.channelId })
      .pipe(Effect.mapError(toDatabaseError));
    if (unlinked.length > 0) {
      yield* stopSlackHistoryCopies(
        tx,
        unlinked.map((link) => link.id),
        "now-private",
      );
    }
    return unlinked.map((link) => link.channelId);
  });

/**
 * When a read made due begins: the clock as the statement runs, plus a
 * microsecond. Marks use `now()`, their transaction's start, which comes
 * after Zeke received the event, so after the change in Slack. Every mark
 * this write made is earlier than the read's start, and so is every mark
 * another transaction committed before this statement, whenever that
 * transaction began; a mark earlier than the start records a change Slack
 * made before the read started, which the read's pages, fetched after,
 * already show. So the read's pages count over those marks
 * ({@link pageKeepsEvent} keeps an event's word only over a read that
 * started at or before it), and a mark at or after the start stays over
 * pages that may be older: the safe side. No lock is needed for this. A
 * read started at its own transaction's `now()` could start before a mark
 * another transaction, begun later but committed first, made: its pages
 * could never correct that mark, and a channel would stay private or
 * archived, or a person out of it, until the next day's read.
 */
export const readStartsNow = sql`clock_timestamp() + interval '1 microsecond'`;

/** A fresh read, from the first page of its first phase. */
export const freshRead = {
  due: true,
  readId: sql`gen_random_uuid()`,
  phase: "list" as const,
  cursor: null,
  memberSlackUserId: null,
  skipped: false,
  startedAt: readStartsNow,
};

/**
 * Makes a fresh read due, from the first page, even while one is under
 * way: the run holding the lease loses it, and its next save finds
 * another `read_id` and saves nothing. Slack's pause stays.
 */
export const restartChannelsRead = (tx: Transaction, workspaceId: string) =>
  tx
    .insert(slackChannelReads)
    .values({ workspaceId, due: true, phase: "list", startedAt: readStartsNow })
    .onConflictDoUpdate({
      target: slackChannelReads.workspaceId,
      set: { ...freshRead, leaseId: null, leaseUntil: null },
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Inside the transaction that connects the workspace to another Slack
 * workspace than before: the read starts afresh from the first page, and
 * every active link is turned off (a link to the old workspace's channel
 * never syncs). The old workspace's channels stay, unseen (only the
 * connected team's rows are shown, as after a disconnect), and so do
 * their `slack_messages` rows: deleting the channels here would cascade
 * through one map row per message in one statement. Their messages stay
 * ordinary Zeke messages (the authors' pass detaches their Slack people:
 * `forgetSlackPeopleOf`). What names the old workspace's people goes:
 * the per-person reads of channel membership, the record of who left
 * which channel, and who is in each channel (`slack_channel_person_reads`,
 * `slack_channel_departures`, `slack_channel_members`). In the lock
 * order: the read's rows, the departures, the memberships, then the
 * links and their history copies (`unlinked`). No channel row is
 * deleted, so none is locked.
 */
export const forgetSlackChannelsOf = (tx: Transaction, workspaceId: string) =>
  Effect.gen(function* () {
    yield* tx
      .insert(slackChannelReads)
      .values({ workspaceId, due: true, phase: "list", startedAt: readStartsNow })
      .onConflictDoUpdate({
        target: slackChannelReads.workspaceId,
        set: {
          ...freshRead,
          completedAt: null,
          leaseId: null,
          leaseUntil: null,
          pausedUntil: null,
        },
      });
    yield* tx
      .delete(slackChannelPersonReads)
      .where(eq(slackChannelPersonReads.workspaceId, workspaceId));
    yield* tx
      .delete(slackChannelDepartures)
      .where(eq(slackChannelDepartures.workspaceId, workspaceId));
    yield* tx.delete(slackChannelMembers).where(eq(slackChannelMembers.workspaceId, workspaceId));
    yield* clearAllSlackDmSyncsInTx(tx, workspaceId);
    const unlinked = yield* tx
      .update(slackLinks)
      .set({ status: "unlinked", unlinkedAt: sql`now()` })
      .where(and(eq(slackLinks.workspaceId, workspaceId), eq(slackLinks.status, "active")))
      .returning({ id: slackLinks.id });
    yield* stopSlackHistoryCopies(
      tx,
      unlinked.map((link) => link.id),
      "unlinked",
    );
  }).pipe(Effect.mapError(toDatabaseError));

/**
 * A channel event from Slack, as the server read it. Ids are lookup keys
 * only. `inPrivate` says Slack sent it as a private channel's event (a
 * `group_*` event, or the `group_archive` and `group_unarchive` message
 * subtypes): for a row stored as public, that alone says it became
 * private ({@link applySlackChannelEvent}).
 */
export type SlackChannelEvent =
  | {
      readonly kind: "renamed";
      readonly slackChannelId: string;
      readonly name: string;
      readonly inPrivate?: boolean;
    }
  | {
      readonly kind: "archived";
      readonly slackChannelId: string;
      readonly archived: boolean;
      readonly inPrivate?: boolean;
    }
  | { readonly kind: "deleted"; readonly slackChannelId: string; readonly inPrivate?: boolean }
  | { readonly kind: "shared"; readonly slackChannelId: string; readonly shared: boolean }
  | { readonly kind: "madePrivate" | "madePublic"; readonly slackChannelId: string }
  | { readonly kind: "idChanged"; readonly oldChannelId: string; readonly newChannelId: string }
  | {
      readonly kind: "memberJoined" | "memberLeft";
      readonly slackChannelId: string;
      readonly slackUserId: string;
      readonly inPrivate?: boolean;
    };

/** What an event changed, for the server to tell and read. */
export interface SlackChannelEventOutcome {
  readonly workspaceId: string;
  /** Whether the Channels tab or a linked channel shows something else now. */
  readonly changed: boolean;
  /**
   * Whether a read is due: the event named a channel Zeke does not know,
   * changed whether a channel is private, could not be ordered against
   * what Zeke holds, or someone joined or left a channel Zeke must look
   * at again (their own channels are read).
   */
  readonly readDue: boolean;
  /**
   * Whether what the channel list says of a channel's link changed: a
   * linked channel renamed or given a new id, a link turned off, or the
   * Zeke Sync bot joining or leaving a linked channel (`botPosts`; only
   * with `withBot`).
   */
  readonly linksChanged: boolean;
}

const channelOf = (workspaceId: string, slackChannelId: string) =>
  and(eq(slackChannels.workspaceId, workspaceId), eq(slackChannels.slackChannelId, slackChannelId));

/** Slack's `event_time` (whole seconds), or `null` when it did not say or said nonsense. */
const eventSecondsOf = (seconds: number | null | undefined) =>
  seconds === null ||
  seconds === undefined ||
  !Number.isSafeInteger(seconds) ||
  seconds <= 0 ||
  seconds > maxEventSeconds
    ? null
    : seconds;

/**
 * The latest `event_time` Zeke believes (the year 3000): Postgres'
 * `to_timestamp` refuses values far past it, and nothing Slack sends is
 * that late. Anything later counts as undated, which takes the safe side.
 */
const maxEventSeconds = 32_503_680_000;

/**
 * Where an event Slack dispatched at `event` seconds stands against the
 * newest event of its kind Zeke holds (`stored`, Slack's clock too):
 * `older` only when both are known and it is strictly older; `tie` in the
 * same second, whose order nobody can know; `unknown` when the event did
 * not say when. Slack's clock is never compared with Zeke's.
 */
type EventOrder = "older" | "tie" | "newer" | "unknown";

const orderOf = (event: number | null, stored: number | null): EventOrder => {
  if (event === null) return "unknown";
  if (stored === null || event > stored) return "newer";
  return event === stored ? "tie" : "older";
};

/** A stored Slack-clock time as whole seconds, read back as a number. */
const secondsOf = (column: SQLWrapper) => sql<number | null>`extract(epoch from ${column})::float8`;

/** A Slack-clock column moved forward to the event's time, when it said one. */
const newestTime = (column: SQLWrapper, eventTime: SQL | null) =>
  eventTime === null ? sql`${column}` : sql`greatest(${column}, ${eventTime})`;

/** A number Postgres answered as float8, or `null`. */
const asSeconds = (value: number | string | null) => (value === null ? null : Number(value));

/**
 * What an event will write, gathered first so the writes run in the lock
 * order of the header of `slackConnections.ts`: the read's row, the
 * person reads, the channels, the departures and memberships, the links.
 */
interface EventPlan {
  /** `restart`: a fresh read from the first page; `due`: a read due, one under way keeps its place. */
  read: "none" | "due" | "restart";
  readonly personReads: Set<string>;
  /** Each answers whether it changed something shown. */
  readonly channelWrites: Array<Effect.Effect<boolean, DatabaseError>>;
  readonly memberWrites: Array<Effect.Effect<boolean, DatabaseError>>;
  /** The Slack channels found private: their public links go last. */
  readonly privateIds: Array<string>;
  /** Step 12b (`slack_shared_invites`): answers whether an invite state changed. */
  readonly sharedInviteWrites: Array<Effect.Effect<boolean, DatabaseError>>;
  /** Auto-sync's rows (`slack_auto_syncs`), the last step of the lock order. */
  readonly autoSyncWrites: Array<Effect.Effect<void, DatabaseError>>;
  changed: boolean;
  linksChanged: boolean;
}

/**
 * One channel event for the Zeke workspace connected to Slack workspace
 * `teamId` (the event's team only finds the connected row), in one
 * transaction under the Slack lock. `eventTime` is the envelope's
 * `event_time`, when Slack dispatched it (whole seconds;
 * https://docs.slack.dev/apis/events-api/). It is compared only with the
 * `*_event_time` columns, which hold Slack's clock too; the `*_marked_at`
 * columns and every read's start are Zeke's clock, compared only with each
 * other.
 *
 * The rule throughout: when two things tie, or their order cannot be
 * known, take the safe side (not in the channel, private, deleted,
 * archived) and make a read due, which says what is true. Never resolve a
 * doubt towards "is in", "is public" or "is linkable". Each kind is a few
 * statements by the channel's unique key:
 *
 * - Any event Slack sent as a private channel's (`inPrivate`) makes a
 *   row held as public private: a channel made private with nobody
 *   connected in it sends no convert message, and its next event is the
 *   first Zeke hears of it. Not when Slack dispatched it strictly before
 *   the newest `channel_convert_to_public` it sent (`public_event_time`):
 *   it is from while the channel was still private. In the same second it
 *   counts. For a row held private it refreshes the mark
 *   (`marked_private_at`), so a page fetched while the channel was public
 *   never saves it public. A row that was public, an event in the same
 *   second as that conversion, or an undated one, also starts a fresh read
 *   after the mark, which may make the row public again; a strictly newer
 *   one is evidence and starts none.
 * - `madePrivate`: the row turns private, and its active link to a public
 *   Zeke channel is turned off ({@link unlinkNowPrivateLinks}), unless
 *   Slack dispatched it strictly before the newest conversion to public.
 *   A fresh read starts, after the mark ({@link readStartsNow}), so a
 *   wrong mark is corrected by it.
 * - `madePublic`, an unarchive: only a fresh read, which makes the row
 *   public or unarchived once Slack confirms it; the event notes its time
 *   (`public_event_time`, `unarchive_event_time`). The event alone never
 *   shows a private channel to everyone or makes an archived one linkable.
 * - an archive, `deleted`: the row archived or deleted at once, noting
 *   when (`archive_marked_at`, `deleted_marked_at`), so a page whose read
 *   started before cannot undo it. An archive dispatched strictly before
 *   the newest unarchive changes nothing; one in the same second, or
 *   undated, archives and starts a fresh read.
 * - `renamed`, `shared`: the row's field, noting when on both clocks
 *   (`renamed_marked_at` and `renamed_event_time`, `shared_*`). One
 *   dispatched strictly before the newest of its kind changes nothing; one
 *   in the same second, or undated, starts a fresh read, and a share's
 *   doubt keeps the row shared.
 * - An unknown channel makes a read due (a channel created since, or a
 *   private one someone connected was just added to).
 * - `idChanged` (Slack Connect gives a private channel a new id when its
 *   share starts; "This event is only sent for private channels your app
 *   has access to", https://docs.slack.dev/reference/events/channel_id_changed):
 *   both rows turn private, a fresh read starts, and so does a read of
 *   each connected person in or once in either; then
 *   {@link mergeChannelIds}.
 * - `memberJoined` and `memberLeft`, only for someone connected now. A
 *   leave deletes their membership and notes the departure
 *   (`slack_channel_departures`), unless Slack dispatched it strictly
 *   before the join that last added them (`joined_event_time`) or a leave
 *   already noted while they are back in (a leave delivered late, or sent
 *   again): then it changes nothing but reads their own channels. A leave
 *   in the same second as their join, or one that cannot be ordered
 *   against their membership, wins, and reads their own channels. A join
 *   adds them, noting when, unless Slack dispatched it at or before their
 *   last leave of that channel, or either is undated (a join delivered
 *   late, after the leave): then their own channels are read instead. A
 *   join to a channel Zeke does not know makes a read due; to a linked
 *   channel, or one the last read did not see (`gone`), it reads the
 *   joiner's own channels, which say whether it is private now.
 * - `memberJoined` and `memberLeft` of the Zeke Sync bot (with `withBot`,
 *   `SLACK_BOT=on`: the Slack user of the workspace's bot while it is
 *   `ready`; with it off, or any other bot user, it is no
 *   connected account and changes nothing, as before the bot): its
 *   `bot_member` columns, ordered by `bot_member_event_time`, with the
 *   same doubt rule. A join in the same second as its newest membership
 *   event, or undated, never puts it in: a read is due. A leave takes it
 *   out and notes it was taken out (`bot_removed_at`).
 *
 * Group events reach Zeke only through someone who connected their own
 * account and is in the channel, or, with `SLACK_BOT=on`, through the
 * Zeke Sync bot in it: a private channel with neither sends nothing,
 * which the Channels tab says (`no-member`).
 *
 * `undefined` when no workspace is connected to that team.
 */
export const applySlackChannelEvent = (input: {
  readonly teamId: string;
  readonly event: SlackChannelEvent;
  readonly eventTime?: number | null;
  /**
   * `SLACK_BOT=on`: the ready bot's joins and leaves are its own. Off (the
   * default), its Slack user is a stranger's, as before the bot.
   */
  readonly withBot?: boolean;
}): Effect.Effect<SlackChannelEventOutcome | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { event } = input;
    const seconds = eventSecondsOf(input.eventTime);
    const eventTime = seconds === null ? null : sql`to_timestamp(${seconds})`;
    const newest = (column: SQLWrapper) => newestTime(column, eventTime);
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
          .select({
            workspaceId: slackWorkspaces.workspaceId,
            // The Zeke Sync bot's Slack user, only while its bot is ready.
            readyBotUserId: sql<
              string | null
            >`case when ${slackWorkspaces.botState} = 'ready' then ${slackWorkspaces.botUserId} end`,
          })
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
        const { workspaceId, readyBotUserId } = connected;
        yield* lockSlackOf(tx, workspaceId);

        const plan: EventPlan = {
          read: "none",
          personReads: new Set(),
          channelWrites: [],
          memberWrites: [],
          privateIds: [],
          sharedInviteWrites: [],
          autoSyncWrites: [],
          changed: false,
          linksChanged: false,
        };
        const wantRead = (read: "due" | "restart") => {
          if (plan.read !== "restart") plan.read = read;
        };
        const setField = (slackChannelId: string, set: PgUpdateSetSource<typeof slackChannels>) =>
          tx
            .update(slackChannels)
            .set({ ...set, updatedAt: sql`now()` })
            .where(channelOf(workspaceId, slackChannelId))
            .returning({ id: slackChannels.id })
            .pipe(
              Effect.mapError(toDatabaseError),
              Effect.map((rows) => rows.length > 0),
            );
        /** The row's facts the decisions read: no lock (the Slack lock is held). */
        const stateOf = (slackChannelId: string) =>
          tx
            .select({
              isPrivate: slackChannels.isPrivate,
              gone: slackChannels.gone,
              publicEventTime: secondsOf(slackChannels.publicEventTime),
              unarchiveEventTime: secondsOf(slackChannels.unarchiveEventTime),
              renamedEventTime: secondsOf(slackChannels.renamedEventTime),
              sharedEventTime: secondsOf(slackChannels.sharedEventTime),
              botMemberEventTime: secondsOf(slackChannels.botMemberEventTime),
              linked: sql<boolean>`exists (select 1 from ${slackLinks}
                where ${slackLinks.workspaceId} = ${slackChannels.workspaceId}
                  and ${slackLinks.slackChannelId} = ${slackChannels.slackChannelId}
                  and ${slackLinks.status} = 'active')`,
            })
            .from(slackChannels)
            .where(channelOf(workspaceId, slackChannelId))
            .pipe(
              Effect.mapError(toDatabaseError),
              Effect.map(([row]) =>
                row === undefined
                  ? undefined
                  : {
                      ...row,
                      publicEventTime: asSeconds(row.publicEventTime),
                      unarchiveEventTime: asSeconds(row.unarchiveEventTime),
                      renamedEventTime: asSeconds(row.renamedEventTime),
                      sharedEventTime: asSeconds(row.sharedEventTime),
                      botMemberEventTime: asSeconds(row.botMemberEventTime),
                    },
              ),
            );
        /**
         * The row private, noting when, so no page of a read started before
         * makes it public. `restart` also starts a fresh read after the
         * mark, which may make the row public again: for a mark that may be
         * wrong (a doubt), and for a row that was public. A mark that is
         * evidence (an event strictly newer than the conversion to public)
         * starts none, so joins and leaves one after another never starve a
         * read. Its public link goes last.
         */
        const makePrivate = (slackChannelId: string, wasPublic: boolean, restart: boolean) => {
          if (restart || wasPublic) wantRead("restart");
          // Shown changed only when it was public: a fresh mark alone shows nothing.
          plan.channelWrites.push(
            setField(slackChannelId, { isPrivate: true, markedPrivateAt: sql`now()` }).pipe(
              Effect.as(false),
            ),
          );
          plan.privateIds.push(slackChannelId);
          plan.changed ||= wasPublic;
        };

        const slackChannelId = event.kind === "idChanged" ? undefined : event.slackChannelId;
        const row = slackChannelId === undefined ? undefined : yield* stateOf(slackChannelId);

        /**
         * The bot joined or left the channel (`slackBotMembership.ts` says
         * the rules), ordered against its newest membership event
         * (`bot_member_event_time`). One Slack dispatched strictly before
         * it changes nothing. A join strictly newer puts the bot in (no
         * longer taken out); one in the same second, or undated, is no
         * evidence: a read is due, which reads the bot's own channels at
         * its end. A leave takes it out and notes the removal, and in the
         * same second, or undated, also makes a read due.
         */
        const planBotMembership = (kind: "memberJoined" | "memberLeft", botChannelId: string) => {
          if (row === undefined) {
            wantRead("due");
            return;
          }
          const order = orderOf(seconds, row.botMemberEventTime);
          if (order === "older") return;
          const doubt = order === "tie" || order === "unknown";
          if (kind === "memberJoined") {
            if (doubt) {
              wantRead("due");
              return;
            }
            plan.channelWrites.push(
              setField(botChannelId, {
                botMember: true,
                botMemberEventTime: newest(slackChannels.botMemberEventTime),
                botMemberMarkedAt: sql`now()`,
                botRemovedAt: null,
              }),
            );
            // The channel list's `botPosts` says where the bot is.
            plan.linksChanged ||= row.linked;
            return;
          }
          if (doubt) wantRead("due");
          plan.channelWrites.push(
            setField(botChannelId, {
              botMember: false,
              botMemberEventTime: newest(slackChannels.botMemberEventTime),
              botMemberMarkedAt: sql`now()`,
              botRemovedAt: sql`coalesce(${slackChannels.botRemovedAt}, now())`,
            }),
          );
          plan.linksChanged ||= row.linked;
        };
        // A private channel's event, unless Slack dispatched it before the
        // channel was last made public.
        if (
          slackChannelId !== undefined &&
          row !== undefined &&
          "inPrivate" in event &&
          event.inPrivate
        ) {
          const order = orderOf(seconds, row.publicEventTime);
          // Older than its conversion to public: from before it, nothing.
          // Newer: it is private now, a mark (a page fetched while it was
          // public must not save it public). In the same second, or
          // undated: a mark and a fresh read, which says which is true.
          if (order !== "older") {
            makePrivate(slackChannelId, !row.isPrivate, order === "tie" || order === "unknown");
          }
        }

        switch (event.kind) {
          case "renamed": {
            const name = cleanSlackText(event.name, slackChannelNameMaxLength);
            if (name === "") break;
            if (row === undefined) {
              wantRead("due");
              break;
            }
            const order = orderOf(seconds, row.renamedEventTime);
            if (order === "older") break;
            if (order === "tie" || order === "unknown") wantRead("restart");
            plan.channelWrites.push(
              setField(event.slackChannelId, {
                name,
                renamedMarkedAt: sql`now()`,
                renamedEventTime: newest(slackChannels.renamedEventTime),
              }),
            );
            plan.changed = true;
            plan.linksChanged ||= row.linked;
            break;
          }
          case "archived": {
            if (row === undefined) {
              wantRead("due");
              break;
            }
            if (!event.archived) {
              // Only a read unarchives: Slack confirms it there.
              wantRead("restart");
              if (eventTime !== null) {
                plan.channelWrites.push(
                  setField(event.slackChannelId, {
                    unarchiveEventTime: newest(slackChannels.unarchiveEventTime),
                  }).pipe(Effect.as(false)),
                );
              }
              break;
            }
            const sinceUnarchive = orderOf(seconds, row.unarchiveEventTime);
            if (sinceUnarchive === "older") break;
            // Archived either way; with no order against the unarchive, a
            // fresh read says which came last.
            if (sinceUnarchive === "tie" || sinceUnarchive === "unknown") wantRead("restart");
            plan.channelWrites.push(
              setField(event.slackChannelId, { isArchived: true, archiveMarkedAt: sql`now()` }),
            );
            plan.changed = true;
            break;
          }
          case "deleted":
            if (row !== undefined) {
              plan.channelWrites.push(
                setField(event.slackChannelId, { isDeleted: true, deletedMarkedAt: sql`now()` }),
              );
              plan.changed = true;
            }
            break;
          case "shared": {
            if (row === undefined) {
              wantRead("due");
              break;
            }
            const order = orderOf(seconds, row.sharedEventTime);
            if (order === "older") break;
            const doubt = order === "tie" || order === "unknown";
            if (doubt) wantRead("restart");
            plan.channelWrites.push(
              setField(event.slackChannelId, {
                // A doubt keeps it shared until the read says.
                isShared: doubt || event.shared,
                sharedMarkedAt: sql`now()`,
                sharedEventTime: newest(slackChannels.sharedEventTime),
              }),
            );
            if (event.shared) {
              plan.sharedInviteWrites.push(
                acceptSharedInvitesForChannelInTx(tx, workspaceId, event.slackChannelId),
              );
            }
            plan.changed = true;
            break;
          }
          case "madePrivate":
            if (row === undefined) {
              wantRead("restart");
              break;
            }
            if (orderOf(seconds, row.publicEventTime) === "older") break;
            // A fresh read even for a row held private: it may be public in truth.
            makePrivate(event.slackChannelId, !row.isPrivate, true);
            break;
          case "madePublic":
            wantRead("restart");
            // Still private here: only the read makes it public.
            if (row !== undefined && eventTime !== null) {
              plan.channelWrites.push(
                setField(event.slackChannelId, {
                  publicEventTime: newest(slackChannels.publicEventTime),
                }).pipe(Effect.as(false)),
              );
            }
            break;
          case "idChanged": {
            const bothIds = [event.oldChannelId, event.newChannelId];
            const eitherId = sql.join(
              bothIds.map((id) => sql`${id}`),
              sql`, `,
            );
            // Who is or was in either: their own channels say where they are now.
            const people = yield* tx
              .execute<{ slack_user_id: string }>(
                sql`select ${slackChannelMembers.slackUserId} as slack_user_id
                  from ${slackChannelMembers}
                  where ${slackChannelMembers.workspaceId} = ${workspaceId}
                    and ${slackChannelMembers.slackChannelId} in (${eitherId})
                  union
                  select ${slackChannelDepartures.slackUserId}
                  from ${slackChannelDepartures}
                  where ${slackChannelDepartures.workspaceId} = ${workspaceId}
                    and ${slackChannelDepartures.slackChannelId} in (${eitherId})`,
              )
              .pipe(Effect.mapError(toDatabaseError));
            for (const person of people.rows) {
              plan.personReads.add(person.slack_user_id);
            }
            wantRead("restart");
            plan.privateIds.push(...bothIds);
            // It writes steps 10 to 12 itself (channels, departures and
            // memberships, links): no member write may follow it, and none
            // is planned for this kind.
            plan.channelWrites.push(
              mergeChannelIds(tx, workspaceId, event).pipe(
                Effect.map((merged) => {
                  plan.linksChanged ||= merged.linksChanged;
                  return merged.changed;
                }),
              ),
            );
            plan.autoSyncWrites.push(moveAutoSyncRow(tx, workspaceId, event));
            break;
          }
          case "memberJoined":
          case "memberLeft": {
            const { slackUserId } = event;
            if (event.kind === "memberJoined" && seconds !== null) {
              // Auto-sync's rule for the connecting person's own joins.
              plan.autoSyncWrites.push(
                noteConnectorJoin(tx, workspaceId, event.slackChannelId, slackUserId, seconds),
              );
            }
            if (
              input.withBot === true &&
              readyBotUserId !== null &&
              slackUserId === readyBotUserId
            ) {
              // The Zeke Sync bot (only while ready): its own columns.
              planBotMembership(event.kind, event.slackChannelId);
              break;
            }
            const [account] = yield* tx
              .select({ slackUserId: slackAccounts.slackUserId })
              .from(slackAccounts)
              .where(
                and(
                  eq(slackAccounts.workspaceId, workspaceId),
                  eq(slackAccounts.slackUserId, slackUserId),
                  eq(slackAccounts.status, "connected"),
                  eq(slackAccounts.slackTeamId, input.teamId),
                ),
              )
              .pipe(Effect.mapError(toDatabaseError));
            if (account === undefined) break;
            const ofPerson = (table: typeof slackChannelMembers | typeof slackChannelDepartures) =>
              and(
                eq(table.workspaceId, workspaceId),
                eq(table.slackChannelId, event.slackChannelId),
                eq(table.slackUserId, slackUserId),
              );
            const [departure] = yield* tx
              .select({ leftEventTime: secondsOf(slackChannelDepartures.leftEventTime) })
              .from(slackChannelDepartures)
              .where(ofPerson(slackChannelDepartures))
              .pipe(Effect.mapError(toDatabaseError));
            const leftEventTime =
              departure === undefined ? null : asSeconds(departure.leftEventTime);
            if (event.kind === "memberLeft") {
              const [membership] = yield* tx
                .select({ joinedEventTime: secondsOf(slackChannelMembers.joinedEventTime) })
                .from(slackChannelMembers)
                .where(ofPerson(slackChannelMembers))
                .pipe(Effect.mapError(toDatabaseError));
              if (membership !== undefined) {
                const sinceJoin = orderOf(seconds, asSeconds(membership.joinedEventTime));
                const sinceLeave =
                  departure === undefined ? "newer" : orderOf(seconds, leftEventTime);
                if (sinceJoin === "older" || sinceLeave === "older") {
                  // In again since this leave: it came late, or Slack sent it again.
                  plan.personReads.add(slackUserId);
                  break;
                }
                // A join in the same second, or no order at all: the leave wins.
                if (
                  sinceJoin === "tie" ||
                  sinceJoin === "unknown" ||
                  membership.joinedEventTime === null
                ) {
                  plan.personReads.add(slackUserId);
                }
              }
              // Whether this leave takes them out of the channel, as Zeke holds it.
              const wasIn = membership !== undefined;
              plan.memberWrites.push(
                Effect.gen(function* () {
                  // Noted first: no page or late join older than this puts them back.
                  yield* tx
                    .insert(slackChannelDepartures)
                    .values({
                      workspaceId,
                      slackChannelId: event.slackChannelId,
                      slackUserId,
                      leftAt: sql`now()`,
                      leftEventTime: eventTime,
                    })
                    .onConflictDoUpdate({
                      target: [
                        slackChannelDepartures.workspaceId,
                        slackChannelDepartures.slackChannelId,
                        slackChannelDepartures.slackUserId,
                      ],
                      set: {
                        // Only a leave that took them out, or one Slack
                        // dispatched strictly after the one noted, moves its
                        // time: a retried or duplicated leave must not make
                        // it newer than a join since (someone added back by
                        // hand to a channel auto-sync made).
                        leftAt: wasIn
                          ? sql`now()`
                          : sql`case when excluded.left_event_time > ${slackChannelDepartures.leftEventTime}
                                or (${slackChannelDepartures.leftEventTime} is null
                                  and excluded.left_event_time is not null)
                              then now() else ${slackChannelDepartures.leftAt} end`,
                        leftEventTime: sql`greatest(${slackChannelDepartures.leftEventTime}, excluded.left_event_time)`,
                      },
                    })
                    .pipe(Effect.mapError(toDatabaseError));
                  const left = yield* tx
                    .delete(slackChannelMembers)
                    .where(ofPerson(slackChannelMembers))
                    .returning({ slackUserId: slackChannelMembers.slackUserId })
                    .pipe(Effect.mapError(toDatabaseError));
                  return left.length > 0;
                }),
              );
              break;
            }
            if (row === undefined) {
              wantRead("due");
              break;
            }
            // Dispatched at or before their last leave, or either undated:
            // the leave wins, and Slack's own list of their channels says.
            if (
              departure !== undefined &&
              (leftEventTime === null || orderOf(seconds, leftEventTime) !== "newer")
            ) {
              plan.personReads.add(slackUserId);
              break;
            }
            // It may have turned private unseen: their own channels say.
            if (row.linked || row.gone) {
              plan.personReads.add(slackUserId);
            }
            plan.memberWrites.push(
              tx
                .insert(slackChannelMembers)
                .values({
                  workspaceId,
                  slackChannelId: event.slackChannelId,
                  slackUserId,
                  seenAt: sql`now()`,
                  joinedEventTime: eventTime,
                })
                .onConflictDoUpdate({
                  target: [
                    slackChannelMembers.workspaceId,
                    slackChannelMembers.slackChannelId,
                    slackChannelMembers.slackUserId,
                  ],
                  set: {
                    seenAt: sql`now()`,
                    joinedEventTime: sql`greatest(${slackChannelMembers.joinedEventTime}, excluded.joined_event_time)`,
                  },
                })
                // `xmax` is 0 only for a row this statement inserted.
                .returning({ inserted: sql<boolean>`(xmax = 0)` })
                .pipe(
                  Effect.mapError(toDatabaseError),
                  Effect.map((rows) => rows[0]?.inserted === true),
                ),
            );
            break;
          }
        }

        // The writes, in the lock order.
        if (plan.read === "restart") {
          yield* restartChannelsRead(tx, workspaceId);
        } else if (plan.read === "due") {
          yield* markDue(tx, workspaceId);
        }
        for (const slackUserId of [...plan.personReads].toSorted()) {
          yield* markPersonReadDue(tx, workspaceId, slackUserId);
        }
        let changed = plan.changed;
        for (const write of [...plan.channelWrites, ...plan.memberWrites]) {
          changed = (yield* write) || changed;
        }
        const unlinked = yield* unlinkNowPrivateLinks(tx, workspaceId, plan.privateIds);
        let sharedInviteChanged = false;
        for (const write of plan.sharedInviteWrites) {
          sharedInviteChanged = (yield* write) || sharedInviteChanged;
        }
        for (const write of plan.autoSyncWrites) {
          yield* write;
        }
        return {
          workspaceId,
          changed: changed || unlinked.length > 0 || sharedInviteChanged,
          readDue: plan.read !== "none" || plan.personReads.size > 0,
          linksChanged: plan.linksChanged || unlinked.length > 0 || sharedInviteChanged,
        };
      }),
    );
  }).pipe(Effect.withSpan("applySlackChannelEvent"));

/**
 * Inside a channel event, last (`slack_auto_syncs` is the last step of the
 * lock order): Slack said `slackUserId` joined the channel at `seconds`
 * (`event_time`). When they are the person who connected the workspace,
 * through their own connected account, auto-sync is on, and the join came
 * strictly after the second auto-sync started from (the later of
 * `connected_at` and `auto_sync_since`, so a join in that same second, of
 * unknown order, does not count), a `joined` row notes it, for a channel
 * Zeke does not know yet too (`slackAutoSync.ts` links it once the channel
 * is read and they are in it). A row already there stays as it is, but
 * a `joined` note takes a later join's time: a rejoin after the switch
 * was turned on again counts. One
 * statement through the workspace's and the accounts' primary keys.
 */
const noteConnectorJoin = (
  tx: Transaction,
  workspaceId: string,
  slackChannelId: string,
  slackUserId: string,
  seconds: number,
) =>
  tx
    .execute(
      sql`insert into ${slackAutoSyncs}
          (workspace_id, slack_channel_id, state, reason, joined_event_time)
        select ${slackWorkspaces.workspaceId}, ${slackChannelId}, 'joined', 'connector', to_timestamp(${seconds})
        from ${slackWorkspaces}
        join ${slackAccounts}
          on ${slackAccounts.workspaceId} = ${slackWorkspaces.workspaceId}
          and ${slackAccounts.userId} = ${slackWorkspaces.connectedBy}
          and ${slackAccounts.status} = 'connected'
          and ${slackAccounts.slackTeamId} = ${slackWorkspaces.slackTeamId}
        where ${slackWorkspaces.workspaceId} = ${workspaceId}
          and ${slackWorkspaces.status} = 'connected'
          and ${slackWorkspaces.autoSync}
          and ${slackAccounts.slackUserId} = ${slackUserId}
          and to_timestamp(${seconds}) > ${autoSyncStart}
        on conflict (workspace_id, slack_channel_id) do update
          set joined_event_time = excluded.joined_event_time, updated_at = now()
          where ${slackAutoSyncs.state} = 'joined'
            and excluded.joined_event_time > coalesce(${slackAutoSyncs.joinedEventTime}, '-infinity')`,
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * How much a row of `slack_auto_syncs` says, for a channel id change that
 * finds one under each id: an Undo or a dismissal (never synced again)
 * over a link made, a link over a held channel, a held channel over a
 * `joined` note.
 */
const autoSyncRank = (state: string) => {
  switch (state) {
    case "removing":
    case "removed":
    case "skipped":
      return 3;
    case "synced":
    case "linked":
      return 2;
    case "held":
      return 1;
    default:
      return 0;
  }
};

/**
 * Inside a channel id change, last: auto-sync's row of the old id becomes
 * the new id's. When the new id has one too, the one that says more stays
 * ({@link autoSyncRank}; the new id's on a tie) and the other goes: one
 * Slack channel, one row, and an undone or dismissed channel never syncs
 * again because its id changed. One read and at most two writes by the
 * rows' unique key.
 */
const moveAutoSyncRow = (
  tx: Transaction,
  workspaceId: string,
  event: { readonly oldChannelId: string; readonly newChannelId: string },
) =>
  Effect.gen(function* () {
    const rows = yield* tx
      .select({ slackChannelId: slackAutoSyncs.slackChannelId, state: slackAutoSyncs.state })
      .from(slackAutoSyncs)
      .where(
        and(
          eq(slackAutoSyncs.workspaceId, workspaceId),
          inArray(slackAutoSyncs.slackChannelId, [event.oldChannelId, event.newChannelId]),
        ),
      );
    const old = rows.find((row) => row.slackChannelId === event.oldChannelId);
    if (old === undefined) {
      return;
    }
    const taken = rows.find((row) => row.slackChannelId === event.newChannelId);
    const oldStays = taken === undefined || autoSyncRank(old.state) > autoSyncRank(taken.state);
    if (!oldStays) {
      yield* tx
        .delete(slackAutoSyncs)
        .where(
          and(
            eq(slackAutoSyncs.workspaceId, workspaceId),
            eq(slackAutoSyncs.slackChannelId, event.oldChannelId),
          ),
        );
      return;
    }
    if (taken !== undefined) {
      yield* tx
        .delete(slackAutoSyncs)
        .where(
          and(
            eq(slackAutoSyncs.workspaceId, workspaceId),
            eq(slackAutoSyncs.slackChannelId, event.newChannelId),
          ),
        );
    }
    yield* tx
      .update(slackAutoSyncs)
      .set({ slackChannelId: event.newChannelId, updatedAt: sql`now()` })
      .where(
        and(
          eq(slackAutoSyncs.workspaceId, workspaceId),
          eq(slackAutoSyncs.slackChannelId, event.oldChannelId),
        ),
      );
  }).pipe(Effect.mapError(toDatabaseError));

/**
 * Inside {@link mergeChannelIds}: the row that stays keeps the Zeke Sync
 * bot's removal noted on the other one: one Slack channel, and someone
 * took the bot out of it.
 */
const keepRemovalOf = (other: { readonly botRemovedAt: string | null } | undefined) =>
  other === undefined || other.botRemovedAt === null
    ? {}
    : {
        botRemovedAt: sql`coalesce(${slackChannels.botRemovedAt}, ${other.botRemovedAt}::timestamptz)`,
      };

/**
 * `idChanged`, inside the event's transaction, after the read and the
 * person reads it makes due: both rows turn private, then the row of the
 * old id takes the new one. When a read already stored the new id:
 *
 * - with no link at all, that row goes first (its members with it) and
 *   the old one moves, as above;
 * - otherwise both rows are one Slack channel now: the older active link
 *   stays (by `linked_at`, then id), the other is turned off, and the row
 *   of the new id stays. A link that stays on the old row moves to it (an
 *   unlinked row of the same pair in its way goes), the old row's members
 *   join it, and the old row is `gone` (its other unlinked links keep it).
 *
 * Either way the old id's departures move to the new id (the later of two
 * for one person), and a membership on the new id no newer than a
 * departure from either id goes: one Slack channel, one record of who
 * left it. The person reads correct whatever that removed wrongly.
 *
 * One Slack channel never has two active links. Order: the channel rows,
 * then departures, then memberships, then links. An id that changes, or a
 * row deleted, cascades in that same statement into its memberships and
 * links (the foreign keys follow the id), ahead of the departures. That
 * cannot deadlock. Every writer of departures or channel rows holds the
 * Slack lock, as this write does. The writes without it (an account
 * ending: `forgetSlackMembershipsOf`, and for `tokens_revoked` and an
 * uninstall the unlinking after it) touch no departure and no channel
 * row, and take memberships before links, as the cascade does: Postgres
 * fires the two cascades in the order their foreign keys were created,
 * `slack_channel_members`' before `slack_links`' (the layer's migration).
 * Keep that order if either foreign key is ever made again.
 */
const mergeChannelIds = (
  tx: Transaction,
  workspaceId: string,
  event: { readonly oldChannelId: string; readonly newChannelId: string },
): Effect.Effect<{ readonly changed: boolean; readonly linksChanged: boolean }, DatabaseError> =>
  Effect.gen(function* () {
    const { oldChannelId, newChannelId } = event;
    const bothIds = [oldChannelId, newChannelId];
    const rows = yield* tx
      .select({
        slackChannelId: slackChannels.slackChannelId,
        isPrivate: slackChannels.isPrivate,
        botRemovedAt: sql<string | null>`${slackChannels.botRemovedAt}::text`,
      })
      .from(slackChannels)
      .where(
        and(
          eq(slackChannels.workspaceId, workspaceId),
          inArray(slackChannels.slackChannelId, bothIds),
        ),
      )
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));
    const heldPublic = rows.some((row) => !row.isPrivate);
    if (rows.length > 0) {
      yield* tx
        .update(slackChannels)
        .set({ isPrivate: true, markedPrivateAt: sql`now()`, updatedAt: sql`now()` })
        .where(
          and(
            eq(slackChannels.workspaceId, workspaceId),
            inArray(slackChannels.slackChannelId, bothIds),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
    }
    const old = rows.find((row) => row.slackChannelId === oldChannelId);
    const taken = rows.find((row) => row.slackChannelId === newChannelId);
    if (old === undefined) {
      // Unknown here: the read finds it under its new id. A leave noted
      // under the old id still counts under the new one.
      yield* mergeDepartures(tx, workspaceId, event);
      return { changed: heldPublic, linksChanged: false };
    }
    const links = yield* tx
      .select({
        id: slackLinks.id,
        channelId: slackLinks.channelId,
        slackChannelId: slackLinks.slackChannelId,
        status: slackLinks.status,
      })
      .from(slackLinks)
      .where(
        and(eq(slackLinks.workspaceId, workspaceId), inArray(slackLinks.slackChannelId, bothIds)),
      )
      .orderBy(asc(slackLinks.linkedAt), asc(slackLinks.id))
      .pipe(Effect.mapError(toDatabaseError));
    const merging =
      taken !== undefined && links.some((link) => link.slackChannelId === newChannelId);
    if (!merging) {
      if (taken !== undefined) {
        yield* tx
          .delete(slackChannels)
          .where(channelOf(workspaceId, newChannelId))
          .pipe(Effect.mapError(toDatabaseError));
      }
      // Its members and links follow by `on update cascade`.
      yield* tx
        .update(slackChannels)
        .set({
          slackChannelId: newChannelId,
          isShared: true,
          sharedMarkedAt: sql`now()`,
          updatedAt: sql`now()`,
          ...keepRemovalOf(taken),
        })
        .where(channelOf(workspaceId, oldChannelId))
        .pipe(Effect.mapError(toDatabaseError));
      yield* mergeDepartures(tx, workspaceId, event);
      return { changed: true, linksChanged: links.length > 0 };
    }
    // Both ids are one channel now, and the new one has links.
    yield* tx
      .update(slackChannels)
      .set({ gone: true, updatedAt: sql`now()` })
      .where(channelOf(workspaceId, oldChannelId))
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .update(slackChannels)
      .set({
        isShared: true,
        sharedMarkedAt: sql`now()`,
        updatedAt: sql`now()`,
        ...keepRemovalOf(old),
      })
      .where(channelOf(workspaceId, newChannelId))
      .pipe(Effect.mapError(toDatabaseError));
    // Departures before memberships (the lock order): the old id's leaves
    // move, the old row's members join the new one, and those who left go.
    yield* moveDepartures(tx, workspaceId, event);
    yield* tx
      .insert(slackChannelMembers)
      .select(
        tx
          .select({
            workspaceId: slackChannelMembers.workspaceId,
            slackChannelId: sql<string>`${newChannelId}::text`.as("slack_channel_id"),
            slackUserId: slackChannelMembers.slackUserId,
            seenAt: slackChannelMembers.seenAt,
            joinedEventTime: slackChannelMembers.joinedEventTime,
          })
          .from(slackChannelMembers)
          .where(
            and(
              eq(slackChannelMembers.workspaceId, workspaceId),
              eq(slackChannelMembers.slackChannelId, oldChannelId),
            ),
          ),
      )
      .onConflictDoNothing()
      .pipe(Effect.mapError(toDatabaseError));
    yield* dropMembersWhoLeft(tx, workspaceId, newChannelId);
    const active = links.filter((link) => link.status === "active");
    const keeper = active[0];
    const losers = active.slice(1).map((link) => link.id);
    if (losers.length > 0) {
      yield* tx
        .update(slackLinks)
        .set({ status: "unlinked", unlinkedAt: sql`now()`, unlinkedReason: null })
        .where(inArray(slackLinks.id, losers))
        .pipe(Effect.mapError(toDatabaseError));
      yield* stopSlackHistoryCopies(tx, losers, "unlinked");
    }
    if (keeper !== undefined && keeper.slackChannelId === oldChannelId) {
      // The pair's own unlinked row on the new id is in the way of the move.
      yield* tx
        .delete(slackLinks)
        .where(
          and(
            eq(slackLinks.workspaceId, workspaceId),
            eq(slackLinks.channelId, keeper.channelId),
            eq(slackLinks.slackChannelId, newChannelId),
            ne(slackLinks.status, "active"),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));
      yield* tx
        .update(slackLinks)
        .set({ slackChannelId: newChannelId })
        .where(eq(slackLinks.id, keeper.id))
        .pipe(Effect.mapError(toDatabaseError));
    }
    // The old id's messages are the new id's (the map after the links, the
    // lock order), or a later edit, reaction or reply of one would copy it
    // again. Each row keeps its Zeke channel; a `ts` the new id maps
    // already in that Zeke channel keeps the new id's row.
    yield* tx
      .update(slackMessages)
      .set({ slackChannelId: newChannelId })
      .where(
        and(
          eq(slackMessages.workspaceId, workspaceId),
          eq(slackMessages.slackChannelId, oldChannelId),
          sql`not exists (select 1 from ${slackMessages} as "taken"
            where "taken"."workspace_id" = ${workspaceId}::uuid
              and "taken"."slack_channel_id" = ${newChannelId}
              and "taken"."channel_id" = ${slackMessages.channelId}
              and "taken"."slack_ts" = ${slackMessages.slackTs})`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    // The live events held for the history copy follow the map (step 17),
    // so the copy's steps, which read the link's new id, release them.
    yield* tx
      .update(slackHistoryHolds)
      .set({ slackChannelId: newChannelId })
      .where(
        and(
          eq(slackHistoryHolds.workspaceId, workspaceId),
          eq(slackHistoryHolds.slackChannelId, oldChannelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return { changed: true, linksChanged: true };
  });

/**
 * Inside {@link mergeChannelIds}: the old id's departures become the new
 * id's ({@link moveDepartures}), then every membership of the new id no
 * newer than a departure of it goes ({@link dropMembersWhoLeft}).
 */
const mergeDepartures = (
  tx: Transaction,
  workspaceId: string,
  event: { readonly oldChannelId: string; readonly newChannelId: string },
) =>
  moveDepartures(tx, workspaceId, event).pipe(
    Effect.andThen(dropMembersWhoLeft(tx, workspaceId, event.newChannelId)),
  );

/** The old id's departures become the new id's: the later of two for one person, on each clock. */
const moveDepartures = (
  tx: Transaction,
  workspaceId: string,
  event: { readonly oldChannelId: string; readonly newChannelId: string },
) =>
  Effect.gen(function* () {
    const { oldChannelId, newChannelId } = event;
    yield* tx
      .insert(slackChannelDepartures)
      .select(
        tx
          .select({
            workspaceId: slackChannelDepartures.workspaceId,
            slackChannelId: sql<string>`${newChannelId}::text`.as("slack_channel_id"),
            slackUserId: slackChannelDepartures.slackUserId,
            leftAt: slackChannelDepartures.leftAt,
            leftEventTime: slackChannelDepartures.leftEventTime,
          })
          .from(slackChannelDepartures)
          .where(
            and(
              eq(slackChannelDepartures.workspaceId, workspaceId),
              eq(slackChannelDepartures.slackChannelId, oldChannelId),
            ),
          ),
      )
      .onConflictDoUpdate({
        target: [
          slackChannelDepartures.workspaceId,
          slackChannelDepartures.slackChannelId,
          slackChannelDepartures.slackUserId,
        ],
        set: {
          leftAt: sql`greatest(${slackChannelDepartures.leftAt}, excluded.left_at)`,
          leftEventTime: sql`greatest(${slackChannelDepartures.leftEventTime}, excluded.left_event_time)`,
        },
      })
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .delete(slackChannelDepartures)
      .where(
        and(
          eq(slackChannelDepartures.workspaceId, workspaceId),
          eq(slackChannelDepartures.slackChannelId, oldChannelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Every membership of `slackChannelId` no newer than a departure of it
 * goes (a tie: the leave wins), Zeke's clock against Zeke's clock.
 */
const dropMembersWhoLeft = (tx: Transaction, workspaceId: string, slackChannelId: string) =>
  Effect.gen(function* () {
    yield* tx
      .delete(slackChannelMembers)
      .where(
        and(
          eq(slackChannelMembers.workspaceId, workspaceId),
          eq(slackChannelMembers.slackChannelId, slackChannelId),
          sql`exists (select 1 from ${slackChannelDepartures}
            where ${slackChannelDepartures.workspaceId} = ${slackChannelMembers.workspaceId}
              and ${slackChannelDepartures.slackChannelId} = ${slackChannelMembers.slackChannelId}
              and ${slackChannelDepartures.slackUserId} = ${slackChannelMembers.slackUserId}
              and ${slackChannelDepartures.leftAt} >= ${slackChannelMembers.seenAt})`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Makes a read due, keeping a read under way where it is. */
const markDue = (tx: Transaction, workspaceId: string) =>
  tx
    .insert(slackChannelReads)
    .values({ workspaceId, due: true, phase: "list", startedAt: readStartsNow })
    .onConflictDoUpdate({
      target: slackChannelReads.workspaceId,
      set: freshRead,
      setWhere: sql`not ${slackChannelReads.due}`,
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Makes a read of one connected person's own channels due
 * (`slack_channel_person_reads`), from their first page, without reading
 * the whole workspace again: their own account connected, or an event
 * about them Zeke could not settle alone. One upsert by primary key. A
 * read of them not yet past its first page starts again, after every mark
 * the write sets ({@link readStartsNow}), so a page fetched before never
 * counts and the read can correct a leave that won a doubt; one past it
 * goes on, and its last page starts a fresh read of them (`due_again`):
 * restarting it at every join would never let someone joining channels one
 * after another be read to the end.
 */
export const markPersonReadDue = (tx: Transaction, workspaceId: string, slackUserId: string) =>
  tx
    .insert(slackChannelPersonReads)
    .values({ workspaceId, slackUserId, cursor: null, startedAt: readStartsNow })
    .onConflictDoUpdate({
      target: [slackChannelPersonReads.workspaceId, slackChannelPersonReads.slackUserId],
      set: {
        startedAt: sql`case when ${slackChannelPersonReads.cursor} is null
          then ${readStartsNow} else ${slackChannelPersonReads.startedAt} end`,
        dueAgain: sql`${slackChannelPersonReads.dueAgain} or ${slackChannelPersonReads.cursor} is not null`,
      },
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Inside a write that ended Slack accounts (a disconnect, Slack's
 * revocation or uninstall, a dead token, a member leaving): deletes the
 * membership rows of `slackUserIds` that no connected account of the
 * workspace holds now (all of the workspace's with `slackUserIds`
 * `"all"`). They counted for nothing already; gone, nothing can count
 * them again by mistake. Through `slack_channel_members_person_idx`, after
 * the accounts and before the links (the lock order).
 */
export const forgetSlackMembershipsOf = (
  tx: Transaction,
  workspaceId: string,
  slackUserIds: ReadonlyArray<string> | "all",
): Effect.Effect<void, DatabaseError> =>
  slackUserIds !== "all" && slackUserIds.length === 0
    ? Effect.void
    : tx
        .delete(slackChannelMembers)
        .where(
          and(
            eq(slackChannelMembers.workspaceId, workspaceId),
            slackUserIds === "all"
              ? undefined
              : inArray(slackChannelMembers.slackUserId, [...slackUserIds]),
            sql`not exists (select 1 from ${slackAccounts}
              where ${slackAccounts.workspaceId} = ${slackChannelMembers.workspaceId}
                and ${slackAccounts.slackUserId} = ${slackChannelMembers.slackUserId}
                and ${slackAccounts.status} = 'connected')`,
          ),
        )
        .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/** `%text%` for `ilike`, with the pattern's own characters escaped. */
const containsPattern = (text: string) => `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/**
 * Whether someone connected now is in the Slack channel `slackChannels`
 * names: one primary-key range of `slack_channel_members` and the
 * accounts' unique index, per row.
 */
export const hasConnectedMember = sql<boolean>`exists (
  select 1 from ${slackChannelMembers}
  join ${slackAccounts}
    on ${slackAccounts.workspaceId} = ${slackChannelMembers.workspaceId}
    and ${slackAccounts.slackUserId} = ${slackChannelMembers.slackUserId}
    and ${slackAccounts.status} = 'connected'
    and ${slackAccounts.slackTeamId} = ${slackChannels.slackTeamId}
  where ${slackChannelMembers.workspaceId} = ${slackChannels.workspaceId}
    and ${slackChannelMembers.slackChannelId} = ${slackChannels.slackChannelId})`;

/**
 * Whether someone connected now is in the Slack channel `slackChannelId`
 * of the workspace (the Channels tab's `no-member` test), for the live
 * consumer with `SLACK_BOT=off`: a message delivered through the bot
 * alone, of a private channel with nobody connected in it, is skipped,
 * as before the bot. Acts for nobody, by ids
 * from a `LinkedChannel`. One statement: the channel by its unique key,
 * then {@link hasConnectedMember}.
 */
export const slackChannelHasConnectedMember = (input: {
  readonly workspaceId: string;
  readonly slackChannelId: string;
}): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId) || !isSlackIdShape(input.slackChannelId)) {
      return false;
    }
    const [row] = yield* drizzleOf(yield* Database)
      .select({ hasMember: hasConnectedMember })
      .from(slackChannels)
      .where(
        and(
          eq(slackChannels.workspaceId, input.workspaceId),
          eq(slackChannels.slackChannelId, input.slackChannelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row?.hasMember === true;
  }).pipe(Effect.withSpan("slackChannelHasConnectedMember"));

/**
 * Whether the person's own connected Slack account is in the Slack channel
 * `slackChannels` names: the accounts' primary key (one row at most) and
 * one primary-key read of `slack_channel_members`, per row.
 */
const ownAccountIn = (member: WorkspaceMember) => sql<boolean>`exists (
  select 1 from ${slackAccounts}
  join ${slackChannelMembers}
    on ${slackChannelMembers.workspaceId} = ${slackAccounts.workspaceId}
    and ${slackChannelMembers.slackChannelId} = ${slackChannels.slackChannelId}
    and ${slackChannelMembers.slackUserId} = ${slackAccounts.slackUserId}
  where ${slackAccounts.workspaceId} = ${slackChannels.workspaceId}
    and ${slackAccounts.userId} = ${member.userId}
    and ${slackAccounts.status} = 'connected'
    and ${slackAccounts.slackTeamId} = ${slackChannels.slackTeamId})`;

/**
 * Whether the Zeke Sync bot is in the channel `slack_channels` names, as
 * written since its current approval (`slack_workspaces.bot_approved_at`,
 * in the statement): a membership written under an earlier approval (a
 * bot since revoked, uninstalled or disconnected) counts as unknown, so
 * not in, and is asked for again (`slackBotMembership.ts` says the
 * rules).
 */
export const botInNow = sql<boolean>`(${slackChannels.botMember} and coalesce(${slackChannels.botMemberMarkedAt} >= ${slackWorkspaces.botApprovedAt}, false))`;

/** Whether the link `slack_links` names was tried for the bot since its current approval. */
export const botTriedNow = sql<boolean>`coalesce(${slackLinks.botJoinTriedAt} >= ${slackWorkspaces.botApprovedAt}, false)`;

/** That try's failure, or `null` (none, or no try since the current approval). */
export const botFailureNow = sql<
  string | null
>`(case when ${botTriedNow} then ${slackLinks.botJoinFailure} end)`;

/**
 * Where the Zeke Sync bot stands in a linked channel, from the row's
 * facts (since the bot's current approval): in it; taken out in Slack
 * (only "Add Zeke Sync" puts it back); Zeke could not put it there
 * (nobody to invite it into a private channel, or Slack refused: added
 * by hand); else Zeke is putting it there, or tries again (a
 * rate-limited private one becomes `add-by-hand` at the next sweep).
 */
const slackBotStateOf = (row: {
  readonly botMember: boolean;
  readonly botRemoved: boolean;
  readonly botJoinFailure: string | null;
}): SlackBotChannelState => {
  if (row.botMember) return "in";
  if (row.botRemoved) return "removed";
  if (row.botJoinFailure === "no-inviter" || row.botJoinFailure === "refused") {
    return "add-by-hand";
  }
  return "adding";
};

/**
 * Why a link needs attention, from the row's facts; `null` for none.
 * `botReads`: with `SLACK_BOT=on`, the ready Zeke Sync bot is in the
 * channel (since its current approval), so Slack sends its messages and
 * the bot reads it: nobody connected in it is no longer a reason. It
 * changes nothing else: who sees the row is still people's own
 * memberships ({@link listedChannels}).
 */
const attentionOf = (row: {
  readonly isDeleted: boolean;
  readonly isArchived: boolean;
  readonly gone: boolean;
  readonly boundaryFailed: boolean;
  readonly hasMember: boolean;
  readonly botReads: boolean;
}): SlackLinkAttention | null => {
  if (row.isDeleted) return "deleted";
  if (row.isArchived) return "archived";
  if (row.gone) return "unreadable";
  if (row.boundaryFailed) return "not-read";
  if (!row.hasMember && !row.botReads) return "no-member";
  return null;
};

/**
 * The channels the Channels tab lists for `member`: those of the Slack
 * workspace connected now, not deleted, archived or gone unless linked.
 * For everyone, owners and admins included, a private one only when the
 * person's own connected Slack account is in it in Slack, or it is linked
 * to a private Zeke channel they are in: a private Slack channel's name,
 * and what it holds, are only for the people in it. A public Zeke channel
 * never counts: anyone may join it, and a link from a Slack channel made
 * private since is turned off as soon as Zeke learns it.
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
        isNamedSlackChannel,
        or(
          sql`${slackLinks.id} is not null`,
          and(
            eq(slackChannels.gone, false),
            eq(slackChannels.isDeleted, false),
            eq(slackChannels.isArchived, false),
          ),
        ),
        or(
          eq(slackChannels.isPrivate, false),
          and(sql`${channelMembers.userId} is not null`, eq(channels.visibility, "private")),
          ownAccountIn(member),
        ),
        filter,
      ),
    );

/**
 * How many held private Slack channels (auto-sync's `held` rows) the
 * Channels tab, and so auto-sync's list, does not list for `member`: the
 * inverse of {@link listedChannels} for a private row of the connected
 * team that is not gone, deleted or archived (neither their own connected
 * account is in it, nor is it linked to a private Zeke channel they are
 * in). Only for an owner's or admin's list, as a count with no name: a
 * deliberate exception to a private channel being nobody's business but
 * its people's (AGENTS.md says so). One statement through
 * `slack_auto_syncs_state_idx`.
 */
export const countHeldPrivateNotListed = (
  member: WorkspaceMember,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({ count: sql<number>`count(*)::int` })
      .from(slackAutoSyncs)
      .innerJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackAutoSyncs.workspaceId),
          eq(slackChannels.slackChannelId, slackAutoSyncs.slackChannelId),
        ),
      )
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
          eq(slackAutoSyncs.workspaceId, member.workspaceId),
          eq(slackAutoSyncs.state, "held"),
          isNamedSlackChannel,
          eq(slackChannels.isPrivate, true),
          eq(slackChannels.gone, false),
          eq(slackChannels.isDeleted, false),
          eq(slackChannels.isArchived, false),
          sql`not ${ownAccountIn(member)}`,
          sql`not exists (select 1 from ${slackLinks}
            join ${channels} on ${channels.id} = ${slackLinks.channelId}
              and ${channels.visibility} = 'private'
            join ${channelMembers} on ${channelMembers.channelId} = ${channels.id}
              and ${channelMembers.workspaceId} = ${channels.workspaceId}
              and ${channelMembers.userId} = ${member.userId}
            where ${slackLinks.workspaceId} = ${slackChannels.workspaceId}
              and ${slackLinks.slackChannelId} = ${slackChannels.slackChannelId}
              and ${slackLinks.status} = 'active')`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row?.count ?? 0;
  }).pipe(Effect.withSpan("countHeldPrivateNotListed"));

/** The links of a listed channel Zeke turned off, through `slack_links_unlinked_reason_idx`. */
const earlierLinks = alias(slackLinks, "earlier_links");

/**
 * The rows {@link listedChannels} lists for `member` that `filter` keeps,
 * by name, at most `limit`, each with its active link and why the link
 * needs attention, or why Zeke turned its link off. The page walks
 * `slack_channels_listed_idx` in order; each row adds its link's and Zeke
 * channel's primary-key reads and one membership check. With `withBot`
 * (`SLACK_BOT=on`), a linked row of a workspace whose bot is ready also
 * says where the bot stands, and whether the person may add it.
 */
const selectChannelRows = (
  member: WorkspaceMember,
  filter: SQL | undefined,
  limit: number,
  withBot: boolean,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const canManage = canManageSlack(member.role);
    // An owner's or admin's own scopes (`""` with no connected account), for
    // "Add Zeke Sync"; `null` for anyone else, who may not press it.
    const ownScopes =
      withBot && canManage
        ? ((yield* drizzle
            .select({ scopes: slackAccounts.scopes })
            .from(slackAccounts)
            .where(
              and(
                eq(slackAccounts.workspaceId, member.workspaceId),
                eq(slackAccounts.userId, member.userId),
                eq(slackAccounts.status, "connected"),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError)))[0]?.scopes ?? "")
        : null;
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
          boundaryFailed: sql<boolean>`(${slackLinks.boundaryTs} is null and ${slackLinks.boundaryFailedAt} is not null)`,
          hasMember: hasConnectedMember,
          // Said only while it is still private and linked nowhere.
          unlinkedNowPrivate: sql<boolean>`(${slackLinks.id} is null and ${slackChannels.isPrivate} and exists (
            select 1 from ${slackLinks} as "earlier_links"
            where ${earlierLinks.workspaceId} = ${slackChannels.workspaceId}
              and ${earlierLinks.slackChannelId} = ${slackChannels.slackChannelId}
              and ${earlierLinks.unlinkedReason} = 'now-private'))`,
          history: sql<unknown>`case when ${slackLinks.id} is null then null else ${latestHistoryOf(slackLinks.id)} end`,
          sharedInvite: sql<unknown>`case when ${slackLinks.id} is null then null else ${latestSharedInviteOf(slackLinks.id, slackLinks.workspaceId)} end`,
          botReady: sql<boolean>`(${slackWorkspaces.botState} = 'ready')`,
          botMember: botInNow,
          botRemoved: sql<boolean>`(${slackChannels.botRemovedAt} is not null)`,
          botJoinFailure: botFailureNow,
          // Only asked for a linked private row when the person could add the bot.
          ownIn: sql<boolean>`(${ownScopes !== null} and ${slackLinks.id} is not null and ${slackChannels.isPrivate} and ${ownAccountIn(member)})`,
          autoSync: autoSyncOfRow,
        })
        .from(slackChannels)
        .$dynamic(),
      member,
      filter,
    )
      .orderBy(asc(slackChannels.name), asc(slackChannels.id))
      .limit(limit)
      .pipe(Effect.mapError(toDatabaseError));
    const shown = rows.map((row): SlackChannelRow => {
      const autoSync = autoSyncStateOf(row.autoSync, { name: row.name, activeLinkId: row.linkId });
      return {
        ...shownRowOf(row, withBot, ownScopes, canManage),
        ...(autoSync === undefined ? {} : { autoSync }),
      };
    });
    return shown;
  });

/** One listed row as the tab shows it, without auto-sync. */
const shownRowOf = (
  row: {
    readonly id: string;
    readonly name: string;
    readonly isPrivate: boolean;
    readonly isShared: boolean;
    readonly isArchived: boolean;
    readonly isDeleted: boolean;
    readonly gone: boolean;
    readonly memberCount: number | null;
    readonly linkId: string | null;
    readonly channelId: string | null;
    readonly channelName: string | null;
    readonly channelVisibility: ChannelVisibility | null;
    readonly inChannel: boolean;
    readonly boundaryFailed: boolean;
    readonly hasMember: boolean;
    readonly unlinkedNowPrivate: boolean;
    readonly history: unknown;
    readonly sharedInvite: unknown;
    readonly botReady: boolean;
    readonly botMember: boolean;
    readonly botRemoved: boolean;
    readonly botJoinFailure: string | null;
    readonly ownIn: boolean;
  },
  withBot: boolean,
  ownScopes: string | null,
  canManage: boolean,
): SlackChannelRow => {
  const visibleChannel =
    row.channelId !== null &&
    row.channelName !== null &&
    row.channelVisibility !== null &&
    (row.channelVisibility === "public" || row.inChannel)
      ? {
          id: row.channelId,
          name: row.channelName,
          visibility: row.channelVisibility,
        }
      : null;
  // Never expose external invite metadata when the linked private Zeke channel
  // is hidden from this caller, or to non-admin members who are not in the channel.
  const sharedInvite =
    visibleChannel !== null && (canManage || row.inChannel)
      ? sharedInviteOf(row.sharedInvite)
      : null;
  return {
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
            channel: visibleChannel,
            attention: attentionOf({
              ...row,
              botReads: withBot && row.botReady && row.botMember,
            }),
            history: historyStatusOf(row.history),
            ...(withBot && row.botReady ? botOfRow(row, ownScopes) : {}),
            ...(sharedInvite === null ? {} : { sharedInvite }),
          },
    unlinkedReason: row.unlinkedNowPrivate ? ("now-private" as const) : null,
  };
};

/**
 * A linked row's `bot` and `canAddBot`: an owner or admin (`ownScopes`
 * not `null`) may add the bot where it is not, to a private channel only
 * through their own account in it with a scope that invites.
 */
const botOfRow = (
  row: {
    readonly isPrivate: boolean;
    readonly botMember: boolean;
    readonly botRemoved: boolean;
    readonly botJoinFailure: string | null;
    readonly ownIn: boolean;
  },
  ownScopes: string | null,
): { readonly bot: SlackBotChannelState; readonly canAddBot?: true } => {
  const bot = slackBotStateOf(row);
  const canAdd =
    bot !== "in" &&
    ownScopes !== null &&
    (!row.isPrivate || (row.ownIn && grantsBotInvites(ownScopes)));
  return canAdd ? { bot, canAddBot: true } : { bot };
};

/**
 * One page of the Channels tab, for everyone but guests
 * (`canSeeSlackPeople`, the People tab's rule): the channels
 * {@link listedChannels} lists, by name, after `after`, at most `limit`,
 * those whose name holds `query` when it is not empty
 * ({@link selectChannelRows}). Also answers the next page's cursor.
 */
export const listSlackChannels = (
  member: WorkspaceMember,
  input: {
    readonly query: string;
    readonly after: SlackChannelsCursor | null;
    readonly limit: number;
    /** `SLACK_BOT=on`: linked rows say where the bot stands. */
    readonly withBot?: boolean;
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
    const query = input.query.replaceAll("\u0000", "").trim();
    const after = input.after;
    const rows = yield* selectChannelRows(
      member,
      and(
        query === "" ? undefined : sql`${slackChannels.name} ilike ${containsPattern(query)}`,
        after === null || !uuidShape.test(after.id)
          ? undefined
          : sql`(${slackChannels.name}, ${slackChannels.id}) > (${after.name}, ${after.id}::uuid)`,
      ),
      input.limit + 1,
      input.withBot === true,
    );
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      channels: page,
      next:
        rows.length > input.limit && last !== undefined ? { name: last.name, id: last.id } : null,
    };
  }).pipe(Effect.withSpan("listSlackChannels"));

/**
 * The Channels tab's row `slackChannelRowId` as `member` sees it now, or
 * `undefined` when the tab does not list it for them (a guest, or a
 * private channel that is not theirs): what a link or an unlink answers,
 * so the tab shows the change at once. One statement, by the row's
 * primary key.
 */
export const findSlackChannelRow = (
  member: WorkspaceMember,
  slackChannelRowId: string,
  options: { readonly withBot?: boolean } = {},
): Effect.Effect<SlackChannelRow | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!canSeeSlackPeople(member.role) || !uuidShape.test(slackChannelRowId)) {
      return undefined;
    }
    const [row] = yield* selectChannelRows(
      member,
      eq(slackChannels.id, slackChannelRowId),
      1,
      options.withBot === true,
    );
    return row;
  }).pipe(Effect.withSpan("findSlackChannelRow"));

/**
 * The Channels tab's rows `slackChannelRowIds` as `member` sees them now,
 * in the order given, leaving out those the tab does not list for them
 * (auto-sync's lists, `slackAutoSyncHeld.ts`). One statement by the rows'
 * primary keys.
 */
export const findSlackChannelRows = (
  member: WorkspaceMember,
  slackChannelRowIds: ReadonlyArray<string>,
  options: { readonly withBot?: boolean } = {},
): Effect.Effect<ReadonlyArray<SlackChannelRow>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const ids = slackChannelRowIds.filter((id) => uuidShape.test(id));
    if (!canSeeSlackPeople(member.role) || ids.length === 0) {
      return [];
    }
    const rows = yield* selectChannelRows(
      member,
      inArray(slackChannels.id, ids),
      ids.length,
      options.withBot === true,
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row === undefined ? [] : [row];
    });
  }).pipe(Effect.withSpan("findSlackChannelRows"));

/**
 * How many channels the Channels tab lists for `member` (the rows
 * {@link listedChannels} lists), or `null` for a guest, who does not see
 * it. One statement of three counts, none walking the workspace's rows one
 * by one with a check each:
 *
 * - the public channels not deleted, archived or gone, read from
 *   `slack_channels_listed_public_idx` alone;
 * - the public channels that are, but linked, through the active links;
 * - the private channels the person sees: those their own connected
 *   account is in (their `slack_channel_members` rows, through
 *   `slack_channel_members_person_idx`) and those linked to a private Zeke
 *   channel they are in (the active links), each once.
 */
export const countSlackChannels = (
  member: WorkspaceMember,
): Effect.Effect<number | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!canSeeSlackPeople(member.role)) {
      return null;
    }
    const drizzle = drizzleOf(yield* Database);
    const result = yield* drizzle
      .execute<{ value: number }>(countSlackChannelsStatement(member))
      .pipe(Effect.mapError(toDatabaseError));
    return result.rows[0]?.value ?? 0;
  }).pipe(Effect.withSpan("countSlackChannels"));

/** The statement {@link countSlackChannels} runs, for the tests of its plan. */
export const countSlackChannelsStatement = (member: WorkspaceMember) => sql`
  with team as (
    select ${slackWorkspaces.slackTeamId} as team_id from ${slackWorkspaces}
    where ${slackWorkspaces.workspaceId} = ${member.workspaceId}
      and ${slackWorkspaces.status} = 'connected'
  ),
  linked as (
    select l.slack_channel_id, l.channel_id from ${slackLinks} l
    where l.workspace_id = ${member.workspaceId} and l.status = 'active'
  )
  select (
    (select count(*) from ${slackChannels} c, team
      where c.workspace_id = ${member.workspaceId} and c.slack_team_id = team.team_id
        and not c.is_private and not c.gone and not c.is_deleted and not c.is_archived)
    + (select count(*) from linked
      join ${slackChannels} c on c.workspace_id = ${member.workspaceId}
        and c.slack_channel_id = linked.slack_channel_id
      join team on c.slack_team_id = team.team_id
      where c.kind = 'channel' and not c.is_private and (c.gone or c.is_deleted or c.is_archived))
    + (select count(*) from (
        select c.id from ${slackAccounts} a
        join team on a.slack_team_id = team.team_id
        join ${slackChannelMembers} m on m.workspace_id = a.workspace_id
          and m.slack_user_id = a.slack_user_id
        join ${slackChannels} c on c.workspace_id = m.workspace_id
          and c.slack_channel_id = m.slack_channel_id and c.slack_team_id = team.team_id
        -- An active link per Slack channel at most.
        left join linked own_link on own_link.slack_channel_id = c.slack_channel_id
        where a.workspace_id = ${member.workspaceId} and a.user_id = ${member.userId}
          and a.status = 'connected' and c.kind = 'channel' and c.is_private
          and ((not c.gone and not c.is_deleted and not c.is_archived)
            or own_link.slack_channel_id is not null)
        union
        select c.id from linked
        join ${channels} z on z.id = linked.channel_id
          and z.workspace_id = ${member.workspaceId} and z.visibility = 'private'
        join ${channelMembers} cm on cm.channel_id = z.id
          and cm.workspace_id = z.workspace_id and cm.user_id = ${member.userId}
        join ${slackChannels} c on c.workspace_id = ${member.workspaceId}
          and c.slack_channel_id = linked.slack_channel_id
        join team on c.slack_team_id = team.team_id
        where c.kind = 'channel' and c.is_private
      ) as private_seen)
  )::int as value`;
