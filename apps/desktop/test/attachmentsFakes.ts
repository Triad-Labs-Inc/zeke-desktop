import {
  canPostInChannel,
  canReadChannel,
  detectFileKind,
  detectMediaKind,
  fileContentTypes,
  fileMediaQuery,
  filePieceSize,
  filePreviewMaxSize,
  isPreviewKind,
  maxOpenUploads,
  pieceLengthOf,
  piecesOf,
  RemoveUnsentUploadsRequest,
  StartFileUploadRequest,
  unsentUploadsRemovePath,
} from "@zeke/shared";
import {
  type FileKind,
  type MediaKind,
  mediaContentTypes,
  mediaFamilyOf,
} from "@zeke/shared/messageFileRules";
import { Effect, Layer, Option, Schema } from "effect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  Attachments,
  AttachmentsListener,
  FileChooser,
} from "../src/main/attachments/Attachments.ts";
import { Installation } from "../src/main/attachments/installation.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import type { AttachmentsView } from "@zeke/shared";
import {
  type FakeServer,
  isActiveMember,
  json,
  notFound,
  requestUrl,
  scheme,
  settle,
  type TestWorld,
} from "./accountsFakes.ts";
import { type ChannelsWorld, type installChannelRoutes, isArchivedFake } from "./channelsFakes.ts";
import type { MembersWorld } from "./membersFakes.ts";
import {
  type FakeMessage,
  type FakeMessageFile,
  type installMessageRoutes,
  messagesLayer,
  type MessagesWorld,
} from "./messagesFakes.ts";
import { type AccountsOptions, serverAddressOf, type WorkspacesWorld } from "./workspacesFakes.ts";

/**
 * The file routes on the fake server (`accountsFakes.ts`), with the real
 * server's rules and order (`apps/server/src/fileRoutes.ts`,
 * `packages/db/src/messageFiles.ts`): sign-in, membership, the channel
 * check (`canReadChannel`, a 404 `ChannelNotFound`), the content type
 * (JSON for the start, the completion and `DELETE`; raw bytes,
 * `application/octet-stream`, for a piece and a preview), then the
 * uploader's own upload (one 404 `FileNotFound` for anything else), and
 * the right to post (`canPostInChannel`, a 403). A piece must be exactly
 * its length and replaces one sent before; piece 1 decides the kind from
 * its bytes; a preview is taken only for an image, after piece 1 and
 * before the completion (409 `FileNotReady` otherwise); the completion
 * needs every piece, and answers the file again for one completed and not
 * yet sent (a retry after a lost answer). A send naming files attaches
 * the person's own `ready` uploads of the channel, in order, or refuses (`FileNotReady` for one
 * still uploading, `FileNotFound` for any other), through
 * `installMessageRoutes`' hook. `POST /api/me/unsent-uploads/remove`
 * removes the person's uploads not sent that the calling installation
 * started, in every workspace, but those it is told to keep, at most
 * `settings.unsentRemovalsPerCall` a call.
 *
 * Reading (`GET files/<id>` and `GET files/<id>/preview`) answers the
 * bytes to whoever can read the channel, for a file of a message of the
 * channel not deleted, or the uploader's own upload not sent, with the
 * real server's headers (`content-type` from the detected kind, else
 * `application/octet-stream`; `content-length`; `nosniff`), and one 404
 * `FileNotFound` for anything else. `sendFile` puts a file on a message
 * as if it had been uploaded and sent with it.
 */

