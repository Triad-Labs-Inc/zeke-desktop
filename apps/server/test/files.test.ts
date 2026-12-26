import { assert, describe, it } from "@effect/vitest";
import {
  ageMessageFilesForTests,
  deleteMessageAsBeforeFilesForTests,
  insertRemovingFilesForTests,
  messageFileStatusesForTests,
  setWorkspaceStorageForTests,
} from "@zeke/db/testing";
import {
  Channel,
  ChannelList,
  ChannelNotFound,
  channelFilePath,
  channelFilesPath,
  channelMessagesPath,
  conversationPeoplePath,
  conversationsPath,
  fileCompletePath,
  FileNotFound,
  FileNotReady,
  FilePieceStored,
  FileTypeBlocked,
  filePiecePath,
  filePieceSize,
  FilePreviewStored,
  filePreviewPath,
  FileUploadCompleted,
  FileUploadRemoved,
  FileUploadStarted,
  InvalidWorkspaceRequest,
  MessagePage,
  messagePath,
  messagesBeforePath,
  messagesByPositionPath,
  MessageSent,
  OpenedConversation,
  StoragePoolFull,
  WorkspaceStorage,
  workspaceStoragePath,
  fileUploadsPerMinute,
  fileWritesPerPiece,
  maxFileSize,
  maxOpenUploads,
  maxPreviewWrites,
  TooManyFileWrites,
  TooManyOpenUploads,
  TooManyUploads,
  UnsentUploadsRemoved,
  unsentUploadsRemovePath,
  maxKeptUploads,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  workspaceMemberPath,
  WorkspaceNotFound,
  Workspace,
  workspacesPath,
  type MessageFile,
} from "@zeke/shared";
import { storagePoolBytesPerMember } from "@zeke/shared/storagePool";
import { Context, Deferred, Effect, Logger, Schema } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import { AndroidAssetLinks } from "../src/androidAssetLinks.ts";
import { AppleAppSiteAssociation } from "../src/appleAppSiteAssociation.ts";
import { Auth } from "../src/Auth.ts";
import { Channels } from "../src/Channels.ts";
import { Conversations } from "../src/Conversations.ts";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";
import { DocRooms } from "../src/DocRooms.ts";
import { DocMedia } from "../src/DocMedia.ts";
import { Docs } from "../src/Docs.ts";
import { Spaces } from "../src/Spaces.ts";
import { Downloads } from "../src/Downloads.ts";
import {
  deleteFileObjects,
  sweepBatchSize,
  sweepFiles,
  sweepStoreCalls,
} from "../src/files/fileRemoval.ts";
import { makeSweepBudget } from "../src/sweepBudget.ts";
import { CustomEmoji } from "../src/CustomEmoji.ts";
import { fileKeys, FileStore } from "../src/FileStore.ts";
import { handleRequest } from "../src/handleRequest.ts";
import { Invites } from "../src/Invites.ts";
import { Members } from "../src/Members.ts";
import { MessageFiles, uploadNotOpen } from "../src/MessageFiles.ts";
import { Messages } from "../src/Messages.ts";
import { Inbox } from "../src/Inbox.ts";
import { Search } from "../src/Search.ts";
import { NotificationSettings } from "../src/NotificationSettings.ts";
import { Push } from "../src/Push.ts";
import { Pins } from "../src/Pins.ts";
import { MessageDrafts } from "../src/MessageDrafts.ts";
import { SavedItems } from "../src/SavedItems.ts";
import { PushDevices } from "../src/PushDevices.ts";
import { Rooms } from "../src/Rooms.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { Slack } from "../src/Slack.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { Workspaces, workspacesUnavailable } from "../src/Workspaces.ts";
import { makeMemoryFileStore } from "./memoryFileStore.ts";
import { makeTestFetch, type TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * Message files through the routes, against the real local Postgres with
 * real Better Auth sessions (see `testRoutes.ts`) and an in-memory store
 * (`memoryFileStore.ts`) in place of R2. The team: Ada owns it, Grace is
 * an admin, Linus a member (the three of them in general), Mary a guest
 * in no channel, and Eve is outside it.
 */

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Bytes from numbers and ASCII text. */
const bytesOf = (...parts: Array<number | string>): Uint8Array<ArrayBuffer> =>
  new Uint8Array(
    parts.flatMap((part) =>
      typeof part === "number" ? [part] : Array.from(part, (c) => c.charCodeAt(0)),
    ),
  );

/**
 * The start of a Windows program: `MZ`, its `e_lfanew` at 0x3C naming
 * 0x80, and `PE\0\0` there, then `rest`.
 */
const windowsProgramBytes = (rest: string) => {
  const program = new Uint8Array(0x80 + 4 + rest.length);
  program.set(bytesOf("MZ", 0x90, 0));
  new DataView(program.buffer).setUint32(0x3c, 0x80, true);
  program.set(bytesOf("PE", 0, 0, rest), 0x80);
  return program;
};

const pngBytes = bytesOf(...pngSignature, "IHDR rest of a small png");
const webpBytes = bytesOf("RIFF", 4, 0, 0, 0, "WEBPVP8 tiny preview");

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    const list = yield* expectJson(response, 200, ChannelList);
    return list.channels[0]?.id ?? "";
  });

const createChannel = (
  team: Team,
  session: TestSession,
  name: string,
  visibility: "public" | "private",
) =>
  Effect.flatMap(
    team.fetch(
      workspaceChannelsPath(team.workspaceId),
      jsonRequest("POST", session.token, { name, visibility }),
    ),
    (response) => expectJson(response, 200, Channel),
  );

/** `POST …/files` as `session`: the raw response. */
const start = (team: Team, session: TestSession, channelId: string, body: unknown) =>
  team.fetch(
    channelFilesPath(team.workspaceId, channelId),
    jsonRequest("POST", session.token, body),
  );

const octetHeaders = (token: string) => ({
  ...bearer(token),
  "content-type": "application/octet-stream",
});

/** `PUT` a piece's bytes as `session`: the raw response. */
const putPiece = (
  team: Team,
  session: TestSession,
  channelId: string,
  fileId: string,
  piece: number,
  bytes: Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = octetHeaders(session.token),
) =>
  team.fetch(filePiecePath(team.workspaceId, channelId, fileId, piece), {
    method: "PUT",
    headers,
    body: bytes,
  });

const putPreview = (
  team: Team,
  session: TestSession,
  channelId: string,
  fileId: string,
  bytes: Uint8Array<ArrayBuffer>,
) =>
  team.fetch(filePreviewPath(team.workspaceId, channelId, fileId), {
    method: "PUT",
    headers: octetHeaders(session.token),
    body: bytes,
  });

const complete = (team: Team, session: TestSession, channelId: string, fileId: string) =>
  team.fetch(fileCompletePath(team.workspaceId, channelId, fileId), {
    method: "POST",
    headers: jsonHeaders(session.token),
  });

const download = (
  team: Team,
  session: TestSession,
  channelId: string,
  fileId: string,
  headers: Record<string, string> = {},
) =>
  team.fetch(channelFilePath(team.workspaceId, channelId, fileId), {
    headers: { ...bearer(session.token), ...headers },
  });

const bytesOfResponse = (response: Response) =>
  Effect.promise(async () => new Uint8Array(await response.arrayBuffer()));

/**
 * A one-piece file of `bytes` uploaded and completed by `session` (from
 * the app installation `installationId`, when given): its view as the
 * complete route answers it.
 */
const upload = (
  team: Team,
  session: TestSession,
  channelId: string,
  bytes: Uint8Array<ArrayBuffer>,
  name = "file.bin",
  installationId?: string,
) =>
  Effect.gen(function* () {
    const started = yield* expectJson(
      yield* start(team, session, channelId, { name, size: bytes.length, installationId }),
      200,
      FileUploadStarted,
    );
    yield* expectJson(
      yield* putPiece(team, session, channelId, started.fileId, 1, bytes),
      200,
      FilePieceStored,
    );
    const done = yield* expectJson(
      yield* complete(team, session, channelId, started.fileId),
      200,
      FileUploadCompleted,
    );
    return done.file;
  });

const send = (
  team: Team,
  session: TestSession,
  channelId: string,
  input: { readonly text?: string; readonly fileIds: ReadonlyArray<string> },
  clientMessageId: string = crypto.randomUUID(),
) =>
  team.fetch(
    channelMessagesPath(team.workspaceId, channelId),
    jsonRequest("POST", session.token, {
      clientMessageId,
      text: input.text ?? "",
      fileIds: input.fileIds,
    }),
  );

/** The answers every download carries, whatever the file. */
const assertDownloadHeaders = (response: Response) => {
  assert.strictEqual(response.headers.get("x-content-type-options"), "nosniff");
  assert.strictEqual(
    response.headers.get("content-security-policy"),
    "default-src 'none'; sandbox; frame-ancestors 'none'",
  );
  assert.strictEqual(response.headers.get("cache-control"), "private, no-store, no-transform");
  assert.strictEqual(response.headers.get("cross-origin-resource-policy"), "same-origin");
};

