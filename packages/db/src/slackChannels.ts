import type { SlackUnlinkReason } from "@zeke/shared/slackChannelLimits";
import { canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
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
} from "./Database.ts";
import {
  channelMembers,
  channels,
  slackAccounts,
  slackChannelDepartures,
  slackChannelMembers,
  slackChannelPersonReads,
  slackChannelNameMaxLength,
  slackChannelReads,
  slackChannels,
  slackLinks,
  slackWorkspaces,
} from "./schema.ts";
import { lockSlackOf } from "./slackLock.ts";
import { uuidShape, type WorkspaceMember, WorkspaceRoleNotAllowed } from "./workspaces.ts";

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
 * order (the one list in the header of `slackConnections.ts`).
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
  } | null;
  /**
   * For a channel with no active link: why Zeke turned its link off
   * (it became private in Slack while linked to a public channel), or
   * `null` when nobody did.
   */
  readonly unlinkedReason: SlackUnlinkReason | null;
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
 * Whether what an event said of a row (when `markedAt`) wins over a page:
 * the event came at or after the page's read started, so the page may
 * have been fetched before the change. A private channel stays private, a
 * deleted one deleted, an archive or unarchive, a rename and a share or
 * unshare stand, until a read that started after the event says
 * otherwise.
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
        // A page that makes a private row public notes when its read started.
        markedPublicAt: sql`case when ${slackChannels.isPrivate} and not excluded.is_private
            and not ${pageKeepsEvent(slackChannels.markedPrivateAt, readStartedAt)}
          then greatest(${slackChannels.markedPublicAt}, ${readStartedAt}::timestamptz)
          else ${slackChannels.markedPublicAt} end`,
        isShared: sql`case when ${pageKeepsEvent(slackChannels.sharedMarkedAt, readStartedAt)}
          then ${slackChannels.isShared} else excluded.is_shared end`,
        isArchived: sql`case when ${pageKeepsEvent(slackChannels.archiveMarkedAt, readStartedAt)}
          then ${slackChannels.isArchived} else excluded.is_archived end`,
        isDeleted: sql`${slackChannels.isDeleted} and ${pageKeepsEvent(slackChannels.deletedMarkedAt, readStartedAt)}`,
        memberCount: sql`coalesce(excluded.member_count, ${slackChannels.memberCount})`,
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
 * public channel. One statement through the active links' index. Answers
 * the Zeke channels unlinked.
 */
export const unlinkNowPrivateLinks = (
  tx: Transaction,
  workspaceId: string,
  slackChannelIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  slackChannelIds.length === 0
    ? Effect.succeed([])
    : tx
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
        .returning({ channelId: slackLinks.channelId })
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.map((rows) => rows.map((row) => row.channelId)),
        );

/** A fresh read, from the first page of its first phase. */
export const freshRead = {
  due: true,
  readId: sql`gen_random_uuid()`,
  phase: "list" as const,
  cursor: null,
  memberSlackUserId: null,
  skipped: false,
  startedAt: sql`now()`,
};

/**
 * Makes a fresh read due, from the first page, even while one is under
 * way: the run holding the lease loses it, and its next save finds
 * another `read_id` and saves nothing. Slack's pause stays.
 */
