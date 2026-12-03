import {
  filePieceSize,
  fileUploadsPerMinute,
  fileWritesPerPiece,
  type FileKind,
  type PreviewKind,
  maxOpenUploads,
  maxPreviewWrites,
  type MediaKind,
  mediaKindsWithDuration,
  mediaKindsWithPreview,
  mediaKindsWithSize,
} from "@zeke/shared/messageFileRules";
import { and, eq, inArray, isNotNull, isNull, lt, ne, notInArray, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { messageFiles } from "./schema.ts";
import { uuidShape, WorkspaceRoleNotAllowed } from "./workspaces.ts";
import { checkStorageTakes, type StoragePoolFull } from "./workspaceStorage.ts";
import {
  MessageFileNotFound,
  MessageFileNotReady,
  FileWritesUsedUp,
  UploadLimitReached,
  type FileObjects,
  type MessageFileDetails,
  type OwnUpload,
  markedRemoving,
  fileObjectColumns,
  ownFile,
  checkCanPost,
  checkFileId,
  fileColumns,
  toFileDetails,
} from "./messageFileRows.ts";

/**
 * The uploader's steps on their own uploads (see `messageFiles.ts` for the
 * rules and the order that keeps every stored byte under a row): starting
 * one under the limits, counting each piece and preview write, recording
 * them, completing, reading one's own upload again, and removing one's
 * uploads not sent.
 */

/**
 * How many uploads the person started in the last minute, and how many
 * they have open (not sent and not being removed: still uploading, or
 * complete and waiting to be sent), each counted only up to its limit
 * plus one: one statement, through `message_files_uploader_idx` and
 * `message_files_open_idx` (whose condition the second count repeats word
 * for word). Exported so a test can `EXPLAIN` this very statement.
 */
export const uploadCountsStatement = (userId: string) =>
  sql`select
    (select count(*) from (
      select 1 from ${messageFiles}
      where ${messageFiles.uploaderUserId} = ${userId}
        and ${messageFiles.createdAt} > now() - interval '1 minute'
      limit ${fileUploadsPerMinute + 1}
    ) as recent) as recent,
    (select count(*) from (
      select 1 from ${messageFiles}
      where ${messageFiles.uploaderUserId} = ${userId}
        and ${messageFiles.messageId} is null and ${messageFiles.status} <> 'removing'
      limit ${maxOpenUploads + 1}
    ) as open) as open`;

/**
 * The space of the advisory locks the upload limits take, apart from any
 * other advisory lock: the first key of `pg_advisory_xact_lock(int, int)`.
 */
const uploadLimitLockSpace = 7301;

/**
 * Takes the person's upload-limit lock for the rest of the transaction
 * `tx`: a Postgres advisory lock keyed by their user id (its `hashtext`;
 * two people whose ids share a hash only take turns), in a space of its
 * own. It locks no row, so it holds back nothing but the person's other
 * starts.
 */
const lockUploadsOf = (tx: Transaction, userId: string) =>
  tx
    .execute(sql`select pg_advisory_xact_lock(${uploadLimitLockSpace}, hashtext(${userId}))`)
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

const uploadCounts = (db: EffectPgDatabase | Transaction, userId: string) =>
  db.execute<{ readonly recent: string | number; readonly open: string | number }>(
    uploadCountsStatement(userId),
    "objects",
  );

/**
 * Starts an upload for the channel `access` names: inserts its row,
 * `uploading`, before the server stores anything for it, and answers its
 * id. Only someone who may post there may (`canPostInChannel`), else
 * {@link WorkspaceRoleNotAllowed}. Past `fileUploadsPerMinute` starts in
 * the last minute or `maxOpenUploads` open uploads (uploading, or complete
 * and not sent: a finished upload left unsent holds its place until it is
 * sent, removed or swept), it fails with {@link UploadLimitReached}. The
 * counts and the insert run in one transaction under a lock of the
 * person's own ({@link lockUploadsOf}), so starts at the same moment take
 * turns and none passes a limit another just reached.
 *
 * Then the workspace's file storage must take its declared size
 * (`workspaceStorage.ts`): under its storage row's lock, taken after the
 * person's, the total plus the size must fit the pool, else
 * {@link StoragePoolFull}. The insert's trigger adds the size to that row
 * in the same transaction, so the upload counts from its start.
 *
 * The name, size, dimensions and installation id are saved as given: the
 * server checks them first (`StartFileUploadRequest` in `@zeke/shared`).
 * The installation id is read only by
 * {@link startRemovingUnsentUploadsOf}.
 */
export const startFileUpload = (
  access: ChannelAccess,
  input: {
    readonly name: string;
    readonly size: number;
    readonly width: number | null;
    readonly height: number | null;
    /** A video's or a sound's length, as the app said: kept only for one (see {@link recordPiece}). */
    readonly durationMillis?: number | null;
    /** A PDF's pages, as the app said: kept only for one. */
    readonly pages?: number | null;
    readonly installationId: string | null;
  },
): Effect.Effect<
  { readonly fileId: string },
  WorkspaceRoleNotAllowed | UploadLimitReached | StoragePoolFull | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* checkCanPost(access);
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockUploadsOf(tx, access.userId);
        const [counts] = yield* uploadCounts(tx, access.userId).pipe(
          Effect.mapError(toDatabaseError),
        );
        if (Number(counts?.recent ?? 0) >= fileUploadsPerMinute) {
          return yield* new UploadLimitReached({ reason: "per-minute" });
        }
        if (Number(counts?.open ?? 0) >= maxOpenUploads) {
          return yield* new UploadLimitReached({ reason: "open" });
        }
        yield* checkStorageTakes(tx, access.workspaceId, input.size);
        const [row] = yield* tx
          .insert(messageFiles)
          .values({
            workspaceId: access.workspaceId,
            channelId: access.channelId,
            uploaderUserId: access.userId,
            name: input.name,
            size: input.size,
            width: input.width,
            height: input.height,
            durationMs: input.durationMillis ?? null,
            pageCount: input.pages ?? null,
            installationId: input.installationId,
          })
          .returning({ id: messageFiles.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return yield* Effect.die(new Error("Starting an upload returned no row."));
        }
        return { fileId: row.id };
      }),
    );
  }).pipe(Effect.withSpan("startFileUpload"));

