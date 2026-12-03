import { Schema } from "effect";
import { channelPath } from "./Channels.ts";
import {
  fileKinds,
  fileNameMaxLength,
  fileNameProblem,
  maxFileSize,
  maxImageSide,
  maxMediaDurationMillis,
  maxPdfPages,
} from "./messageFileRules.ts";

/**
 * Files sent with messages: the server paths, what an app sends and what
 * it gets back. The rules themselves (sizes, kinds, names) are in
 * `messageFileRules.ts`, which the window reads without Effect.
 *
 * How an app sends a file, step by step:
 *
 * 1. As soon as the file is attached in the message box, `POST`
 *    {@link channelFilesPath} with {@link StartFileUploadRequest}: its
 *    name and size, and for an image the width and height the app read.
 *    The answer, {@link FileUploadStarted}, gives the file's id, the size
 *    of a piece and how many pieces to send. The body also carries the
 *    app's {@link InstallationId} (see below).
 * 2. `PUT` each piece to {@link filePiecePath}, numbered from 1, its raw
 *    bytes as the body with `content-type: application/octet-stream`:
 *    every piece but the last is exactly `pieceSize` bytes, the last holds
 *    the rest. Pieces may go in any order, one at a time or several
 *    together; a piece sent again replaces the one before. The first
 *    piece decides the file's kind from its bytes ({@link FilePieceStored}
 *    says it).
 * 3. For an image whose kind came back as `png`, `jpeg`, `gif` or `webp`,
 *    or a video or a PDF (`media`, see `mediaKindsWithPreview`), and only
 *    after piece 1 and before step 4, the app may `PUT` a small preview it
 *    made itself (PNG, JPEG or WebP, at most `filePreviewMaxSize` bytes) to
 *    {@link filePreviewPath}: an image's thumbnail, a video's poster
 *    frame, a PDF's first page. A piece 1 sent again whose bytes are none
 *    of those drops that preview.
 * 4. `POST` {@link fileCompletePath} once every piece is stored: the file
 *    is then `ready` ({@link FileUploadCompleted}).
 * 5. Send the message with the file's id in `fileIds`. Until then only
 *    its uploader can read it, and it is deleted a day after it was
 *    started. `DELETE` {@link channelFilePath} removes it before then (the
 *    remove button, or cancelling).
 *
 * An upload holds one of the person's open-upload slots (`maxOpenUploads`)
 * from its start until it is sent or removed, so an app must remove
 * (`DELETE`) every upload it will not send: a file taken out of a draft, a
 * draft discarded, an app quitting cleanly. No route lists a person's open
 * uploads; instead, at its start and at each sign-in, an app `POST`s
 * {@link unsentUploadsRemovePath} with its installation id and the ids
 * its queued messages and drafts still need, which removes every other
 * unsent upload that installation started for the person, in every
 * workspace, so uploads a crash left behind give back their places.
 *
 * The installation id ({@link InstallationId}) is a random UUID an app
 * makes once per installation and keeps: it carries nothing about the
 * person or the machine (never derived from hardware), and only scopes
 * that removal to the uploads of the installation calling it, so the same
 * person's other computer, with drafts this one knows nothing of, keeps
 * its uploads. The server stores it on the upload's row, never logs it
 * and never answers it in any read. An upload started without one is
 * never removed by that call, only by the sweep a day after its start.
 *
 * Reading: `GET` {@link channelFilePath} and {@link filePreviewPath}, with
 * the session as for every route, answer the bytes to whoever can read
 * the channel, for a file of a message shown there. A preview answers
 * under a neutral name (`preview.<kind>`), never the file's. A file of a
 * media kind answers its own `content-type` only with
 * {@link fileMediaQuery} (`?media=1`), else `application/octet-stream` as
 * before media, which is what an app from before them takes.
 *
 * What an app must not trust when it shows a file: a preview is checked
 * only by its first bytes (its kind) and its size, never decoded, so it
 * may be any picture, or a broken one, from the uploader's app; and
 * `width` and `height` are the uploader's claim, bounded only by
 * `maxImageSide`, never read from the bytes. Before drawing a preview or
 * an image, an app bounds the decoded dimensions (and refuses a picture
 * past them), and clamps the declared size it lays out with.
 *
 * Every refusal is a tagged body: {@link FileNotFound} (404) for any file
 * the person may not act on, {@link FileNotReady} (409) for their own file
 * in the wrong step, {@link TooManyUploads} (429, too many starts in a
 * minute: wait and start again) and {@link TooManyOpenUploads} (409, too
 * many uploads not sent: send or remove one first), {@link TooManyFileWrites}
 * (409, an upload's pieces or preview stored too many times),
 * {@link FileTypeBlocked} (400, a program or an installer),
 * {@link StoragePoolFull} (409, the workspace's file storage cannot take
 * the file: free space, then start again), and the usual
 * `InvalidWorkspaceRequest` (400) for a body or piece that breaks a rule.
 */

