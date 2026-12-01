import { and, asc, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { messageFiles, messages } from "./schema.ts";
import {
  unsentFileLifetimeHours,
  removalGraceMinutes,
  type FileObjects,
  markedRemoving,
  fileObjectColumns,
  inChannel,
} from "./messageFileRows.ts";

/**
 * Removing message files' rows: marking a deleted message's files
 * `removing`, forgetting rows once their bytes are gone, and the hourly
 * sweep's statements. See `messageFiles.ts` for the order that keeps every
 * stored byte under a row, and why the sweep acts for nobody.
 */

/**
 * Starts removing the files of message `messageId`, in its delete's
 * transaction: marks them `removing`, so no download serves them from
 * now on, and answers what the store holds for them, for the server to
 * delete after the commit. One statement through
 * `message_files_message_idx`.
 */
export const startRemovingFilesOf = (
  tx: Transaction,
  access: ChannelAccess,
  messageId: string,
): Effect.Effect<ReadonlyArray<FileObjects>, DatabaseError> =>
  tx
    .update(messageFiles)
    .set(markedRemoving)
    .where(
      and(
        inChannel(access),
        eq(messageFiles.messageId, messageId),
        ne(messageFiles.status, "removing"),
      ),
    )
    .returning(fileObjectColumns)
    .pipe(Effect.mapError(toDatabaseError));

/**
 * Forgets the rows of `fileIds` once the server deleted their bytes:
 * only rows `removing`, and of an unsent upload only after
 * {@link removalGraceMinutes} (see the top of this file); a sent file's
 * row as soon as it was started more than a minute ago, so the starts a
 * person made in the last minute stay counted ({@link uploadCountsStatement}
 * counts rows) however fast they send and delete. A row kept back stays
 * `removing`, read by nobody, and the sweep forgets it after the grace.
 * Answers how many were deleted. Used by the background removal after a
 * delete and by the sweep.
 */
export const forgetFiles = (
  fileIds: ReadonlyArray<string>,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (fileIds.length === 0) {
      return 0;
    }
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .delete(messageFiles)
      .where(
        and(
          inArray(messageFiles.id, [...fileIds]),
          eq(messageFiles.status, "removing"),
          sql`((${messageFiles.messageId} is not null and ${messageFiles.createdAt} < now() - interval '1 minute') or ${messageFiles.removingAt} < now() - make_interval(mins => ${removalGraceMinutes}))`,
        ),
      )
      .returning({ id: messageFiles.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length;
  }).pipe(Effect.withSpan("forgetFiles"));

/**
 * Limits the sweep's steps to one workspace's rows. For tests only, so a
 * test sweeps the rows it made and not the whole local database: the
 * Worker's sweep always runs unscoped.
 */
export interface SweepScope {
  readonly workspaceId: string;
}

/**
 * The sweep's first step: marks `removing` at most `limit` uploads never
 * sent and started more than {@link unsentFileLifetimeHours} ago, oldest
 * first through `message_files_unsent_idx`, and answers what the store may
 * hold for them. Rows another statement holds (a send attaching one at
 * this moment) are skipped, and a row it attached meanwhile no longer
 * matches. Its own query function so a test can `EXPLAIN` it.
 */
export const markUnsentFilesRemoving = (
  limit: number,
  scope?: SweepScope,
): Effect.Effect<ReadonlyArray<FileObjects>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .update(messageFiles)
      .set(markedRemoving)
      .where(inArray(messageFiles.id, unsentFilesQuery(drizzle, limit, scope)))
      .returning(fileObjectColumns)
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("markUnsentFilesRemoving"));

/** The unsent uploads past their lifetime, oldest first; see {@link markUnsentFilesRemoving}. */
export const unsentFilesQuery = (
  db: EffectPgDatabase | Transaction,
  limit: number,
  scope?: SweepScope,
) =>
  db
    .select({ id: messageFiles.id })
    .from(messageFiles)
    .where(
      and(
        isNull(messageFiles.messageId),
        ne(messageFiles.status, "removing"),
        lt(messageFiles.createdAt, sql`now() - make_interval(hours => ${unsentFileLifetimeHours})`),
        scope === undefined ? undefined : eq(messageFiles.workspaceId, scope.workspaceId),
      ),
    )
    .orderBy(asc(messageFiles.createdAt))
    .limit(limit)
    .for("update", { skipLocked: true });

/**
 * The sweep's rollback step: the files of messages deleted by a Worker
 * from before files (brought back by a rollback), which marked nothing
 * `removing`. Such a message is deleted but keeps a `file_count` above 0,
 * since this Worker's delete sets it to 0 (see `file_count` in
 * `schema.ts`). For at most `limit` of them, oldest deletion first through
 * `messages_deleted_with_files_idx` (which holds only them), it marks
 * their `ready` files `removing` through `message_files_message_idx`, sets
 * the count to 0, and answers how many messages it took and what the
 * store holds for their files, for the sweep to delete and then forget
 * (they are sent files). One statement; rows another statement holds are
 * skipped. Without it such files would stay stored for ever, though no
 * download serves them.
 */
export const markFilesOfDeletedRemoving = (
  limit: number,
  scope?: SweepScope,
): Effect.Effect<
  { readonly messages: number; readonly files: ReadonlyArray<FileObjects> },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly messages: number | string; readonly files: unknown }>(
        filesOfDeletedStatement(limit, scope),
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return {
      messages: Number(row?.messages ?? 0),
      files: decodeFileObjects(row?.files ?? []),
    };
  }).pipe(Effect.withSpan("markFilesOfDeletedRemoving"));