/**
 * Records the store's id of the upload just started for `fileId`. A row
 * removed meanwhile is not changed, and the answer is `false`: the server
 * then aborts the store's upload itself.
 */
export const recordUploadId = (
  access: ChannelAccess,
  input: { readonly fileId: string; readonly uploadId: string },
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(messageFiles)
      .set({ uploadId: input.uploadId })
      .where(
        and(
          ownFile(access, input.fileId),
          eq(messageFiles.status, "uploading"),
          isNull(messageFiles.uploadId),
        ),
      )
      .returning({ id: messageFiles.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length === 1;
  }).pipe(Effect.withSpan("recordUploadId"));

/** What a stored `pieces` value holds, checked when read. */
const PiecesRow = Schema.Record(Schema.String, Schema.String);
const decodePieces = Schema.decodeUnknownSync(PiecesRow);

/** The columns of {@link OwnUpload}. */
const ownUploadColumns = {
  id: messageFiles.id,
  size: messageFiles.size,
  kind: messageFiles.kind,
  mediaKind: messageFiles.mediaKind,
  status: messageFiles.status,
  uploadId: messageFiles.uploadId,
  pieces: messageFiles.pieces,
};

const toOwnUpload = (row: {
  readonly id: string;
  readonly size: number;
  readonly kind: FileKind | null;
  readonly mediaKind: MediaKind | null;
  readonly status: "uploading" | "ready";
  readonly uploadId: string | null;
  readonly pieces: unknown;
}): OwnUpload => {
  const pieces = new Map<number, string>();
  for (const [piece, tag] of Object.entries(decodePieces(row.pieces))) {
    pieces.set(Number(piece), tag);
  }
  return {
    fileId: row.id,
    size: row.size,
    kind: row.kind,
    media: row.mediaKind,
    status: row.status,
    uploadId: row.uploadId,
    pieces,
  };
};

/**
 * The person's own upload `fileId` in the channel, not sent, as a piece,
 * the preview or completing it needs, checked again on every request:
 * someone who may no longer post there fails with
 * {@link WorkspaceRoleNotAllowed}; an id that is not their own upload of
 * this channel, a sent one or one being removed with
 * {@link MessageFileNotFound}.
 */
export const findOwnUpload = (
  access: ChannelAccess,
  fileId: string,
): Effect.Effect<
  OwnUpload,
  WorkspaceRoleNotAllowed | MessageFileNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* checkCanPost(access);
    yield* checkFileId(fileId);
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select(ownUploadColumns)
      .from(messageFiles)
      .where(and(ownFile(access, fileId), isNull(messageFiles.messageId)))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined || row.status === "removing") {
      return yield* new MessageFileNotFound();
    }
    return toOwnUpload({ ...row, status: row.status });
  }).pipe(Effect.withSpan("findOwnUpload"));

