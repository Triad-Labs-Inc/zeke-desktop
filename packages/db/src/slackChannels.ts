import type { SlackUnlinkReason } from "@zeke/shared/slackChannelLimits";
import { canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, or, type SQL, sql } from "drizzle-orm";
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
  slackChannelMembers,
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
 * `slack_channel_reads` row, `slack_channels` rows and
 * `slack_channel_members` rows in that order (the one list in the header
 * of `slackConnections.ts`).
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
 * count a page with one read. Two statements: the page's linked rows as
 * they were, through the active links' index, then the upsert.
 */
export const upsertChannels = (
  tx: Transaction,
  workspaceId: string,
  teamId: string,
  readId: string,
  input: ReadonlyArray<SlackChannelInput>,
): Effect.Effect<UpsertedChannels, DatabaseError> => {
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
    const written = yield* writeChannelRows(tx, [...rows.values()]);
    return {
      written,
      linkedRenamed: linked.some((row) => rows.get(row.slackChannelId)?.name !== row.name),
      linkedPrivate: linked
        .filter((row) => rows.get(row.slackChannelId)?.isPrivate === true)
        .map((row) => row.slackChannelId),
    };
  });
};

/**
 * Whether a row stays private whatever the page says: Slack's event said
 * it became private after the page's read started (or the read is not
 * the workspace's any more), so the page may have been fetched before the
 * change. The read's row is the workspace's one row, by primary key.
 */
const markedPrivateSinceRead = sql`coalesce(${slackChannels.markedPrivateAt} > coalesce(
  (select ${slackChannelReads.startedAt} from ${slackChannelReads}
    where ${slackChannelReads.workspaceId} = excluded.workspace_id
      and ${slackChannelReads.readId} = excluded.read_id),
  '-infinity'::timestamptz), false)`;

const writeChannelRows = (
  tx: Transaction,
  rows: ReadonlyArray<NonNullable<ReturnType<typeof toChannelRow>>>,
) =>
  tx
    .insert(slackChannels)
    .values([...rows])
    .onConflictDoUpdate({
      target: [slackChannels.workspaceId, slackChannels.slackChannelId],
      set: {
        slackTeamId: sql`excluded.slack_team_id`,
        name: sql`excluded.name`,
        isPrivate: sql`excluded.is_private or ${markedPrivateSinceRead}`,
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
    yield* tx.delete(slackChannels).where(eq(slackChannels.workspaceId, workspaceId));
  }).pipe(Effect.mapError(toDatabaseError));

/** A channel event from Slack, as the server read it. Ids are lookup keys only. */
export type SlackChannelEvent =
  | { readonly kind: "renamed"; readonly slackChannelId: string; readonly name: string }
  | { readonly kind: "archived"; readonly slackChannelId: string; readonly archived: boolean }
  | { readonly kind: "deleted"; readonly slackChannelId: string }
  | { readonly kind: "shared"; readonly slackChannelId: string; readonly shared: boolean }
  | { readonly kind: "madePrivate" | "madePublic"; readonly slackChannelId: string }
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
  /**
   * Whether a read is due: the event named a channel Zeke does not know,
   * or changed whether a channel is private.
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

/**
 * One channel event for the Zeke workspace connected to Slack workspace
 * `teamId` (the event's team only finds the connected row), in one
 * transaction under the Slack lock. Each kind is one or two statements by
 * the channel's unique key:
 *
 * - `renamed`, `archived`, `deleted`, `shared`: that row's field. An
 *   unknown channel makes a read due (a channel created since, or a
 *   private one someone connected was just added to).
 * - `madePrivate`: the row turns private, and its active link to a public
 *   Zeke channel is turned off ({@link unlinkNowPrivateLinks}). The read
 *   starts again first ({@link restartChannelsRead}): a page fetched
 *   before the change would save the channel public again, which
 *   `marked_private_at` also refuses.
 * - `madePublic`: only a fresh read, which makes the row public once
 *   Slack confirms it. The event alone never shows a private channel's
 *   name to everyone.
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
        const outcome = (changed: boolean, readDue = false, linksChanged = false) => ({
          workspaceId,
          changed,
          readDue,
          linksChanged,
        });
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
            const renamed = yield* setField(event.slackChannelId, { name });
            if (!renamed) {
              return yield* known(false);
            }
            return outcome(true, false, yield* isLinked(event.slackChannelId));
          }
          case "madePrivate": {
            // The read's row before the channel's (the lock order).
            yield* restartChannelsRead(tx, workspaceId);
            const marked = yield* setField(event.slackChannelId, {
              isPrivate: true,
              markedPrivateAt: sql`now()`,
            });
            if (!marked) {
              return outcome(false, true);
            }
            const unlinked = yield* unlinkNowPrivateLinks(tx, workspaceId, [event.slackChannelId]);
            return outcome(true, true, unlinked.length > 0);
          }
          case "madePublic":
            yield* restartChannelsRead(tx, workspaceId);
            return outcome(false, true);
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
                // Both ids have links: the next read sorts out which one
                // Slack still knows. Marked before any channel row is
                // locked (the lock order).
                yield* markDue(tx, workspaceId);
                return outcome(false, true);
              }
              yield* tx
                .delete(slackChannels)
                .where(channelOf(workspaceId, event.newChannelId))
                .pipe(Effect.mapError(toDatabaseError));
            }
            // Under the Slack lock the row read above is still there.
            const moved = yield* setField(event.oldChannelId, {
              slackChannelId: event.newChannelId,
              isShared: true,
            });
            return outcome(moved, false, moved);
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
 * One page of the Channels tab, for everyone but guests
 * (`canSeeSlackPeople`, the People tab's rule): the channels
 * {@link listedChannels} lists, by name, after `after`, at most `limit`,
 * those whose name holds `query` when it is not empty, each with its
 * active link and why the link needs attention, or why Zeke turned its
 * link off. The page walks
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
        unlinkedReason: row.unlinkedNowPrivate ? ("now-private" as const) : null,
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
