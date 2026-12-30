import {
  type ChannelAccess,
  type Database,
  type FileObjects,
  findOwnFileState,
  findOwnUpload,
  findReadableFile,
  forgetFiles,
  forgetUploadIds,
  listFilesToForget,
  markFileReady,
  markFilesOfDeletedRemoving,
  markSlackCopiesOfDeletedRemoving,
  markUnsentFilesRemoving,
  type MessageFileDetails,
  type OwnFileState,
  type OwnUpload,
  type ReadableFile,
  type SweepScope,
  recordPiece,
  recordPreview,
  recordUploadId,
  startFileUpload,
  startPieceWrite,
  startPreviewWrite,
  startRemovingUnsentUploadsOf,
  startRemovingUpload,
} from "@zeke/db";
import {
  type ChannelNotFound,
  FileNotFound,
  FileNotReady,
  fileUploadsPerMinute,
  fileWritesPerPiece,
  maxOpenUploads,
  maxPreviewWrites,
  type MessageFile,
  StoragePoolFull,
  TooManyFileWrites,
  TooManyOpenUploads,
  TooManyUploads,
  WorkspaceActionNotAllowed,
  type WorkspacesUnavailable,
} from "@zeke/shared/Server";
import type { FileKind, MediaKind, PreviewKind } from "@zeke/shared/messageFileRules";
import { storagePoolFullSentence } from "@zeke/shared/storagePool";
import { Context, Effect } from "effect";
import { channelNotFound } from "./Channels.ts";
import { databaseFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * The rows of message files: who may store, read or remove which file
 * (`@zeke/db`'s `messageFiles.ts` holds the rules). The routes in
 * `fileRoutes.ts` call it around each call to the `FileStore`, and the
 * sweep (`files/fileRemoval.ts`) between its steps. `Server.ts` picks the
 * implementation; tests use the database one too.
 *
 * Nothing here logs a file's name or id: a failed query is logged only by
 * its category (`databaseFailures`).
 *
 * The two limits of a start answer differently, because an app handles
 * them differently: past `fileUploadsPerMinute` starts, 429
 * `TooManyUploads`, which clears by itself, so the app waits and starts
 * again as for any 429; past `maxOpenUploads` uploads not sent, 409
 * `TooManyOpenUploads`, which only sending or removing files clears (or
 * the sweep, after a day), so the app does not retry by itself. A start
 * the workspace's file storage cannot take (`workspaceStorage.ts` in
 * `@zeke/db`) is 409 `StoragePoolFull`, which the app does not retry by
 * itself either: only deleting files, or more members, clears it.
 */

/**
 * The one answer for any file the person may not act on, whoever's it is
 * and whatever the route (a send naming one included), so no file id
 * tells anything.
 */
export const fileNotFound = new FileNotFound({
  message: "This file is not here, or it was removed.",
});

/**
 * A file as a message carries it, and as the complete route answers it.
 * With `withMedia` (an answer by position, and the completion's) a video,
 * a sound or a PDF says so in `media`. Without it (an answer by sequence,
 * which desktop apps before positions read byte for byte) the file is
 * exactly what it was before media: a file of no image kind, with no size
 * and no preview.
 */
export const toMessageFile = (file: MessageFileDetails, withMedia: boolean): MessageFile => {
  if (file.media === null) {
    return {
      id: file.id,
      name: file.name,
      size: file.size,
      kind: file.kind,
      width: file.width,
      height: file.height,
      hasPreview: file.hasPreview,
    };
  }
  const { kind, durationMillis, pages } = file.media;
  return {
    id: file.id,
    name: file.name,
    size: file.size,
    kind: null,
    width: withMedia ? file.width : null,
    height: withMedia ? file.height : null,
    hasPreview: withMedia && file.hasPreview,
    ...(withMedia
      ? {
          media: {
            kind,
            ...(durationMillis === null ? {} : { durationMillis }),
            ...(pages === null ? {} : { pages }),
          },
        }
      : {}),
  };
};

/** The answer to someone who sees a public channel but is not in it, when they upload. */
const joinChannelToUpload = new WorkspaceActionNotAllowed({
  message: "Join this channel before you add a file to it.",
});

const tooManyPerMinute = new TooManyUploads({
  message: `You can start ${fileUploadsPerMinute} uploads a minute. Wait a moment and try again.`,
});

const tooManyOpen = new TooManyOpenUploads({
  message: `You have ${maxOpenUploads} files uploaded or uploading that are not sent yet. Send or remove some, then add this one again.`,
});

const pieceWritesUsedUp = new TooManyFileWrites({
  message: `This upload's pieces were sent more than ${fileWritesPerPiece} times each. Remove it and add the file again.`,
});

const previewWritesUsedUp = new TooManyFileWrites({
  message: `This upload's preview was sent ${maxPreviewWrites} times already. Complete the file without a new one.`,
});

export const previewNotTaken = new FileNotReady({
  message:
    "Only an image, a video or a PDF takes a preview, after its first piece and before it is complete.",
});

/** The answer to a piece, a preview or completing for an upload already complete or removed. */
export const uploadNotOpen = new FileNotReady({
  message: "This upload is already complete, or it was removed.",
});

/** The failures of reading one's own upload: may no longer post, or not found. */
const ownUploadFailures = {
  ...databaseFailures,
  WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelToUpload),
  MessageFileNotFound: () => Effect.fail(fileNotFound),
};