/**
 * The most piece writes an upload of `size` bytes may take
 * (`fileWritesPerPiece` for each of its pieces), as SQL over the row.
 */
const pieceWritesLimit = sql`${fileWritesPerPiece} * ((${messageFiles.size} + ${filePieceSize - 1}) / ${filePieceSize})`;

/**
 * Counts one more piece write of the person's upload `fileId`, before the
 * server stores the piece's bytes, and answers the upload as
 * {@link findOwnUpload} does: one statement, so pieces sent at the same
 * moment are each counted. Only for their own unsent upload still
 * `uploading` with the store's upload recorded, and only below
 * `fileWritesPerPiece` writes for each of its pieces; a write counts
 * whether or not its bytes then reach the store. Otherwise nothing is
 * counted, and a second read says why: {@link WorkspaceRoleNotAllowed},
 * {@link MessageFileNotFound}, {@link MessageFileNotReady}
 * (`not-uploading`, also before the store's upload is recorded), or
 * {@link FileWritesUsedUp}.
 */
export const startPieceWrite = (
  access: ChannelAccess,
  fileId: string,
): Effect.Effect<
  OwnUpload,
  | WorkspaceRoleNotAllowed
  | MessageFileNotFound
  | MessageFileNotReady
  | FileWritesUsedUp
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* checkCanPost(access);
    yield* checkFileId(fileId);
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(messageFiles)
      .set({ pieceWrites: sql`${messageFiles.pieceWrites} + 1` })
      .where(
        and(
          ownFile(access, fileId),
          isNull(messageFiles.messageId),
          eq(messageFiles.status, "uploading"),
          isNotNull(messageFiles.uploadId),
          sql`${messageFiles.pieceWrites} < ${pieceWritesLimit}`,
        ),
      )
      .returning(ownUploadColumns)
      .pipe(Effect.mapError(toDatabaseError));
    if (row !== undefined && row.status !== "removing") {
      return toOwnUpload({ ...row, status: row.status });
    }
    const upload = yield* findOwnUpload(access, fileId);
    if (upload.status !== "uploading" || upload.uploadId === null) {
      return yield* new MessageFileNotReady({ reason: "not-uploading" });
    }
    return yield* new FileWritesUsedUp();
  }).pipe(Effect.withSpan("startPieceWrite"));

/**
 * The condition of a row that takes a preview: its first piece showed an
 * image, a video (its poster) or a PDF (its first page).
 */
const takesPreview = sql`(${messageFiles.kind} is not null or ${messageFiles.mediaKind} in ${sql.raw(
  `(${mediaKindsWithPreview.map((kind) => `'${kind}'`).join(", ")})`,
)})`;

/** {@link takesPreview} of an upload read. */
const uploadTakesPreview = (upload: OwnUpload) =>
  upload.kind !== null || (upload.media !== null && mediaKindsWithPreview.includes(upload.media));