/** The files {@link filesOfDeletedStatement} answers, checked when read. */
const decodeFileObjects = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      workspaceId: Schema.String,
      fileId: Schema.String,
      uploadId: Schema.NullOr(Schema.String),
    }),
  ),
);

/** The statement of {@link markFilesOfDeletedRemoving}, for a test to `EXPLAIN`. */
export const filesOfDeletedStatement = (limit: number, scope?: SweepScope) =>
  sql`with deleted as (
    select ${messages.id} as id, ${messages.channelId} as channel_id from ${messages}
    where ${messages.deletedAt} is not null and ${messages.fileCount} > 0
      ${scope === undefined ? sql`` : sql`and ${messages.workspaceId} = ${scope.workspaceId}`}
    order by ${messages.deletedAt}
    limit ${limit}
    for update skip locked
  ), cleared as (
    update ${messages} set file_count = 0 from deleted where ${messages.id} = deleted.id
  ), marked as (
    update ${messageFiles} set status = 'removing', removing_at = now()
    from deleted
    where ${messageFiles.messageId} = deleted.id
      and ${messageFiles.channelId} = deleted.channel_id
      and ${messageFiles.status} = 'ready'
    returning ${messageFiles.workspaceId} as workspace_id, ${messageFiles.id} as id,
      ${messageFiles.uploadId} as upload_id
  )
  select (select count(*) from deleted)::integer as "messages",
    coalesce((select json_agg(json_build_object(
      'workspaceId', workspace_id, 'fileId', id, 'uploadId', upload_id)) from marked),
      '[]'::json) as "files"`;

/**
 * The sweep's last step: at most `limit` rows `removing` for longer than
 * {@link removalGraceMinutes}, oldest first through
 * `message_files_removing_idx`: rows whose background removal failed or
 * was lost, and unsent uploads whose grace has passed. The sweep deletes
 * their bytes (again) and then forgets them ({@link forgetFiles}).
 */
export const listFilesToForget = (
  limit: number,
  scope?: SweepScope,
): Effect.Effect<ReadonlyArray<FileObjects>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* filesToForgetQuery(drizzle, limit, scope).pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listFilesToForget"));

/** The query of {@link listFilesToForget}, for a test to `EXPLAIN`. */
export const filesToForgetQuery = (
  db: EffectPgDatabase | Transaction,
  limit: number,
  scope?: SweepScope,
) =>
  db
    .select(fileObjectColumns)
    .from(messageFiles)
    .where(
      and(
        eq(messageFiles.status, "removing"),
        lt(messageFiles.removingAt, sql`now() - make_interval(mins => ${removalGraceMinutes})`),
        scope === undefined ? undefined : eq(messageFiles.workspaceId, scope.workspaceId),
      ),
    )
    .orderBy(asc(messageFiles.removingAt))
    .limit(limit);

/**
 * Forgets the store's upload ids of `fileIds`, rows `removing` whose
 * unfinished upload the server just aborted, so no later removal or sweep
 * aborts it again (aborting one that is gone is a failure in the store,
 * which would be logged as one). One statement by primary keys.
 */