/** The server path of a channel's files: `POST` starts an upload. */
export const channelFilesPath = (workspaceId: string, channelId: string) =>
  `${channelPath(workspaceId, channelId)}/files`;

/** One file: `GET` reads it, `DELETE` removes the person's own unsent upload. */
export const channelFilePath = (workspaceId: string, channelId: string, fileId: string) =>
  `${channelFilesPath(workspaceId, channelId)}/${encodeURIComponent(fileId)}`;

/**
 * The query an app adds to `GET` {@link channelFilePath} when it knows the
 * media kinds: the file is then answered with its media kind's own
 * `content-type` (`mediaContentTypes`).
 */
export const fileMediaQuery = "media=1";

/** One piece of an upload, numbered from 1: `PUT` its bytes. */
export const filePiecePath = (
  workspaceId: string,
  channelId: string,
  fileId: string,
  piece: number,
) => `${channelFilePath(workspaceId, channelId, fileId)}/pieces/${piece}`;

/** `POST` once every piece is stored. */
export const fileCompletePath = (workspaceId: string, channelId: string, fileId: string) =>
  `${channelFilePath(workspaceId, channelId, fileId)}/complete`;

/** An image's preview: `PUT` its bytes while uploading, `GET` reads it. */
export const filePreviewPath = (workspaceId: string, channelId: string, fileId: string) =>
  `${channelFilePath(workspaceId, channelId, fileId)}/preview`;

/**
 * `POST` with {@link RemoveUnsentUploadsRequest} (`content-type:
 * application/json`): removes the signed-in person's own uploads not sent
 * that the installation `installationId` started, in every workspace,
 * except those in `keep`; answers {@link UnsentUploadsRemoved}. Keyed by
 * the session's person alone.
 */
export const unsentUploadsRemovePath = "/api/me/unsent-uploads/remove";

/** A file's id: a UUID the server gives it when its upload starts. */
export const FileId = Schema.String.check(Schema.isUUID());

export type FileId = typeof FileId.Type;

/** A file's kind, decided by the server from its first bytes. */
export const FileKind = Schema.Literals(fileKinds);

/** What each problem of `fileNameProblem` says when the server refuses a name. */
const nameProblemMessages = {
  empty:
    "A file needs a name with at least one character that is not a space, a blank-looking character or a dot.",
  "too-long": `A file name holds at most ${fileNameMaxLength} characters.`,
  "not-allowed":
    "A file name cannot hold control characters, line separators, text direction or zero-width characters, a combining grapheme joiner, a variation selector not after an emoji, or a slash or backslash.",
  spacing:
    "A file name cannot start or end with a space, hold two spaces in a row, or any space but a plain one (blank-looking characters count as spaces). cleanFileName fixes the name.",
} as const;

/**
 * A file's name as the app sends it: the computer's name passed through
 * `cleanFileName` first; see `fileNameProblem` for what is refused.
 */
export const FileName = Schema.String.check(
  Schema.makeFilter((name: string) => {
    const problem = fileNameProblem(name);
    return problem === undefined ? undefined : nameProblemMessages[problem];
  }),
);

/** A file's size in bytes: 1 to `maxFileSize`. */
export const FileSize = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(maxFileSize),
);

