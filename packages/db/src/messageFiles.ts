import {
  filePieceSize,
  fileUploadsPerMinute,
  fileWritesPerPiece,
  type FileKind,
  type PreviewKind,
  maxFilesPerMessage,
  maxOpenUploads,
  maxPreviewWrites,
} from "@zeke/shared/messageFileRules";
import { canPostInChannel } from "@zeke/shared/workspacePermissions";
import { and, asc, eq, inArray, isNotNull, isNull, lt, ne, notInArray, sql } from "drizzle-orm";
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
import type { ChannelAccess, NoChannelAccess } from "./channels.ts";
import { checkCanRead } from "./messageRows.ts";
import { messageFiles, messages } from "./schema.ts";
import { uuidShape, WorkspaceRoleNotAllowed } from "./workspaces.ts";

/**
 * The files sent with messages, and the uploads not sent yet (the table is
 * `message_files` in `schema.ts`). The bytes live in the server's file
 * store; this module keeps the rows that say what is stored and who may
 * read it, and decides every rule. It names no store: the server writes
 * and deletes the bytes, and calls these operations around each step.
 *
 * Every operation for a person takes the `ChannelAccess` that only
 * `findChannelAccess` builds and is scoped by its workspace and channel:
 * an upload is started for one channel and can be read, sent or removed
 * only there. The sweep's operations ({@link markUnsentFilesRemoving},
 * {@link markFilesOfDeletedRemoving}, {@link listFilesToForget},
 * {@link forgetFiles}) are the one exception:
 * they act for nobody, only on rows past a fixed age, and answer ids only,
 * like `findInviteByCodeHash`, whose code is its capability.
 *
 * **Nothing is orphaned.** Every object in the store has a row:
 *
 * 1. A row is inserted before anything is stored for it
 *    ({@link startFileUpload} runs before the server starts the store's
 *    upload), and the store's upload id is written right after.
 * 2. Nothing writes bytes for a row that is not `uploading`: a piece, the
 *    preview and completing the upload each check it first
 *    ({@link findOwnUpload}), and record their result only while it still
 *    is ({@link recordPiece}, {@link recordPreview}, {@link markFileReady});
 *    a writer that finds it was removed meanwhile deletes what it wrote.
 * 3. A row is deleted only after its bytes are: its removal first marks it
 *    `removing` (the uploader's remove, a deleted message, the sweep), then
 *    the server deletes its file and preview and aborts its unfinished
 *    upload, and only then deletes the row ({@link forgetFiles}). A row of
 *    an unsent upload waits {@link removalGraceMinutes} in `removing`
 *    first, longer than any request that checked it before it was marked
 *    can still be writing, and the sweep deletes its bytes once more just
 *    before forgetting it. A sent file is `ready`, which nothing writes, so
 *    its row goes as soon as its bytes have, once it was started more than
 *    a minute ago (so a delete never lowers the start rate's count).
 * 4. The sweep finds what any step above left half done: unsent uploads a
 *    day old, `removing` rows a failed or lost background removal left,
 *    and the `ready` files of a message a Worker from before files deleted
 *    after a rollback ({@link markFilesOfDeletedRemoving}), which is what
 *    keeps this true across a rollback. A store upload created but never recorded (the Worker stopped
 *    between the two) is the one thing no row names: the store's own rule
 *    aborts unfinished uploads after a day.
 *
 * No foreign key cascades a row away while its bytes are stored: a sent
 * file's key to its message refuses the message's deletion, and an unsent
 * upload has no key to its channel or workspace (the sweep removes it).
 *
 * Nothing here logs, or puts in an error, a file's name or bytes.
 */

/** How long an unsent upload is kept: a day after it was started. */
export const unsentFileLifetimeHours = 24;

/**
 * How long a row of an unsent upload stays `removing` before it is
 * forgotten: longer than any request that checked it before it was marked
 * can still be storing bytes for it (see the top of this file).
 */
export const removalGraceMinutes = 60;

/** The file is not one this person may act on here; one error for every case. */
export class MessageFileNotFound extends Schema.TaggedError<
  MessageFileNotFound,
  { readonly brand: unique symbol }
>()("MessageFileNotFound", {}) {}

/**
 * The person's own upload is not at the step asked for:
 *
 * - `not-uploading`: a piece, a preview or completing an upload already
 *   complete;
 * - `still-uploading`: sending a message with an upload not complete.
 */
export class MessageFileNotReady extends Schema.TaggedError<
  MessageFileNotReady,
  { readonly brand: unique symbol }
>()("MessageFileNotReady", {
  reason: Schema.Literals(["not-uploading", "still-uploading"]),
}) {}

