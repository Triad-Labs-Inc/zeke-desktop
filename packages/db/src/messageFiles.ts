/**
 * The files sent with messages, and the uploads not sent yet (the table is
 * `message_files` in `schema.ts`). The bytes live in the server's file
 * store; these modules keep the rows that say what is stored and who may
 * read it, and decide every rule: `messageFileUploads.ts` (the uploader's
 * steps), `messageFileReads.ts` (downloads and attaching to a send),
 * `messageFileRemoval.ts` (removals and the sweep), over what
 * `messageFileRows.ts` shares. This file says the rules and re-exports
 * them, so callers import from here. It names no store: the server writes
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

export {
  FileWritesUsedUp,
  type FileMedia,
  type FileObjects,
  type MessageFileDetails,
  MessageFileNotFound,
  MessageFileNotReady,
  type OwnUpload,
  type ReadableFile,
  removalGraceMinutes,
  unsentFileLifetimeHours,
  UploadLimitReached,
} from "./messageFileRows.ts";
export {
  findOwnFileState,
  findOwnUpload,
  markFileReady,
  type OwnFileState,
  recordPiece,
  recordPreview,
  recordUploadId,
  startFileUpload,
  startPieceWrite,
  startPreviewWrite,
  startRemovingUnsentUploadsOf,
  startRemovingUpload,
  uploadCountsStatement,
} from "./messageFileUploads.ts";
export { attachFiles, findReadableFile } from "./messageFileReads.ts";
export {
  filesOfDeletedStatement,
  filesToForgetQuery,
  forgetFiles,
  forgetUploadIds,
  listFilesToForget,
  markFilesOfDeletedRemoving,
  markSlackCopiesOfDeletedRemoving,
  markUnsentFilesRemoving,
  slackCopiesLookBackDays,
  slackCopiesOfDeletedStatement,
  startRemovingFilesOf,
  type SweepScope,
  unsentFilesQuery,
} from "./messageFileRemoval.ts";