/** An upload on the fake server. */
export interface FakeUpload {
  readonly id: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly uploaderId: string;
  readonly name: string;
  readonly size: number;
  readonly width: number | null;
  readonly height: number | null;
  /** The size of its pieces, as the start answered. */
  readonly pieceSize: number;
  status: "uploading" | "ready" | "removing";
  /** Each piece's bytes, by its number from 1. */
  readonly pieces: Map<number, Uint8Array>;
  kind: FileKind | null;
  /** A video, a sound or a PDF, from its first bytes, when `kind` is none. */
  media: MediaKind | null;
  /** The uploader's claims of a video's or a sound's length and a PDF's pages. */
  readonly durationMillis: number | null;
  readonly pages: number | null;
  preview: Uint8Array | null;
  /** The message it was sent with, once sent. */
  messageId: string | null;
  /** The installation that started it, as its start named it; missing for none. */
  readonly installationId?: string;
}

/** The installation id of the app in the tests (`Installation`). */
export const testInstallationId = "7e57a11a-0000-4000-8000-000000000001";

const decodeStart = Schema.decodeUnknownOption(Schema.fromJsonString(StartFileUploadRequest));
const decodeRemoveUnsent = Schema.decodeUnknownOption(
  Schema.fromJsonString(RemoveUnsentUploadsRequest),
);

const fileNotFound = () => json(404, { _tag: "FileNotFound", message: "No such file." });
const fileNotReady = () => json(409, { _tag: "FileNotReady", message: "Not at this step." });
const invalid = () => json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });

const bodyBytes = (init: RequestInit | undefined) =>
  init?.body instanceof Uint8Array ? init.body : undefined;

/** One answer a test makes the next matching file request get instead of the server's. */
export interface FileRouteFault {
  readonly method: string;
  /** Matches the end of the request's path, such as `/pieces/2` or `/files`. */
  readonly pathEnd: string;
  /**
   * `network`: the request fails as with no connection; `cut`: the answer
   * starts as the server's would, and its body breaks after half its bytes.
   * The `no-length` answers come as through a proxy that drops the
   * `content-length`: the whole body, half of it ending cleanly (`-short`),
   * or the body with 300 KiB more after it (`-long`). `held`: the answer
   * starts with its first 64 KiB, then holds the rest until the request is
   * aborted or its body cancelled (each such answer is in `held`).
   */
  readonly answer:
    | "network"
    | "cut"
    | "no-length"
    | "no-length-short"
    | "no-length-long"
    | "held"
    | { readonly status: number; readonly body: unknown };
}

