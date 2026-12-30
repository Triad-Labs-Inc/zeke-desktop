import type { ChannelAccess } from "@zeke/db";
import {
  detectExecutable,
  executableSniffLength,
  detectFileKind,
  detectMediaKind,
  fileContentTypes,
  fileNameMaxLength,
  FileNotReady,
  FilePieceStored,
  filePieceSize,
  filePreviewMaxSize,
  FilePreviewStored,
  FileTypeBlocked,
  fileTypeBlockedSentence,
  FileUploadCompleted,
  FileUploadRemoved,
  FileUploadStarted,
  InvalidWorkspaceRequest,
  isBlockedFileName,
  isPreviewKind,
  maxFileSize,
  mediaContentTypes,
  mediaFamilies,
  mediaKindsWithPreview,
  pieceLengthOf,
  piecesOf,
  StartFileUploadRequest,
  WorkspacesUnavailable,
} from "@zeke/shared/Server";
import type { FileKind, MediaKind } from "@zeke/shared/messageFileRules";
import { Effect, Option } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  contentRangeOf,
  requestedRangeOf,
  spanOf,
  unsatisfiedRangeOf,
} from "./downloads/byteRanges.ts";
import {
  contentDispositionOf,
  downloadHeaders,
  limitPiece,
  readHead,
  readAtMost,
} from "./files/fileBodies.ts";
import { deleteFileObjects } from "./files/fileRemoval.ts";
import { fileKeys, FileStore } from "./FileStore.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import {
  fileNotFound,
  MessageFiles,
  previewNotTaken,
  toMessageFile,
  uploadNotOpen,
} from "./MessageFiles.ts";
import { signedInAccess } from "./signedInRequests.ts";

/**
 * The routes of message files, under
 * `/api/workspaces/<id>/channels/<channelId>/files`; `routeChannels` in
 * `channelRoutes.ts` hands them `files`. `MessageFiles.ts` in
 * `@zeke/shared` says the steps an app takes, and `@zeke/db`'s
 * `messageFiles.ts` the rules and why nothing is ever orphaned.
 *
 * - `POST files` with `StartFileUploadRequest`: starts an upload, the row
 *   first, then the store's upload; answers `FileUploadStarted`. A name of
 *   a program or an installer (`isBlockedFileName`) is refused first, as
 *   part of reading the body: 400 `FileTypeBlocked`. A file the
 *   workspace's storage cannot take is 409 `StoragePoolFull`, before
 *   anything is written (`workspaceStorage.ts` in `@zeke/db`).
 * - `PUT files/<fileId>/pieces/<n>`, the piece's raw bytes: stores piece
 *   `n` (1 to `pieces`), exactly its length, streamed to the store; the
 *   first piece decides the file's kind from its bytes. Answers
 *   `FilePieceStored`. A first piece whose first bytes are a program
 *   (`detectExecutable`, read before any byte is stored) removes the
 *   upload, as `DELETE` would, and is refused with 400 `FileTypeBlocked`;
 *   a file is completed only once every piece is recorded, so never
 *   without its first piece checked. Each write is counted before its
 *   bytes are stored
 *   (`fileWritesPerPiece` for each piece of the file, all told): past it,
 *   409 `TooManyFileWrites`.
 * - `PUT files/<fileId>/preview`, raw image bytes: the app's own preview of
 *   an image (or a video's poster, a PDF's first page), while uploading
 *   and after piece 1: a PNG, JPEG or WebP (by its bytes) of at most
 *   `filePreviewMaxSize`. Answers
 *   `FilePreviewStored`. At most `maxPreviewWrites` writes, counted
 *   before the bytes are stored: past it, 409 `TooManyFileWrites`.
 * - `POST files/<fileId>/complete`, no body: finishes the upload once
 *   every piece is stored. Answers `FileUploadCompleted`, also to a
 *   complete sent again (or two at once) while the file is not sent, so a
 *   retry after a lost answer learns it worked; once removed, or sent, the
 *   one 404.
 * - `DELETE files/<fileId>`, no body: the uploader removes an upload not
 *   sent. Answers `FileUploadRemoved`.
 * - `GET files/<fileId>` and `GET files/<fileId>/preview`: the bytes, to
 *   whoever can read the channel, for a file of a message shown there, and
 *   to the uploader for their own upload not sent yet.
 *
 * Every route checks, on every request, in the channel routes' order:
 * sign-in, `Workspaces.memberOf`, `Channels.accessTo` (so a channel the
 * person may not see is the one `ChannelNotFound` before anything about a
 * file), then the content type, then the file's row (`MessageFiles`):
 * writing needs the right to post in the channel (`canPostInChannel`, 403
 * for someone only viewing a public channel) and the person's own upload;
 * reading needs `canReadChannel`. Any file the person may not act on is
 * the one 404 `FileNotFound` body.
 *
 * The CSRF rule: a browser's cookie also signs a request in. The start and
 * complete routes and `DELETE` need `content-type: application/json`, as
 * every changing route does (`jsonRoutes.ts`). A piece and a preview carry
 * raw bytes and need `content-type: application/octet-stream`, which is
 * not one of the types a page on another site may send without a CORS
 * preflight (only `text/plain`, `multipart/form-data` and
 * `application/x-www-form-urlencoded` are), and this server never grants
 * one. So no form or script on another site can upload as the person.
 *
 * A download is served by the kind read from the file's bytes, never its
 * name: `image/png`, `image/jpeg`, `image/gif` and `image/webp` inline,
 * and, for an app that asks with `?media=1`, a video's and a sound's types
 * (`mediaContentTypes`), to play, and a PDF as `application/pdf` but as an
 * attachment, so no browser ever opens it as a page (only the desktop
 * app's own renderer reads its bytes); an app that does not ask (one from
 * before media, which refuses an answer of any other type as broken) gets
 * these as it always did; anything else, SVG and HTML included, `application/octet-stream`
 * as an attachment. Every answer says `nosniff`, a sandboxing Content Security
 * Policy that allows nothing and no page to frame it, `private, no-store, no-transform` (Cloudflare neither compresses it nor drops its length; access can be taken
 * away, so no cache keeps a copy), and `same-origin` for other sites'
 * pages. A file that starts with an image's signature and holds anything
 * after (a polyglot) is served as that image, which is safe: the browser
 * only ever decodes it as an image, and the policy forbids scripts. A
 * single byte range is served (206); several, or one with `If-Range`, get
 * the whole file. The body is streamed, never held.
 *
 * Nothing here logs a file's name, its bytes or an id.
 */

