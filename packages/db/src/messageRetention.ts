import {
  isRetentionChoice,
  type RetentionChoice,
  type RetentionPeriod,
  retentionEstimateCap,
  retentionForever,
} from "@zeke/shared/messageRetention";
import { canChangeMessageRetention } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, lt, ne, type SQL, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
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
  type ChannelAccess,
  type ChannelListOptions,
  type ChannelOfMember,
  type ChannelScope,
  lockChannel,
  type NoChannelAccess,
  readChannel,
} from "./channels.ts";
import { lockChannelRow } from "./channelRowLock.ts";
import { tsMicros } from "./historyBand.ts";
import { tombstoneRows } from "./messageDeletes.ts";
import { fileObjectColumns, type FileObjects, markedRemoving } from "./messageFileRows.ts";
import {
  type ChannelVisibility,
  channels,
  isRetentionCandidateRow,
  messageFiles,
  messages,
  slackFiles,
  workspaces,
} from "./schema.ts";
import {
  iconVersionOf,
  lockActor,
  type NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  type WorkspaceOfMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * How long a workspace keeps its messages ("Keep messages", issue #154;
 * the choices and their words are `@zeke/shared/messageRetention`).
 *
 * **The setting.** `workspaces.message_retention` is the workspace's
 * choice (null for `forever`, the default); `channels.message_retention`
 * a channel's own (null to follow the workspace; `forever` allowed, so a
 * channel can keep everything in a workspace that does not). Only a
 * channel of the kind `channel` has one (a CHECK): conversations and notes
 * follow the workspace. What a channel keeps is its own choice, else its
 * workspace's ({@link keepOf}). Owners and admins choose
 * (`canChangeMessageRetention`, asked of the actor's row locked and read
 * again): {@link setWorkspaceMessageRetention} and
 * {@link setChannelMessageRetention}. A choice deletes
 * nothing by itself.
 *
 * **Cutoffs.** Postgres decides, by its own clock: a message is due once
 * `created_at < now() - interval`, the interval of each choice written in
 * one place, {@link retentionIntervals}. A message copied from Slack's
 * history has its Slack time as `created_at`, so it goes by its age in
 * Slack.
 *
 * **What goes.** Exactly what a delete takes (`messageDeletes.ts`, whose
 * writes the sweep shares through `tombstoneRows`): each due message
 * becomes a tombstone, its text, mentions, reactions, link previews and
 * files go (files marked `removing`, their bytes deleted by the server
 * after the commit or by the files sweep; the storage pool's trigger
 * stops counting them at once), and a reply leaves its parent's summary.
 * A parent that still has replies shows as "This message was deleted."
 * until its last reply goes, by that reply's own age. A hidden tombstone
 * comes back as "This message was deleted." only for a reply from Slack
 * kept by its own age (`findSlackReplyParent` in `threads.ts`). A message from Slack also loses its Slack files not
 * copied (`slack_files`), as Slack's own delete does. History lines are
 * never deleted (`isRetentionCandidateRow`: only `text` rows): they hold
 * no one's words, and nothing deletes one.
 *
 * **Only in Zeke.** Nothing here writes a job to Slack or calls Slack: a
 * channel synced with Slack keeps everything there. The map of Slack
 * messages (`slack_messages`) keeps pointing at the tombstone, so no live
 * edit, reaction or file copy, and no history copy, brings a deleted
 * message back (they all find it deleted). The Slack writers keep each
 * message by its own age too ({@link isKeptAtSlackTs}): the live writer
 * (`sendSlackMessage`) and the history copy and pickup (`writeCopied`)
 * never write a message older than the cutoff, but a young reply is
 * written: under its parent's tombstone, the parent written as a
 * tombstone with no body when Zeke never held it. The history copy does
 * not reach past the channel's cutoff when it starts (`slackHistory.ts`),
 * so nothing older is copied in only to be deleted; a thread older than
 * where the copy starts is not read, so its young replies come only live
 * (the same limit as a thread older than the copy's 180 days).
 *
 * **The sweep.** The server runs it hourly (`messageRetentionSweep.ts` in
 * `apps/server`): {@link listRetentionDueChannels} names the channels
 * with a due message, least recently swept first, and
 * {@link deleteExpiredMessages} deletes one batch of one channel, oldest
 * first, in one transaction under the channel's lock, stamping the
 * channel's `retention_swept_at` so a channel with more to do goes to the
 * back. Its lock order is a delete's without the member row (step 2 of
 * the list in the header of `slackConnections.ts`, then the channel's
 * files, which meet the storage row through its trigger, `slack_files`,
 * the channel's messages, mentions and reactions), as the Slack writer's
 * delete takes it.
 *
 * Exception to design decision 1: the sweep acts for nobody, on channel
 * ids read from our own rows (a workspace or channel that chose to delete),
 * and answers counts, changes and sequences only. Nothing here logs.
 */

/**
 * Each choice that deletes, as the Postgres interval its cutoff steps
 * back by: the one place they are written.
 */
export const retentionIntervals: Readonly<Record<RetentionPeriod, string>> = {
  "2y": "2 years",
  "1y": "1 year",
  "6m": "6 months",
  "90d": "90 days",
  "30d": "30 days",
  "7d": "7 days",
};

/** The cutoff of a period, as SQL: `now()` stepped back by its interval. */
const periodCutoff = (period: RetentionPeriod): SQL =>
  sql`now() - interval ${sql.raw(`'${retentionIntervals[period]}'`)}`;

/** The cutoff of a choice known here, as SQL; `undefined` for forever. */
const cutoffOf = (choice: RetentionChoice): SQL | undefined =>
  choice === retentionForever ? undefined : periodCutoff(choice);

/**
 * The cutoff of a choice read from a row, as SQL: null for `forever` or
 * null, which no `created_at` is below.
 */
const cutoffOfColumn = (choice: SQL) =>
  sql`now() - (case ${choice} ${sql.raw(
    Object.entries(retentionIntervals)
      .map(([key, interval]) => `when '${key}' then interval '${interval}'`)
      .join(" "),
  )} end)`;

/** What a channel keeps, from its row and its workspace's: its own choice, else the workspace's. */
const keepOf = (channel: SQL, workspace: SQL) =>
  sql`coalesce(${channel}.message_retention, ${workspace}.message_retention, 'forever')`;

/**
 * The cutoff now of any two retention choices (SQL): a channel's own and
 * its workspace's, for reads that name their rows by alias (such as
 * workspace search in `search.ts`). Null when the channel keeps everything.
 */
export const channelCutoffOf = (channelChoice: SQL, workspaceChoice: SQL) =>
  sql`(${cutoffOfColumn(sql`coalesce(${channelChoice}, ${workspaceChoice}, 'forever')`)})`;

/**
 * The cutoff now of the outer query's `channels` row, with its
 * `workspaces` row joined: Postgres' `now()` stepped back by what the
 * channel keeps (its own choice, else its workspace's), or null when it
 * keeps everything. For a read that must never show an expired message
 * the sweep has not reached yet (the DMs list's previews).
 */
export const joinedChannelCutoff = channelCutoffOf(
  sql`${channels.messageRetention}`,
  sql`${workspaces.messageRetention}`,
);

/** A choice read back from Postgres: one of the list, or `forever` for anything else. */
const choiceOf = (value: unknown): RetentionChoice =>
  isRetentionChoice(value) ? value : retentionForever;

/** `ids` as an SQL `uuid[]`, each checked to be a uuid. */
const uuidArray = (ids: ReadonlyArray<string>) => {
  const checked = ids.filter((id) => uuidShape.test(id));
  return checked.length === 0
    ? sql`'{}'::uuid[]`
    : sql`array[${sql.join(
        checked.map((id) => sql`${id}`),
        sql`, `,
      )}]::uuid[]`;
};

/**
 * The channel's cutoff now, as microseconds since the epoch (a Slack
 * `ts`'s scale), or `null` when it keeps everything: for the Slack writers
 * that copy old messages in (the history copy and the pickup,
 * `slackHistory.ts`), which never copy a message the sweep would delete.
 * Read inside their transaction, under the channel's lock.
 */
export const retentionFloorMicros = (
  tx: Transaction,
  place: { readonly workspaceId: string; readonly channelId: string },
) =>
  tx
    .execute<{ readonly floor: string | null }>(
      sql`select floor(extract(epoch from ${cutoffOfColumn(keepOf(sql`channel`, sql`workspace`))}) * 1000000)::bigint::text as floor
        from ${channels} as channel
        join ${workspaces} as workspace on workspace.id = channel.workspace_id
        where channel.id = ${place.channelId}::uuid
          and channel.workspace_id = ${place.workspaceId}::uuid`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) =>
        row?.floor === null || row?.floor === undefined ? null : BigInt(row.floor),
      ),
    );