describe("uploading and sending a file", () => {
  it.live(
    "goes in pieces, takes a preview, sends with no text, and serves whoever can read",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const started = yield* expectJson(
            yield* start(team, team.linus, generalId, {
              name: "photo.png",
              size: pngBytes.length,
              width: 640,
              height: 480,
            }),
            200,
            FileUploadStarted,
          );
          assert.strictEqual(started.pieceSize, filePieceSize);
          assert.strictEqual(started.pieces, 1);
          // The row is written before anything is stored, and the store's
          // upload is open.
          assert.strictEqual(team.memoryFiles.uploads.size, 1);
          const piece = yield* expectJson(
            yield* putPiece(team, team.linus, generalId, started.fileId, 1, pngBytes),
            200,
            FilePieceStored,
          );
          assert.deepStrictEqual(piece, {
            _tag: "FilePieceStored",
            piece: 1,
            kind: "png",
            media: null,
          });
          yield* expectJson(
            yield* putPreview(team, team.linus, generalId, started.fileId, webpBytes),
            200,
            FilePreviewStored,
          );
          const completed = yield* expectJson(
            yield* complete(team, team.linus, generalId, started.fileId),
            200,
            FileUploadCompleted,
          );
          const expectedFile: MessageFile = {
            id: started.fileId,
            name: "photo.png",
            size: pngBytes.length,
            kind: "png",
            width: 640,
            height: 480,
            hasPreview: true,
          };
          assert.deepStrictEqual(completed.file, expectedFile);
          assert.strictEqual(team.memoryFiles.uploads.size, 0);

          // Before it is sent, only its uploader reads it.
          const own = yield* download(team, team.linus, generalId, started.fileId);
          assert.strictEqual(own.status, 200);
          const notYet = yield* download(team, team.grace, generalId, started.fileId);
          yield* expectJson(notYet, 404, FileNotFound);

          // A message of the file alone.
          const clientMessageId = crypto.randomUUID();
          const sent = yield* expectJson(
            yield* send(
              team,
              team.linus,
              generalId,
              { fileIds: [started.fileId] },
              clientMessageId,
            ),
            200,
            MessageSent,
          );
          assert.strictEqual(sent.message.text, "");
          assert.deepStrictEqual(sent.message.files, [expectedFile]);
          // A retry answers the same message with its files.
          const retried = yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [], text: "x" }, clientMessageId),
            200,
            MessageSent,
          );
          assert.strictEqual(retried.message.id, sent.message.id);
          assert.deepStrictEqual(retried.message.files, [expectedFile]);

          // Grace reads it now: an image inline, by its bytes.
          const served = yield* download(team, team.grace, generalId, started.fileId);
          assert.strictEqual(served.status, 200);
          assertDownloadHeaders(served);
          assert.strictEqual(served.headers.get("content-type"), "image/png");
          assert.strictEqual(
            served.headers.get("content-disposition"),
            `inline; filename="photo.png"; filename*=UTF-8''photo.png`,
          );
          assert.deepStrictEqual(yield* bytesOfResponse(served), pngBytes);
          // A range.
          const part = yield* download(team, team.grace, generalId, started.fileId, {
            range: "bytes=2-5",
          });
          assert.strictEqual(part.status, 206);
          assert.strictEqual(part.headers.get("content-range"), `bytes 2-5/${pngBytes.length}`);
          assert.deepStrictEqual(yield* bytesOfResponse(part), pngBytes.slice(2, 6));
          const beyond = yield* download(team, team.grace, generalId, started.fileId, {
            range: `bytes=${pngBytes.length}-`,
          });
          assert.strictEqual(beyond.status, 416);
          // The preview, by its own bytes.
          const preview = yield* team.fetch(
            filePreviewPath(team.workspaceId, generalId, started.fileId),
            { headers: bearer(team.grace.token) },
          );
          assert.strictEqual(preview.status, 200);
          assertDownloadHeaders(preview);
          assert.strictEqual(preview.headers.get("content-type"), "image/webp");
          // Under a neutral name, never the file's.
          assert.strictEqual(
            preview.headers.get("content-disposition"),
            `inline; filename="preview.webp"; filename*=UTF-8''preview.webp`,
          );
          assert.deepStrictEqual(yield* bytesOfResponse(preview), webpBytes);

          // The newest page carries it.
          const page = yield* expectJson(
            yield* team.fetch(messagesBeforePath(team.workspaceId, generalId), {
              headers: bearer(team.ada.token),
            }),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(page.messages.at(-1)?.files, [expectedFile]);
          // The room heard of the message, never of the file's name.
          assert.notInclude(JSON.stringify(team.recordedRooms.told), "photo.png");
        }),
      ),
    timeout,
  );

  it.live(
    "holds every piece to its length, in any order, and completes only with all of them",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const size = filePieceSize + 10;
          const started = yield* expectJson(
            yield* start(team, team.ada, generalId, { name: "big.bin", size }),
            200,
            FileUploadStarted,
          );
          assert.strictEqual(started.pieces, 2);
          const fileId = started.fileId;
          const piece = (number: number, bytes: Uint8Array<ArrayBuffer>) =>
            putPiece(team, team.ada, generalId, fileId, number, bytes);
          // The last piece first.
          yield* expectJson(yield* piece(2, new Uint8Array(10).fill(2)), 200, FilePieceStored);
          yield* expectJson(yield* complete(team, team.ada, generalId, fileId), 409, FileNotReady);
          // A piece longer or shorter than its length, or past the last.
          yield* expectJson(
            yield* piece(1, new Uint8Array(filePieceSize + 1)),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(yield* piece(2, new Uint8Array(11)), 400, InvalidWorkspaceRequest);
          yield* expectJson(yield* piece(2, new Uint8Array(9)), 400, InvalidWorkspaceRequest);
          yield* expectJson(yield* piece(3, new Uint8Array(1)), 400, InvalidWorkspaceRequest);
          const zeroPiece = yield* team.fetch(
            `${channelFilePath(team.workspaceId, generalId, fileId)}/pieces/0`,
            { method: "PUT", headers: octetHeaders(team.ada.token), body: new Uint8Array(1) },
          );
          yield* expectJson(zeroPiece, 400, InvalidWorkspaceRequest);
          // A body that says one length and holds another is refused too.
          const lying = yield* putPiece(team, team.ada, generalId, fileId, 2, new Uint8Array(10), {
            ...octetHeaders(team.ada.token),
            "content-length": "11",
          });
          assert.notStrictEqual(lying.status, 200);
          yield* expectJson(
            yield* piece(1, new Uint8Array(filePieceSize).fill(1)),
            200,
            FilePieceStored,
          );
          // A piece sent again replaces the one before.
          yield* expectJson(yield* piece(2, new Uint8Array(10).fill(3)), 200, FilePieceStored);
          // A store that fails completing is a 503; one that completed but
          // whose answer was lost is found complete, and the file is ready.
          team.memoryFiles.failNext("finishUpload");
          assert.strictEqual((yield* complete(team, team.ada, generalId, fileId)).status, 503);
          team.memoryFiles.failNext("finishUploadAnswer");
          const done = yield* expectJson(
            yield* complete(team, team.ada, generalId, fileId),
            200,
            FileUploadCompleted,
          );
          assert.strictEqual(done.file.kind, null);
          const stored = team.memoryFiles.objects.get(fileKeys(team.workspaceId, fileId).file);
          assert.strictEqual(stored?.length, size);
          assert.strictEqual(stored?.[size - 1], 3);
          // Nothing more once complete: a piece, a preview. Completing
          // again answers the file, as a retry after a lost answer needs.
          yield* expectJson(yield* piece(2, new Uint8Array(10)), 409, FileNotReady);
          yield* expectJson(
            yield* putPreview(team, team.ada, generalId, fileId, webpBytes),
            409,
            FileNotReady,
          );
          const again = yield* expectJson(
            yield* complete(team, team.ada, generalId, fileId),
            200,
            FileUploadCompleted,
          );
          assert.deepStrictEqual(again.file, done.file);
          // Not an image: a download, by its bytes.
          const served = yield* download(team, team.ada, generalId, fileId);
          assertDownloadHeaders(served);
          assert.strictEqual(served.headers.get("content-type"), "application/octet-stream");
          assert.match(served.headers.get("content-disposition") ?? "", /^attachment;/);
          assert.strictEqual(served.headers.get("content-length"), String(size));
          assert.strictEqual((yield* bytesOfResponse(served)).length, size);
        }),
      ),
    timeout,
  );

  it.live(
    "decides what a file is by its bytes, and writes any name safely",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const html = bytesOf("<!DOCTYPE html><script>alert(1)</script>");
          const svg = bytesOf('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>');
          const polyglot = bytesOf(...pngSignature, "<html><script>alert(1)</script>");
          const cases = [
            { bytes: html, name: "evil.png", type: "application/octet-stream", inline: false },
            { bytes: svg, name: "drawing.svg", type: "application/octet-stream", inline: false },
            { bytes: polyglot, name: "page.html", type: "image/png", inline: true },
          ];
          for (const item of cases) {
            const file = yield* upload(team, team.linus, generalId, item.bytes, item.name);
            const served = yield* download(team, team.linus, generalId, file.id);
            assertDownloadHeaders(served);
            assert.strictEqual(served.headers.get("content-type"), item.type, item.name);
            assert.strictEqual(
              (served.headers.get("content-disposition") ?? "").startsWith("inline"),
              item.inline,
            );
          }
          // An SVG or a file that is not an image takes no preview.
          const svgUpload = yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "a.svg", size: svg.length }),
            200,
            FileUploadStarted,
          );
          yield* putPiece(team, team.linus, generalId, svgUpload.fileId, 1, svg);
          yield* expectJson(
            yield* putPreview(team, team.linus, generalId, svgUpload.fileId, webpBytes),
            409,
            FileNotReady,
          );
          // A preview of an image must be an image itself, small.
          const image = yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "a.png", size: pngBytes.length }),
            200,
            FileUploadStarted,
          );
          yield* putPiece(team, team.linus, generalId, image.fileId, 1, pngBytes);
          yield* expectJson(
            yield* putPreview(team, team.linus, generalId, image.fileId, svg),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* putPreview(
              team,
              team.linus,
              generalId,
              image.fileId,
              new Uint8Array(256 * 1024 + 1).fill(0xff),
            ),
            400,
            InvalidWorkspaceRequest,
          );

          // The first piece sent again with bytes that are not an image,
          // after a preview: the preview goes, its bytes too.
          yield* expectJson(
            yield* putPreview(team, team.linus, generalId, image.fileId, webpBytes),
            200,
            FilePreviewStored,
          );
          const previewKey = fileKeys(team.workspaceId, image.fileId).preview(1);
          assert.isTrue(team.memoryFiles.objects.has(previewKey));
          const notImage = new Uint8Array(pngBytes.length).fill(0x41);
          const replaced = yield* expectJson(
            yield* putPiece(team, team.linus, generalId, image.fileId, 1, notImage),
            200,
            FilePieceStored,
          );
          assert.strictEqual(replaced.kind, null);
          assert.isFalse(team.memoryFiles.objects.has(previewKey));
          const completedPlain = yield* expectJson(
            yield* complete(team, team.linus, generalId, image.fileId),
            200,
            FileUploadCompleted,
          );
          assert.isFalse(completedPlain.file.hasPreview);

          // Names with quotes, unicode, and characters that need encoding.
          const name = `rapport "final" ${String.fromCharCode(0xe9)}t${String.fromCharCode(0xe9)} (1).txt`;
          const named = yield* upload(team, team.linus, generalId, bytesOf("hello"), name);
          assert.strictEqual(named.name, name);
          const disposition =
            (yield* download(team, team.linus, generalId, named.id)).headers.get(
              "content-disposition",
            ) ?? "";
          assert.isTrue(/^[\x20-\x7e]*$/.test(disposition));
          const encoded = /filename\*=UTF-8''(.*)$/.exec(disposition)?.[1] ?? "";
          assert.strictEqual(decodeURIComponent(encoded), name);
          assert.include(disposition, `filename="rapport _final_ _t_ (1).txt"`);

          // Refused at the start: control, direction and zero-width
          // characters, a path, spaces hiding an extension, a name of dots,
          // a long name, sizes.
          for (const body of [
            { name: String.fromCharCode(0x200b), size: 1 },
            { name: "../../x", size: 1 },
            { name: "a\\b", size: 1 },
            { name: `invoice.pdf${" ".repeat(200)}.exe`, size: 1 },
            { name: "..", size: 1 },
            { name: `a${String.fromCharCode(13, 10)}Set-Cookie: x`, size: 1 },
            { name: `a${String.fromCharCode(0x202e)}gnp.exe`, size: 1 },
            { name: "a".repeat(256), size: 1 },
            { name: "", size: 1 },
            { name: "a", size: 0 },
            { name: "a", size: maxFileSize + 1 },
          ]) {
            yield* expectJson(
              yield* start(team, team.linus, generalId, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "needs the bytes' own content type, so no page on another site can upload",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const started = yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "a", size: 5 }),
            200,
            FileUploadStarted,
          );
          for (const type of [
            "text/plain",
            "application/x-www-form-urlencoded",
            "multipart/form-data; boundary=x",
          ]) {
            yield* expectJson(
              yield* putPiece(team, team.linus, generalId, started.fileId, 1, bytesOf("hello"), {
                ...bearer(team.linus.token),
                "content-type": type,
              }),
              400,
              InvalidWorkspaceRequest,
            );
          }
          // The JSON routes keep their rule.
          const plainStart = yield* team.fetch(channelFilesPath(team.workspaceId, generalId), {
            method: "POST",
            headers: { ...bearer(team.linus.token), "content-type": "text/plain" },
            body: JSON.stringify({ name: "a", size: 5 }),
          });
          yield* expectJson(plainStart, 400, InvalidWorkspaceRequest);
          const plainComplete = yield* team.fetch(
            fileCompletePath(team.workspaceId, generalId, started.fileId),
            { method: "POST", headers: bearer(team.linus.token) },
          );
          yield* expectJson(plainComplete, 400, InvalidWorkspaceRequest);
          const plainDelete = yield* team.fetch(
            channelFilePath(team.workspaceId, generalId, started.fileId),
            { method: "DELETE", headers: bearer(team.linus.token) },
          );
          yield* expectJson(plainDelete, 400, InvalidWorkspaceRequest);
        }),
      ),
    timeout,
  );
});

