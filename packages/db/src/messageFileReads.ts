import { maxFilesPerMessage } from "@zeke/shared/messageFileRules";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import type { ChannelAccess, NoChannelAccess } from "./channels.ts";
import { checkCanRead } from "./messageRows.ts";
import { messageFiles, messages } from "./schema.ts";
import { uuidShape } from "./workspaces.ts";
import {
  MessageFileNotFound,
  MessageFileNotReady,
  type ReadableFile,
  inChannel,
  checkFileId,
} from "./messageFileRows.ts";

/**
 * Message files as messages carry them: reading a file for a download
 * (who may), and attaching uploads to the message a send inserts. See
 * `messageFiles.ts` for the rules.
 */

/**
 * The file `fileId` of the channel, for someone who may read it: whoever
 * can read the channel (`canReadChannel`, else the channel check's
 * `NoChannelAccess`), for a `ready` file sent with a message of this
 * channel that is not deleted; and its uploader, for their own `ready`
 * upload not sent yet, so the app can show what it just uploaded.
 * Everything else is one {@link MessageFileNotFound}: an unknown id,
 * another channel's or workspace's file, a deleted message's, someone
 * else's unsent upload, one still uploading or being removed. Checked on
 * every request, in one statement by the file's primary key.
 */
export const findReadableFile = (
  access: ChannelAccess,
  fileId: string,
): Effect.Effect<ReadableFile, NoChannelAccess | MessageFileNotFound | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* checkCanRead(access);
    yield* checkFileId(fileId);
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        id: messageFiles.id,
        name: messageFiles.name,
        size: messageFiles.size,
        kind: messageFiles.kind,
        mediaKind: messageFiles.mediaKind,
        previewSize: messageFiles.previewSize,
        previewKind: messageFiles.previewKind,
        previewNumber: messageFiles.previewNumber,
        messageId: messageFiles.messageId,
        uploaderUserId: messageFiles.uploaderUserId,
        messageDeletedAt: messages.deletedAt,
        messageIdFound: messages.id,
      })
      .from(messageFiles)
      .leftJoin(
        messages,
        and(
          eq(messages.id, messageFiles.messageId),
          eq(messages.channelId, messageFiles.channelId),
        ),
      )
      .where(and(inChannel(access), eq(messageFiles.id, fileId), eq(messageFiles.status, "ready")))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new MessageFileNotFound();
    }
    const readable =
      row.messageId === null
        ? row.uploaderUserId === access.userId
        : row.messageIdFound !== null && row.messageDeletedAt === null;
    if (!readable) {
      return yield* new MessageFileNotFound();
    }
    return {
      fileId: row.id,
      name: row.name,
      size: row.size,
      kind: row.kind,
      media: row.mediaKind,
      preview:
        row.previewSize === null || row.previewKind === null || row.previewNumber === null
          ? null
          : { size: row.previewSize, kind: row.previewKind, number: row.previewNumber },
    };
  }).pipe(Effect.withSpan("findReadableFile"));

/**
 * Attaches the person's uploads `fileIds` to the message `messageId` just
 * inserted, in the send's transaction under its locks, in the order given:
 * one statement, by primary key, at most `maxFilesPerMessage` rows. Each
 * must be the sender's own `ready` upload for this channel, not sent yet;
 * if any is not, nothing is attached and the send fails, rolling back:
 * {@link MessageFileNotReady} (`still-uploading`) when one is the sender's
 * own upload here still uploading, else {@link MessageFileNotFound}, whose
 * one answer covers someone else's file, another channel's, one sent
 * already and one being removed. That second read runs only for a send
 * that fails. Two sends of one file to its channel take turns on the
 * channel's lock, so the second finds it sent.
 */
export const attachFiles = (
  tx: Transaction,
  access: ChannelAccess,
  input: { readonly messageId: string; readonly fileIds: ReadonlyArray<string> },
): Effect.Effect<void, MessageFileNotFound | MessageFileNotReady | DatabaseError> =>
  Effect.gen(function* () {
    const fileIds = input.fileIds;
    if (fileIds.length === 0) {
      return yield* Effect.void;
    }
    if (fileIds.length > maxFilesPerMessage) {
      return yield* Effect.die(new Error(`A message has at most ${maxFilesPerMessage} files.`));
    }
    if (!fileIds.every((fileId) => uuidShape.test(fileId))) {
      return yield* new MessageFileNotFound();
    }
    const ids = fileIds.map((fileId) => fileId.toLowerCase());
    const attached = yield* tx
      .update(messageFiles)
      .set({
        messageId: input.messageId,
        position: sql`case ${messageFiles.id} ${sql.join(
          ids.map((id, index) => sql`when ${id}::uuid then ${index}::integer`),
          sql` `,
        )} end`,
        attachedAt: sql`now()`,
      })
      .where(
        and(
          inChannel(access),
          inArray(messageFiles.id, ids),
          eq(messageFiles.uploaderUserId, access.userId),
          eq(messageFiles.status, "ready"),
          isNull(messageFiles.messageId),
        ),
      )
      .returning({ id: messageFiles.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (attached.length === ids.length) {
      return yield* Effect.void;
    }
    const uploading = yield* tx
      .select({ id: messageFiles.id })
      .from(messageFiles)
      .where(
        and(
          inChannel(access),
          inArray(messageFiles.id, ids),
          eq(messageFiles.uploaderUserId, access.userId),
          eq(messageFiles.status, "uploading"),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    return yield* uploading.length > 0
      ? Effect.fail(new MessageFileNotReady({ reason: "still-uploading" }))
      : Effect.fail(new MessageFileNotFound());
  });