/**
 * Whether a message of the Slack `ts` `slackTs` is kept under the floor
 * {@link retentionFloorMicros} read (`null`: everything is kept): newer
 * than the cutoff. A `ts` not of Slack's shape is kept: this check only
 * ever leaves out what the sweep would delete.
 */
export const isKeptAtSlackTs = (floor: bigint | null, slackTs: string) => {
  if (floor === null) {
    return true;
  }
  const micros = tsMicros(slackTs);
  return micros === undefined || micros > floor;
};

/**
 * Whether the channel `channelId` keeps a message of the Slack `ts`
 * `slackTs` (both SQL): not older than its cutoff now. For the pickup of
 * skipped Slack messages (`slackHistory.ts`), which never reads one again
 * only for it to be deleted.
 */
export const keptAtSlackTs = (slackTs: SQL, channelId: SQL) =>
  sql`not exists (
    select 1 from ${channels} as channel
    join ${workspaces} as workspace on workspace.id = channel.workspace_id
    where channel.id = ${channelId}
      and ${slackTs} ~ '^[0-9]{1,12}[.][0-9]{1,6}$'
      and to_timestamp(${slackTs}::numeric) < ${cutoffOfColumn(keepOf(sql`channel`, sql`workspace`))}
  )`;

// ---------------------------------------------------------------------------
// The setting.