/** The first bytes of a short MP4, as ffmpeg writes them: an `ftyp` box of the brand `isom`. */
const mp4Bytes = bytesOf(
  0,
  0,
  0,
  32,
  "ftyp",
  "isom",
  0,
  0,
  2,
  0,
  "isomiso2avc1mp41",
  0,
  0,
  0,
  8,
  "free",
);
const pdfBytes = bytesOf("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n");
const mp3Bytes = bytesOf("ID3", 4, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64, "frame data");

describe("videos, sounds and PDFs", () => {
  it.live(
    "keep their kind and claims, serve their own type, and stay plain files by sequence",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const started = yield* expectJson(
            yield* start(team, team.linus, generalId, {
              name: "clip.mp4",
              size: mp4Bytes.length,
              width: 1280,
              height: 720,
              durationMillis: 61_500,
            }),
            200,
            FileUploadStarted,
          );
          const piece = yield* expectJson(
            yield* putPiece(team, team.linus, generalId, started.fileId, 1, mp4Bytes),
            200,
            FilePieceStored,
          );
          assert.deepStrictEqual(piece, {
            _tag: "FilePieceStored",
            piece: 1,
            kind: null,
            media: "mp4",
          });
          // Its poster, as an image's preview.
          yield* expectJson(
            yield* putPreview(team, team.linus, generalId, started.fileId, webpBytes),
            200,
            FilePreviewStored,
          );
          const completed = yield* expectJson(
            yield* complete(team, team.linus, generalId, started.fileId),
            200,
            FileUploadCompleted,
          );
          const asMedia: MessageFile = {
            id: started.fileId,
            name: "clip.mp4",
            size: mp4Bytes.length,
            kind: null,
            width: 1280,
            height: 720,
            hasPreview: true,
            media: { kind: "mp4", durationMillis: 61_500 },
          };
          assert.deepStrictEqual(completed.file, asMedia);

          const pdf = yield* upload(team, team.linus, generalId, pdfBytes, "deck.pdf");
          const sound = yield* upload(team, team.linus, generalId, mp3Bytes, "song.mp3");
          // Named like a video, but its bytes are none.
          const fake = yield* upload(team, team.linus, generalId, pngBytes.slice(8), "fake.mp4");
          assert.deepStrictEqual(pdf.media, { kind: "pdf" });
          assert.deepStrictEqual(sound.media, { kind: "mp3" });
          assert.isUndefined(fake.media);
          // A sound takes no preview.
          const soundStart = yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "a.mp3", size: mp3Bytes.length }),
            200,
            FileUploadStarted,
          );
          yield* putPiece(team, team.linus, generalId, soundStart.fileId, 1, mp3Bytes);
          yield* expectJson(
            yield* putPreview(team, team.linus, generalId, soundStart.fileId, webpBytes),
            409,
            FileNotReady,
          );

          yield* expectJson(
            yield* send(team, team.linus, generalId, {
              fileIds: [started.fileId, pdf.id, sound.id, fake.id],
            }),
            200,
            MessageSent,
          );
          // By position, the media says so.
          const byPosition = yield* expectJson(
            yield* team.fetch(messagesByPositionPath(team.workspaceId, generalId), {
              headers: bearer(team.ada.token),
            }),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(byPosition.messages.at(-1)?.files?.[0], asMedia);
          // By sequence, which desktop 0.1.6 reads, exactly the file it was
          // before media: no media, no size, no preview.
          const bySequence = yield* team.fetch(messagesBeforePath(team.workspaceId, generalId), {
            headers: bearer(team.ada.token),
          });
          const raw = Schema.decodeUnknownSync(
            Schema.Struct({
              messages: Schema.Array(Schema.Struct({ files: Schema.Array(Schema.Unknown) })),
            }),
          )(yield* Effect.promise(() => bySequence.json()));
          assert.deepStrictEqual(raw.messages.at(-1)?.files[0], {
            id: started.fileId,
            name: "clip.mp4",
            size: mp4Bytes.length,
            kind: null,
            width: null,
            height: null,
            hasPreview: false,
          });

          // To an app from before media, which asks nothing, a download as ever.
          const asBefore = yield* download(team, team.grace, generalId, started.fileId);
          assert.strictEqual(asBefore.headers.get("content-type"), "application/octet-stream");
          assert.match(asBefore.headers.get("content-disposition") ?? "", /^attachment;/);
          const asMediaFor = (fileId: string, headers: Record<string, string> = {}) =>
            team.fetch(`${channelFilePath(team.workspaceId, generalId, fileId)}?media=1`, {
              headers: { ...bearer(team.grace.token), ...headers },
            });
          // A video plays inline, by its bytes, in ranges.
          const video = yield* asMediaFor(started.fileId, { range: "bytes=4-11" });
          assert.strictEqual(video.status, 206);
          assertDownloadHeaders(video);
          assert.strictEqual(video.headers.get("content-type"), "video/mp4");
          assert.strictEqual(video.headers.get("accept-ranges"), "bytes");
          assert.strictEqual(video.headers.get("content-range"), `bytes 4-11/${mp4Bytes.length}`);
          assert.match(video.headers.get("content-disposition") ?? "", /^inline;/);
          assert.deepStrictEqual(yield* bytesOfResponse(video), mp4Bytes.slice(4, 12));
          const audio = yield* asMediaFor(sound.id);
          assert.strictEqual(audio.headers.get("content-type"), "audio/mpeg");
          assert.match(audio.headers.get("content-disposition") ?? "", /^inline;/);
          // A PDF has its own type, but is never opened as a page.
          const read = yield* asMediaFor(pdf.id);
          assertDownloadHeaders(read);
          assert.strictEqual(read.headers.get("content-type"), "application/pdf");
          assert.match(read.headers.get("content-disposition") ?? "", /^attachment;/);
          // The renamed file is a download.
          const other = yield* asMediaFor(fake.id);
          assert.strictEqual(other.headers.get("content-type"), "application/octet-stream");
          assert.match(other.headers.get("content-disposition") ?? "", /^attachment;/);
        }),
      ),
    timeout,
  );
});

