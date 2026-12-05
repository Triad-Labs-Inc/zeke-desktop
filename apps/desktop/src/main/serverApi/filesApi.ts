import {
  channelFilePath,
  channelFilesPath,
  fileCompletePath,
  fileMediaQuery,
  filePiecePath,
  FilePieceStored,
  filePreviewPath,
  FilePreviewStored,
  FileUploadCompleted,
  FileUploadRemoved,
  FileUploadStarted,
  RemoveUnsentUploadsRequest,
  StartFileUploadRequest,
  UnsentUploadsRemoved,
  unsentUploadsRemovePath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import {
  noSuchChannel,
  noSuchFile,
  noSuchWorkspace,
  notAllowedOrInvalid,
} from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  bytesRequest,
  encodeBody,
  fileRefusals,
  fileStepTimeout,
  jsonRequest,
  pieceTimeout,
  type ServerApiTransport,
} from "./transport.ts";
import type {
  AccountSettingsCallFailure,
  FileBody,
  FileCallFailure,
  FileReadFailure,
} from "./types.ts";

const encodeStartFileUpload = Schema.encodeEffect(StartFileUploadRequest);
const decodeFileUploadStarted = Schema.decodeUnknownEffect(FileUploadStarted);
const decodeFilePieceStored = Schema.decodeUnknownEffect(FilePieceStored);
const decodeFilePreviewStored = Schema.decodeUnknownEffect(FilePreviewStored);
const decodeFileUploadCompleted = Schema.decodeUnknownEffect(FileUploadCompleted);
const decodeFileUploadRemoved = Schema.decodeUnknownEffect(FileUploadRemoved);
const encodeRemoveUnsentUploads = Schema.encodeEffect(RemoveUnsentUploadsRequest);
const decodeUnsentUploadsRemoved = Schema.decodeUnknownEffect(UnsentUploadsRemoved);

export interface FilesApi {
  /**
   * Starts the upload of a file to a channel, at `POST …/files` (the
   * steps are the header of `MessageFiles.ts`): the answer gives the
   * file's id, the size of a piece and how many to send. Every start
   * names this installation's id (`installationId`, its own argument so
   * no call leaves it out), which the removal of unsent uploads names
   * too.
   */
  startFileUpload(
    token: string,
    workspaceId: string,
    channelId: string,
    installationId: string,
    request: Omit<StartFileUploadRequest, "installationId">,
  ): Effect.Effect<FileUploadStarted, FileCallFailure>;

  /**
   * Stores piece `piece` (from 1) of an upload, its raw bytes as the
   * body, at `PUT …/files/<fileId>/pieces/<piece>`. A piece sent again
   * replaces the one before.
   */
  putFilePiece(
    token: string,
    workspaceId: string,
    channelId: string,
    fileId: string,
    piece: number,
    bytes: Uint8Array,
  ): Effect.Effect<FilePieceStored, FileCallFailure>;

  /**
   * Stores the app's own preview of an image being uploaded, its raw
   * bytes as the body, at `PUT …/files/<fileId>/preview`: after piece 1,
   * before the upload is complete.
   */
  putFilePreview(
    token: string,
    workspaceId: string,
    channelId: string,
    fileId: string,
    bytes: Uint8Array,
  ): Effect.Effect<FilePreviewStored, FileCallFailure>;

  /** Completes an upload whose pieces are all stored, at `POST …/files/<fileId>/complete`. */
  completeFileUpload(
    token: string,
    workspaceId: string,
    channelId: string,
    fileId: string,
  ): Effect.Effect<FileUploadCompleted, FileCallFailure>;

  /** Removes the person's own upload not sent yet, at `DELETE …/files/<fileId>`. */
  removeFileUpload(
    token: string,
    workspaceId: string,
    channelId: string,
    fileId: string,
  ): Effect.Effect<FileUploadRemoved, FileCallFailure>;

  /**
   * Removes the token's person's own uploads not sent that the
   * installation `installationId` started, in every workspace, except
   * the files of `keep` (at most `maxKeptUploads`), at
   * `POST /api/me/unsent-uploads/remove`; answers how many it removed and
   * how many remain (call again while some do).
   */
  removeUnsentUploads(
    token: string,
    installationId: string,
    keep: ReadonlyArray<string>,
  ): Effect.Effect<UnsentUploadsRemoved, AccountSettingsCallFailure>;

  /**
   * Starts reading a file of a message, at `GET …/files/<fileId>`, or its
   * preview with `part: "preview"` (`GET …/files/<fileId>/preview`): the
   * answer's headers, with the body still to read (see {@link FileBody}).
   * Only the headers are bound by the request's timeout; the reader
   * decides how long the body may take.
   */
  readFile(
    token: string,
    workspaceId: string,
    channelId: string,
    fileId: string,
    part: "file" | "preview",
    /**
     * A single range of the file's bytes, as a `range` header's value
     * (`bytes=<start>-` or `bytes=<start>-<end>`, read strictly first by
     * the caller): the answer is a 206 of those bytes, or a 200 of the
     * whole file when the server serves no range.
     */
    range?: string,
  ): Effect.Effect<FileBody, FileReadFailure>;
}

export const makeFilesApi = ({
  sendReadingRefusals,
  openFileBody,
  sendAccountRequest,
}: ServerApiTransport): FilesApi => ({
  startFileUpload: (token, workspaceId, channelId, installationId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeStartFileUpload({ ...request, installationId }));
      return yield* sendReadingRefusals(
        channelFilesPath(workspaceId, channelId),
        jsonRequest("POST", body, bearer(token)),
        fileRefusals,
        decodeFileUploadStarted,
      );
    }),

  putFilePiece: (token, workspaceId, channelId, fileId, piece, bytes) =>
    sendReadingRefusals(
      filePiecePath(workspaceId, channelId, fileId, piece),
      bytesRequest(bytes, bearer(token), pieceTimeout),
      fileRefusals,
      decodeFilePieceStored,
    ),

  putFilePreview: (token, workspaceId, channelId, fileId, bytes) =>
    sendReadingRefusals(
      filePreviewPath(workspaceId, channelId, fileId),
      bytesRequest(bytes, bearer(token), fileStepTimeout),
      fileRefusals,
      decodeFilePreviewStored,
    ),

  completeFileUpload: (token, workspaceId, channelId, fileId) =>
    sendReadingRefusals(
      fileCompletePath(workspaceId, channelId, fileId),
      { ...bodylessJsonRequest("POST", bearer(token)), timeout: fileStepTimeout },
      fileRefusals,
      decodeFileUploadCompleted,
    ),

  removeFileUpload: (token, workspaceId, channelId, fileId) =>
    sendReadingRefusals(
      channelFilePath(workspaceId, channelId, fileId),
      bodylessJsonRequest("DELETE", bearer(token)),
      fileRefusals,
      decodeFileUploadRemoved,
    ),

  removeUnsentUploads: (token, installationId, keep) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeRemoveUnsentUploads({ installationId, keep }));
      return yield* sendAccountRequest(
        unsentUploadsRemovePath,
        jsonRequest("POST", body, bearer(token)),
        decodeUnsentUploadsRemoved,
      );
    }),

  readFile: (token, workspaceId, channelId, fileId, part, range) =>
    openFileBody(
      part === "file"
        ? // This app knows the media kinds: their own types, not a download's.
          `${channelFilePath(workspaceId, channelId, fileId)}?${fileMediaQuery}`
        : filePreviewPath(workspaceId, channelId, fileId),
      token,
      [...notAllowedOrInvalid, noSuchWorkspace, noSuchChannel, noSuchFile],
      undefined,
      undefined,
      range,
    ),
});