/** Adds the file routes to `server`, for the channels of `routes`. Call it after `installMessageRoutes`. */
export const installFileRoutes = (
  server: FakeServer,
  routes: ReturnType<typeof installChannelRoutes>,
  messageRoutes: ReturnType<typeof installMessageRoutes>,
) => {
  const uploads: Array<FakeUpload> = [];
  const faults: Array<FileRouteFault> = [];
  /** Called before each file request is answered, with its method and path. */
  const watchers: Array<(method: string, path: string) => void | Promise<void>> = [];
  /** The `held` answers given, each saying whether its read was stopped. */
  const held: Array<{ readonly stopped: () => boolean }> = [];

  const fileOf = (upload: FakeUpload): FakeMessageFile => ({
    id: upload.id,
    name: upload.name,
    size: upload.size,
    kind: upload.kind,
    width: upload.kind === null ? null : upload.width,
    height: upload.kind === null ? null : upload.height,
    hasPreview: upload.preview !== null,
    ...(upload.media === null
      ? {}
      : {
          media: {
            kind: upload.media,
            ...(upload.durationMillis === null ? {} : { durationMillis: upload.durationMillis }),
            ...(upload.pages === null ? {} : { pages: upload.pages }),
          },
        }),
  });

  messageRoutes.fileHooks.attach = (channelId, userId, fileIds) => {
    const found = fileIds.map((fileId) =>
      uploads.find(
        (upload) =>
          upload.id === fileId &&
          upload.channelId === channelId &&
          upload.uploaderId === userId &&
          upload.messageId === null,
      ),
    );
    if (found.every((upload) => upload?.status === "ready")) {
      const messageId = crypto.randomUUID();
      for (const upload of found) {
        if (upload !== undefined) upload.messageId = messageId;
      }
      return { files: found.flatMap((upload) => (upload === undefined ? [] : [fileOf(upload)])) };
    }
    return found.some((upload) => upload?.status === "uploading")
      ? { status: 409, tag: "FileNotReady" }
      : { status: 404, tag: "FileNotFound" };
  };

  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const match =
      /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)\/files(?:\/([^/]+)(?:\/(pieces|complete|preview)(?:\/([^/]+))?)?)?$/.exec(
        url.pathname,
      );
    if (match === null) {
      return answering(input, init);
    }
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const bytes = bodyBytes(init);
    // The bytes are kept out of the record; their length is enough.
    server.requests.push({
      method,
      path: url.pathname,
      headers,
      body:
        bytes === undefined
          ? typeof init?.body === "string"
            ? init.body
            : undefined
          : `${bytes.length} bytes`,
    });
    for (const watch of watchers) {
      await watch(method, url.pathname);
    }
    const faultAt = faults.findIndex(
      (fault) => fault.method === method && url.pathname.endsWith(fault.pathEnd),
    );
    let cut = false;
    let holds = false;
    let noLength: "whole" | "short" | "long" | undefined;
    if (faultAt !== -1) {
      const [fault] = faults.splice(faultAt, 1);
      if (fault?.answer === "network") {
        throw new TypeError("fetch failed");
      }
      if (fault?.answer === "cut") {
        cut = true;
      } else if (fault?.answer === "held") {
        holds = true;
      } else if (fault?.answer === "no-length") {
        noLength = "whole";
      } else if (fault?.answer === "no-length-short") {
        noLength = "short";
      } else if (fault?.answer === "no-length-long") {
        noLength = "long";
      } else if (fault !== undefined) {
        return json(fault.answer.status, fault.answer.body);
      }
    }
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === match[1] && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    const role = workspace.roles.get(user.id) ?? "guest";
    const channel = routes.channels.find(
      (candidate) =>
        candidate.id === decodeURIComponent(match[2] ?? "") &&
        candidate.workspaceId === workspace.id,
    );
    const isInChannel = channel?.members.has(user.id) ?? false;
    if (
      channel === undefined ||
      !canReadChannel({ role, visibility: channel.visibility, isInChannel })
    ) {
      return notFound("ChannelNotFound");
    }
    const fileId = match[3] === undefined ? undefined : decodeURIComponent(match[3]);
    const item = match[4];
    const contentType = (headers["content-type"] ?? "").split(";")[0]?.trim();
    const own = () =>
      uploads.find(
        (upload) =>
          upload.id === fileId &&
          upload.channelId === channel.id &&
          upload.uploaderId === user.id &&
          upload.messageId === null &&
          upload.status !== "removing",
      );

    if (fileId === undefined && method === "POST") {
      if (contentType !== "application/json") return invalid();
      const request = decodeStart(typeof init?.body === "string" ? init.body : undefined);
      if (Option.isNone(request)) return invalid();
      if (!canPostInChannel({ isInChannel, isArchived: isArchivedFake(channel) })) {
        return json(403, { _tag: "WorkspaceActionNotAllowed", message: "Join first." });
      }
      if (settings.tooManyNext > 0) {
        settings.tooManyNext -= 1;
        return json(429, { _tag: "TooManyUploads", message: "Wait." });
      }
      if (settings.storageFull) {
        return json(409, { _tag: "StoragePoolFull", message: "Engine has used its file storage." });
      }
      const open = uploads.filter(
        (upload) =>
          upload.uploaderId === user.id &&
          upload.messageId === null &&
          upload.status !== "removing",
      );
      if (open.length >= maxOpenUploads) {
        return json(409, { _tag: "TooManyOpenUploads", message: "Send or remove some first." });
      }
      const upload: FakeUpload = {
        id: crypto.randomUUID(),
        workspaceId: workspace.id,
        channelId: channel.id,
        uploaderId: user.id,
        name: request.value.name,
        size: request.value.size,
        width: request.value.width ?? null,
        height: request.value.height ?? null,
        pieceSize: settings.pieceSize,
        status: "uploading",
        pieces: new Map(),
        kind: null,
        media: null,
        durationMillis: request.value.durationMillis ?? null,
        pages: request.value.pages ?? null,
        preview: null,
        messageId: null,
        ...(request.value.installationId === undefined
          ? {}
          : { installationId: request.value.installationId }),
      };
      uploads.push(upload);
      return json(200, {
        _tag: "FileUploadStarted",
        fileId: upload.id,
        pieceSize: upload.pieceSize,
        pieces: piecesOf(upload.size, upload.pieceSize),
      });
    }
    if (fileId === undefined) return new Response("Not found", { status: 404 });

    if (item === "pieces" && method === "PUT") {
      if (contentType !== "application/octet-stream") return invalid();
      const upload = own();
      if (upload === undefined) return fileNotFound();
      if (!canPostInChannel({ isInChannel, isArchived: isArchivedFake(channel) })) {
        return json(403, { _tag: "WorkspaceActionNotAllowed", message: "Join first." });
      }
      if (upload.status !== "uploading") return fileNotReady();
      const piece = /^[1-9][0-9]{0,4}$/.test(match[5] ?? "") ? Number(match[5]) : undefined;
      if (
        piece === undefined ||
        piece > piecesOf(upload.size, upload.pieceSize) ||
        bytes === undefined
      ) {
        return invalid();
      }
      if (bytes.length !== pieceLengthOf(upload.size, piece, upload.pieceSize)) return invalid();
      upload.pieces.set(piece, bytes.slice());
      if (piece === 1) {
        upload.kind = detectFileKind(bytes);
        upload.media = upload.kind === null ? detectMediaKind(bytes) : null;
      }
      return json(200, {
        _tag: "FilePieceStored",
        piece,
        kind: upload.kind,
        media: upload.media,
      });
    }
    if (item === "preview" && method === "PUT") {
      if (contentType !== "application/octet-stream") return invalid();
      const upload = own();
      if (upload === undefined) return fileNotFound();
      const takesPreview =
        upload.kind !== null || (upload.media !== null && mediaFamilyOf(upload.media) !== "audio");
      if (upload.status !== "uploading" || !takesPreview) return fileNotReady();
      if (
        bytes === undefined ||
        bytes.length === 0 ||
        bytes.length > filePreviewMaxSize ||
        !isPreviewKind(detectFileKind(bytes))
      ) {
        return invalid();
      }
      upload.preview = bytes.slice();
      return json(200, { _tag: "FilePreviewStored", fileId: upload.id });
    }
    if (item === "complete" && method === "POST") {
      if (contentType !== "application/json") return invalid();
      const upload = own();
      if (upload === undefined) return fileNotFound();
      // Completing is idempotent while the upload is not sent.
      if (upload.status === "ready") {
        return json(200, { _tag: "FileUploadCompleted", file: fileOf(upload) });
      }
      if (upload.pieces.size !== piecesOf(upload.size, upload.pieceSize)) return fileNotReady();
      upload.status = "ready";
      return json(200, { _tag: "FileUploadCompleted", file: fileOf(upload) });
    }
    if ((item === undefined || item === "preview") && method === "GET") {
      const upload = uploads.find(
        (candidate) =>
          candidate.id === fileId &&
          candidate.channelId === channel.id &&
          candidate.status === "ready" &&
          (candidate.messageId === null
            ? candidate.uploaderId === user.id
            : messageRoutes.messages.some(
                (message) => message.id === candidate.messageId && message.deletedAt === null,
              )),
      );
      const served =
        upload === undefined
          ? undefined
          : item === "preview"
            ? upload.preview
            : joinedBytes(upload);
      if (upload === undefined || served === null || served === undefined) return fileNotFound();
      const kind = item === "preview" ? detectFileKind(served) : upload.kind;
      // A media kind's own type only to an app that asks, as the real server.
      const media =
        item === undefined && url.searchParams.get("media") === fileMediaQuery.split("=")[1]
          ? upload.media
          : null;
      // One range of bytes, as the real server serves (`byteRanges.ts`).
      const range = /^bytes=([0-9]+)-([0-9]*)$/.exec(headers["range"] ?? "");
      const answerHeaders = {
        "content-type":
          kind !== null
            ? fileContentTypes[kind]
            : media !== null
              ? mediaContentTypes[media]
              : "application/octet-stream",
        "content-length": String(served.length),
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
        ...(item === undefined ? { "accept-ranges": "bytes" } : {}),
      };
      if (item === undefined && range !== null && noLength === undefined && !cut && !holds) {
        const start = Number(range[1]);
        const end =
          range[2] === "" ? served.length - 1 : Math.min(Number(range[2]), served.length - 1);
        if (start >= served.length || end < start) {
          return new Response(null, {
            status: 416,
            headers: { "content-range": `bytes */${served.length}` },
          });
        }
        return new Response(served.slice(start, end + 1), {
          status: 206,
          headers: {
            ...answerHeaders,
            "content-length": String(end - start + 1),
            "content-range": `bytes ${start}-${end}/${served.length}`,
          },
        });
      }
      if (noLength !== undefined) {
        const { "content-length": _, ...withoutLength } = answerHeaders;
        const body =
          noLength === "whole"
            ? served.slice()
            : noLength === "short"
              ? served.slice(0, Math.floor(served.length / 2))
              : new Uint8Array([...served, ...new Uint8Array(300 * 1024)]);
        return new Response(body, { status: 200, headers: withoutLength });
      }
      if (holds) {
        let stopped = false;
        const stop = Promise.withResolvers<void>();
        const end = () => {
          stopped = true;
          stop.resolve();
        };
        init?.signal?.addEventListener("abort", end);
        held.push({ stopped: () => stopped });
        const first = served.slice(0, 64 * 1024);
        const holding = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(first);
          },
          // Nothing more comes until the read is stopped.
          async pull(controller) {
            await stop.promise;
            controller.error(new TypeError("aborted"));
          },
          cancel: end,
        });
        return new Response(holding, { status: 200, headers: answerHeaders });
      }
      if (!cut) {
        return new Response(served.slice(), { status: 200, headers: answerHeaders });
      }
      const half = served.slice(0, Math.floor(served.length / 2));
      const broken = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(half);
        },
        pull(controller) {
          controller.error(new TypeError("terminated"));
        },
      });
      return new Response(broken, { status: 200, headers: answerHeaders });
    }
    if (item === undefined && method === "DELETE") {
      if (contentType !== "application/json") return invalid();
      const upload = own();
      if (upload === undefined) return fileNotFound();
      upload.status = "removing";
      return json(200, { _tag: "FileUploadRemoved", fileId: upload.id });
    }
    return new Response("Not found", { status: 404 });
  };

  /**
   * Requests the server answers but whose answer never reaches the app, as
   * a connection lost on the way back: the next matching request is done,
   * then fails as with no connection.
   */
  const lostAnswers: Array<Omit<FileRouteFault, "answer">> = [];
  const answeringFiles = server.answer;
  server.answer = async (input, init) => {
    const response = await answeringFiles(input, init);
    const method = init?.method ?? "GET";
    const pathname = requestUrl(input).pathname;
    const lostAt = lostAnswers.findIndex(
      (lost) =>
        lost.method === method && pathname.includes("/files") && pathname.endsWith(lost.pathEnd),
    );
    if (lostAt !== -1) {
      lostAnswers.splice(lostAt, 1);
      throw new TypeError("fetch failed");
    }
    return response;
  };

  const answeringOthers = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    if (url.pathname !== unsentUploadsRemovePath || settings.unsentRemoval === "missing") {
      return answeringOthers(input, init);
    }
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    if (server.mode === "down" || settings.unsentRemovalDownNext > 0) {
      settings.unsentRemovalDownNext = Math.max(0, settings.unsentRemovalDownNext - 1);
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    if (method !== "POST") return new Response("Not found", { status: 404 });
    if ((headers["content-type"] ?? "").split(";")[0]?.trim() !== "application/json") {
      return invalid();
    }
    const request = decodeRemoveUnsent(body);
    if (Option.isNone(request)) return invalid();
    const keep = new Set(request.value.keep);
    const unsent = uploads.filter(
      (upload) =>
        upload.uploaderId === user.id &&
        upload.installationId === request.value.installationId &&
        upload.messageId === null &&
        upload.status !== "removing" &&
        !keep.has(upload.id),
    );
    const removed = unsent.slice(0, settings.unsentRemovalsPerCall);
    for (const upload of removed) {
      upload.status = "removing";
    }
    return json(200, {
      _tag: "UnsentUploadsRemoved",
      removed: removed.length,
      remaining: unsent.length - removed.length,
    });
  };

  /**
   * `tooManyNext`: how many starts answer `TooManyUploads`; `storageFull`:
   * every start answers `StoragePoolFull` while it is set; `pieceSize`:
   * what each start answers; `unsentRemoval`: `missing` answers the route
   * of removing unsent uploads as a server without it would (a plain 404);
   * `unsentRemovalsPerCall`: how many uploads one such call removes;
   * `unsentRemovalDownNext`: how many such calls fail as with no connection.
   */
  const settings: {
    tooManyNext: number;
    storageFull: boolean;
    pieceSize: number;
    unsentRemoval: "served" | "missing";
    unsentRemovalsPerCall: number;
    unsentRemovalDownNext: number;
  } = {
    tooManyNext: 0,
    storageFull: false,
    pieceSize: filePieceSize,
    unsentRemoval: "served",
    unsentRemovalsPerCall: 100,
    unsentRemovalDownNext: 0,
  };

  /** The bytes the server holds for `upload`, its pieces joined in order. */
  const joinedBytes = (upload: FakeUpload) => {
    const joined = new Uint8Array(upload.size);
    for (const [piece, pieceBytes] of upload.pieces) {
      joined.set(pieceBytes, (piece - 1) * upload.pieceSize);
    }
    return joined;
  };

  /**
   * Puts a file on `message`, as if `message`'s author had uploaded it
   * (with `preview`, for an image) and sent it with the message: its kind
   * from its bytes, as the server decides it. Returns the file as reads
   * answer it.
   */
  const sendFile = (
    message: FakeMessage,
    options: {
      readonly name: string;
      readonly bytes: Uint8Array;
      readonly preview?: Uint8Array;
      readonly width?: number;
      readonly height?: number;
      readonly durationMillis?: number;
      readonly pages?: number;
    },
  ): FakeMessageFile => {
    const channel = routes.channels.find((candidate) => candidate.id === message.channelId);
    if (channel === undefined) throw new Error("No such channel");
    const kind = detectFileKind(options.bytes);
    const media = kind === null ? detectMediaKind(options.bytes) : null;
    const upload: FakeUpload = {
      id: crypto.randomUUID(),
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      uploaderId: message.author?.id ?? "",
      name: options.name,
      size: options.bytes.length,
      width: options.width ?? null,
      height: options.height ?? null,
      pieceSize: Math.max(options.bytes.length, 1),
      status: "ready",
      pieces: new Map([[1, options.bytes.slice()]]),
      kind,
      media,
      durationMillis: options.durationMillis ?? null,
      pages: options.pages ?? null,
      preview:
        kind !== null || (media !== null && mediaFamilyOf(media) !== "audio")
          ? (options.preview?.slice() ?? null)
          : null,
      messageId: message.id,
    };
    uploads.push(upload);
    const file = fileOf(upload);
    message.files = [...(message.files ?? []), file];
    return file;
  };

  return {
    uploads,
    faults,
    held,
    lostAnswers,
    watchers,
    settings,
    sendFile,
    /** The bytes the server holds for `upload`, its pieces joined in order. */
    bytesOf: joinedBytes,
    /** The server's sweep: every upload never sent is removed. */
    sweep: () => {
      for (const upload of uploads) {
        if (upload.messageId === null) upload.status = "removing";
      }
    },
  };
};