describe("who may", () => {
  it.live(
    "upload: someone who may post; read: whoever can read the channel, checked every time",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const file = yield* upload(team, team.linus, generalId, pngBytes, "p.png");
          yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [file.id] }),
            200,
            MessageSent,
          );
          // Eve is outside: the workspace's one 404, for every route.
          yield* expectJson(
            yield* download(team, team.eve, generalId, file.id),
            404,
            WorkspaceNotFound,
          );
          yield* expectJson(
            yield* start(team, team.eve, generalId, { name: "a", size: 1 }),
            404,
            WorkspaceNotFound,
          );
          // Mary, a guest in no channel: the channel's one 404.
          yield* expectJson(
            yield* download(team, team.mary, generalId, file.id),
            404,
            ChannelNotFound,
          );
          yield* expectJson(
            yield* start(team, team.mary, generalId, { name: "a", size: 1 }),
            404,
            ChannelNotFound,
          );
          yield* expectJson(
            yield* putPiece(team, team.mary, generalId, file.id, 1, bytesOf("a")),
            404,
            ChannelNotFound,
          );

          // A private channel Linus is not in: the channel's 404 first.
          const secret = yield* createChannel(team, team.ada, "secret", "private");
          const secretFile = yield* upload(team, team.ada, secret.id, pngBytes);
          yield* expectJson(
            yield* download(team, team.linus, secret.id, secretFile.id),
            404,
            ChannelNotFound,
          );
          // The same file asked for through a channel Linus reads: the one
          // file 404, byte for byte the answer for an id that never was.
          const elsewhere = yield* download(team, team.linus, generalId, secretFile.id);
          const unknown = yield* download(team, team.linus, generalId, crypto.randomUUID());
          const badId = yield* download(team, team.linus, generalId, "not-a-uuid");
          assert.strictEqual(elsewhere.status, 404);
          const unknownBody = yield* bodyText(unknown);
          assert.strictEqual(yield* bodyText(elsewhere), unknownBody);
          assert.strictEqual(yield* bodyText(badId), unknownBody);

          // A public channel Linus only sees: he reads, he may not upload.
          const open = yield* createChannel(team, team.ada, "open", "public");
          const openFile = yield* upload(team, team.ada, open.id, pngBytes);
          yield* expectJson(
            yield* send(team, team.ada, open.id, { fileIds: [openFile.id] }),
            200,
            MessageSent,
          );
          assert.strictEqual((yield* download(team, team.linus, open.id, openFile.id)).status, 200);
          yield* expectJson(
            yield* start(team, team.linus, open.id, { name: "a", size: 1 }),
            403,
            WorkspaceActionNotAllowed,
          );

          // Someone else's upload, before it is sent: the one 404 for its
          // pieces, its preview, completing, removing and reading it.
          const started = yield* expectJson(
            yield* start(team, team.grace, generalId, { name: "g", size: 5 }),
            200,
            FileUploadStarted,
          );
          for (const response of [
            yield* putPiece(team, team.linus, generalId, started.fileId, 1, bytesOf("hello")),
            yield* putPreview(team, team.linus, generalId, started.fileId, webpBytes),
            yield* complete(team, team.linus, generalId, started.fileId),
            yield* team.fetch(channelFilePath(team.workspaceId, generalId, started.fileId), {
              method: "DELETE",
              headers: jsonHeaders(team.linus.token),
            }),
            yield* download(team, team.linus, generalId, started.fileId),
          ]) {
            assert.strictEqual(response.status, 404);
            assert.strictEqual(yield* bodyText(response), unknownBody);
          }

          // Another workspace: Eve's own, with her file. Ada names it
          // through her own channel: the one file 404.
          const evesWorkspace = yield* expectJson(
            yield* team.fetch(workspacesPath, jsonRequest("POST", team.eve.token, { name: "Eve" })),
            200,
            Workspace,
          );
          const evesGeneral = yield* expectJson(
            yield* team.fetch(workspaceChannelsPath(evesWorkspace.id), {
              headers: bearer(team.eve.token),
            }),
            200,
            ChannelList,
          );
          const evesChannel = evesGeneral.channels[0]?.id ?? "";
          const evesStarted = yield* expectJson(
            yield* team.fetch(
              channelFilesPath(evesWorkspace.id, evesChannel),
              jsonRequest("POST", team.eve.token, { name: "e", size: 1 }),
            ),
            200,
            FileUploadStarted,
          );
          const crossed = yield* download(team, team.ada, generalId, evesStarted.fileId);
          assert.strictEqual(yield* bodyText(crossed), unknownBody);

          // Linus removed from the workspace: his next request is refused.
          yield* team.fetch(workspaceMemberPath(team.workspaceId, team.linus.user.id), {
            method: "DELETE",
            headers: jsonHeaders(team.ada.token),
          });
          yield* expectJson(
            yield* download(team, team.linus, generalId, file.id),
            404,
            WorkspaceNotFound,
          );
          // A guest whose end date passed: the same.
          const old = yield* team.signIn("Old");
          yield* team.add(old, "guest", new Date(Date.now() - 60_000));
          yield* expectJson(yield* download(team, old, generalId, file.id), 404, WorkspaceNotFound);
        }),
      ),
    timeout,
  );

  it.live(
    "send: only the sender's own complete uploads for the channel, at most ten, each once",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const own = yield* upload(team, team.linus, generalId, pngBytes);
          const graces = yield* upload(team, team.grace, generalId, pngBytes);
          const started = yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "a", size: 5 }),
            200,
            FileUploadStarted,
          );
          yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [own.id, graces.id] }),
            404,
            FileNotFound,
          );
          yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [own.id, started.fileId] }),
            409,
            FileNotReady,
          );
          yield* expectJson(
            yield* send(team, team.linus, generalId, {
              fileIds: Array.from({ length: 11 }, () => crypto.randomUUID()),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [own.id, own.id] }),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [] }),
            400,
            InvalidWorkspaceRequest,
          );
          // Two sends of one file at once: one wins, the other is told it is gone.
          const answers = yield* Effect.all(
            [
              send(team, team.linus, generalId, { fileIds: [own.id] }),
              send(team, team.linus, generalId, { fileIds: [own.id] }),
            ],
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(
            answers.map((answer) => answer.status).toSorted((a, b) => a - b),
            [200, 404],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "start: a few open at once (409), and a few a minute (429)",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const startOne = (session: TestSession) =>
            start(team, session, generalId, { name: "a", size: 1 });
          const started: Array<string> = [];
          for (let index = 0; index < maxOpenUploads; index += 1) {
            started.push(
              (yield* expectJson(yield* startOne(team.linus), 200, FileUploadStarted)).fileId,
            );
          }
          const tooManyOpen = yield* expectJson(
            yield* startOne(team.linus),
            409,
            TooManyOpenUploads,
          );
          assert.include(tooManyOpen.message, "not sent yet");
          // Removing one frees its place.
          yield* team.fetch(channelFilePath(team.workspaceId, generalId, started[0] ?? ""), {
            method: "DELETE",
            headers: jsonHeaders(team.linus.token),
          });
          yield* expectJson(yield* startOne(team.linus), 200, FileUploadStarted);

          // Grace starts and removes until the minute's limit.
          for (let index = 0; index < fileUploadsPerMinute; index += 1) {
            const one = yield* expectJson(yield* startOne(team.grace), 200, FileUploadStarted);
            yield* team.fetch(channelFilePath(team.workspaceId, generalId, one.fileId), {
              method: "DELETE",
              headers: jsonHeaders(team.grace.token),
            });
          }
          yield* expectJson(yield* startOne(team.grace), 429, TooManyUploads);
        }),
      ),
    timeout,
  );
});

describe("the workspace's file storage", () => {
  it.live(
    "refuses a start the pool cannot take (409), and shows owners and admins its use",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          // Ada, Grace and Linus count; Mary, a guest, does not.
          const limit = 3 * storagePoolBytesPerMember;
          yield* onDatabase(
            team.database,
            setWorkspaceStorageForTests(team.workspaceId, limit - 5),
          );
          yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "a", size: 5 }),
            200,
            FileUploadStarted,
          );
          const full = yield* expectJson(
            yield* start(team, team.grace, generalId, { name: "b", size: 1 }),
            409,
            StoragePoolFull,
          );
          assert.strictEqual(
            full.message,
            "Team has used its file storage. Delete old files or ask an admin to contact Zeke.",
          );

          // The use: owners and admins only; anyone else in the workspace
          // 403, anyone outside it the one 404.
          const read = (session: TestSession) =>
            team.fetch(workspaceStoragePath(team.workspaceId), { headers: bearer(session.token) });
          for (const session of [team.ada, team.grace]) {
            const storage = yield* expectJson(yield* read(session), 200, WorkspaceStorage);
            assert.deepStrictEqual(storage, {
              _tag: "WorkspaceStorage",
              usedBytes: limit,
              limitBytes: limit,
              members: 3,
            });
          }
          for (const session of [team.linus, team.mary]) {
            yield* expectJson(yield* read(session), 403, WorkspaceActionNotAllowed);
          }
          yield* expectJson(yield* read(team.eve), 404, WorkspaceNotFound);
          yield* expectJson(
            yield* team.fetch(workspaceStoragePath(crypto.randomUUID()), {
              headers: bearer(team.ada.token),
            }),
            404,
            WorkspaceNotFound,
          );
        }),
      ),
    timeout,
  );
});