/**
 * Counts one more preview write of the person's upload `fileId`, before
 * the server stores the preview's bytes, and answers its number (1 to
 * `maxPreviewWrites`): the server stores this write under a key of that
 * number, which no other write ever uses. One statement, only for their
 * own unsent upload still `uploading` whose first piece showed an image,
 * a video or a PDF ({@link takesPreview}), and only below
 * `maxPreviewWrites`. Otherwise nothing is counted, and a second read says
 * why: {@link WorkspaceRoleNotAllowed}, {@link MessageFileNotFound},
 * {@link MessageFileNotReady} (`not-uploading`, also for a file that takes
 * no preview), or
 * {@link FileWritesUsedUp}.
 */
export const startPreviewWrite = (
  access: ChannelAccess,
  fileId: string,
): Effect.Effect<
  number,
  | WorkspaceRoleNotAllowed
  | MessageFileNotFound
  | MessageFileNotReady
  | FileWritesUsedUp
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* checkCanPost(access);
    yield* checkFileId(fileId);
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(messageFiles)
      .set({ previewWrites: sql`${messageFiles.previewWrites} + 1` })
      .where(
        and(
          ownFile(access, fileId),
          isNull(messageFiles.messageId),
          eq(messageFiles.status, "uploading"),
          takesPreview,
          lt(messageFiles.previewWrites, maxPreviewWrites),
        ),
      )
      .returning({ number: messageFiles.previewWrites })
      .pipe(Effect.mapError(toDatabaseError));
    if (row !== undefined) {
      return row.number;
    }
    const upload = yield* findOwnUpload(access, fileId);
    if (upload.status !== "uploading" || !uploadTakesPreview(upload)) {
      return yield* new MessageFileNotReady({ reason: "not-uploading" });
    }
    return yield* new FileWritesUsedUp();
  }).pipe(Effect.withSpan("startPreviewWrite"));

/**
 * Records piece `piece` of the person's upload `fileId`, stored with the
 * tag `tag`, replacing a tag the same piece had (a piece sent again). The
 * first piece also records the kind and the media kind its bytes showed,
 * and clears what the app gave that a file of that kind does not have: the
 * width and height unless an image or a video, the length unless a video
 * or a sound, the pages unless a PDF, and the preview unless an image, a
 * video or a PDF (a first piece sent again with other bytes after a
 * preview was stored: the server then deletes the preview's bytes, and a
 * removal of the row deletes them in any case). One
 * statement, so pieces stored at the same moment never lose each other's
 * tags. An upload no longer `uploading` (completed or removed meanwhile)
 * is not changed: {@link MessageFileNotReady} (`not-uploading`).
 */
export const recordPiece = (
  access: ChannelAccess,
  input: {
    readonly fileId: string;
    readonly piece: number;
    readonly tag: string;
    /** For the first piece: the kind its bytes showed. Ignored for any other. */
    readonly kind: FileKind | null;
    /** For the first piece: the media kind its bytes showed, never beside `kind`. Ignored for any other. */
    readonly media?: MediaKind | null;
  },
): Effect.Effect<
  { readonly kind: FileKind | null; readonly media: MediaKind | null },
  MessageFileNotReady | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(input.piece) || input.piece < 1) {
      return yield* Effect.die(new Error("A piece is numbered from 1."));
    }
    const drizzle = drizzleOf(yield* Database);
    const first = input.piece === 1;
    const media = input.kind === null ? (input.media ?? null) : null;
    const rows = yield* drizzle
      .update(messageFiles)
      .set({
        pieces: sql`${messageFiles.pieces} || jsonb_build_object(${String(input.piece)}::text, ${input.tag}::text)`,
        ...(first
          ? {
              kind: input.kind,
              mediaKind: media,
              ...(input.kind === null && (media === null || !mediaKindsWithSize.includes(media))
                ? { width: null, height: null }
                : {}),
              ...(media === null || !mediaKindsWithDuration.includes(media)
                ? { durationMs: null }
                : {}),
              ...(media === "pdf" ? {} : { pageCount: null }),
              ...(input.kind === null && (media === null || !mediaKindsWithPreview.includes(media))
                ? { previewSize: null, previewKind: null, previewNumber: null }
                : {}),
            }
          : {}),
      })
      .where(
        and(
          ownFile(access, input.fileId),
          isNull(messageFiles.messageId),
          eq(messageFiles.status, "uploading"),
        ),
      )
      .returning({ kind: messageFiles.kind, media: messageFiles.mediaKind })
      .pipe(Effect.mapError(toDatabaseError));
    const [row] = rows;
    if (row === undefined) {
      return yield* new MessageFileNotReady({ reason: "not-uploading" });
    }
    return { kind: row.kind, media: row.media };
  }).pipe(Effect.withSpan("recordPiece"));