/** What {@link setWorkspaceMessageRetention} answers: the workspace, and whether its choice moved. */
export interface WorkspaceMessageRetentionSet {
  readonly workspace: WorkspaceOfMember;
  readonly changed: boolean;
}

/**
 * Sets the workspace's "Keep messages", for an owner or admin, else
 * {@link WorkspaceRoleNotAllowed}. One statement after the actor's lock;
 * `changed` says whether it moved. `forever` is stored as null.
 */
export const setWorkspaceMessageRetention = (
  member: WorkspaceMember,
  keep: RetentionChoice,
): Effect.Effect<
  WorkspaceMessageRetentionSet,
  WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canChangeMessageRetention(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const stored = keep === retentionForever ? null : keep;
        const [row] = yield* tx
          .execute<{
            readonly id: string;
            readonly name: string;
            readonly link_previews: boolean;
            readonly icon_version: number | null;
            readonly changed: boolean;
          }>(
            sql`with before as (
                select message_retention from ${workspaces} where id = ${member.workspaceId}::uuid
              )
              update ${workspaces} set message_retention = ${stored}
              where id = ${member.workspaceId}::uuid
              returning id, name, link_previews,
                ${iconVersionOf} as icon_version,
                (select message_retention from before) is distinct from ${stored}::text as changed`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          // The actor's row was locked, and a member row exists only with its workspace.
          return yield* Effect.die(new Error("A workspace vanished while setting its retention."));
        }
        return {
          workspace: {
            id: row.id,
            name: row.name,
            role: actor.role,
            linkPreviews: row.link_previews,
            messageRetention: keep,
            iconVersion: row.icon_version,
          },
          changed: row.changed,
        };
      }),
    );
  }).pipe(Effect.withSpan("setWorkspaceMessageRetention"));

/**
 * Sets the channel's own "Keep messages" ({@link keepOf}), or
 * `null` to follow its workspace again, for an owner or admin
 * (`canChangeMessageRetention`, asked of the actor's row locked and read
 * again), and answers the channel and whether it changed. A conversation
 * has no choice of its own: {@link WorkspaceRoleNotAllowed} for someone in
 * it, before anything else, as for every channel action. Nothing is
 * deleted here: the retention sweep deletes what is older than the new
 * cutoff within the hour.
 */
export const setChannelMessageRetention = (
  access: ChannelAccess,
  keep: RetentionChoice | null,
  options: ChannelListOptions = {},
): Effect.Effect<
  { readonly channel: ChannelOfMember; readonly changed: boolean },
  NotAWorkspaceMember | NoChannelAccess | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (channel.kind !== "channel" || !canChangeMessageRetention(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [before] = yield* tx
          .select({ messageRetention: channels.messageRetention })
          .from(channels)
          .where(
            and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId)),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const changed = (before?.messageRetention ?? null) !== keep;
        if (changed) {
          yield* tx
            .update(channels)
            .set({ messageRetention: keep })
            .where(
              and(eq(channels.id, access.channelId), eq(channels.workspaceId, access.workspaceId)),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        const read = yield* readChannel(tx, access.workspaceId, actor.userId, access.channelId, {
          ...options,
          // `canChangeMessageRetention` already limits this write to owners and admins.
          includeSharedInvite: true,
        });
        return { channel: read, changed };
      }),
    );
  }).pipe(Effect.withSpan("setChannelMessageRetention"));