describe("nothing is orphaned", () => {
  it.live(
    "deleting a message deletes its files' bytes, then their rows",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const first = yield* upload(team, team.linus, generalId, pngBytes);
          const second = yield* upload(team, team.linus, generalId, bytesOf("doc"));
          const sent = yield* expectJson(
            yield* send(team, team.linus, generalId, {
              text: "two",
              fileIds: [first.id, second.id],
            }),
            200,
            MessageSent,
          );
          assert.strictEqual(team.memoryFiles.objects.size, 2);
          const deleted = yield* team.fetch(
            messagePath(team.workspaceId, generalId, sent.message.id),
            {
              method: "DELETE",
              headers: jsonHeaders(team.linus.token),
            },
          );
          assert.strictEqual(deleted.status, 200);
          // The background removal ran (the test rooms run it inline). The
          // rows of files started in the last minute stay `removing`, so
          // the start rate still counts them; the sweep forgets them.
          assert.strictEqual(team.memoryFiles.objects.size, 0);
          const rows = yield* onDatabase(
            team.database,
            messageFileStatusesForTests([first.id, second.id]),
          );
          assert.deepStrictEqual([...rows.values()], ["removing", "removing"]);
          yield* expectJson(
            yield* download(team, team.grace, generalId, first.id),
            404,
            FileNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a store that fails leaves the rows removing, refused to every download, and the sweep ends it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const file = yield* upload(team, team.linus, generalId, pngBytes);
          const sent = yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [file.id] }),
            200,
            MessageSent,
          );
          team.memoryFiles.failNext("remove");
          yield* team.fetch(messagePath(team.workspaceId, generalId, sent.message.id), {
            method: "DELETE",
            headers: jsonHeaders(team.linus.token),
          });
          assert.strictEqual(team.memoryFiles.objects.size, 1);
          const statuses = yield* onDatabase(team.database, messageFileStatusesForTests([file.id]));
          assert.strictEqual(statuses.get(file.id), "removing");
          yield* expectJson(
            yield* download(team, team.linus, generalId, file.id),
            404,
            FileNotFound,
          );

          // The uploader removes an upload not sent: its bytes go at once,
          // its row waits out the grace.
          const unsent = yield* upload(team, team.linus, generalId, bytesOf("unsent"));
          const removed = yield* expectJson(
            yield* team.fetch(channelFilePath(team.workspaceId, generalId, unsent.id), {
              method: "DELETE",
              headers: jsonHeaders(team.linus.token),
            }),
            200,
            FileUploadRemoved,
          );
          assert.strictEqual(removed.fileId, unsent.id);
          assert.isFalse(team.memoryFiles.objects.has(fileKeys(team.workspaceId, unsent.id).file));

          // An upload left open, and one complete but never sent, a day old.
          const open = yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "open", size: 5 }),
            200,
            FileUploadStarted,
          );
          yield* putPiece(team, team.linus, generalId, open.fileId, 1, bytesOf("hello"));
          const forgotten = yield* upload(team, team.linus, generalId, bytesOf("never sent"));
          const fresh = yield* upload(team, team.linus, generalId, bytesOf("fresh"));
          yield* onDatabase(
            team.database,
            ageMessageFilesForTests({ fileIds: [open.fileId, forgotten.id], startedHoursAgo: 25 }),
          );
          const store = team.memoryFiles.store;
          const firstRun = yield* sweepFiles(store, team.messageFiles, {
            workspaceId: team.workspaceId,
          });
          assert.strictEqual(firstRun.unsentRemoved, 2);
          // Their unfinished upload is aborted and their bytes are gone; the
          // fresh upload is kept.
          assert.strictEqual(team.memoryFiles.uploads.size, 0);
          assert.isFalse(
            team.memoryFiles.objects.has(fileKeys(team.workspaceId, forgotten.id).file),
          );
          assert.isTrue(team.memoryFiles.objects.has(fileKeys(team.workspaceId, fresh.id).file));
          // Past the grace, every removing row is forgotten, after its bytes
          // are deleted once more, the sent file's the delete left included.
          const ids = [file.id, unsent.id, open.fileId, forgotten.id];
          yield* onDatabase(
            team.database,
            ageMessageFilesForTests({ fileIds: ids, removingMinutesAgo: 61 }),
          );
          yield* sweepFiles(store, team.messageFiles, { workspaceId: team.workspaceId });
          const left = yield* onDatabase(team.database, messageFileStatusesForTests(ids));
          assert.strictEqual(left.size, 0);
          assert.isFalse(team.memoryFiles.objects.has(fileKeys(team.workspaceId, file.id).file));
          // Idempotent: another run finds nothing of theirs.
          yield* sweepFiles(store, team.messageFiles, { workspaceId: team.workspaceId });
          assert.isTrue(team.memoryFiles.objects.has(fileKeys(team.workspaceId, fresh.id).file));
        }),
      ),
    timeout,
  );

  it.live(
    "a preview whose upload is removed while its body arrives is never stored",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const image = yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "a.png", size: pngBytes.length }),
            200,
            FileUploadStarted,
          );
          yield* putPiece(team, team.linus, generalId, image.fileId, 1, pngBytes);
          const removeUpload = team.fetch(
            channelFilePath(team.workspaceId, generalId, image.fileId),
            { method: "DELETE", headers: jsonHeaders(team.linus.token) },
          );
          // The body's first bytes arrive, then the uploader removes the
          // upload, then the body ends.
          let sent = false;
          const body = new ReadableStream<Uint8Array>({
            pull: async (controller) => {
              if (!sent) {
                sent = true;
                controller.enqueue(webpBytes);
                return;
              }
              const removed = await Effect.runPromise(removeUpload);
              assert.strictEqual(removed.status, 200);
              controller.close();
            },
          });
          const answer = yield* team.fetch(
            filePreviewPath(team.workspaceId, generalId, image.fileId),
            {
              method: "PUT",
              headers: octetHeaders(team.linus.token),
              body,
              duplex: "half",
            } as RequestInit,
          );
          yield* expectJson(answer, 404, FileNotFound);
          assert.isFalse(
            team.memoryFiles.objects.has(fileKeys(team.workspaceId, image.fileId).preview(1)),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a preview recorded while a first piece that is not an image arrives loses its bytes",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const image = yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "a.png", size: pngBytes.length }),
            200,
            FileUploadStarted,
          );
          yield* putPiece(team, team.linus, generalId, image.fileId, 1, pngBytes);
          const previewKey = fileKeys(team.workspaceId, image.fileId).preview(1);
          // The first piece is sent again with bytes that are not an image.
          // Its row has no preview when the request reads it; while its body
          // arrives, a preview is stored and recorded.
          const storePreview = putPreview(team, team.linus, generalId, image.fileId, webpBytes);
          let sent = false;
          const body = new ReadableStream<Uint8Array>({
            pull: async (controller) => {
              if (!sent) {
                sent = true;
                controller.enqueue(new Uint8Array(pngBytes.length).fill(0x41));
                return;
              }
              const stored = await Effect.runPromise(storePreview);
              assert.strictEqual(stored.status, 200);
              assert.isTrue(team.memoryFiles.objects.has(previewKey));
              controller.close();
            },
          });
          const answer = yield* team.fetch(
            filePiecePath(team.workspaceId, generalId, image.fileId, 1),
            {
              method: "PUT",
              headers: octetHeaders(team.linus.token),
              body,
              duplex: "half",
            } as RequestInit,
          );
          const replaced = yield* expectJson(answer, 200, FilePieceStored);
          assert.strictEqual(replaced.kind, null);
          // The row no longer names the preview, and its bytes are gone too.
          assert.isFalse(team.memoryFiles.objects.has(previewKey));
        }),
      ),
    timeout,
  );

  it.live(
    "a message a Worker from before files deleted after a rollback loses its files at the next sweep",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const file = yield* upload(team, team.linus, generalId, pngBytes);
          const kept = yield* upload(team, team.linus, generalId, bytesOf("kept"));
          const sent = yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [file.id] }),
            200,
            MessageSent,
          );
          yield* expectJson(
            yield* send(team, team.linus, generalId, { text: "kept", fileIds: [kept.id] }),
            200,
            MessageSent,
          );
          yield* onDatabase(team.database, deleteMessageAsBeforeFilesForTests(sent.message.id));
          // Started long before, as such a file would be.
          yield* onDatabase(
            team.database,
            ageMessageFilesForTests({ fileIds: [file.id], startedHoursAgo: 2 }),
          );
          // No download serves it, but its bytes are still stored.
          yield* expectJson(
            yield* download(team, team.grace, generalId, file.id),
            404,
            FileNotFound,
          );
          assert.isTrue(team.memoryFiles.objects.has(fileKeys(team.workspaceId, file.id).file));
          const run = yield* sweepFiles(team.memoryFiles.store, team.messageFiles, {
            workspaceId: team.workspaceId,
          });
          assert.strictEqual(run.ofDeletedRemoved, 1);
          assert.isFalse(team.memoryFiles.objects.has(fileKeys(team.workspaceId, file.id).file));
          const rows = yield* onDatabase(
            team.database,
            messageFileStatusesForTests([file.id, kept.id]),
          );
          assert.isFalse(rows.has(file.id));
          assert.strictEqual(rows.get(kept.id), "ready");
          assert.isTrue(team.memoryFiles.objects.has(fileKeys(team.workspaceId, kept.id).file));
        }),
      ),
    timeout,
  );
});

/** A `fetch` to the Worker of `team` with its message files service replaced by `messageFiles`. */
const fetchWithFiles = (team: Team, messageFiles: MessageFiles["Service"]) =>
  makeTestFetch(team.auth, {
    workspaces: team.workspaces,
    channels: team.channels,
    conversations: team.conversations,
    messages: team.messages,
    messageFiles,
    fileStore: team.memoryFiles.store,
    routingNotes: team.routingNotes,
    rooms: team.rooms,
  });

/** A one-piece upload of `bytes` by `session`, every piece stored, not completed: its id. */
const uploadUncompleted = (
  team: Team,
  session: TestSession,
  channelId: string,
  bytes: Uint8Array<ArrayBuffer>,
  installationId?: string,
) =>
  Effect.gen(function* () {
    const started = yield* expectJson(
      yield* start(team, session, channelId, {
        name: "file.bin",
        size: bytes.length,
        installationId,
      }),
      200,
      FileUploadStarted,
    );
    yield* expectJson(
      yield* putPiece(team, session, channelId, started.fileId, 1, bytes),
      200,
      FilePieceStored,
    );
    return started.fileId;
  });