/**
 * An app installation's id: a random UUID it made once, never derived from
 * hardware, carrying nothing about the person or the machine. It scopes
 * {@link RemoveUnsentUploadsRequest} to the uploads that installation
 * started; the server never logs it or answers it back.
 */
export const InstallationId = Schema.String.check(Schema.isUUID());

export type InstallationId = typeof InstallationId.Type;

/** A video's or a sound's length in milliseconds, as the app read it: for showing only. */
const DurationMillis = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(maxMediaDurationMillis),
);

/** A PDF's number of pages, as the app read it: for showing only. */
const PageCount = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(maxPdfPages),
);

/** An image's width or height, as the app read it: for layout only. */
const ImageSide = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(maxImageSide),
);

/**
 * The JSON body of `POST` {@link channelFilesPath}. `width` and `height`
 * go together, for an image or a video (its frame); the server keeps them
 * only when the bytes turn out to be one. `durationMillis`, for a video or
 * a sound, and `pages`, for a PDF, are kept likewise only when the bytes
 * turn out to be one: all of them are the uploader's claims, for showing
 * only (a server from before them ignores them). `installationId` is the app's
 * {@link InstallationId}: optional, so an app without one still uploads,
 * but only an upload that names one is removed by
 * {@link RemoveUnsentUploadsRequest}. Other fields are ignored.
 */
export const StartFileUploadRequest = Schema.Struct({
  name: FileName,
  size: FileSize,
  width: Schema.optionalKey(ImageSide),
  height: Schema.optionalKey(ImageSide),
  durationMillis: Schema.optionalKey(DurationMillis),
  pages: Schema.optionalKey(PageCount),
  installationId: Schema.optionalKey(InstallationId),
}).check(
  Schema.makeFilter((body) =>
    (body.width === undefined) !== (body.height === undefined)
      ? "Give both the width and the height of an image, or neither."
      : undefined,
  ),
);

export type StartFileUploadRequest = typeof StartFileUploadRequest.Type;

/**
 * The answer to starting an upload: the new file's id, and how to send
 * it: `pieces` pieces of `pieceSize` bytes, the last holding the rest.
 */