// ---------------------------------------------------------------------------
// The estimate.

/** What a choice would delete now (see {@link estimateWorkspaceRetention}). */
export interface RetentionEstimate {
  readonly messages: number;
  readonly files: number;
  readonly bytes: number;
  /** Whether more than `retentionEstimateCap` messages are due: the numbers are "at least". */
  readonly capped: boolean;
}

const nothingDue: RetentionEstimate = { messages: 0, files: 0, bytes: 0, capped: false };

/**
 * The statement of an estimate, over the channels `channelIds` selects
 * (one id column): at most `retentionEstimateCap + 1` due messages, found
 * channel by channel through `messages_retention_idx`, then their files
 * not being removed, through `message_files_message_idx`, for the
 * messages sent with some. Exported for its plan test.
 */
export const estimateStatement = (channelIds: SQL, keep: RetentionPeriod) => {
  const cutoff = periodCutoff(keep);
  const take = retentionEstimateCap + 1;
  return sql`with due as materialized (
      select due_message.id, due_message.file_count
      from (${channelIds}) as estimated
      cross join lateral (
        select ${messages.id} as id, ${messages.fileCount} as file_count from ${messages}
        where ${messages.channelId} = estimated.id
          and ${isRetentionCandidateRow}
          and ${messages.createdAt} < ${cutoff}
        limit ${take}
      ) as due_message
      limit ${take}
    )
    select (select count(*) from due) as messages,
      count(file.id) as files,
      coalesce(sum(file.size), 0) as bytes
    from due
    join ${messageFiles} as file on file.message_id = due.id and file.status <> 'removing'
    where due.file_count > 0`;
};

/** Runs {@link estimateStatement} and reads its one row. */
const runEstimate = (db: EffectPgDatabase, channelIds: SQL, keep: RetentionChoice) =>
  keep === retentionForever
    ? Effect.succeed(nothingDue)
    : db
        .execute<{
          readonly messages: string | number;
          readonly files: string | number;
          readonly bytes: string | number;
        }>(estimateStatement(channelIds, keep), "objects")
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.map(([row]): RetentionEstimate => {
            const counted = Number(row?.messages ?? 0);
            return {
              messages: Math.min(counted, retentionEstimateCap),
              files: Number(row?.files ?? 0),
              bytes: Number(row?.bytes ?? 0),
              capped: counted > retentionEstimateCap,
            };
          }),
        );

/**
 * The channels and conversations of a workspace that follow its choice:
 * every one without a choice of its own. Exported for the plan test.
 */
export const workspaceFollowersOf = (workspaceId: string) =>
  sql`select ${channels.id} as id from ${channels}
    where ${channels.workspaceId} = ${workspaceId}::uuid
      and ${channels.messageRetention} is null`;

/**
 * What the workspace's choice `keep` would delete now, in its
 * conversations and the channels that follow it, for an owner or admin,
 * else {@link WorkspaceRoleNotAllowed}: shown messages older than its
 * cutoff, their files and bytes (see `MessageRetentionEstimate`), counted
 * up to `retentionEstimateCap` messages. One statement, locking nothing.
 */
export const estimateWorkspaceRetention = (
  member: WorkspaceMember,
  keep: RetentionChoice,
): Effect.Effect<RetentionEstimate, WorkspaceRoleNotAllowed | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!canChangeMessageRetention(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* runEstimate(drizzle, workspaceFollowersOf(member.workspaceId), keep);
  }).pipe(Effect.withSpan("estimateWorkspaceRetention"));

/**
 * What the channel's own choice `keep` would delete now, for an owner or
 * admin, else {@link WorkspaceRoleNotAllowed}, as for a conversation
 * (which has no choice of its own). One statement, locking nothing.
 */
export const estimateChannelRetention = (
  access: ChannelAccess,
  keep: RetentionChoice,
): Effect.Effect<RetentionEstimate, WorkspaceRoleNotAllowed | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (access.kind !== "channel" || !canChangeMessageRetention(access.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* runEstimate(drizzle, sql`select ${access.channelId}::uuid as id`, keep);
  }).pipe(Effect.withSpan("estimateChannelRetention"));