/** A store that cannot be reached: the usual 503 body. */
const filesUnavailable = new WorkspacesUnavailable({
  message: "Files cannot be stored or read right now. Try again in a moment.",
});

const storeFailure = { FileStoreUnavailable: () => Effect.fail(filesUnavailable) };

const invalidStartRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "name": "…", "size": <bytes, 1 to ${maxFileSize}> }, with "width" and "height" for an image, and a name of at most ${fileNameMaxLength} characters as cleanFileName leaves it: no control, direction or zero-width characters, no slash or backslash, single plain spaces only.`,
});

const bytesRequired = new InvalidWorkspaceRequest({
  message: "Send the bytes with the header content-type: application/octet-stream.",
});

const invalidPiece = new InvalidWorkspaceRequest({
  message: `Send each piece, numbered from 1, with exactly its length: ${filePieceSize} bytes, except the last, which holds the rest of the file.`,
});

const invalidPreview = new InvalidWorkspaceRequest({
  message: `A preview is a PNG, JPEG or WebP image of at most ${filePreviewMaxSize} bytes.`,
});

const typeBlocked = new FileTypeBlocked({ message: fileTypeBlockedSentence });

const piecesMissing = new FileNotReady({
  message: "Some pieces of this file are missing. Send them, then complete it again.",
});

/**
 * The CSRF rule of a route whose body is raw bytes (see the top of this
 * file): `content-type: application/octet-stream`, exactly.
 */
export const requireOctetStream = HttpServerRequest.HttpServerRequest.pipe(
  Effect.flatMap((request) =>
    (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ===
    "application/octet-stream"
      ? Effect.void
      : Effect.fail(bytesRequired),
  ),
);

/**
 * The request's body as the platform's own stream, or `None` without one.
 * The Worker and the tests both give a web `Request`.
 */
export const requestBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.option);
  return Option.flatMap(web, (value) => Option.fromNullishOr(value.body));
});

/** The declared `content-length`, when there is one that is a whole number. */
export const declaredLength = Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
  const header = request.headers["content-length"];
  if (header === undefined || !/^[0-9]+$/.test(header)) {
    return undefined;
  }
  return Number(header);
});

const encodeStarted = HttpServerResponse.schemaJson(FileUploadStarted);
const encodePieceStored = HttpServerResponse.schemaJson(FilePieceStored);
const encodePreviewStored = HttpServerResponse.schemaJson(FilePreviewStored);
const encodeCompleted = HttpServerResponse.schemaJson(FileUploadCompleted);
const encodeRemoved = HttpServerResponse.schemaJson(FileUploadRemoved);

/** `POST …/files`. */
const startUpload = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(StartFileUploadRequest, invalidStartRequest);
    // Part of the body's checks, so before the role's (`files.start`).
    if (isBlockedFileName(body.name)) {
      return yield* typeBlocked;
    }
    const files = yield* MessageFiles;
    const store = yield* FileStore;
    // The row first: nothing is ever stored without a row naming it.
    const { fileId } = yield* files.start(access, {
      name: body.name,
      size: body.size,
      width: body.width ?? null,
      height: body.height ?? null,
      durationMillis: body.durationMillis ?? null,
      pages: body.pages ?? null,
      installationId: body.installationId ?? null,
    });
    const key = fileKeys(access.workspaceId, fileId).file;
    const uploadId = yield* store.startUpload(key).pipe(
      Effect.tapError(() =>
        // Nothing was stored: the row goes the usual way, through `removing`.
        files.startRemoving(access, fileId).pipe(Effect.ignore),
      ),
      Effect.catchTags(storeFailure),
    );
    if (!(yield* files.recordUploadId(access, { fileId, uploadId }))) {
      // Removed meanwhile: the store's upload is not left behind.
      yield* store.abortUpload({ key, uploadId }).pipe(Effect.ignore);
      return yield* fileNotFound;
    }
    return yield* encodeStarted(
      {
        _tag: "FileUploadStarted",
        fileId,
        pieceSize: filePieceSize,
        pieces: piecesOf(body.size, filePieceSize),
      },
      privateResponse,
    );
  });

/** A piece number as the path writes it: 1 or more, plainly written. */
const readPieceNumber = (raw: string) => (/^[1-9][0-9]{0,4}$/.test(raw) ? Number(raw) : undefined);

/** `PUT …/files/<fileId>/pieces/<n>`. */
const storePiece = (
  rawWorkspaceId: string,
  rawChannelId: string,
  rawFileId: string,
  rawPiece: string,
) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    yield* requireOctetStream;
    const files = yield* MessageFiles;
    const store = yield* FileStore;
    const piece = readPieceNumber(rawPiece);
    if (piece === undefined) {
      return yield* invalidPiece;
    }
    // Counted before any byte is stored, whatever becomes of this one.
    const upload = yield* files.startPieceWrite(access, rawFileId);
    if (upload.uploadId === null || piece > piecesOf(upload.size, filePieceSize)) {
      return yield* invalidPiece;
    }
    const length = pieceLengthOf(upload.size, piece, filePieceSize);
    const declared = yield* declaredLength;
    if (declared !== undefined && declared !== length) {
      return yield* invalidPiece;
    }
    const body = yield* requestBody;
    if (Option.isNone(body)) {
      return yield* invalidPiece;
    }
    // Only the first piece's bytes say what the file is, and they are read
    // before any byte is stored: a program's never reach the store. A
    // program removes the upload the way a `DELETE` does (the row
    // `removing`, then its store upload aborted and its keys deleted), so
    // a complete can never finish it. An upload already being removed has
    // nothing more to remove; a database failure answers 503, so the piece
    // comes again and is refused then.
    let stream: ReadableStream<Uint8Array> = body.value;
    let head: Uint8Array = new Uint8Array(0);
    if (piece === 1) {
      const read = yield* readHead(body.value, Math.min(length, executableSniffLength));
      stream = read.body;
      head = read.head;
      if (detectExecutable(head)) {
        yield* Effect.promise(() => read.body.cancel().catch(() => undefined));
        const objects = yield* files.startRemoving(access, upload.fileId).pipe(
          Effect.map(Option.some),
          Effect.catchTag("FileNotFound", () => Effect.succeed(Option.none())),
        );
        if (Option.isSome(objects)) {
          yield* deleteFileObjects(store, files, [objects.value]);
        }
        return yield* typeBlocked;
      }
    }
    const watch = limitPiece(stream, length);
    const tag = yield* store
      .storePiece({
        key: fileKeys(access.workspaceId, upload.fileId).file,
        uploadId: upload.uploadId,
        piece,
        body: watch.stream,
        length,
      })
      .pipe(
        Effect.catchTag("FileStoreUnavailable", () =>
          Effect.fail(watch.wrongLength() ? invalidPiece : filesUnavailable),
        ),
      );
    const kind = piece === 1 ? detectFileKind(head) : null;
    const media = piece === 1 ? detectMediaKind(head) : null;
    const recorded = yield* files.recordPiece(access, {
      fileId: upload.fileId,
      piece,
      tag,
      kind,
      media,
    });
    if (piece === 1 && !takesPreview(recorded)) {
      // A first piece that takes no preview cleared any preview its row
      // named, also one recorded while this body arrived, after the row
      // was read: its bytes go too, whether or not there were any (a
      // delete of a missing key costs nothing). Should this fail, they
      // stay under the row, whose removal deletes them.
      yield* store.remove(fileKeys(access.workspaceId, upload.fileId).previews).pipe(Effect.ignore);
    }
    return yield* encodePieceStored(
      { _tag: "FilePieceStored", piece, kind: recorded.kind, media: recorded.media },
      privateResponse,
    );
  });

/** `PUT …/files/<fileId>/preview`. */
const storePreview = (rawWorkspaceId: string, rawChannelId: string, rawFileId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    yield* requireOctetStream;
    const files = yield* MessageFiles;
    const store = yield* FileStore;
    const upload = yield* files.findOwnUpload(access, rawFileId);
    if (upload.status !== "uploading" || !takesPreview(upload)) {
      return yield* previewNotTaken;
    }
    const declared = yield* declaredLength;
    if (declared !== undefined && declared > filePreviewMaxSize) {
      return yield* invalidPreview;
    }
    const body = yield* requestBody;
    if (Option.isNone(body)) {
      return yield* invalidPreview;
    }
    const bytes = yield* readAtMost(body.value, filePreviewMaxSize);
    if (Option.isNone(bytes) || bytes.value.length === 0) {
      return yield* invalidPreview;
    }
    const kind = detectFileKind(bytes.value);
    if (!isPreviewKind(kind)) {
      return yield* invalidPreview;
    }
    // Reading the body takes as long as the app takes to send it: the row
    // is checked again, and the write counted, before anything is written,
    // so a preview is not stored for an upload removed or completed
    // meanwhile.
    const number = yield* files.startPreviewWrite(access, upload.fileId);
    // This write's own key: nothing a row names is ever written over.
    const key = fileKeys(access.workspaceId, upload.fileId).preview(number);
    yield* store.put(key, bytes.value).pipe(Effect.catchTags(storeFailure));
    // And after the write, in the statement that records it. Should the
    // row have moved on meanwhile (removed, completed, or no longer an
    // image), no row names this write, so its bytes go. A database
    // failure deletes nothing: the update may have committed, and the key
    // stays under the row, whose removal deletes it.
    yield* files
      .recordPreview(access, { fileId: upload.fileId, number, size: bytes.value.length, kind })
      .pipe(Effect.tapErrorTag("FileNotReady", () => store.remove([key]).pipe(Effect.ignore)));
    return yield* encodePreviewStored(
      { _tag: "FilePreviewStored", fileId: upload.fileId },
      privateResponse,
    );
  });

/**
 * The answer to a complete that found its upload no longer `uploading`,
 * from the row read again: complete already (another complete won, or
 * this is a retry after a lost answer) answers the file, so completing is
 * idempotent while the file is not sent; sent since, it is no longer an
 * unsent upload and gets the usual 404. Gone or being removed, the bytes
 * a complete may have just finished are deleted (a delete of a missing
 * key costs nothing), and the answer is the 404. Only a row that says so
 * deletes anything: a failed read deletes nothing and answers 503.
 */
const settleCompleted = (access: ChannelAccess, fileId: string) =>
  Effect.gen(function* () {
    const files = yield* MessageFiles;
    const state = yield* files.findOwnState(access, fileId);
    if (state.status === "ready") {
      return state.sent ? yield* fileNotFound : state.file;
    }
    if (state.status === "uploading") {
      return yield* filesUnavailable;
    }
    yield* (yield* FileStore).remove(fileKeys(access.workspaceId, fileId).all).pipe(Effect.ignore);
    return yield* fileNotFound;
  });

/** `POST …/files/<fileId>/complete`. */
const completeUpload = (rawWorkspaceId: string, rawChannelId: string, rawFileId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    yield* requireJsonContentType;
    const files = yield* MessageFiles;
    const store = yield* FileStore;
    const upload = yield* files.findOwnUpload(access, rawFileId);
    if (upload.status === "ready") {
      return yield* encodeCompleted(
        {
          _tag: "FileUploadCompleted",
          file: toMessageFile(yield* settleCompleted(access, upload.fileId), true),
        },
        privateResponse,
      );
    }
    if (upload.uploadId === null) {
      return yield* uploadNotOpen;
    }
    // The tags come from our rows, never from the app.
    const pieces = Array.from({ length: piecesOf(upload.size, filePieceSize) }, (_, index) => ({
      piece: index + 1,
      tag: upload.pieces.get(index + 1),
    }));
    const stored = pieces.flatMap(({ piece, tag }) => (tag === undefined ? [] : [{ piece, tag }]));
    if (stored.length !== pieces.length) {
      return yield* piecesMissing;
    }
    const keys = fileKeys(access.workspaceId, upload.fileId);
    yield* store.finishUpload({ key: keys.file, uploadId: upload.uploadId, pieces: stored }).pipe(
      // A retry after a lost answer: the store finished the upload the
      // first time, and only our row did not hear it. The key is this
      // file's alone, so a file stored there is this upload's.
      Effect.catchTag("FileStoreUnavailable", () =>
        store.exists(keys.file).pipe(
          Effect.catchTags(storeFailure),
          Effect.flatMap((finished) => (finished ? Effect.void : Effect.fail(filesUnavailable))),
        ),
      ),
    );
    const file = yield* files.markReady(access, upload.fileId).pipe(
      // No longer uploading: another complete won, or it was removed
      // meanwhile. The row decides whether the bytes stay. A database
      // failure is not caught here: it deletes nothing (the update may
      // have committed), and a retry finds the row as it is.
      Effect.catchTag("FileNotReady", () => settleCompleted(access, upload.fileId)),
    );
    return yield* encodeCompleted(
      { _tag: "FileUploadCompleted", file: toMessageFile(file, true) },
      privateResponse,
    );
  });

/** `DELETE …/files/<fileId>`. */
const removeUpload = (rawWorkspaceId: string, rawChannelId: string, rawFileId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    yield* requireJsonContentType;
    const files = yield* MessageFiles;
    const objects = yield* files.startRemoving(access, rawFileId);
    // The bytes go now; the row waits out the removal grace, and the sweep
    // deletes the bytes again before forgetting it. A store that fails
    // here is the sweep's to finish: the person's remove still succeeded.
    yield* deleteFileObjects(yield* FileStore, files, [objects]);
    return yield* encodeRemoved(
      { _tag: "FileUploadRemoved", fileId: objects.fileId },
      privateResponse,
    );
  });

/** `GET …/files/<fileId>` and `GET …/files/<fileId>/preview`. */
const readFile = (
  rawWorkspaceId: string,
  rawChannelId: string,
  rawFileId: string,
  part: "file" | "preview",
) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const file = yield* (yield* MessageFiles).findReadable(access, rawFileId);
    const keys = fileKeys(access.workspaceId, file.fileId);
    const served =
      part === "file"
        ? { key: keys.file, size: file.size, kind: file.kind, media: file.media, name: file.name }
        : file.preview === null
          ? undefined
          : {
              key: keys.preview(file.preview.number),
              size: file.preview.size,
              kind: file.preview.kind,
              media: null,
              // A neutral name: a preview is the app's own picture, not the file.
              name: `preview.${file.preview.kind}`,
            };
    if (served === undefined) {
      return yield* fileNotFound;
    }
    const request = yield* HttpServerRequest.HttpServerRequest;
    // Only an app that asks (`?media=1`, `fileMediaQuery`) is answered a
    // video's, a sound's or a PDF's own type: an app from before media
    // takes any other type than the image kinds and
    // `application/octet-stream` for a broken answer, so for it these stay
    // the downloads they always were.
    const withMedia = new URL(request.originalUrl).searchParams.get("media") === "1";
    const typed = withMedia ? served : { ...served, media: null };
    const range = requestedRangeOf(request.headers);
    const span = range === undefined ? undefined : spanOf(range, served.size);
    if (range !== undefined && span === undefined) {
      return HttpServerResponse.empty({
        status: 416,
        headers: { ...downloadHeaders, "content-range": unsatisfiedRangeOf(served.size) },
      });
    }
    const body = yield* (yield* FileStore)
      .read(served.key, span)
      .pipe(Effect.catchTags(storeFailure));
    if (Option.isNone(body)) {
      // A row says it is stored, the store has nothing: a removal raced it.
      yield* Effect.logWarning("A message file's row named bytes the store did not have.");
      return yield* fileNotFound;
    }
    const headers = {
      ...downloadHeaders,
      "content-type": contentTypeOf(typed),
      "content-disposition": contentDispositionOf(
        isInline(typed) ? "inline" : "attachment",
        served.name,
      ),
      "accept-ranges": "bytes",
      "content-length": String(span === undefined ? served.size : span.length),
      ...(span === undefined ? {} : { "content-range": contentRangeOf(span, served.size) }),
    };
    return HttpServerResponse.raw(body.value, { status: span === undefined ? 200 : 206, headers });
  });

/** Whether a file of these kinds takes a preview: an image, a video's poster, a PDF's first page. */
const takesPreview = (file: { readonly kind: FileKind | null; readonly media: MediaKind | null }) =>
  file.kind !== null || (file.media !== null && mediaKindsWithPreview.includes(file.media));

/** The `content-type` a file is served with: its kind's, else `application/octet-stream`. */
const contentTypeOf = (file: {
  readonly kind: FileKind | null;
  readonly media: MediaKind | null;
}) =>
  file.kind !== null
    ? fileContentTypes[file.kind]
    : file.media !== null
      ? mediaContentTypes[file.media]
      : "application/octet-stream";

/** Whether a file is served inline: an image, a video or a sound. A PDF never is. */
const isInline = (file: { readonly kind: FileKind | null; readonly media: MediaKind | null }) =>
  file.kind !== null || (file.media !== null && mediaFamilies[file.media] !== "pdf");

/**
 * The route for `method` on `…/channels/<channelId>/files` and the paths
 * under it (`itemPath`, the segments after `files`, not yet decoded), with
 * its failures answered, or `undefined` when there is none.
 */
export const routeFiles = (
  method: string,
  rawWorkspaceId: string,
  rawChannelId: string,
  itemPath: ReadonlyArray<string>,
) => {
  const [rawFileId, item, rawPiece, ...rest] = itemPath;
  if (rest.length > 0) {
    return undefined;
  }
  if (rawFileId === undefined) {
    return method === "POST"
      ? answerFailures(startUpload(rawWorkspaceId, rawChannelId))
      : undefined;
  }
  const fileId = decodeSegment(rawFileId);
  if (item === undefined) {
    if (method === "GET") {
      return answerFailures(readFile(rawWorkspaceId, rawChannelId, fileId, "file"));
    }
    if (method === "DELETE") {
      return answerFailures(removeUpload(rawWorkspaceId, rawChannelId, fileId));
    }
    return undefined;
  }
  if (item === "pieces" && rawPiece !== undefined && method === "PUT") {
    return answerFailures(storePiece(rawWorkspaceId, rawChannelId, fileId, rawPiece));
  }
  if (rawPiece !== undefined) {
    return undefined;
  }
  if (item === "complete" && method === "POST") {
    return answerFailures(completeUpload(rawWorkspaceId, rawChannelId, fileId));
  }
  if (item === "preview") {
    if (method === "PUT") {
      return answerFailures(storePreview(rawWorkspaceId, rawChannelId, fileId));
    }
    if (method === "GET") {
      return answerFailures(readFile(rawWorkspaceId, rawChannelId, fileId, "preview"));
    }
  }
  return undefined;
};