export const restartChannelsRead = (tx: Transaction, workspaceId: string) =>
  tx
    .insert(slackChannelReads)
    .values({ workspaceId, due: true, phase: "list" })
    .onConflictDoUpdate({
      target: slackChannelReads.workspaceId,
      set: { ...freshRead, leaseId: null, leaseUntil: null },
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * Inside the transaction that connects the workspace to another Slack
 * workspace than before: the read starts afresh from the first page, and
 * the old one's channels go, with who is in each and their links
 * (`slack_channel_members` and `slack_links` cascade from
 * `slack_channels`). Unlinking first would change nothing: the rows go
 * either way. The read's row before the channels, as the lock order says.
 */
export const forgetSlackChannelsOf = (tx: Transaction, workspaceId: string) =>
  Effect.gen(function* () {
    yield* tx
      .insert(slackChannelReads)
      .values({ workspaceId, due: true, phase: "list" })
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
    yield* tx.delete(slackChannels).where(eq(slackChannels.workspaceId, workspaceId));
    yield* tx
      .delete(slackChannelDepartures)
      .where(eq(slackChannelDepartures.workspaceId, workspaceId));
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
   * changed whether a channel is private, or someone joined a channel
   * Zeke must look at again (their own channels are read).
   */
  readonly readDue: boolean;
  /**
   * Whether what the channel list says of a channel's link changed: a
   * linked channel renamed or given a new id, or a link turned off.
   */
  readonly linksChanged: boolean;
}

const channelOf = (workspaceId: string, slackChannelId: string) =>
  and(eq(slackChannels.workspaceId, workspaceId), eq(slackChannels.slackChannelId, slackChannelId));

/** Slack's `event_time` (seconds) as a timestamp, or `null` when it did not say. */
const eventTimeOf = (seconds: number | null) =>
  seconds === null || !Number.isSafeInteger(seconds) || seconds <= 0
    ? null
    : sql`to_timestamp(${seconds})`;

/**
 * One channel event for the Zeke workspace connected to Slack workspace
 * `teamId` (the event's team only finds the connected row), in one
 * transaction under the Slack lock. `eventTime` is the envelope's
 * `event_time`, when Slack dispatched it (seconds;
 * https://docs.slack.dev/apis/events-api/). Each kind is a few statements
 * by the channel's unique key:
 *
 * - Any event Slack sent as a private channel's (`inPrivate`) for a row
 *   stored as public is first `madePrivate`: a channel made private with
 *   nobody connected in it sends no convert message, and its next event
 *   is the first Zeke hears of it. Not when Slack dispatched it before
 *   the row was last made public (`marked_public_at`): it is older than
 *   that, from while the channel was still private.
 * - `renamed`, `archived`, `deleted`, `shared`: that row's field, noting
 *   when (`renamed_marked_at`, `archive_marked_at`, `deleted_marked_at`,
 *   `shared_marked_at`), so a page whose read started before cannot undo
 *   it. An unknown channel makes a read due (a channel created since, or
 *   a private one someone connected was just added to).
 * - `madePrivate`: the row turns private, and its active link to a public
 *   Zeke channel is turned off ({@link unlinkNowPrivateLinks}). The read
 *   starts again first ({@link restartChannelsRead}): a page fetched
 *   before the change would save the channel public again, which
 *   `marked_private_at` also refuses.
 * - `madePublic`: only a fresh read, which makes the row public once
 *   Slack confirms it. The event alone never shows a private channel's
 *   name to everyone; it notes when (`marked_public_at`, the event's
 *   time).
 * - `idChanged` (Slack Connect gives a private channel a new id when its
 *   share starts): the row takes the new id, and its members and links
 *   follow through their foreign keys. If a read already stored the new
 *   id, see {@link mergeChannelIds}. Only a private channel's id changes
 *   ("when a private channel's ID has changed because a share has been
 *   initiated", https://docs.slack.dev/apis/slack-connect), so a row of
 *   either id stored as public is first `madePrivate`.
 * - `memberJoined` and `memberLeft`, only for someone connected now: a
 *   leave deletes their membership and notes the departure
 *   (`slack_channel_departures`), unless Slack dispatched it at or before
 *   the join that last added them (`joined_event_time`) or the leave
 *   already noted while they are back in (a leave delivered late, or sent
 *   again), when it changes nothing. A join adds it, noting when, unless
 *   Slack dispatched it at or before their last leave of that channel (a
 *   join delivered late, after the leave), when their own channels are
 *   read instead. A join to a channel Zeke does not know makes a read
 *   due; to a linked channel, or one the last read did not see (`gone`),
 *   it reads the joiner's own channels, which say whether it is private
 *   now.
 *
 * `undefined` when no workspace is connected to that team.
 */
export const applySlackChannelEvent = (input: {
  readonly teamId: string;
  readonly event: SlackChannelEvent;
  readonly eventTime?: number | null;
}): Effect.Effect<SlackChannelEventOutcome | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const { event } = input;
    const eventTime = eventTimeOf(input.eventTime ?? null);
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
        /** Whether the Slack channel has an active link: one read of the active links' index. */
        const isLinked = (slackChannelId: string) =>
          tx
            .select({ id: slackLinks.id })
            .from(slackLinks)
            .where(
              and(
                eq(slackLinks.workspaceId, workspaceId),
                eq(slackLinks.slackChannelId, slackChannelId),
                eq(slackLinks.status, "active"),
              ),
            )
            .pipe(
              Effect.mapError(toDatabaseError),
              Effect.map((rows) => rows.length > 0),
            );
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
        /**
         * The private channel's path, before the event's own rows: a fresh
         * read, the row private. Its public link goes after them, last
         * (the lock order puts `slack_links` last).
         */
        const makePrivate = (slackChannelId: string) =>
          Effect.gen(function* () {
            // The read's row before the channel's (the lock order).
            yield* restartChannelsRead(tx, workspaceId);
            return yield* setField(slackChannelId, {
              isPrivate: true,
              markedPrivateAt: sql`now()`,
            });
          });
        // A private channel's event about a row Zeke holds as public.
        let madePrivate = false;
        if ("inPrivate" in event && event.inPrivate) {
          const [row] = yield* tx
            .select({
              isPrivate: slackChannels.isPrivate,
              // Dispatched before the row was last made public: from before that.
              older:
                eventTime === null
                  ? sql<boolean>`false`
                  : sql<boolean>`coalesce(${slackChannels.markedPublicAt} > ${eventTime}, false)`,
            })
            .from(slackChannels)
            .where(channelOf(workspaceId, event.slackChannelId))
            .pipe(Effect.mapError(toDatabaseError));
          if (row !== undefined && !row.isPrivate && !row.older) {
            madePrivate = yield* makePrivate(event.slackChannelId);
          }
        }
        // Only a private channel's id changes: a row of either id held as public is not.
        if (event.kind === "idChanged") {
          const bothIds = [event.oldChannelId, event.newChannelId];
          const heldPublic = yield* tx
            .select({ id: slackChannels.id })
            .from(slackChannels)
            .where(
              and(
                eq(slackChannels.workspaceId, workspaceId),
                inArray(slackChannels.slackChannelId, bothIds),
                eq(slackChannels.isPrivate, false),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
          if (heldPublic.length > 0) {
            // The read's row before the channels' (the lock order).
            yield* restartChannelsRead(tx, workspaceId);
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
            madePrivate = true;
          }
        }
        const outcome = (changed: boolean, readDue = false, linksChanged = false) => ({
          workspaceId,
          changed: changed || madePrivate,
          readDue: readDue || madePrivate,
          linksChanged,
        });
        const known = (changed: boolean) =>
          changed
            ? Effect.succeed(outcome(true))
            : markDue(tx, workspaceId).pipe(Effect.as(outcome(false, true)));
        const applied = yield* Effect.gen(function* () {
          switch (event.kind) {
            case "renamed": {
              const name = cleanText(event.name, slackChannelNameMaxLength);
              if (name === "") {
                return outcome(false);
              }
              const renamed = yield* setField(event.slackChannelId, {
                name,
                renamedMarkedAt: sql`now()`,
              });
              if (!renamed) {
                return yield* known(false);
              }
              return outcome(true, false, yield* isLinked(event.slackChannelId));
            }
            case "madePrivate":
              madePrivate = yield* makePrivate(event.slackChannelId);
              return outcome(false, true);
            case "madePublic":
              yield* restartChannelsRead(tx, workspaceId);
              // Still private here: only the read makes it public.
              yield* setField(event.slackChannelId, {
                markedPublicAt: sql`greatest(${slackChannels.markedPublicAt}, ${eventTime ?? sql`now()`})`,
              });
              return outcome(false, true);
            case "archived":
              return yield* known(
                yield* setField(event.slackChannelId, {
                  isArchived: event.archived,
                  archiveMarkedAt: sql`now()`,
                }),
              );
            case "deleted":
              return outcome(
                yield* setField(event.slackChannelId, {
                  isDeleted: true,
                  deletedMarkedAt: sql`now()`,
                }),
              );
            case "shared":
              return yield* known(
                yield* setField(event.slackChannelId, {
                  isShared: event.shared,
                  sharedMarkedAt: sql`now()`,
                }),
              );
            case "idChanged":
              return yield* mergeChannelIds(tx, workspaceId, event, outcome, () =>
                markDue(tx, workspaceId),
              );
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
                if (eventTime !== null) {
                  // In again since this leave: it came late, or Slack sent it again.
                  const [back] = yield* tx
                    .select({ slackUserId: slackChannelMembers.slackUserId })
                    .from(slackChannelMembers)
                    .leftJoin(
                      slackChannelDepartures,
                      and(
                        eq(slackChannelDepartures.workspaceId, slackChannelMembers.workspaceId),
                        eq(
                          slackChannelDepartures.slackChannelId,
                          slackChannelMembers.slackChannelId,
                        ),
                        eq(slackChannelDepartures.slackUserId, slackChannelMembers.slackUserId),
                      ),
                    )
                    .where(
                      and(
                        eq(slackChannelMembers.workspaceId, workspaceId),
                        eq(slackChannelMembers.slackChannelId, event.slackChannelId),
                        eq(slackChannelMembers.slackUserId, event.slackUserId),
                        sql`(${slackChannelMembers.joinedEventTime} >= ${eventTime}
                          or ${slackChannelDepartures.leftEventTime} >= ${eventTime})`,
                      ),
                    )
                    .pipe(Effect.mapError(toDatabaseError));
                  if (back !== undefined) {
                    return outcome(false);
                  }
                }
                // Noted first: no page or late join older than this puts them back.
                yield* tx
                  .insert(slackChannelDepartures)
                  .values({
                    workspaceId,
                    slackChannelId: event.slackChannelId,
                    slackUserId: event.slackUserId,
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
                      leftAt: sql`now()`,
                      leftEventTime: sql`greatest(${slackChannelDepartures.leftEventTime}, excluded.left_event_time)`,
                    },
                  })
                  .pipe(Effect.mapError(toDatabaseError));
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
                .select({
                  id: slackChannels.id,
                  gone: slackChannels.gone,
                  linked: sql<boolean>`exists (select 1 from ${slackLinks}
                  where ${slackLinks.workspaceId} = ${slackChannels.workspaceId}
                    and ${slackLinks.slackChannelId} = ${slackChannels.slackChannelId}
                    and ${slackLinks.status} = 'active')`,
                })
                .from(slackChannels)
                .where(channelOf(workspaceId, event.slackChannelId))
                .pipe(Effect.mapError(toDatabaseError));
              if (channel === undefined) {
                yield* markDue(tx, workspaceId);
                return outcome(false, true);
              }
              const [later] = yield* tx
                .select({ slackUserId: slackChannelDepartures.slackUserId })
                .from(slackChannelDepartures)
                .where(
                  and(
                    eq(slackChannelDepartures.workspaceId, workspaceId),
                    eq(slackChannelDepartures.slackChannelId, event.slackChannelId),
                    eq(slackChannelDepartures.slackUserId, event.slackUserId),
                    // A join Slack did not date counts as older; a tie too.
                    eventTime === null
                      ? undefined
                      : sql`coalesce(${slackChannelDepartures.leftEventTime}, ${slackChannelDepartures.leftAt}) >= ${eventTime}`,
                  ),
                )
                .pipe(Effect.mapError(toDatabaseError));
              if (later !== undefined) {
                // Dispatched before their last leave: Slack's own list says.
                yield* markPersonReadDue(tx, workspaceId, event.slackUserId);
                return outcome(false, true);
              }
              // It may have turned private unseen: their own channels say.
              // Before the membership row (the lock order).
              const lookAgain = channel.linked || channel.gone;
              if (lookAgain) {
                yield* markPersonReadDue(tx, workspaceId, event.slackUserId);
              }
              const joined = yield* (
                tx
                  .insert(slackChannelMembers)
                  .values({
                    workspaceId,
                    slackChannelId: event.slackChannelId,
                    slackUserId: event.slackUserId,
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
                      joinedEventTime: sql`greatest(${slackChannelMembers.joinedEventTime}, excluded.joined_event_time)`,
                    },
                  })
                  // `xmax` is 0 only for a row this statement inserted.
                  .returning({ inserted: sql<boolean>`(xmax = 0)` })
                  .pipe(Effect.mapError(toDatabaseError))
              );
              return outcome(joined[0]?.inserted === true, lookAgain);
            }
          }
        });
        if (!madePrivate) {
          return applied;
        }
        const unlinked = yield* unlinkNowPrivateLinks(
          tx,
          workspaceId,
          event.kind === "idChanged"
            ? [event.oldChannelId, event.newChannelId]
            : [event.slackChannelId],
        );
        return { ...applied, linksChanged: applied.linksChanged || unlinked.length > 0 };
      }),
    );
  }).pipe(Effect.withSpan("applySlackChannelEvent"));