describe("bounded writes", () => {
  it.live(
    "a piece or a preview sent too many times is refused before its bytes are stored",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const started = yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "a.png", size: pngBytes.length }),
            200,
            FileUploadStarted,
          );
          // One piece: `fileWritesPerPiece` writes of it, then no more.
          for (let write = 0; write < fileWritesPerPiece; write += 1) {
            yield* expectJson(
              yield* putPiece(team, team.linus, generalId, started.fileId, 1, pngBytes),
              200,
              FilePieceStored,
            );
          }
          const fileKey = fileKeys(team.workspaceId, started.fileId).file;
          const tagOfPiece = () => [...team.memoryFiles.uploads.values()][0]?.pieces.get(1)?.tag;
          const before = tagOfPiece();
          yield* expectJson(
            yield* putPiece(team, team.linus, generalId, started.fileId, 1, pngBytes),
            409,
            TooManyFileWrites,
          );
          // Nothing was stored for the refused write.
          assert.strictEqual(tagOfPiece(), before);
          // A preview: `maxPreviewWrites` writes, then no more.
          for (let write = 0; write < maxPreviewWrites; write += 1) {
            yield* expectJson(
              yield* putPreview(team, team.linus, generalId, started.fileId, webpBytes),
              200,
              FilePreviewStored,
            );
          }
          yield* expectJson(
            yield* putPreview(team, team.linus, generalId, started.fileId, webpBytes),
            409,
            TooManyFileWrites,
          );
          // The file still completes, with the preview it has.
          const done = yield* expectJson(
            yield* complete(team, team.linus, generalId, started.fileId),
            200,
            FileUploadCompleted,
          );
          assert.isTrue(done.file.hasPreview);
          assert.isTrue(team.memoryFiles.objects.has(fileKey));
        }),
      ),
    timeout,
  );
});

describe("programs and installers", () => {
  it.live(
    "a blocked name is refused at the start, after the channel's check and before the role's",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          for (const name of ["setup.exe", "Installer.MSI", "run.sh", "Zeke.app"]) {
            const refused = yield* expectJson(
              yield* start(team, team.linus, generalId, { name, size: 10 }),
              400,
              FileTypeBlocked,
            );
            assert.strictEqual(refused.message, "Programs can't be sent.");
          }
          // Someone outside the workspace still gets its one 404.
          yield* expectJson(
            yield* start(team, team.eve, generalId, { name: "setup.exe", size: 10 }),
            404,
            WorkspaceNotFound,
          );
          // Nothing was started.
          assert.strictEqual(team.memoryFiles.uploads.size, 0);
          // Code and archives go.
          yield* upload(team, team.linus, generalId, bytesOf("echo hi"), "run.py");
          yield* upload(team, team.linus, generalId, bytesOf("PK", 3, 4), "app.zip");
        }),
      ),
    timeout,
  );

  it.live(
    "a first piece whose bytes are a program removes the upload, which never completes",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const program = windowsProgramBytes("rest of a program");
          // A first piece that was fine, then the same piece again as a program.
          const started = yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "notes.txt", size: program.length }),
            200,
            FileUploadStarted,
          );
          yield* expectJson(
            yield* putPiece(
              team,
              team.linus,
              generalId,
              started.fileId,
              1,
              bytesOf("t".repeat(program.length)),
            ),
            200,
            FilePieceStored,
          );
          const refused = yield* expectJson(
            yield* putPiece(team, team.linus, generalId, started.fileId, 1, program),
            400,
            FileTypeBlocked,
          );
          assert.strictEqual(refused.message, "Programs can't be sent.");
          // The store's upload is aborted and nothing is kept; the row is
          // being removed, so complete and every later piece are the 404.
          assert.strictEqual(team.memoryFiles.uploads.size, 0);
          assert.strictEqual(team.memoryFiles.objects.size, 0);
          const rows = yield* onDatabase(
            team.database,
            messageFileStatusesForTests([started.fileId]),
          );
          assert.deepStrictEqual([...rows.values()], ["removing"]);
          yield* expectJson(
            yield* complete(team, team.linus, generalId, started.fileId),
            404,
            FileNotFound,
          );
          yield* expectJson(
            yield* putPiece(team, team.linus, generalId, started.fileId, 1, program),
            404,
            FileNotFound,
          );

          // Every program kind is refused the same way, before any of its
          // bytes reaches the store.
          for (const bytes of [
            windowsProgramBytes("x".repeat(2000)),
            bytesOf(0x7f, "ELF", 2, 1, 1, 0),
            bytesOf(0xcf, 0xfa, 0xed, 0xfe, 7, 0),
            bytesOf(0xca, 0xfe, 0xba, 0xbe, 0, 2),
          ]) {
            const next = yield* expectJson(
              yield* start(team, team.linus, generalId, { name: "data", size: bytes.length }),
              200,
              FileUploadStarted,
            );
            const piecesBefore = team.memoryFiles.calls.pieces;
            yield* expectJson(
              yield* putPiece(team, team.linus, generalId, next.fileId, 1, bytes),
              400,
              FileTypeBlocked,
            );
            assert.strictEqual(team.memoryFiles.calls.pieces, piecesBefore);
            assert.strictEqual(team.memoryFiles.uploads.size, 0);
          }

          // Text that only starts with "MZ" is no program.
          const text = bytesOf("MZ, the meeting notes.\n".repeat(100));
          const stored = yield* upload(team, team.linus, generalId, text, "notes.txt");
          assert.strictEqual(stored.size, text.length);
        }),
      ),
    timeout,
  );
});

describe("a preview sent again", () => {
  it.live(
    "goes to a key of its own, so a failed record never breaks the preview a row names",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const started = yield* expectJson(
            yield* start(team, team.linus, generalId, { name: "a.png", size: pngBytes.length }),
            200,
            FileUploadStarted,
          );
          const fileId = started.fileId;
          yield* putPiece(team, team.linus, generalId, fileId, 1, pngBytes);
          yield* expectJson(
            yield* putPreview(team, team.linus, generalId, fileId, webpBytes),
            200,
            FilePreviewStored,
          );
          const keys = fileKeys(team.workspaceId, fileId);
          const otherPreview = bytesOf("RIFF", 4, 0, 0, 0, "WEBPVP8 another, longer preview");
          const putWith = (messageFiles: MessageFiles["Service"]) =>
            fetchWithFiles(team, messageFiles)(
              filePreviewPath(team.workspaceId, generalId, fileId),
              {
                method: "PUT",
                headers: octetHeaders(team.linus.token),
                body: otherPreview,
              },
            );
          // The record fails in the database: the update may have
          // committed, so nothing is deleted, and the row still names the
          // first preview, whose bytes nothing wrote over.
          const failed = yield* putWith({
            ...team.messageFiles,
            recordPreview: () => Effect.fail(workspacesUnavailable),
          });
          assert.strictEqual(failed.status, 503);
          assert.deepStrictEqual(team.memoryFiles.objects.get(keys.preview(1)), webpBytes);
          assert.deepStrictEqual(team.memoryFiles.objects.get(keys.preview(2)), otherPreview);
          // The row moved on (here: told so): no row names that write, and
          // its bytes go; the first preview stays.
          const moved = yield* putWith({
            ...team.messageFiles,
            recordPreview: () => Effect.fail(uploadNotOpen),
          });
          yield* expectJson(moved, 409, FileNotReady);
          assert.isFalse(team.memoryFiles.objects.has(keys.preview(3)));
          assert.deepStrictEqual(team.memoryFiles.objects.get(keys.preview(1)), webpBytes);
          // Sent, the preview served is the one the row names, whole.
          yield* expectJson(
            yield* complete(team, team.linus, generalId, fileId),
            200,
            FileUploadCompleted,
          );
          yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [fileId] }),
            200,
            MessageSent,
          );
          const preview = yield* team.fetch(filePreviewPath(team.workspaceId, generalId, fileId), {
            headers: bearer(team.grace.token),
          });
          assert.strictEqual(preview.status, 200);
          assert.strictEqual(preview.headers.get("content-length"), String(webpBytes.length));
          assert.deepStrictEqual(yield* bytesOfResponse(preview), webpBytes);
          // Deleting the message deletes every preview key it may have.
          const page = yield* expectJson(
            yield* team.fetch(messagesBeforePath(team.workspaceId, generalId), {
              headers: bearer(team.linus.token),
            }),
            200,
            MessagePage,
          );
          const messageId = page.messages.at(-1)?.id ?? "";
          yield* team.fetch(messagePath(team.workspaceId, generalId, messageId), {
            method: "DELETE",
            headers: jsonHeaders(team.linus.token),
          });
          assert.isFalse(keys.all.some((key) => team.memoryFiles.objects.has(key)));
        }),
      ),
    timeout,
  );
});