/** The failures of recording a step of an upload no longer `uploading`. */
const notUploadingFailures = {
  ...databaseFailures,
  MessageFileNotReady: () => Effect.fail(uploadNotOpen),
};

/** The failures of an operation whose only refusal is the one 404. */
const notFoundFailures = {
  ...databaseFailures,
  MessageFileNotFound: () => Effect.fail(fileNotFound),
};

export class MessageFiles extends Context.Service<
  MessageFiles,
  {
    /**
     * Starts an upload's row: 403 for someone who may not post, 429 or 409
     * past the limits, 409 when the workspace's storage cannot take it.
     */
    readonly start: (
      access: ChannelAccess,
      input: {
        readonly name: string;
        readonly size: number;
        readonly width: number | null;
        readonly height: number | null;
        readonly durationMillis: number | null;
        readonly pages: number | null;
        readonly installationId: string | null;
      },
    ) => Effect.Effect<
      { readonly fileId: string },
      | WorkspaceActionNotAllowed
      | TooManyUploads
      | TooManyOpenUploads
      | StoragePoolFull
      | WorkspacesUnavailable
    >;

    /** Records the store's upload id; `false` when the row was removed meanwhile. */
    readonly recordUploadId: (
      access: ChannelAccess,
      input: { readonly fileId: string; readonly uploadId: string },
    ) => Effect.Effect<boolean, WorkspacesUnavailable>;

    /** The person's own unsent upload, checked again: 403 or the one 404. */
    readonly findOwnUpload: (
      access: ChannelAccess,
      fileId: string,
    ) => Effect.Effect<OwnUpload, WorkspaceActionNotAllowed | FileNotFound | WorkspacesUnavailable>;

    /**
     * Counts a piece write before its bytes are stored, and answers the
     * upload: 403 or the one 404 as `findOwnUpload`, 409 `FileNotReady`
     * once not uploading, 409 `TooManyFileWrites` past its writes.
     */
    readonly startPieceWrite: (
      access: ChannelAccess,
      fileId: string,
    ) => Effect.Effect<
      OwnUpload,
      | WorkspaceActionNotAllowed
      | FileNotFound
      | FileNotReady
      | TooManyFileWrites
      | WorkspacesUnavailable
    >;

    /**
     * Counts a preview write before its bytes are stored, and answers its
     * number (its key's): 403 or the one 404, 409 `FileNotReady` for a
     * file not uploading or not an image, 409 `TooManyFileWrites` past
     * its writes.
     */
    readonly startPreviewWrite: (
      access: ChannelAccess,
      fileId: string,
    ) => Effect.Effect<
      number,
      | WorkspaceActionNotAllowed
      | FileNotFound
      | FileNotReady
      | TooManyFileWrites
      | WorkspacesUnavailable
    >;

    /** Records a stored piece, and for the first its kind and media kind: 409 once not uploading. */
    readonly recordPiece: (
      access: ChannelAccess,
      input: {
        readonly fileId: string;
        readonly piece: number;
        readonly tag: string;
        readonly kind: FileKind | null;
        readonly media: MediaKind | null;
      },
    ) => Effect.Effect<
      { readonly kind: FileKind | null; readonly media: MediaKind | null },
      FileNotReady | WorkspacesUnavailable
    >;

    /** Records a stored preview: 409 once not uploading. */
    readonly recordPreview: (
      access: ChannelAccess,
      input: {
        readonly fileId: string;
        readonly number: number;
        readonly size: number;
        readonly kind: PreviewKind;
      },
    ) => Effect.Effect<void, FileNotReady | WorkspacesUnavailable>;

    /** Marks an upload complete: 409 once not uploading. */
    readonly markReady: (
      access: ChannelAccess,
      fileId: string,
    ) => Effect.Effect<MessageFileDetails, FileNotReady | WorkspacesUnavailable>;

    /** Where the person's own file is now, read again after a step found it moved on. */
    readonly findOwnState: (
      access: ChannelAccess,
      fileId: string,
    ) => Effect.Effect<OwnFileState, WorkspacesUnavailable>;

    /** Starts removing the person's own unsent upload: the one 404 for anything else. */
    readonly startRemoving: (
      access: ChannelAccess,
      fileId: string,
    ) => Effect.Effect<FileObjects, FileNotFound | WorkspacesUnavailable>;

    /**
     * Starts removing the signed-in person's own unsent uploads that the
     * installation `installationId` started and that are not in `keep`,
     * in every workspace (`startRemovingUnsentUploadsOf`): what the store
     * may hold for those removed, and how many are left.
     */
    readonly startRemovingUnsentOf: (
      userId: string,
      input: {
        readonly installationId: string;
        readonly keep: ReadonlyArray<string>;
        readonly limit: number;
      },
    ) => Effect.Effect<
      { readonly removed: ReadonlyArray<FileObjects>; readonly remaining: number },
      WorkspacesUnavailable
    >;

    /** A file the person may read here: the one 404, or the channel's for no read. */
    readonly findReadable: (
      access: ChannelAccess,
      fileId: string,
    ) => Effect.Effect<ReadableFile, ChannelNotFound | FileNotFound | WorkspacesUnavailable>;

    /** Forgets rows whose bytes are gone (`forgetFiles`): how many. */
    readonly forget: (
      fileIds: ReadonlyArray<string>,
    ) => Effect.Effect<number, WorkspacesUnavailable>;

    /** Forgets the upload ids of removing rows whose upload was aborted (`forgetUploadIds`). */
    readonly forgetUploadIds: (
      fileIds: ReadonlyArray<string>,
    ) => Effect.Effect<void, WorkspacesUnavailable>;

    /** The sweep's first step (`markUnsentFilesRemoving`); `scope` for tests only. */
    readonly markUnsentRemoving: (
      limit: number,
      scope?: SweepScope,
    ) => Effect.Effect<ReadonlyArray<FileObjects>, WorkspacesUnavailable>;

    /** The sweep's rollback step (`markFilesOfDeletedRemoving`); `scope` for tests only. */
    readonly markOfDeletedRemoving: (
      limit: number,
      scope?: SweepScope,
    ) => Effect.Effect<
      { readonly messages: number; readonly files: ReadonlyArray<FileObjects> },
      WorkspacesUnavailable
    >;

    /**
     * The sweep's step for Slack's copies a Worker from before files left
     * (`markSlackCopiesOfDeletedRemoving`); `scope` for tests only.
     */
    readonly markSlackCopiesRemoving: (
      limit: number,
      scope?: SweepScope,
    ) => Effect.Effect<ReadonlyArray<FileObjects>, WorkspacesUnavailable>;

    /** The sweep's last step (`listFilesToForget`); `scope` for tests only. */
    readonly listToForget: (
      limit: number,
      scope?: SweepScope,
    ) => Effect.Effect<ReadonlyArray<FileObjects>, WorkspacesUnavailable>;
  }