// ---------------------------------------------------------------------------
// The sweep.

/** A channel the sweep deletes from, as {@link listRetentionDueChannels} read it. */
export interface RetentionPlace {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly visibility: ChannelVisibility;
}

/**
 * The statement of {@link listRetentionDueChannels}, exported for its plan
 * test: the channels of the workspaces that delete
 * (`workspaces_message_retention_idx`) that follow them, and the channels
 * with a choice of their own (`channels_message_retention_idx`) in the
 * others, each kept only when its oldest candidate message is past its
 * cutoff (one probe of `messages_retention_idx`).
 */
export const retentionDueStatement = (
  limit: number,
  onlyWorkspaceIds?: ReadonlyArray<string>,
) => sql`select kept.id as channel_id, kept.workspace_id, kept.visibility from (
      select channel.id, channel.workspace_id, channel.visibility, channel.retention_swept_at,
        ${keepOf(sql`channel`, sql`workspace`)} as keep
      from ${workspaces} as workspace
      join ${channels} as channel on channel.workspace_id = workspace.id
      where workspace.message_retention is not null
      union all
      select channel.id, channel.workspace_id, channel.visibility, channel.retention_swept_at,
        channel.message_retention as keep
      from ${channels} as channel
      join ${workspaces} as workspace on workspace.id = channel.workspace_id
      where channel.message_retention is not null and workspace.message_retention is null
    ) as kept
    where kept.keep <> 'forever'
      ${onlyWorkspaceIds === undefined ? sql`` : sql`and kept.workspace_id = any(${uuidArray(onlyWorkspaceIds)})`}
      and exists (
        select 1 from ${messages}
        where ${messages.channelId} = kept.id
          and ${isRetentionCandidateRow}
          and ${messages.createdAt} < ${cutoffOfColumn(sql`kept.keep`)}
      )
    order by kept.retention_swept_at asc nulls first, kept.id
    limit ${limit}`;

/**
 * At most `limit` channels with a message past their cutoff, the least
 * recently swept first. Locks nothing: {@link deleteExpiredMessages}
 * reads the choice again under the channel's lock. `onlyWorkspaceIds` is
 * for tests, which share one database (`sweepOnly`).
 */
export const listRetentionDueChannels = (
  limit: number,
  options: { readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
): Effect.Effect<ReadonlyArray<RetentionPlace>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{
        readonly channel_id: string;
        readonly workspace_id: string;
        readonly visibility: ChannelVisibility;
      }>(retentionDueStatement(limit, options.onlyWorkspaceIds), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => ({
      workspaceId: row.workspace_id,
      channelId: row.channel_id,
      visibility: row.visibility,
    }));
  }).pipe(Effect.withSpan("listRetentionDueChannels"));

/** What one batch of {@link deleteExpiredMessages} did. */
export interface ExpiredMessagesDeleted {
  /** How many messages became tombstones. */
  readonly deleted: number;
  /** Whether the batch was full: the channel may have more due. */
  readonly more: boolean;
  /** The channel's latest change after the batch, `null` when nothing was deleted. */
  readonly change: number | null;
  /** Whether someone's unread or mention count may have dropped. */
  readonly countsChanged: boolean;
  /** Whether any counted as a mention for anyone. */
  readonly mentionsRemoved: boolean;
  /**
   * The largest sequence among the deleted rows that may have been in a
   * count, `null` for none: the notice's `deletedSequence`.
   */
  readonly countedSequence: number | null;
  /** The files marked `removing`: what the server deletes from the store. */
  readonly removedFiles: ReadonlyArray<FileObjects>;
}

const nothingDeleted: ExpiredMessagesDeleted = {
  deleted: 0,
  more: false,
  change: null,
  countsChanged: false,
  mentionsRemoved: false,
  countedSequence: null,
  removedFiles: [],
};

/** The scope of the sweep's writes: it reads as nobody (no one's reactions or mentions). */
const sweepScopeOf = (place: RetentionPlace): ChannelScope => ({
  workspaceId: place.workspaceId,
  channelId: place.channelId,
  userId: "",
});

/**
 * Deletes at most `limit` messages of the channel `place` names that are
 * past its cutoff, oldest first, in one transaction: the channel's row
 * locked, what it keeps read again under that lock (its own choice, else
 * its workspace's, now), the due rows read through
 * `messages_retention_idx`, their files marked `removing`, their Slack
 * files not copied dropped, then the delete's own writes for all of them
 * at once (`tombstoneRows`), and the channel stamped as swept. A channel
 * gone, or that keeps everything now, deletes nothing. Never writes a job
 * to Slack.
 */