/**
 * The person's own upload took as many writes of its pieces, or of its
 * preview, as it may (`fileWritesPerPiece`, `maxPreviewWrites`).
 */
export class FileWritesUsedUp extends Schema.TaggedError<
  FileWritesUsedUp,
  { readonly brand: unique symbol }
>()("FileWritesUsedUp", {}) {}

/** The person started too many uploads in the last minute, or has too many open. */
export class UploadLimitReached extends Schema.TaggedError<
  UploadLimitReached,
  { readonly brand: unique symbol }
>()("UploadLimitReached", { reason: Schema.Literals(["per-minute", "open"]) }) {}

/** What the store holds, or may hold, for a file: removed through its ids alone. */
export interface FileObjects {
  readonly workspaceId: string;
  readonly fileId: string;
  /** The store's unfinished upload, to abort; `null` when none was recorded or it completed. */
  readonly uploadId: string | null;
}

/** A file as a message carries it (`MessageFile` in `@zeke/shared`). */
export interface MessageFileDetails {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly kind: FileKind | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly hasPreview: boolean;
}

/** An upload as its uploader's steps need it. */
export interface OwnUpload {
  readonly fileId: string;
  readonly size: number;
  readonly kind: FileKind | null;
  readonly status: "uploading" | "ready";
  readonly uploadId: string | null;
  /** Whether a preview is recorded for it. */
  readonly hasPreview: boolean;
  /** The tag the store answered for each piece stored, by piece number. */
  readonly pieces: ReadonlyMap<number, string>;
}

/** A file someone may read, as the download needs it. */
export interface ReadableFile {
  readonly fileId: string;
  readonly name: string;
  readonly size: number;
  readonly kind: FileKind | null;
  /** The preview's size, kind and which write of it is stored, `null` with none. */
  readonly preview: {
    readonly size: number;
    readonly kind: PreviewKind;
    readonly number: number;
  } | null;
}

/** What every removal writes first: the row is `removing`, from now. */
const markedRemoving = { status: "removing", removingAt: sql`now()` } as const;

/** The columns of {@link FileObjects}: what a removal needs of a row. */
const fileObjectColumns = {
  workspaceId: messageFiles.workspaceId,
  fileId: messageFiles.id,
  uploadId: messageFiles.uploadId,
};

/** The scope every statement about one person's files in one channel shares. */
const inChannel = (access: ChannelAccess) =>
  and(
    eq(messageFiles.workspaceId, access.workspaceId),
    eq(messageFiles.channelId, access.channelId),
  );

/** The person's own row of `fileId` in the channel. */
const ownFile = (access: ChannelAccess, fileId: string) =>
  and(
    inChannel(access),
    eq(messageFiles.id, fileId),
    eq(messageFiles.uploaderUserId, access.userId),
  );

/** Refuses someone who may not post in the channel, with the send's refusal. */
const checkCanPost = (access: ChannelAccess) =>
  canPostInChannel({ isInChannel: access.isInChannel })
    ? Effect.void
    : Effect.fail(new WorkspaceRoleNotAllowed());

const checkFileId = (fileId: string) =>
  uuidShape.test(fileId) ? Effect.void : Effect.fail(new MessageFileNotFound());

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
 * The name, size and dimensions are saved as given: the server checks
 * them first (`StartFileUploadRequest` in `@zeke/shared`).
 */
export const startFileUpload = (
  access: ChannelAccess,
  input: {
    readonly name: string;
    readonly size: number;
    readonly width: number | null;
    readonly height: number | null;
  },
): Effect.Effect<
  { readonly fileId: string },
  WorkspaceRoleNotAllowed | UploadLimitReached | DatabaseError,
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
  status: messageFiles.status,
  uploadId: messageFiles.uploadId,
  previewSize: messageFiles.previewSize,
  pieces: messageFiles.pieces,
};

const toOwnUpload = (row: {
  readonly id: string;
  readonly size: number;
  readonly kind: FileKind | null;
  readonly status: "uploading" | "ready";
  readonly uploadId: string | null;
  readonly previewSize: number | null;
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
    status: row.status,
    uploadId: row.uploadId,
    hasPreview: row.previewSize !== null,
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
 * Counts one more preview write of the person's upload `fileId`, before
 * the server stores the preview's bytes, and answers its number (1 to
 * `maxPreviewWrites`): the server stores this write under a key of that
 * number, which no other write ever uses. One statement, only for their
 * own unsent upload still `uploading` whose first piece showed an image,
 * and only below `maxPreviewWrites`. Otherwise nothing is counted, and a
 * second read says why: {@link WorkspaceRoleNotAllowed},
 * {@link MessageFileNotFound}, {@link MessageFileNotReady}
 * (`not-uploading`, also for a file that is not an image), or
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
          isNotNull(messageFiles.kind),
          lt(messageFiles.previewWrites, maxPreviewWrites),
        ),
      )
      .returning({ number: messageFiles.previewWrites })
      .pipe(Effect.mapError(toDatabaseError));
    if (row !== undefined) {
      return row.number;
    }
    const upload = yield* findOwnUpload(access, fileId);
    if (upload.status !== "uploading" || upload.kind === null) {
      return yield* new MessageFileNotReady({ reason: "not-uploading" });
    }
    return yield* new FileWritesUsedUp();
  }).pipe(Effect.withSpan("startPreviewWrite"));