/** Collects every attachments view the window would have been sent. */
export const makeAttachmentsListener = () => {
  const views: Array<AttachmentsView> = [];
  const layer = Layer.succeed(
    AttachmentsListener,
    AttachmentsListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

/** A file chooser that answers with what the test sets in `next`, then nothing. */
export const makeFakeChooser = () => {
  const chooser = { next: [] as ReadonlyArray<string>, opened: 0 };
  const layer = Layer.succeed(
    FileChooser,
    FileChooser.of({
      choose: Effect.sync(() => {
        chooser.opened += 1;
        const chosen = chooser.next;
        chooser.next = [];
        return chosen;
      }),
    }),
  );
  return Object.assign(chooser, { layer });
};

/** `Attachments` on top of `messagesLayer`, as the app builds them. */
export const attachmentsLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  membersWorld: MembersWorld,
  channelsWorld: ChannelsWorld,
  messagesWorld: MessagesWorld,
  attachmentsViews: ReturnType<typeof makeAttachmentsListener>,
  chooser: ReturnType<typeof makeFakeChooser>,
  options: { accounts?: AccountsOptions } = {},
) => {
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(options.accounts),
    scheme,
    fetch: world.server.fetch,
  });
  return Attachments.layer.pipe(
    Layer.provide([
      server,
      attachmentsViews.layer,
      chooser.layer,
      Layer.succeed(Installation, Installation.of({ id: testInstallationId })),
    ]),
    Layer.provideMerge(
      messagesLayer(world, workspacesWorld, membersWorld, channelsWorld, messagesWorld, options),
    ),
  );
};