export const deleteExpiredMessages = (
  place: RetentionPlace,
  limit: number,
): Effect.Effect<ExpiredMessagesDeleted, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(place.workspaceId) || !uuidShape.test(place.channelId)) {
      return nothingDeleted;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const visibility = yield* lockChannelRow(tx, place.workspaceId, place.channelId);
        if (visibility === null) {
          return nothingDeleted;
        }
        const keep = yield* keepUnderLock(tx, place);
        const cutoff = cutoffOf(keep);
        const rows =
          cutoff === undefined
            ? []
            : yield* tx
                .select({
                  id: messages.id,
                  sequence: messages.sequence,
                  authorUserId: messages.authorUserId,
                  parentMessageId: messages.parentMessageId,
                  alsoInChannel: messages.alsoInChannel,
                  fileCount: messages.fileCount,
                  slackAuthorId: messages.slackAuthorId,
                })
                .from(messages)
                .where(
                  and(
                    eq(messages.channelId, place.channelId),
                    eq(messages.workspaceId, place.workspaceId),
                    isRetentionCandidateRow,
                    lt(messages.createdAt, cutoff),
                    // Read again in this statement: the workspace's choice is
                    // not on the locked row, and a change committed since
                    // `keepUnderLock` must decide this batch.
                    lt(messages.createdAt, keptNowCutoff(place)),
                  ),
                )
                .orderBy(asc(messages.createdAt))
                .limit(limit)
                .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .update(channels)
          .set({ retentionSweptAt: sql`now()` })
          .where(and(eq(channels.id, place.channelId), eq(channels.workspaceId, place.workspaceId)))
          .pipe(Effect.mapError(toDatabaseError));
        if (rows.length === 0) {
          return nothingDeleted;
        }
        const withFiles = rows.filter((row) => row.fileCount > 0).map((row) => row.id);
        const removedFiles =
          withFiles.length === 0
            ? []
            : yield* tx
                .update(messageFiles)
                .set(markedRemoving)
                .where(
                  and(
                    eq(messageFiles.workspaceId, place.workspaceId),
                    eq(messageFiles.channelId, place.channelId),
                    inArray(messageFiles.messageId, withFiles),
                    ne(messageFiles.status, "removing"),
                  ),
                )
                .returning(fileObjectColumns)
                .pipe(Effect.mapError(toDatabaseError));
        const fromSlack = rows.filter((row) => row.slackAuthorId !== null).map((row) => row.id);
        if (fromSlack.length > 0) {
          // Their files left in Slack, as Slack's own delete drops them
          // (`dropSlackFilesOf`): the copied ones are marked above.
          yield* tx
            .delete(slackFiles)
            .where(inArray(slackFiles.messageId, fromSlack))
            .pipe(Effect.mapError(toDatabaseError));
        }
        const done = yield* tombstoneRows(tx, sweepScopeOf(place), rows);
        return {
          deleted: rows.length,
          more: rows.length === limit,
          change: done.change,
          countsChanged: done.countsChanged,
          mentionsRemoved: done.mentionsRemoved,
          countedSequence: done.countedSequence,
          removedFiles,
        };
      }),
    );
  }).pipe(Effect.withSpan("deleteExpiredMessages"));

/**
 * The channel's cutoff as one subquery, read in the statement that uses
 * it: null (nothing below it) when it keeps everything now.
 */
const keptNowCutoff = (place: RetentionPlace) =>
  sql`(select ${cutoffOfColumn(keepOf(sql`channel`, sql`workspace`))}
    from ${channels} as channel
    join ${workspaces} as workspace on workspace.id = channel.workspace_id
    where channel.id = ${place.channelId}::uuid
      and channel.workspace_id = ${place.workspaceId}::uuid)`;

/** What the locked channel keeps now: its own choice, else its workspace's. */
const keepUnderLock = (tx: Transaction, place: RetentionPlace) =>
  tx
    .execute<{ readonly keep: string }>(
      sql`select ${keepOf(sql`channel`, sql`workspace`)} as keep
        from ${channels} as channel
        join ${workspaces} as workspace on workspace.id = channel.workspace_id
        where channel.id = ${place.channelId}::uuid
          and channel.workspace_id = ${place.workspaceId}::uuid`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => choiceOf(row?.keep)),
    );
