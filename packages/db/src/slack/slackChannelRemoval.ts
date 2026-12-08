import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  type DatabaseError,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import { fileObjectColumns, type FileObjects, markedRemoving } from "../messageFileRows.ts";
import { channels, messageFiles, messages } from "../schema.ts";

/**
 * Deleting a whole channel Zeke made for Slack and nobody reaches any more,
 * in steps, for the removals that do it (an auto-sync Undo,
 * `slackAutoSyncRemoval.ts`; a merged Slack DM, `slackDmMerge.ts`): its
 * files' bytes first (the server deletes them, then their rows: a
 * `message_files` row must never cascade away while its bytes are stored,
 * and its foreign key refuses its message's deletion), then its messages
 * in batches, then the channel.
 *
 * The messages' parent foreign key runs one lookup per deleted message
 * (`messages_thread_idx`). Postgres takes that index only while its
 * statistics know the channel is long; a channel filled since the last
 * `analyze` (a fresh copy of history) can be scanned whole per message.
 * The server's database role cannot `analyze` (it is neither the table's
 * owner nor `pg_maintain`), so the cost is bounded instead: a batch is
 * {@link removalBatchSize} messages, and a step a few batches.
 */

/** How many messages one batch of a removal deletes. */
export const removalBatchSize = 200;

/**
 * Marks `removing` every file of the channel's messages not marked yet,
 * answering what the store holds for them: through the channel's messages
 * that were sent with files (`file_count`), then
 * `message_files_message_idx`.
 */
export const markChannelFilesRemoving = (tx: Transaction, workspaceId: string, channelId: string) =>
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

/**
 * One step of deleting channel `channelId`: while it still has files'
 * rows, marks any not `removing` yet and answers them (`files`), for the
 * server to delete their bytes (the files sweep forgets their rows). Then
 * deletes its messages, at most `batches` batches of
 * {@link removalBatchSize} (plain replies first, so a deleted parent takes
 * no reply with it beyond its batch), each under the channel row's lock,
 * and once none is left the channel itself (`done`).
 */
export const removeChannelStep = (
  drizzle: EffectPgDatabase,
  input: { readonly workspaceId: string; readonly channelId: string; readonly batches: number },
): Effect.Effect<
  { readonly done: boolean; readonly files: ReadonlyArray<FileObjects> },
  DatabaseError
> =>
  Effect.gen(function* () {
    const { workspaceId, channelId } = input;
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
        return { done: true, files: [] };
      }
    }
    return { done: false, files: [] };
  });