export const forgetUploadIds = (
  fileIds: ReadonlyArray<string>,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (fileIds.length === 0) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(messageFiles)
      .set({ uploadId: null })
      .where(and(inArray(messageFiles.id, [...fileIds]), eq(messageFiles.status, "removing")))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("forgetUploadIds"));

/** How far back the sweep looks for Slack copies a Worker from before files left: a rollback's window. */
export const slackCopiesLookBackDays = 7;

/**
 * How many of the window's deleted messages from Slack one run walks at
 * most, newest first, whatever they hold: the statement's bound. Hourly
 * runs cover a rollback's deletes unless more than this many messages
 * from Slack are deleted within an hour, the older of which then keep
 * their copies until the files of a deleted message leave by hand.
 */
export const slackCopiesWalkLimit = 2_000;

/**
 * The sweep's step for Slack's copied files (no uploader) still `ready`
 * on a message from Slack deleted in the last {@link slackCopiesLookBackDays}
 * days with its count at 0: a Worker from before files (a rollback) deletes
 * a message from Slack that way, marking nothing, so neither the delete
 * nor {@link markFilesOfDeletedRemoving} finds them. It walks those
 * deleted messages, newest first, through `messages_slack_deleted_idx`
 * (deleted messages from Slack with no count, by `deleted_at`), and each
 * one's files through `message_files_message_idx`, marks at most `limit`
 * `ready` files with no uploader `removing`, and answers what the store
 * holds for them. One statement of its own; rows another statement holds
 * are skipped. Its cost is one range of the messages Slack deleted in the
 * window and one probe of each one's files, whatever else the database
 * holds, at most {@link slackCopiesWalkLimit} messages a run.
 *
 * Remove this step, with `messages_slack_deleted_idx`, once no Worker
 * from before Slack files can be rolled back to: {@link slackCopiesLookBackDays}
 * days after the first deploy with them, every message such a Worker
 * could have deleted is out of its window.
 */
export const markSlackCopiesOfDeletedRemoving = (
  limit: number,
  scope?: SweepScope,
): Effect.Effect<ReadonlyArray<FileObjects>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly files: unknown }>(slackCopiesOfDeletedStatement(limit, scope), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    return decodeFileObjects(row?.files ?? []);
  }).pipe(Effect.withSpan("markSlackCopiesOfDeletedRemoving"));

/** The statement of {@link markSlackCopiesOfDeletedRemoving}, for a test to `EXPLAIN`. */
export const slackCopiesOfDeletedStatement = (limit: number, scope?: SweepScope) =>
  sql`with deleted as materialized (
    select message.id, message.channel_id, message.deleted_at from ${messages} as message
    where message.deleted_at is not null and message.file_count = 0
      and message.slack_author_id is not null
      and message.deleted_at > now() - make_interval(days => ${slackCopiesLookBackDays})
      ${scope === undefined ? sql`` : sql`and message.workspace_id = ${scope.workspaceId}`}
    order by message.deleted_at desc
    limit ${slackCopiesWalkLimit}
  ), copies as materialized (
    select copy.id from deleted as message
    join ${messageFiles} as copy
      on copy.message_id = message.id and copy.channel_id = message.channel_id
    where copy.status = 'ready'
      -- No uploader, written as a coalesce so the uploader's index
      -- (uploader_user_id, created_at) cannot serve it: a plain "is null"
      -- lets the planner walk every copied file (all have no uploader)
      -- instead of the week's deleted messages from Slack. User ids are
      -- never empty, so '' stands for none. The plan test holds it.
      and coalesce(copy.uploader_user_id, '') = ''
    order by message.deleted_at desc
    limit ${limit}
    for update of copy skip locked
  ), marked as (
    update ${messageFiles} set status = 'removing', removing_at = now()
    from copies
    where ${messageFiles.id} = copies.id
    returning ${messageFiles.workspaceId} as workspace_id, ${messageFiles.id} as id,
      ${messageFiles.uploadId} as upload_id
  )
  select coalesce((select json_agg(json_build_object(
      'workspaceId', workspace_id, 'fileId', id, 'uploadId', upload_id)) from marked),
    '[]'::json) as "files"`;