/**
 * `idChanged`, inside the event's transaction: the row of the old id takes
 * the new one, with its members, links and departures. When a read
 * already stored the new id:
 *
 * - with no link at all, that row goes first (its members with it) and
 *   the old one moves, as above;
 * - otherwise both rows are one Slack channel now: the older active link
 *   stays (by `linked_at`, then id), the other is turned off with
 *   `same-slack-channel`, and the row of the new id stays. A link that
 *   stays on the old row moves to it (an unlinked row of the same pair in
 *   its way goes), the old row's members join it, and the old row is
 *   `gone` (its other unlinked links keep it).
 *
 * One Slack channel never has two active links.
 */
const mergeChannelIds = <A>(
  tx: Transaction,
  workspaceId: string,
  event: { readonly oldChannelId: string; readonly newChannelId: string },
  outcome: (changed: boolean, readDue?: boolean, linksChanged?: boolean) => A,
  markReadDue: () => Effect.Effect<void, DatabaseError>,
) =>
  Effect.gen(function* () {
    const { oldChannelId, newChannelId } = event;
    const rows = yield* tx
      .select({ id: slackChannels.id, slackChannelId: slackChannels.slackChannelId })
      .from(slackChannels)
      .where(
        and(
          eq(slackChannels.workspaceId, workspaceId),
          inArray(slackChannels.slackChannelId, [oldChannelId, newChannelId]),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const old = rows.find((row) => row.slackChannelId === oldChannelId);
    const taken = rows.find((row) => row.slackChannelId === newChannelId);
    if (old === undefined) {
      // Unknown here: the read finds it under its new id.
      yield* markReadDue();
      return outcome(false, true);
    }
    const moveDepartures = tx
      .update(slackChannelDepartures)
      .set({ slackChannelId: newChannelId })
      .where(
        and(
          eq(slackChannelDepartures.workspaceId, workspaceId),
          eq(slackChannelDepartures.slackChannelId, oldChannelId),
          sql`not exists (select 1 from ${slackChannelDepartures} as "newer"
            where "newer"."workspace_id" = ${slackChannelDepartures.workspaceId}
              and "newer"."slack_channel_id" = ${newChannelId}
              and "newer"."slack_user_id" = ${slackChannelDepartures.slackUserId})`,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const links = yield* tx
      .select({
        id: slackLinks.id,
        channelId: slackLinks.channelId,
        slackChannelId: slackLinks.slackChannelId,
        status: slackLinks.status,
      })
      .from(slackLinks)
      .where(
        and(
          eq(slackLinks.workspaceId, workspaceId),
          inArray(slackLinks.slackChannelId, [oldChannelId, newChannelId]),
        ),
      )
      .orderBy(asc(slackLinks.linkedAt), asc(slackLinks.id))
      .pipe(Effect.mapError(toDatabaseError));
    if (taken === undefined || !links.some((link) => link.slackChannelId === newChannelId)) {
      if (taken !== undefined) {
        yield* tx
          .delete(slackChannels)
          .where(channelOf(workspaceId, newChannelId))
          .pipe(Effect.mapError(toDatabaseError));
      }
      yield* moveDepartures;
      const [moved] = yield* tx
        .update(slackChannels)
        .set({
          slackChannelId: newChannelId,
          isShared: true,
          sharedMarkedAt: sql`now()`,
          updatedAt: sql`now()`,
        })
        .where(channelOf(workspaceId, oldChannelId))
        .returning({ id: slackChannels.id })
        .pipe(Effect.mapError(toDatabaseError));
      return outcome(moved !== undefined, false, moved !== undefined);
    }
    // Both ids are one channel now, and the new one has links.
    // The old row's members join the new one, before the links (the lock order).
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
    yield* moveDepartures;
    const active = links.filter((link) => link.status === "active");
    const keeper = active[0];
    const losers = active.slice(1).map((link) => link.id);
    if (losers.length > 0) {
      yield* tx
        .update(slackLinks)
        .set({ status: "unlinked", unlinkedAt: sql`now()`, unlinkedReason: "same-slack-channel" })
        .where(inArray(slackLinks.id, losers))
        .pipe(Effect.mapError(toDatabaseError));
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
    yield* tx
      .update(slackChannels)
      .set({ gone: true, updatedAt: sql`now()` })
      .where(channelOf(workspaceId, oldChannelId))
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .update(slackChannels)
      .set({ isShared: true, sharedMarkedAt: sql`now()`, updatedAt: sql`now()` })
      .where(channelOf(workspaceId, newChannelId))
      .pipe(Effect.mapError(toDatabaseError));
    return outcome(true, false, true);
  });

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

/**
 * Makes a read of one connected person's own channels due
 * (`slack_channel_person_reads`), from their first page, without reading
 * the whole workspace again: their own account connected, or they joined
 * a channel Zeke must look at again. One upsert by primary key. A read of
 * them not yet past its first page starts again, so a page fetched before
 * never counts; one past it goes on, and its last page starts a fresh
 * read of them (`due_again`): restarting it at every join would never let
 * someone joining channels one after another be read to the end.
 */
export const markPersonReadDue = (tx: Transaction, workspaceId: string, slackUserId: string) =>
  tx
    .insert(slackChannelPersonReads)
    .values({ workspaceId, slackUserId, cursor: null, startedAt: sql`now()` })
    .onConflictDoUpdate({
      target: [slackChannelPersonReads.workspaceId, slackChannelPersonReads.slackUserId],
      set: {
        startedAt: sql`case when ${slackChannelPersonReads.cursor} is null
          then now() else ${slackChannelPersonReads.startedAt} end`,
        dueAgain: sql`${slackChannelPersonReads.dueAgain} or ${slackChannelPersonReads.cursor} is not null`,
      },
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

/** Why a link needs attention, from the row's facts; `null` for none. */
const attentionOf = (row: {
  readonly isDeleted: boolean;
  readonly isArchived: boolean;
  readonly gone: boolean;
  readonly boundaryFailed: boolean;
  readonly hasMember: boolean;
}): SlackLinkAttention | null => {
  if (row.isDeleted) return "deleted";
  if (row.isArchived) return "archived";
  if (row.gone) return "unreadable";
  if (row.boundaryFailed) return "not-read";
  if (!row.hasMember) return "no-member";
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

/** The links of a listed channel Zeke turned off, through `slack_links_unlinked_reason_idx`. */
const earlierLinks = alias(slackLinks, "earlier_links");

/**
 * The rows {@link listedChannels} lists for `member` that `filter` keeps,
 * by name, at most `limit`, each with its active link and why the link
 * needs attention, or why Zeke turned its link off. The page walks
 * `slack_channels_listed_idx` in order; each row adds its link's and Zeke
 * channel's primary-key reads and one membership check.
 */
const selectChannelRows = (member: WorkspaceMember, filter: SQL | undefined, limit: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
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
        })
        .from(slackChannels)
        .$dynamic(),
      member,
      filter,
    )
      .orderBy(asc(slackChannels.name), asc(slackChannels.id))
      .limit(limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row): SlackChannelRow => ({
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
      unlinkedReason: row.unlinkedNowPrivate ? ("now-private" as const) : null,
    }));
  });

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
): Effect.Effect<SlackChannelRow | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!canSeeSlackPeople(member.role) || !uuidShape.test(slackChannelRowId)) {
      return undefined;
    }
    const [row] = yield* selectChannelRows(member, eq(slackChannels.id, slackChannelRowId), 1);
    return row;
  }).pipe(Effect.withSpan("findSlackChannelRow"));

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
      where not c.is_private and (c.gone or c.is_deleted or c.is_archived))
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
          and a.status = 'connected' and c.is_private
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
        where c.is_private
      ) as private_seen)
  )::int as value`;
