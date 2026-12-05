import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import { stopSlackHistoryCopies } from "../historyBand.ts";
import { fileObjectColumns, type FileObjects, markedRemoving } from "../messageFileRows.ts";
import {
  channelMembers,
  channels,
  type ChannelVisibility,
  messageFiles,
  messages,
  slackAutoSyncs,
  slackLinks,
} from "../schema.ts";
import { SlackAutoSyncKept, SlackAutoSyncMissing } from "./slackAutoSync.ts";
import { zekeWriteSeen } from "./slackAutoSyncRows.ts";
import { findSlackChannelRow } from "./slackChannels.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  lockMemberRows,
  NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "../workspaces.ts";

/**
 * Undo of a channel auto-sync made (`slackAutoSync.ts` says when it is
 * allowed), and the removal that follows. Zeke had no way to delete a
 * channel, so it is two steps:
 *
 * 1. The request ({@link undoSlackAutoSync}), one transaction: the link
 *    off and its copies stopped, the channel's files `removing`, everyone
 *    out of it, the channel private under a freed name (`removed-<id>`),
 *    so nobody reaches it any more, and its row `removing`.
 * 2. For nobody, by the id of our own row ({@link continueSlackAutoSyncRemoval}),
 *    right after the request and in the hourly sweep: once no file's row
 *    is left (the server deletes the bytes, then the rows: a
 *    `message_files` row must never cascade away while its bytes are
 *    stored, and its foreign key refuses its message's deletion), the
 *    messages in batches, then the channel, and the row `removed`.
 *
 * The messages' parent foreign key runs one lookup per deleted message
 * (`messages_thread_idx`). Postgres takes that index only while its
 * statistics know the channel is long; a channel filled since the last
 * `analyze` (a fresh copy of history) can be scanned whole per message.
 * The server's database role cannot `analyze` (it is neither the table's
 * owner nor `pg_maintain`), so the cost is bounded instead: a batch is
 * {@link removalBatchSize} messages, a step a few batches, and each step
 * moves the row to the back of the queue (`updated_at`), so one long
 * removal never holds up the others.
 *
 * Lock order: the one list in the header of `slackConnections.ts`. The
 * request takes member rows, the channel row, the Slack lock, the link,
 * its copies, the channel's files and people, then its row (19); a later
 * step takes the channel row alone, then its messages.
 */

/** What an Undo did, for the server: the channel's files to delete, and who lost it. */
export interface SlackAutoSyncUndone {
  readonly channelId: string;
  readonly visibility: ChannelVisibility;
  /** Who was in the channel: their channel lists and notes change. */
  readonly removedUserIds: ReadonlyArray<string>;
  /** The channel's files, `removing` now: their bytes go before their rows. */
  readonly files: ReadonlyArray<FileObjects>;
  /** The Channels tab's row of the Slack channel. */
  readonly slackChannelRowId: string;
  /** The auto-sync row the removal goes on with ({@link continueSlackAutoSyncRemoval}). */
  readonly removalId: string;
}

/**
 * Undo: an owner or admin removes the channel auto-sync made for the
 * Slack channel `slackChannelRowId`, which the tab must list for them as
 * synced, its Zeke channel theirs to see ({@link SlackAutoSyncMissing}
 * otherwise), while nothing after the link was written from Zeke and the
 * link is still the one auto-sync made ({@link SlackAutoSyncKept}). In one
 * transaction: the link off and its copies stopped, the channel's files
 * `removing`, everyone out of it, the channel private under a freed name
 * (`removed-<id>`), and its row `removing`. The rest is
 * {@link continueSlackAutoSyncRemoval}'s.
 */