describe("completing", () => {
  it.live(
    "twice at once keeps the file: both answer it, and it downloads",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const fileId = yield* uploadUncompleted(team, team.linus, generalId, pngBytes);
          // Both completes read the row before either goes on, as an app
          // retrying after a timeout while the first is still in flight.
          let reads = 0;
          const bothRead = yield* Deferred.make<void>();
          const gated = fetchWithFiles(team, {
            ...team.messageFiles,
            findOwnUpload: (access, id) =>
              team.messageFiles.findOwnUpload(access, id).pipe(
                Effect.tap(() =>
                  Effect.suspend(() => {
                    reads += 1;
                    return reads === 2 ? Deferred.succeed(bothRead, undefined) : Effect.void;
                  }),
                ),
                Effect.tap(() => Deferred.await(bothRead)),
              ),
          });
          const completeOnce = gated(fileCompletePath(team.workspaceId, generalId, fileId), {
            method: "POST",
            headers: jsonHeaders(team.linus.token),
          }).pipe(Effect.flatMap((response) => expectJson(response, 200, FileUploadCompleted)));
          const [first, second] = yield* Effect.all([completeOnce, completeOnce], {
            concurrency: "unbounded",
          });
          assert.deepStrictEqual(first?.file, second?.file);
          assert.deepStrictEqual(
            team.memoryFiles.objects.get(fileKeys(team.workspaceId, fileId).file),
            pngBytes,
          );
          const served = yield* download(team, team.linus, generalId, fileId);
          assert.strictEqual(served.status, 200);
          assert.deepStrictEqual(yield* bytesOfResponse(served), pngBytes);
        }),
      ),
    timeout,
  );

  it.live(
    "again after a lost answer answers the file until it is sent, then the 404",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const fileId = yield* uploadUncompleted(team, team.linus, generalId, pngBytes);
          const first = yield* expectJson(
            yield* complete(team, team.linus, generalId, fileId),
            200,
            FileUploadCompleted,
          );
          const retried = yield* expectJson(
            yield* complete(team, team.linus, generalId, fileId),
            200,
            FileUploadCompleted,
          );
          assert.deepStrictEqual(retried, first);
          yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [fileId] }),
            200,
            MessageSent,
          );
          yield* expectJson(
            yield* complete(team, team.linus, generalId, fileId),
            404,
            FileNotFound,
          );
          // Sent, its bytes stay.
          assert.isTrue(team.memoryFiles.objects.has(fileKeys(team.workspaceId, fileId).file));
          // Removed, a complete gets the 404 too, and nothing stays.
          const removedId = yield* uploadUncompleted(team, team.linus, generalId, pngBytes);
          yield* team.fetch(channelFilePath(team.workspaceId, generalId, removedId), {
            method: "DELETE",
            headers: jsonHeaders(team.linus.token),
          });
          yield* expectJson(
            yield* complete(team, team.linus, generalId, removedId),
            404,
            FileNotFound,
          );
          assert.isFalse(team.memoryFiles.objects.has(fileKeys(team.workspaceId, removedId).file));
        }),
      ),
    timeout,
  );

  it.live(
    "a database failure after the store completed deletes nothing, and a retry answers the file",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const fileKey = (fileId: string) => fileKeys(team.workspaceId, fileId).file;
          // The update never reached the database.
          const lost = yield* uploadUncompleted(team, team.linus, generalId, pngBytes);
          const failing = fetchWithFiles(team, {
            ...team.messageFiles,
            markReady: () => Effect.fail(workspacesUnavailable),
          });
          const refused = yield* failing(fileCompletePath(team.workspaceId, generalId, lost), {
            method: "POST",
            headers: jsonHeaders(team.linus.token),
          });
          assert.strictEqual(refused.status, 503);
          assert.isTrue(team.memoryFiles.objects.has(fileKey(lost)));
          yield* expectJson(
            yield* complete(team, team.linus, generalId, lost),
            200,
            FileUploadCompleted,
          );
          // The update committed, and only its answer failed.
          const committed = yield* uploadUncompleted(team, team.linus, generalId, pngBytes);
          const timedOut = fetchWithFiles(team, {
            ...team.messageFiles,
            markReady: (access, fileId) =>
              team.messageFiles
                .markReady(access, fileId)
                .pipe(Effect.andThen(Effect.fail(workspacesUnavailable))),
          });
          const late = yield* timedOut(fileCompletePath(team.workspaceId, generalId, committed), {
            method: "POST",
            headers: jsonHeaders(team.linus.token),
          });
          assert.strictEqual(late.status, 503);
          assert.isTrue(team.memoryFiles.objects.has(fileKey(committed)));
          yield* expectJson(
            yield* complete(team, team.linus, generalId, committed),
            200,
            FileUploadCompleted,
          );
          for (const fileId of [lost, committed]) {
            const served = yield* download(team, team.linus, generalId, fileId);
            assert.strictEqual(served.status, 200);
            assert.deepStrictEqual(yield* bytesOfResponse(served), pngBytes);
          }
        }),
      ),
    timeout,
  );
});

/** `POST` the unsent uploads remove route with `body` as JSON, as Linus by default. */
const removeUnsent = (
  team: Team,
  body: unknown,
  headers: Record<string, string> = jsonHeaders(team.linus.token),
) =>
  team.fetch(unsentUploadsRemovePath, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

describe("removing one's own unsent uploads", () => {
  it.live(
    "removes every unsent upload of the installation's but those kept, in every workspace, and nothing else",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const installation = crypto.randomUUID();
          // Linus, from this installation: two unsent uploads here, one
          // still uploading, one kept, one sent, and one in a workspace of
          // his own.
          const unsent = yield* upload(
            team,
            team.linus,
            generalId,
            bytesOf("unsent"),
            "file.bin",
            installation,
          );
          const uploading = yield* uploadUncompleted(
            team,
            team.linus,
            generalId,
            pngBytes,
            installation,
          );
          const kept = yield* upload(
            team,
            team.linus,
            generalId,
            bytesOf("kept"),
            "file.bin",
            installation,
          );
          const sent = yield* upload(
            team,
            team.linus,
            generalId,
            bytesOf("sent"),
            "file.bin",
            installation,
          );
          yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [sent.id] }),
            200,
            MessageSent,
          );
          const own = yield* expectJson(
            yield* team.fetch(
              workspacesPath,
              jsonRequest("POST", team.linus.token, { name: "Own" }),
            ),
            200,
            Workspace,
          );
          const ownChannels = yield* expectJson(
            yield* team.fetch(workspaceChannelsPath(own.id), { headers: bearer(team.linus.token) }),
            200,
            ChannelList,
          );
          const ownGeneral = ownChannels.channels[0]?.id ?? "";
          const elsewhere = yield* upload(
            { ...team, workspaceId: own.id },
            team.linus,
            ownGeneral,
            bytesOf("elsewhere"),
            "file.bin",
            installation,
          );
          // An upload started with no installation id waits for the sweep.
          const unnamed = yield* upload(team, team.linus, generalId, bytesOf("unnamed"));
          // Grace's unsent upload is hers alone, even from the same id.
          const graces = yield* upload(
            team,
            team.grace,
            generalId,
            bytesOf("grace"),
            "file.bin",
            installation,
          );

          // The CSRF rule, the bound on `keep`, and the installation id,
          // which is required and must be a UUID.
          yield* expectJson(
            yield* removeUnsent(
              team,
              { installationId: installation, keep: [] },
              bearer(team.linus.token),
            ),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* removeUnsent(team, {
              installationId: installation,
              keep: Array.from({ length: maxKeptUploads + 1 }, () => crypto.randomUUID()),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(yield* removeUnsent(team, { keep: [] }), 400, InvalidWorkspaceRequest);
          yield* expectJson(
            yield* removeUnsent(team, { installationId: "not-a-uuid", keep: [] }),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* removeUnsent(team, { installationId: null, keep: [] }),
            400,
            InvalidWorkspaceRequest,
          );
          const answer = yield* expectJson(
            yield* removeUnsent(team, { installationId: installation, keep: [kept.id] }),
            200,
            UnsentUploadsRemoved,
          );
          assert.deepStrictEqual(answer, {
            _tag: "UnsentUploadsRemoved",
            removed: 3,
            remaining: 0,
          });
          const ids = [unsent.id, uploading, elsewhere.id, kept.id, sent.id, unnamed.id, graces.id];
          const statuses = yield* onDatabase(team.database, messageFileStatusesForTests(ids));
          assert.deepStrictEqual(
            ids.map((id) => statuses.get(id)),
            ["removing", "removing", "removing", "ready", "ready", "ready", "ready"],
          );
          // Their bytes went (the test rooms run the background inline),
          // and their unfinished upload was aborted.
          for (const [workspaceId, fileId] of [
            [team.workspaceId, unsent.id],
            [own.id, elsewhere.id],
          ] as const) {
            assert.isFalse(team.memoryFiles.objects.has(fileKeys(workspaceId, fileId).file));
          }
          assert.strictEqual(team.memoryFiles.uploads.size, 0);
          // The rest still serve.
          assert.strictEqual((yield* download(team, team.linus, generalId, kept.id)).status, 200);
          assert.strictEqual(
            (yield* download(team, team.linus, generalId, unnamed.id)).status,
            200,
          );
          assert.strictEqual((yield* download(team, team.grace, generalId, sent.id)).status, 200);
          assert.strictEqual((yield* download(team, team.grace, generalId, graces.id)).status, 200);
          // Nothing left: a second call removes nothing.
          assert.deepStrictEqual(
            yield* expectJson(
              yield* removeUnsent(team, { installationId: installation, keep: [kept.id] }),
              200,
              UnsentUploadsRemoved,
            ),
            { _tag: "UnsentUploadsRemoved", removed: 0, remaining: 0 },
          );
        }),
      ),
    timeout,
  );

  it.live(
    "one installation's call leaves the same person's uploads on another installation alone",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const computerA = crypto.randomUUID();
          const computerB = crypto.randomUUID();
          // Computer A: a file attached to a draft, and one still uploading.
          const attached = yield* upload(
            team,
            team.linus,
            generalId,
            bytesOf("attached"),
            "file.bin",
            computerA,
          );
          const midUpload = yield* expectJson(
            yield* start(team, team.linus, generalId, {
              name: "big.bin",
              size: filePieceSize + 1,
              installationId: computerA,
            }),
            200,
            FileUploadStarted,
          );
          yield* expectJson(
            yield* putPiece(
              team,
              team.linus,
              generalId,
              midUpload.fileId,
              1,
              new Uint8Array(filePieceSize),
            ),
            200,
            FilePieceStored,
          );
          // Computer B: one left behind by a crash.
          const leftOnB = yield* upload(
            team,
            team.linus,
            generalId,
            bytesOf("left on B"),
            "file.bin",
            computerB,
          );

          // B starts, with no drafts of its own.
          assert.deepStrictEqual(
            yield* expectJson(
              yield* removeUnsent(team, { installationId: computerB, keep: [] }),
              200,
              UnsentUploadsRemoved,
            ),
            { _tag: "UnsentUploadsRemoved", removed: 1, remaining: 0 },
          );
          const afterB = yield* onDatabase(
            team.database,
            messageFileStatusesForTests([attached.id, midUpload.fileId, leftOnB.id]),
          );
          assert.deepStrictEqual(
            [afterB.get(attached.id), afterB.get(midUpload.fileId), afterB.get(leftOnB.id)],
            ["ready", "uploading", "removing"],
          );
          // A goes on: its last piece is stored, and it sends its draft.
          yield* expectJson(
            yield* putPiece(team, team.linus, generalId, midUpload.fileId, 2, new Uint8Array(1)),
            200,
            FilePieceStored,
          );
          yield* expectJson(
            yield* send(team, team.linus, generalId, { fileIds: [attached.id] }),
            200,
            MessageSent,
          );
          // A's own call, keeping nothing, removes A's unsent upload.
          assert.deepStrictEqual(
            yield* expectJson(
              yield* removeUnsent(team, { installationId: computerA, keep: [] }),
              200,
              UnsentUploadsRemoved,
            ),
            { _tag: "UnsentUploadsRemoved", removed: 1, remaining: 0 },
          );
          const afterA = yield* onDatabase(
            team.database,
            messageFileStatusesForTests([attached.id, midUpload.fileId]),
          );
          assert.deepStrictEqual(
            [afterA.get(attached.id), afterA.get(midUpload.fileId)],
            ["ready", "removing"],
          );
        }),
      ),
    timeout,
  );
});