export const FileUploadStarted = Schema.TaggedStruct("FileUploadStarted", {
  fileId: FileId,
  pieceSize: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  pieces: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

export type FileUploadStarted = typeof FileUploadStarted.Type;

/**
 * The answer to a piece: which piece was stored, and the file's kind as
 * its first piece showed it (`null` before piece 1, and for every file
 * that is not one of the image kinds), and its media kind likewise
 * (`media`: one of `mediaKinds`, read loosely as a string, so a kind added
 * later never breaks an app; missing from a server from before media).
 */
export const FilePieceStored = Schema.TaggedStruct("FilePieceStored", {
  piece: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  kind: Schema.NullOr(FileKind),
  media: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type FilePieceStored = typeof FilePieceStored.Type;

/**
 * What a file of a media kind is (`mediaKinds` in `messageFileRules.ts`):
 * a video or a sound to play, a PDF to read.
 *
 * - `kind` is decided from the bytes, and read loosely, as a string: an
 *   app shows one of the `mediaKinds` it knows (`isMediaKind`) and treats
 *   any other as no media (a download), so a kind a later server adds
 *   never breaks a page.
 * - `durationMillis` (a video, a sound) and `pages` (a PDF) are the
 *   uploader's claims, for showing only, missing when it said none.
 */
export const MessageFileMedia = Schema.Struct({
  kind: Schema.String,
  durationMillis: Schema.optionalKey(Schema.Int),
  pages: Schema.optionalKey(Schema.Int),
});

export type MessageFileMedia = typeof MessageFileMedia.Type;

/**
 * A file as a message carries it, and as its uploader sees it once
 * completed. `kind` is decided from the bytes: only these four are ever
 * shown as pictures. `width` and `height` are what the app said, for
 * layout only: an image's, or (with `media`) a video's frame.
 * `hasPreview`: whether {@link filePreviewPath} has a preview (an image's,
 * or with `media` a video's poster or a PDF's first page).
 *
 * `media` ({@link MessageFileMedia}) is only in answers by position and in
 * the completion's answer: an answer by sequence, which an app from before
 * positions reads, stays exactly what it was, a file of no image kind
 * with no size and no preview. An app from before media ignores the key,
 * and `kind` stays `null` for these files, so it shows them as it always
 * did: a card that downloads.
 */
export const MessageFile = Schema.Struct({
  id: FileId,
  name: Schema.String,
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  kind: Schema.NullOr(FileKind),
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
  hasPreview: Schema.Boolean,
  media: Schema.optionalKey(MessageFileMedia),
});

export type MessageFile = typeof MessageFile.Type;

/** The answer to completing an upload: the file, now ready to send. */
export const FileUploadCompleted = Schema.TaggedStruct("FileUploadCompleted", {
  file: MessageFile,
});

export type FileUploadCompleted = typeof FileUploadCompleted.Type;

/** The answer to storing a preview. */
export const FilePreviewStored = Schema.TaggedStruct("FilePreviewStored", {
  fileId: FileId,
});

export type FilePreviewStored = typeof FilePreviewStored.Type;

/** The most ids {@link RemoveUnsentUploadsRequest} may keep. */
export const maxKeptUploads = 50;

/**
 * The JSON body of `POST` {@link unsentUploadsRemovePath}: the calling
 * app's {@link InstallationId}, required, and the uploads it still needs
 * (those of its queued messages and drafts), at most
 * {@link maxKeptUploads}. Every other upload of the person not sent that
 * this installation started is removed; those of other installations, and
 * those started with no installation id, are not. Other fields are
 * ignored.
 */
export const RemoveUnsentUploadsRequest = Schema.Struct({
  installationId: InstallationId,
  keep: Schema.Array(FileId).check(Schema.isMaxLength(maxKeptUploads)),
});

export type RemoveUnsentUploadsRequest = typeof RemoveUnsentUploadsRequest.Type;

/**
 * The answer to removing unsent uploads: how many were removed, and how
 * many such uploads remain (above 0 only past the most one call removes,
 * or for uploads a send held at that moment: call again).
 */
export const UnsentUploadsRemoved = Schema.TaggedStruct("UnsentUploadsRemoved", {
  removed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  remaining: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type UnsentUploadsRemoved = typeof UnsentUploadsRemoved.Type;

/** The answer to removing an upload. */
export const FileUploadRemoved = Schema.TaggedStruct("FileUploadRemoved", {
  fileId: FileId,
});

export type FileUploadRemoved = typeof FileUploadRemoved.Type;

/**
 * There is no such file for this person here: one answer, with one body,
 * for an unknown id, an id that is not a uuid, another channel's or
 * another workspace's file, the file of a deleted message, someone else's
 * upload not yet sent, and a file being removed. Sending a message with
 * such a file id answers it too, and sends nothing. The server answers 404.
 */
export class FileNotFound extends Schema.TaggedError<
  FileNotFound,
  { readonly brand: unique symbol }
>()("FileNotFound", { message: Schema.String }) {}

/**
 * A file of a message from Slack left in Slack that nobody connected to
 * Slack can reach any more: Slack says it was deleted, or no connected
 * account's token reads it (each refused it, or none is left). The
 * server answers 409 with `slackFileUnreachableSentence`; asking again
 * gets the same until someone who can read it connects.
 */
export class SlackFileUnreachable extends Schema.TaggedError<
  SlackFileUnreachable,
  { readonly brand: unique symbol }
>()("SlackFileUnreachable", { message: Schema.String }) {}

/**
 * Slack asked Zeke to wait before reading a file left in Slack (its rate
 * limit, `Retry-After`), or Slack could not be reached for now. The
 * server answers 429 with `slackFileTryLaterSentence` and how many
 * seconds to wait.
 */
export class SlackFileTryLater extends Schema.TaggedError<
  SlackFileTryLater,
  { readonly brand: unique symbol }
>()("SlackFileTryLater", {
  message: Schema.String,
  retryAfterSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}) {}

/**
 * The most downloads of Slack files left in Slack one person may start in
 * one workspace in any {@link slackDownloadWindowSeconds}; the next is
 * refused with {@link DownloadingTooFast} until the window ends. Each
 * start may cost up to four `files.info` calls and four downloads from
 * Slack, and a rate limit Slack answers pauses those methods for the
 * whole workspace, its history and file copies included.
 */
export const slackDownloadStartLimit = 10;

/** The window {@link slackDownloadStartLimit} counts in. */
export const slackDownloadWindowSeconds = 60;

/**
 * Past {@link slackDownloadStartLimit}, or a download of a Slack file the
 * person already has on its way (one at a time per person and file): the
 * server answers 429 with this tag, which the desktop app reads as a
 * refusal that a press tries again, never as a server that is down.
 */
export class DownloadingTooFast extends Schema.TaggedError<
  DownloadingTooFast,
  { readonly brand: unique symbol }
>()("DownloadingTooFast", { message: Schema.String }) {}

/**
 * The person's own upload is not at the step this asks for: a piece,
 * a preview or completing an upload that is already complete, completing
 * one with pieces missing, a preview for a file that is not an image or
 * before its first piece, or sending a message with a file not yet
 * complete. The server answers 409; the message says which.
 */
export class FileNotReady extends Schema.TaggedError<
  FileNotReady,
  { readonly brand: unique symbol }
>()("FileNotReady", { message: Schema.String }) {}

/**
 * The person started `fileUploadsPerMinute` uploads in the last minute.
 * The server answers 429: it clears by itself, so the app waits a little
 * and starts the upload again, as for any 429.
 */
export class TooManyUploads extends Schema.TaggedError<
  TooManyUploads,
  { readonly brand: unique symbol }
>()("TooManyUploads", { message: Schema.String }) {}

/**
 * The person has `maxOpenUploads` uploads open (started and not yet sent
 * or removed, complete ones waiting to be sent included). The server
 * answers 409: waiting does not clear it, only sending a message with one
 * of them or removing one does (or the sweep, a day after each started),
 * so the app does not retry by itself; it says so and lets the person
 * send or remove files.
 */
export class TooManyOpenUploads extends Schema.TaggedError<
  TooManyOpenUploads,
  { readonly brand: unique symbol }
>()("TooManyOpenUploads", { message: Schema.String }) {}

/**
 * The person's upload took as many writes as it may: of its pieces
 * (`fileWritesPerPiece` for each piece, a piece sent again or one the
 * store failed included) or of its preview (`maxPreviewWrites`). The
 * server answers 409, and waiting does not clear it. For a piece, the app
 * removes the upload and starts it again; for a preview, it completes the
 * file without one.
 */
export class TooManyFileWrites extends Schema.TaggedError<
  TooManyFileWrites,
  { readonly brand: unique symbol }
>()("TooManyFileWrites", { message: Schema.String }) {}

/**
 * The words of {@link FileTypeBlocked}, which the server answers and the
 * desktop app shows as they are.
 */
export const fileTypeBlockedSentence = "Programs can't be sent.";

/**
 * Zeke does not take this file: its name ends in one of
 * `blockedFileExtensions` (refused at the start, before anything is
 * stored), or its first bytes say it is a program (`detectExecutable`,
 * refused at piece 1, and the upload is then removed as a `DELETE` would
 * remove it). The server answers 400 with {@link fileTypeBlockedSentence};
 * the same file is refused every time, so an app never tries it again.
 */
export class FileTypeBlocked extends Schema.TaggedError<
  FileTypeBlocked,
  { readonly brand: unique symbol }
>()("FileTypeBlocked", { message: Schema.String }) {}

/**
 * The workspace's file storage cannot take this file (`storagePool.ts`):
 * what its files hold, uploads not sent yet included, and this file's
 * declared size would pass its pool. Only starting an upload answers it,
 * 409, before anything is stored, with `storagePoolFullSentence` and the
 * workspace's name as its `message`. Deleting messages or files frees
 * space, so an app never starts the file again by itself, only at the
 * person's Try again.
 */
export class StoragePoolFull extends Schema.TaggedError<
  StoragePoolFull,
  { readonly brand: unique symbol }
>()("StoragePoolFull", { message: Schema.String }) {}