/** Waits until the attachments view satisfies `done`, letting background work run. */
export const waitForAttachments = (done: (view: AttachmentsView) => boolean) =>
  Effect.gen(function* () {
    const attachments = yield* Attachments;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const view = yield* attachments.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(
      new Error(
        `The attachments view never reached the expected state: ${JSON.stringify(yield* attachments.view)}`,
      ),
    );
  });

const folders: Array<string> = [];

/** A new folder for test files; `removeFileFolders` deletes it. */
export const makeFileFolder = () => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-attachments-"));
  folders.push(folder);
  return folder;
};

export const removeFileFolders = () => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
};

/**
 * The first bytes of a PNG and, from 24 bytes, its header naming a size
 * of `width` by `height` (64 by 48 unless said), then a pattern.
 */
export const pngBytes = (size: number, width = 64, height = 48) => {
  const bytes = patternBytes(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  if (size >= 24) {
    bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
    const view = new DataView(bytes.buffer);
    view.setUint32(16, width);
    view.setUint32(20, height);
  }
  return bytes;
};

/** `size` bytes of a pattern that differs from piece to piece. */
export const patternBytes = (size: number, seed = 7) => {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) {
    bytes[index] = (index * 31 + seed + Math.floor(index / filePieceSize)) % 251;
  }
  return bytes;
};

/** Writes `bytes` to a file `name` in `folder`; returns its path. */
export const writeTestFile = (folder: string, name: string, bytes: Uint8Array) => {
  mkdirSync(folder, { recursive: true });
  const filePath = path.join(folder, name);
  writeFileSync(filePath, bytes);
  return filePath;
};