>()("@zeke/server/MessageFiles") {
  /** For a server without a database: every call answers 503. */
  static readonly unavailable = MessageFiles.of({
    start: () => Effect.fail(workspacesUnavailable),
    recordUploadId: () => Effect.fail(workspacesUnavailable),
    findOwnUpload: () => Effect.fail(workspacesUnavailable),
    startPieceWrite: () => Effect.fail(workspacesUnavailable),
    startPreviewWrite: () => Effect.fail(workspacesUnavailable),
    recordPiece: () => Effect.fail(workspacesUnavailable),
    recordPreview: () => Effect.fail(workspacesUnavailable),
    markReady: () => Effect.fail(workspacesUnavailable),
    findOwnState: () => Effect.fail(workspacesUnavailable),
    startRemoving: () => Effect.fail(workspacesUnavailable),
    startRemovingUnsentOf: () => Effect.fail(workspacesUnavailable),
    findReadable: () => Effect.fail(workspacesUnavailable),
    forget: () => Effect.fail(workspacesUnavailable),
    forgetUploadIds: () => Effect.fail(workspacesUnavailable),
    markUnsentRemoving: () => Effect.fail(workspacesUnavailable),
    markOfDeletedRemoving: () => Effect.fail(workspacesUnavailable),
    markSlackCopiesRemoving: () => Effect.fail(workspacesUnavailable),
    listToForget: () => Effect.fail(workspacesUnavailable),
  });

  /** For a server with a database. */
  static readonly fromDatabase = (database: Database["Service"]) => {
    const run = runOn(database);
    return MessageFiles.of({
      start: (access, input) =>
        run(startFileUpload(access, input)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(joinChannelToUpload),
            UploadLimitReached: (limit) =>
              Effect.fail(limit.reason === "per-minute" ? tooManyPerMinute : tooManyOpen),
            StoragePoolFull: (full) =>
              Effect.fail(
                new StoragePoolFull({ message: storagePoolFullSentence(full.workspaceName) }),
              ),
          }),
        ),
      recordUploadId: (access, input) =>
        run(recordUploadId(access, input)).pipe(Effect.catchTags(databaseFailures)),
      findOwnUpload: (access, fileId) =>
        run(findOwnUpload(access, fileId)).pipe(Effect.catchTags(ownUploadFailures)),
      startPieceWrite: (access, fileId) =>
        run(startPieceWrite(access, fileId)).pipe(
          Effect.catchTags({
            ...ownUploadFailures,
            MessageFileNotReady: () => Effect.fail(uploadNotOpen),
            FileWritesUsedUp: () => Effect.fail(pieceWritesUsedUp),
          }),
        ),
      startPreviewWrite: (access, fileId) =>
        run(startPreviewWrite(access, fileId)).pipe(
          Effect.catchTags({
            ...ownUploadFailures,
            MessageFileNotReady: () => Effect.fail(previewNotTaken),
            FileWritesUsedUp: () => Effect.fail(previewWritesUsedUp),
          }),
        ),
      recordPiece: (access, input) =>
        run(recordPiece(access, input)).pipe(Effect.catchTags(notUploadingFailures)),
      recordPreview: (access, input) =>
        run(recordPreview(access, input)).pipe(Effect.catchTags(notUploadingFailures)),
      markReady: (access, fileId) =>
        run(markFileReady(access, fileId)).pipe(Effect.catchTags(notUploadingFailures)),
      findOwnState: (access, fileId) =>
        run(findOwnFileState(access, fileId)).pipe(Effect.catchTags(databaseFailures)),
      startRemoving: (access, fileId) =>
        run(startRemovingUpload(access, fileId)).pipe(Effect.catchTags(notFoundFailures)),
      startRemovingUnsentOf: (userId, input) =>
        run(startRemovingUnsentUploadsOf(userId, input)).pipe(Effect.catchTags(databaseFailures)),
      findReadable: (access, fileId) =>
        run(findReadableFile(access, fileId)).pipe(
          Effect.catchTags({
            ...notFoundFailures,
            NoChannelAccess: () => Effect.fail(channelNotFound),
          }),
        ),
      forget: (fileIds) => run(forgetFiles(fileIds)).pipe(Effect.catchTags(databaseFailures)),
      forgetUploadIds: (fileIds) =>
        run(forgetUploadIds(fileIds)).pipe(Effect.catchTags(databaseFailures)),
      markUnsentRemoving: (limit, scope) =>
        run(markUnsentFilesRemoving(limit, scope)).pipe(Effect.catchTags(databaseFailures)),
      markOfDeletedRemoving: (limit, scope) =>
        run(markFilesOfDeletedRemoving(limit, scope)).pipe(Effect.catchTags(databaseFailures)),
      markSlackCopiesRemoving: (limit, scope) =>
        run(markSlackCopiesOfDeletedRemoving(limit, scope)).pipe(
          Effect.catchTags(databaseFailures),
        ),
      listToForget: (limit, scope) =>
        run(listFilesToForget(limit, scope)).pipe(Effect.catchTags(databaseFailures)),
    });
  };
}