describe("the sweep", () => {
  it.live(
    "drains a backlog of more than one batch in one run, and each step fails on its own",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const scope = { workspaceId: team.workspaceId };
          const backlog = yield* onDatabase(
            team.database,
            insertRemovingFilesForTests({
              workspaceId: team.workspaceId,
              channelId: generalId,
              userId: team.linus.user.id,
              count: sweepBatchSize * 2 + 50,
            }),
          );
          // The first steps fail; the last still finishes every removal.
          const failing: MessageFiles["Service"] = {
            ...team.messageFiles,
            markUnsentRemoving: () => Effect.fail(workspacesUnavailable),
            markOfDeletedRemoving: () => Effect.fail(workspacesUnavailable),
            markSlackCopiesRemoving: () => Effect.fail(workspacesUnavailable),
          };
          const run = yield* sweepFiles(team.memoryFiles.store, failing, scope);
          assert.strictEqual(run.failedSteps, 3);
          assert.strictEqual(run.forgotten, backlog.length);
          assert.isFalse(run.workLeft);
          const left = yield* onDatabase(team.database, messageFileStatusesForTests(backlog));
          assert.strictEqual(left.size, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "takes its store calls from the run's shared budget, at most its own cap, and none when none is left",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const scope = { workspaceId: team.workspaceId };
          const backlog = yield* onDatabase(
            team.database,
            insertRemovingFilesForTests({
              workspaceId: team.workspaceId,
              channelId: generalId,
              userId: team.linus.user.id,
              count: 10,
            }),
          );
          const spent = makeSweepBudget(0);
          const idle = yield* sweepFiles(team.memoryFiles.store, team.messageFiles, scope, spent);
          assert.strictEqual(idle.forgotten, 0);
          assert.isTrue(idle.workLeft);
          const shared = makeSweepBudget(sweepStoreCalls + 100);
          const run = yield* sweepFiles(team.memoryFiles.store, team.messageFiles, scope, shared);
          assert.strictEqual(run.forgotten, backlog.length);
          assert.isBelow(shared.left(), sweepStoreCalls + 100);
          // What the retention sweep after it keeps: at least what the cap leaves.
          assert.isAtLeast(shared.left(), 100);
        }),
      ),
    timeout,
  );

  it.live(
    "aborts an upload once, however many removals and runs pass over it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const fileId = yield* uploadUncompleted(team, team.linus, generalId, pngBytes);
          yield* expectJson(
            yield* team.fetch(channelFilePath(team.workspaceId, generalId, fileId), {
              method: "DELETE",
              headers: jsonHeaders(team.linus.token),
            }),
            200,
            FileUploadRemoved,
          );
          assert.strictEqual(team.memoryFiles.calls.aborts, 1);
          yield* onDatabase(
            team.database,
            ageMessageFilesForTests({ fileIds: [fileId], removingMinutesAgo: 61 }),
          );
          const run = yield* sweepFiles(team.memoryFiles.store, team.messageFiles, {
            workspaceId: team.workspaceId,
          });
          assert.strictEqual(run.forgotten, 1);
          assert.strictEqual(team.memoryFiles.calls.aborts, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "deletes many files in calls the store takes",
    () =>
      Effect.gen(function* () {
        const memory = makeMemoryFileStore();
        const objects = Array.from({ length: 400 }, () => ({
          workspaceId: crypto.randomUUID(),
          fileId: crypto.randomUUID(),
          uploadId: null,
        }));
        for (const object of objects) {
          memory.objects.set(fileKeys(object.workspaceId, object.fileId).file, new Uint8Array(1));
        }
        const done = yield* deleteFileObjects(memory.store, MessageFiles.unavailable, objects);
        assert.strictEqual(done.deleted.length, objects.length);
        assert.strictEqual(memory.objects.size, 0);
        assert.isAtLeast(memory.calls.removes, 3);
      }),
    timeout,
  );
});

describe("a conversation's copied history", () => {
  it.live(
    "answers how many files a copied message had, and no file",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const opened = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { userIds: [team.ada.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          const pair = opened.conversation.id;
          const first = yield* upload(team, team.linus, pair, pngBytes, "a.png");
          const second = yield* upload(team, team.linus, pair, pngBytes, "b.png");
          yield* expectJson(
            yield* send(team, team.linus, pair, { fileIds: [first.id, second.id] }),
            200,
            MessageSent,
          );
          yield* expectJson(
            yield* send(team, team.linus, pair, { text: "words", fileIds: [] }),
            200,
            MessageSent,
          );
          const added = yield* expectJson(
            yield* team.fetch(
              conversationPeoplePath(team.workspaceId, pair),
              jsonRequest("POST", team.linus.token, {
                userIds: [team.grace.user.id],
                history: "shared",
              }),
            ),
            200,
            OpenedConversation,
          );
          const page = yield* expectJson(
            yield* team.fetch(channelMessagesPath(team.workspaceId, added.conversation.id), {
              headers: bearer(team.grace.token),
            }),
            200,
            MessagePage,
          );
          const [alone, worded] = page.messages;
          assert.strictEqual(alone?.text, "");
          assert.deepStrictEqual(alone?.files, []);
          assert.strictEqual(alone?.filesNotCopied, 2);
          // Only above 0: a message with none says nothing of it.
          assert.strictEqual(worded?.text, "words");
          assert.isFalse(worded !== undefined && "filesNotCopied" in worded);
          // The original keeps its files, with no count.
          const original = yield* expectJson(
            yield* team.fetch(channelMessagesPath(team.workspaceId, pair), {
              headers: bearer(team.linus.token),
            }),
            200,
            MessagePage,
          );
          assert.lengthOf(original.messages[0]?.files ?? [], 2);
          assert.isFalse(original.messages.some((message) => "filesNotCopied" in message));
        }),
      ),
    timeout,
  );
});

describe("the logs", () => {
  it.live(
    "never hold a file's name, id or bytes",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const logLines: Array<string> = [];
          const collectLogs = Logger.make((options) => {
            logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
          });
          const handler = HttpEffect.toWebHandler(
            handleRequest
              .pipe(
                Effect.provideService(Docs, Docs.unavailable),
                Effect.provideService(Spaces, Spaces.unavailable),
                Effect.provideService(DocMedia, DocMedia.unavailable),
                Effect.provideService(DocRooms, DocRooms.none),
              )
              .pipe(
                Effect.provideService(AppleAppSiteAssociation, AppleAppSiteAssociation.none),
                Effect.provideService(AndroidAssetLinks, AndroidAssetLinks.none),
              )
              .pipe(
                Effect.provideService(DatabaseHealth, DatabaseHealth.none),
                Effect.provideService(Auth, team.auth),
                Effect.provideService(Workspaces, team.workspaces),
                Effect.provideService(Members, Members.unavailable),
                Effect.provideService(Invites, Invites.unavailable),
                Effect.provideService(Channels, team.channels),
                Effect.provideService(Conversations, team.conversations),
                Effect.provideService(Messages, team.messages),
                Effect.provideService(MessageFiles, team.messageFiles),
                Effect.provideService(FileStore, team.memoryFiles.store),
                Effect.provideService(CustomEmoji, CustomEmoji.unavailable),
                // One provide for the account's services: a pipe takes at most 20 steps.
                Effect.provide(
                  Context.make(NotificationSettings, NotificationSettings.unavailable).pipe(
                    Context.add(PushDevices, PushDevices.unavailable),
                    Context.add(Push, Push.none),
                    Context.add(Pins, Pins.unavailable),
                    Context.add(SavedItems, SavedItems.unavailable),
                    Context.add(MessageDrafts, MessageDrafts.unavailable),
                  ),
                ),
                Effect.provideService(Inbox, Inbox.unavailable),
                Effect.provideService(Search, Search.unavailable),
                Effect.provideService(RoutingNotes, RoutingNotes.fromDatabase(team.database)),
                Effect.provideService(Rooms, team.rooms),
                Effect.provideService(Downloads, Downloads.none),
                Effect.provideService(Slack, Slack.unavailable),
                Effect.provideService(LinkPreviews, LinkPreviews.none),
                Effect.provide(Logger.layer([collectLogs])),
              ),
          );
          const fetch = (path: string, init?: RequestInit) =>
            Effect.promise(() =>
              handler(new Request(new URL(path, "http://localhost:1337"), init)),
            );
          const logged = { ...team, fetch };
          const generalId = yield* generalOf(logged);
          const secretName = "zq-distinctive-file-name-4b1c.png";
          const secretBytes = bytesOf(...pngSignature, "zq-distinctive-bytes-9e2d");
          const file = yield* upload(logged, team.linus, generalId, secretBytes, secretName);
          const sent = yield* expectJson(
            yield* send(logged, team.linus, generalId, { fileIds: [file.id] }),
            200,
            MessageSent,
          );
          yield* download(logged, team.grace, generalId, file.id);
          // Failures log too: a store that fails a read and a removal.
          team.memoryFiles.failNext("read");
          yield* download(logged, team.grace, generalId, file.id);
          team.memoryFiles.failNext("remove");
          yield* logged.fetch(messagePath(team.workspaceId, generalId, sent.message.id), {
            method: "DELETE",
            headers: jsonHeaders(team.linus.token),
          });
          yield* sweepFiles(team.memoryFiles.store, team.messageFiles, {
            workspaceId: team.workspaceId,
          }).pipe(Effect.provide(Logger.layer([collectLogs])));
          const all = logLines.join("\n");
          assert.notInclude(all, secretName);
          assert.notInclude(all, "zq-distinctive-bytes");
          assert.notInclude(all, file.id);
          assert.notInclude(all, team.workspaceId);
          assert.isTrue(logLines.length > 0);
        }),
      ),
    timeout,
  );
});