/**
 * Records piece `piece` of the person's upload `fileId`, stored with the
 * tag `tag`, replacing a tag the same piece had (a piece sent again). The
 * first piece also records the kind its bytes showed, and when they are
 * not an image clears the width and height the app gave and the preview
 * (a first piece sent again with other bytes after a preview was stored:
 * the server then deletes the preview's bytes, and a removal of the row
 * deletes them in any case). One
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
  },
): Effect.Effect<
  { readonly kind: FileKind | null },
  MessageFileNotReady | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(input.piece) || input.piece < 1) {
      return yield* Effect.die(new Error("A piece is numbered from 1."));
    }
    const drizzle = drizzleOf(yield* Database);
    const first = input.piece === 1;
    const rows = yield* drizzle
      .update(messageFiles)
      .set({
        pieces: sql`${messageFiles.pieces} || jsonb_build_object(${String(input.piece)}::text, ${input.tag}::text)`,
        ...(first
          ? {
              kind: input.kind,
              ...(input.kind === null
                ? {
                    width: null,
                    height: null,
                    previewSize: null,
                    previewKind: null,
                    previewNumber: null,
                  }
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
      .returning({ kind: messageFiles.kind })
      .pipe(Effect.mapError(toDatabaseError));
    const [row] = rows;
    if (row === undefined) {
      return yield* new MessageFileNotReady({ reason: "not-uploading" });
    }
    return { kind: row.kind };
  }).pipe(Effect.withSpan("recordPiece"));

/**
 * Records that the person's upload `fileId` has as its preview the write
 * `number` ({@link startPreviewWrite}), of `size` bytes and the kind its
 * bytes showed, while it is still `uploading` and its first piece showed
 * an image; otherwise nothing changes: {@link MessageFileNotReady}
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
          isNotNull(messageFiles.kind),
        ),
      )
      .returning({ id: messageFiles.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (rows.length === 0) {
      return yield* new MessageFileNotReady({ reason: "not-uploading" });
    }
    return yield* Effect.void;
  }).pipe(Effect.withSpan("recordPreview"));

/** The columns of a file as a message carries it. */
const fileColumns = {
  id: messageFiles.id,
  name: messageFiles.name,
  size: messageFiles.size,
  kind: messageFiles.kind,
  width: messageFiles.width,
  height: messageFiles.height,
  previewSize: messageFiles.previewSize,
};

const toFileDetails = (row: {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly kind: FileKind | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly previewSize: number | null;
}): MessageFileDetails => ({
  id: row.id,
  name: row.name,
  size: row.size,
  kind: row.kind,
  width: row.width,
  height: row.height,
  hasPreview: row.previewSize !== null,
});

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
 * that are not in `keep`, across every workspace and channel: marks them
 * `removing` and answers what the store may hold for them, for the server
 * to delete, and how many such uploads are left (counted up to `limit`).
 * Two statements through `message_files_open_idx`, the update and the
 * count; rows another statement holds (a send attaching one at this
 * moment) are skipped, and counted as left. An
 * app calls it at its start and at a sign-in with the uploads its queued
 * messages and drafts still need, so uploads a crash left behind give
 * back their open-upload places.
 *
 * Like the account's notification settings, it is keyed by the person
 * alone, never a workspace: it takes the user id from the session only,
 * acts on nothing but that person's own unsent uploads, and answers ids
 * the person already had. Sent files are never touched.
 */
export const startRemovingUnsentUploadsOf = (
  userId: string,
  input: { readonly keep: ReadonlyArray<string>; readonly limit: number },
): Effect.Effect<
  { readonly removed: ReadonlyArray<FileObjects>; readonly remaining: number },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const keep = input.keep
      .filter((fileId) => uuidShape.test(fileId))
      .map((fileId) => fileId.toLowerCase());
    const unsentNotKept = and(
      eq(messageFiles.uploaderUserId, userId),
      isNull(messageFiles.messageId),
      ne(messageFiles.status, "removing"),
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