export const undoSlackAutoSync = (
  member: WorkspaceMember,
  slackChannelRowId: string,
): Effect.Effect<
  SlackAutoSyncUndone,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | SlackAutoSyncMissing
  | SlackAutoSyncKept
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canManageSlack(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const row = yield* findSlackChannelRow(member, slackChannelRowId);
    const channel = row?.link?.channel;
    if (row === undefined || row.link === null || channel === undefined || channel === null) {
      return yield* new SlackAutoSyncMissing();
    }
    if (row.autoSync?.state !== "synced") {
      return yield* new SlackAutoSyncMissing();
    }
    const linkId = row.link.id;
    const channelId = channel.id;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const people = yield* tx
          .select({ userId: channelMembers.userId })
          .from(channelMembers)
          .where(
            and(
              eq(channelMembers.workspaceId, member.workspaceId),
              eq(channelMembers.channelId, channelId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const locked = yield* lockMemberRows(tx, member.workspaceId, [
          member.userId,
          ...people.map((person) => person.userId).filter((userId) => userId !== member.userId),
        ]);
        const actor = locked.find((entry) => entry.userId === member.userId);
        if (actor === undefined || !actor.isActive) {
          return yield* new NotAWorkspaceMember();
        }
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [locking] = yield* tx
          .select({ visibility: channels.visibility })
          .from(channels)
          .where(and(eq(channels.id, channelId), eq(channels.workspaceId, member.workspaceId)))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (locking === undefined) {
          return yield* new SlackAutoSyncMissing();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const [auto] = yield* tx
          .select({ id: slackAutoSyncs.id, slackChannelId: slackAutoSyncs.slackChannelId })
          .from(slackAutoSyncs)
          .innerJoin(
            slackLinks,
            and(
              eq(slackLinks.id, slackAutoSyncs.linkId),
              eq(slackLinks.status, "active"),
              eq(slackLinks.channelId, channelId),
            ),
          )
          .where(
            and(
              eq(slackAutoSyncs.workspaceId, member.workspaceId),
              eq(slackAutoSyncs.state, "synced"),
              eq(slackAutoSyncs.linkId, linkId),
              eq(slackAutoSyncs.channelId, channelId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (auto === undefined || (yield* zekeWriteSeen(tx, { channelId, linkId }))) {
          return yield* new SlackAutoSyncKept();
        }
        yield* tx
          .update(slackLinks)
          .set({ status: "unlinked", unlinkedAt: sql`now()` })
          .where(eq(slackLinks.id, linkId))
          .pipe(Effect.mapError(toDatabaseError));
        yield* stopSlackHistoryCopies(tx, [linkId], "unlinked");
        const files = yield* markChannelFilesRemoving(tx, member.workspaceId, channelId);
        const removed = yield* tx
          .delete(channelMembers)
          .where(
            and(
              eq(channelMembers.workspaceId, member.workspaceId),
              eq(channelMembers.channelId, channelId),
            ),
          )
          .returning({ userId: channelMembers.userId })
          .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .update(channels)
          .set({
            visibility: "private",
            name: sql`'removed-' || replace(${channels.id}::text, '-', '')`,
          })
          .where(eq(channels.id, channelId))
          .pipe(Effect.mapError(toDatabaseError));
        yield* tx
          .update(slackAutoSyncs)
          .set({ state: "removing", decidedBy: actor.userId, updatedAt: sql`now()` })
          .where(eq(slackAutoSyncs.id, auto.id))
          .pipe(Effect.mapError(toDatabaseError));
        return {
          channelId,
          visibility: locking.visibility,
          removedUserIds: removed.map((entry) => entry.userId),
          files,
          slackChannelRowId,
          removalId: auto.id,
        } satisfies SlackAutoSyncUndone;
      }),
    );
  }).pipe(Effect.withSpan("undoSlackAutoSync"));

/**
 * Marks `removing` every file of the channel's messages not marked yet,
 * answering what the store holds for them: through the channel's messages
 * that were sent with files (`file_count`), then
 * `message_files_message_idx`.
 */
const markChannelFilesRemoving = (tx: Transaction, workspaceId: string, channelId: string) =>
  tx
    .update(messageFiles)
    .set(markedRemoving)
    .where(
      and(
        eq(messageFiles.workspaceId, workspaceId),
        isNotNull(messageFiles.messageId),
        sql`${messageFiles.status} <> 'removing'`,
        sql`${messageFiles.messageId} in (select ${messages.id} from ${messages}
          where ${messages.channelId} = ${channelId}::uuid and ${messages.fileCount} > 0)`,
      ),
    )
    .returning(fileObjectColumns)
    .pipe(Effect.mapError(toDatabaseError));

/** How many messages one batch of a removal deletes. */
export const removalBatchSize = 200;

/**
 * For the hourly sweep and right after an Undo: the removals still to
 * finish, oldest first, at most `limit` (`slack_auto_syncs_removing_idx`).
 * `onlyWorkspaceIds` keeps the answer to those: tests share one Postgres.
 */
export const listSlackAutoSyncRemovals = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ id: slackAutoSyncs.id })
      .from(slackAutoSyncs)
      .where(
        and(
          eq(slackAutoSyncs.state, "removing"),
          input.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackAutoSyncs.workspaceId,
                input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              ),
        ),
      )
      .orderBy(asc(slackAutoSyncs.updatedAt))
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  }).pipe(Effect.withSpan("listSlackAutoSyncRemovals"));