/**
 * Records that the person's upload `fileId` has as its preview the write
 * `number` ({@link startPreviewWrite}), of `size` bytes and the kind its
 * bytes showed, while it is still `uploading` and its first piece showed
 * an image, a video or a PDF; otherwise nothing changes: {@link MessageFileNotReady}
 * (`not-uploading`). Since only this statement ever names a write's
 * number, a write it did not record is named by no row, and the server
 * deletes its bytes.
 */
export const recordPreview = (
  access: ChannelAccess,
  input: {
    readonly fileId: string;
    readonly number: number;
    readonly size: number;
    readonly kind: PreviewKind;
  },
): Effect.Effect<void, MessageFileNotReady | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(messageFiles)
      .set({ previewSize: input.size, previewKind: input.kind, previewNumber: input.number })
      .where(
        and(
          ownFile(access, input.fileId),
          isNull(messageFiles.messageId),
          eq(messageFiles.status, "uploading"),
          takesPreview,
        ),
      )
      .returning({ id: messageFiles.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (rows.length === 0) {
      return yield* new MessageFileNotReady({ reason: "not-uploading" });
    }
    return yield* Effect.void;
  }).pipe(Effect.withSpan("recordPreview"));

/**
 * Marks the person's upload `fileId` `ready`, once the server completed it
 * in the store, and forgets the store's upload id and its pieces' tags;
 * answers the file. A row no longer `uploading` is not changed:
 * {@link MessageFileNotReady} (`not-uploading`), and the server reads it
 * again ({@link findOwnFileState}) to learn whether the file it just
 * completed is a live one (another complete won) or is to be deleted
 * (removed meanwhile).
 */
export const markFileReady = (
  access: ChannelAccess,
  fileId: string,
): Effect.Effect<MessageFileDetails, MessageFileNotReady | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(messageFiles)
      .set({ status: "ready", uploadId: null, pieces: sql`'{}'::jsonb` })
      .where(
        and(
          ownFile(access, fileId),
          isNull(messageFiles.messageId),
          eq(messageFiles.status, "uploading"),
        ),
      )
      .returning(fileColumns)
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new MessageFileNotReady({ reason: "not-uploading" });
    }
    return toFileDetails(row);
  }).pipe(Effect.withSpan("markFileReady"));

/**
 * Where the person's own file `fileId` of the channel is now, read again
 * after a step of theirs found it no longer `uploading` (two completes at
 * once, a retry after a lost answer):
 *
 * - `gone`: no row, or `removing`: whatever that step stored goes;
 * - `uploading`: still (the step failed for another reason);
 * - `ready`: complete, with the file, and whether it was sent since.
 *
 * Asks no permission and changes nothing: it only tells the caller
 * whether its bytes are a live file's.
 */
export type OwnFileState =
  | { readonly status: "gone" }
  | { readonly status: "uploading" }
  | { readonly status: "ready"; readonly sent: boolean; readonly file: MessageFileDetails };

/** See {@link OwnFileState}. One statement by the file's primary key. */
export const findOwnFileState = (
  access: ChannelAccess,
  fileId: string,
): Effect.Effect<OwnFileState, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(fileId)) {
      return { status: "gone" } as const;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ ...fileColumns, status: messageFiles.status, messageId: messageFiles.messageId })
      .from(messageFiles)
      .where(ownFile(access, fileId))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined || row.status === "removing") {
      return { status: "gone" } as const;
    }
    if (row.status === "uploading") {
      return { status: "uploading" } as const;
    }
    return { status: "ready", sent: row.messageId !== null, file: toFileDetails(row) } as const;
  }).pipe(Effect.withSpan("findOwnFileState"));