/**
 * One step of the removal `removalId` (an id read from our rows), for
 * nobody: while the channel still has files' rows, marks any not
 * `removing` yet and answers them, for the server to delete their bytes
 * (the files sweep forgets their rows): no file's row may cascade away
 * while its bytes are stored. Then deletes its messages, at most
 * `batches` batches of {@link removalBatchSize} (plain replies first, so
 * a deleted parent takes no reply with it beyond its batch), each under
 * the channel row's lock, and once none is left the channel itself, its
 * row then `removed`. A step that does not finish moves the row to the
 * back (`updated_at`). Answers whether it finished.
 */
export const continueSlackAutoSyncRemoval = (input: {
  readonly removalId: string;
  readonly batches: number;
}): Effect.Effect<
  { readonly done: boolean; readonly files: ReadonlyArray<FileObjects> },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.removalId)) {
      return { done: true, files: [] };
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ workspaceId: slackAutoSyncs.workspaceId, channelId: slackAutoSyncs.channelId })
      .from(slackAutoSyncs)
      .where(and(eq(slackAutoSyncs.id, input.removalId), eq(slackAutoSyncs.state, "removing")))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return { done: true, files: [] };
    }
    const { workspaceId, channelId } = row;
    if (channelId === null) {
      yield* markRemoved(drizzle, input.removalId);
      return { done: true, files: [] };
    }
    const filesLeft = yield* drizzle
      .select({ status: messageFiles.status })
      .from(messageFiles)
      .where(
        and(
          eq(messageFiles.workspaceId, workspaceId),
          sql`${messageFiles.messageId} in (select ${messages.id} from ${messages}
            where ${messages.channelId} = ${channelId}::uuid and ${messages.fileCount} > 0)`,
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    if (filesLeft.length > 0) {
      const files = yield* inTransaction(drizzle, (tx) =>
        markChannelFilesRemoving(tx, workspaceId, channelId),
      );
      yield* toTheBack(drizzle, input.removalId);
      return { done: false, files };
    }
    for (let batch = 0; batch < input.batches; batch += 1) {
      const step = yield* inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          const [held] = yield* tx
            .select({ id: channels.id })
            .from(channels)
            .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
            .for("update")
            .pipe(Effect.mapError(toDatabaseError));
          if (held === undefined) {
            return "gone" as const;
          }
          const deleted = yield* tx
            .execute<{ id: string }>(
              sql`delete from ${messages} where ${messages.id} in (
                  select ${messages.id} from ${messages}
                  where ${messages.channelId} = ${channelId}::uuid
                  order by (${messages.parentMessageId} is null), ${messages.sequence} desc
                  limit ${removalBatchSize})
                returning ${messages.id} as id`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          if (deleted.rows.length > 0) {
            return "more" as const;
          }
          yield* tx
            .delete(channels)
            .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
            .pipe(Effect.mapError(toDatabaseError));
          return "gone" as const;
        }),
      );
      if (step === "gone") {
        yield* markRemoved(drizzle, input.removalId);
        return { done: true, files: [] };
      }
    }
    yield* toTheBack(drizzle, input.removalId);
    return { done: false, files: [] };
  }).pipe(Effect.withSpan("continueSlackAutoSyncRemoval"));

/** A step that did not finish: its row goes to the back of the removals still to do. */
const toTheBack = (drizzle: EffectPgDatabase, removalId: string) =>
  drizzle
    .update(slackAutoSyncs)
    .set({ updatedAt: sql`now()` })
    .where(and(eq(slackAutoSyncs.id, removalId), eq(slackAutoSyncs.state, "removing")))
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

const markRemoved = (drizzle: EffectPgDatabase, removalId: string) =>
  drizzle
    .update(slackAutoSyncs)
    .set({ state: "removed", channelId: null, linkId: null, updatedAt: sql`now()` })
    .where(and(eq(slackAutoSyncs.id, removalId), eq(slackAutoSyncs.state, "removing")))
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);