/**
 * Starts removing the person's upload `fileId`, not sent: marks it
 * `removing` and answers what the store may hold for it, for the server
 * to delete. Someone who may no longer post in the channel may still
 * remove their own upload. Anything else is {@link MessageFileNotFound}:
 * a sent file goes only with its message.
 */
export const startRemovingUpload = (
  access: ChannelAccess,
  fileId: string,
): Effect.Effect<FileObjects, MessageFileNotFound | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* checkFileId(fileId);
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(messageFiles)
      .set(markedRemoving)
      .where(
        and(
          ownFile(access, fileId),
          isNull(messageFiles.messageId),
          ne(messageFiles.status, "removing"),
        ),
      )
      .returning(fileObjectColumns)
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new MessageFileNotFound();
    }
    return row;
  }).pipe(Effect.withSpan("startRemovingUpload"));

/**
 * Starts removing, for the signed-in person `userId`, at most `limit` of
 * their own unsent uploads (still uploading, or complete and not sent)
 * started by the app installation `installationId` and not in `keep`,
 * across every workspace and channel: marks them `removing` and answers
 * what the store may hold for them, for the server to delete, and how
 * many such uploads are left (counted up to `limit`). Two statements
 * through `message_files_open_idx` (the person's open uploads, filtered
 * by installation), the update and the count; rows another statement
 * holds (a send attaching one at this moment) are skipped, and counted as
 * left. An app calls it at its start and at a sign-in with the uploads
 * its queued messages and drafts still need, so uploads a crash left
 * behind give back their open-upload places.
 *
 * Only that installation's: the same person on another computer has
 * drafts and sends this app knows nothing of, so their uploads are never
 * touched here. An upload started with no installation id is left to the
 * sweep, a day after it started.
 *
 * Like the account's notification settings, it is keyed by the person
 * alone, never a workspace: it takes the user id from the session only,
 * acts on nothing but that person's own unsent uploads, and answers ids
 * the person already had. Sent files are never touched.
 */
export const startRemovingUnsentUploadsOf = (
  userId: string,
  input: {
    readonly installationId: string;
    readonly keep: ReadonlyArray<string>;
    readonly limit: number;
  },
): Effect.Effect<
  { readonly removed: ReadonlyArray<FileObjects>; readonly remaining: number },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    // The server checks the id first; anything else names no installation.
    if (!uuidShape.test(input.installationId)) {
      return { removed: [], remaining: 0 };
    }
    const drizzle = drizzleOf(yield* Database);
    const keep = input.keep
      .filter((fileId) => uuidShape.test(fileId))
      .map((fileId) => fileId.toLowerCase());
    const unsentNotKept = and(
      eq(messageFiles.uploaderUserId, userId),
      isNull(messageFiles.messageId),
      ne(messageFiles.status, "removing"),
      eq(messageFiles.installationId, input.installationId),
      keep.length === 0 ? undefined : notInArray(messageFiles.id, keep),
    );
    const chosen = drizzle
      .select({ id: messageFiles.id })
      .from(messageFiles)
      .where(unsentNotKept)
      .limit(input.limit)
      .for("update", { skipLocked: true });
    const removed = yield* drizzle
      .update(messageFiles)
      .set(markedRemoving)
      .where(inArray(messageFiles.id, chosen))
      .returning(fileObjectColumns)
      .pipe(Effect.mapError(toDatabaseError));
    // What is left: past the limit, or held by a send at that moment.
    const [left] = yield* drizzle
      .select({ count: sql<number | string>`count(*)::integer` })
      .from(
        drizzle
          .select({ id: messageFiles.id })
          .from(messageFiles)
          .where(unsentNotKept)
          .limit(input.limit)
          .as("left"),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return { removed, remaining: Number(left?.count ?? 0) };
  }).pipe(Effect.withSpan("startRemovingUnsentUploadsOf"));
