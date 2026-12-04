import {
  ChannelNotFound,
  DownloadingTooFast,
  type FileDownloadStatus,
  FileNotFound,
  type FileRendition,
  type MessageFilePlace,
  type MessageFilesView,
  NotSignedIn,
  type PdfUnopenableReason,
  SlackFileTryLater,
  SlackFileUnreachable,
  type SlackFileDownloadStatus,
  type SlackFilePlaceView,
  WorkspaceNotFound,
  previewSourceOf,
  wholeImageAsPreviewMaxSize,
  wholeImageMaxPixels,
} from "@zeke/shared";
import {
  type FileKind,
  isMediaKind,
  type MediaKind,
  mediaFamilyOf,
  pdfOpensInReader,
  type PreviewKind,
} from "@zeke/shared/messageFileRules";
import { Clock, Context, Deferred, Effect, FiberMap, Layer, Ref, Result, Semaphore } from "effect";
import path from "node:path";
import type { MessagePdfAnswer } from "../../ipc.ts";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import type { ChannelKey } from "../channelKey.ts";
import { Messages } from "../messages/Messages.ts";
import type { HeldFile, HeldSlackFile } from "../messages/messagesState.ts";
import {
  type FileBody,
  type FileReadFailure,
  ServerApi,
  ServerUnreachable,
  type SlackFileReadFailure,
} from "../ServerApi.ts";
import {
  followRefusals,
  noTokenDoubts,
  refusedOnSend,
  type TokenDoubts,
  tokenWorked,
} from "../tokenDoubts.ts";
import { removeStaleDownloads, writeDownload } from "./downloadFiles.ts";
import {
  exactBody,
  mediaBody,
  PreviewRefused,
  readImageHead,
  readPreviewBody,
  readWholeBody,
  resumedBody,
} from "./fileStreams.ts";
import {
  downloadProgressInterval,
  type FilesState,
  filesViewOf,
  accountOfFileKey,
  fileKeyOf,
  fileRetryPause,
  mediaSpanOf,
  renditionKeyOf,
  noFiles,
  previewFetchesAtOnce,
  safeDownloadName,
  slackDownloadKeyOf,
  withDownload,
  withSlackDownload,
  withLoaded,
  withoutAccounts,
  withRefused,
  withRetried,
  withUnavailable,
  withUnopenable,
  withUnplayable,
  withWaiting,
  wholeImagesAtOnce,
} from "./messageFileLists.ts";

/**
 * The files of saved messages, under the window: their pictures, served
 * to the window's `<img>` through the app's own scheme (`fileProtocol.ts`,
 * the addresses in `@zeke/shared`'s `messageFileUrls.ts`), and their
 * downloads to the Downloads folder. The rules are in
 * `messageFileLists.ts`.
 *
 * Every request is made here, with the account's `signed-in` token: the
 * window never holds one, and names a file only by ids, which are read
 * back strictly. It reads or saves only a file the window shows: one of a
 * message `Messages` holds for the channel on screen or its open thread
 * (`Messages.heldFile`), whose kind, size and name the server answered
 * with the message. Only a file of one of the four image kinds is ever
 * served to the window, with the kind the server detected (the message's,
 * and the answer's `content-type`, which must agree); any other file is
 * only saved to the disk.
 *
 * - A tile's preview comes from the disk cache when it holds it
 *   (`Cache.readPreview`, for a message of a cached run), else from the
 *   server, one request per file however many tiles ask at once
 *   (`previewFetches`), at most {@link previewFetchesAtOnce} at a time,
 *   and is then kept (`Cache.savePreview`), only once its own header says
 *   a size the window may decode (`isDrawablePreview`): the server never
 *   decodes a preview. One whose header says none or more is `refused`
 *   for the run, never fetched again. An image with no preview is
 *   shown whole only up to `wholeImageAsPreviewMaxSize`, never kept.
 * - The large view's whole image streams from the server to the window as
 *   it arrives, kept nowhere: memory holds it only while the window shows
 *   it, and closing the view cancels the request.
 * - A whole image (a tile's or the large view's) reaches the window only
 *   once its own header, read from the stream's first bytes
 *   (`readImageHead` in `fileStreams.ts`), says a size within the rendition's bound
 *   (`wholeImageMaxPixels`): the uploader's width and height are claims,
 *   and may be missing. One that says none or more is `refused` for the
 *   run, and the stream goes on from the bytes read, with no second
 *   request.
 * - A download streams to the Downloads folder (`downloadFiles.ts`), one
 *   per file at a time, then shows in Finder; it is never opened. On
 *   macOS one that cannot be marked quarantined fails, and nothing is
 *   saved: a script saved unmarked would run with no Gatekeeper prompt.
 * - A PDF's bytes go to the window's reader whole, over IPC
 *   (`readPdf`): only a file the message says is a PDF, whose answer says
 *   that same kind, of exactly the file's size (at most `mediaSourceMaxSize`:
 *   a larger PDF is a plain card, `pdfOpensInReader`),
 *   read into memory and kept nowhere else, one read at a time. A PDF the
 *   reader could not open after such a read is `unopenable` for the run
 *   (`pdfOpenFailed`).
 * - A Slack file left in Slack downloads the same way, through the server,
 *   which streams it from Slack (`ServerApi.readSlackFile`): only one the
 *   window shows with Download (`Messages.heldSlackFile`), one at a time
 *   per account, message and position, of the size the answer's
 *   `content-length` says (else Slack's word for it from the message,
 *   else it fails: the bytes must add up to a known size), under a safe
 *   name made from its stored one.
 *
 * It follows `Accounts` (an account signed out or removed is forgotten,
 * its downloads stopped) and hears from `Messages` when the server
 * answered an account (`followReachable`) to load again the pictures that
 * waited. None of those depend on it.
 *
 * Nothing here logs a file's name, a path, an id or bytes: every log line
 * is a fixed sentence, with at most a failure's name.
 */

/** Hears about every change, to pass it on to the window. */
export class MessageFilesListener extends Context.Service<
  MessageFilesListener,
  { changed(view: MessageFilesView): Effect.Effect<void> }
>()("@zeke/desktop/MessageFilesListener") {}

/** The computer's Downloads folder and Finder. */
export class DownloadsFolder extends Context.Service<
  DownloadsFolder,
  {
    /** The folder downloads go to; `undefined` when the system names none. */
    readonly folder: Effect.Effect<string | undefined>;
    /** Shows a saved download in Finder, selected. Never opens it. */
    showInFolder(filePath: string): Effect.Effect<void>;
    /**
     * Marks a complete download before it takes its name (macOS's
     * quarantine); whether it is marked (always where there is no mark).
     * A download that is not marked fails, and nothing is saved.
     */
    markDownloaded(filePath: string): Effect.Effect<boolean>;
  }
>()("@zeke/desktop/DownloadsFolder") {}

/** What the window's scheme answers for one address. */
export type FileAnswer =
  | {
      readonly status: "ok";
      readonly kind: FileKind;
      readonly size: number;
      readonly body: Uint8Array | ReadableStream<Uint8Array>;
    }
  /** Nothing to show: not a file the window shows, not an image, gone, or no picture. */
  | { readonly status: "not-found" }
  /** Not now: the connection, or the account's sign-in being checked. */
  | { readonly status: "unavailable" };

/**
 * What the window's scheme answers for a video or a sound (a
 * `zeke-file://media/…` address): the bytes asked for, with the file's
 * whole size and, for a range, which bytes they are.
 */
export type MediaAnswer =
  | {
      readonly status: "ok";
      readonly kind: MediaKind;
      /** The file's whole size. */
      readonly total: number;
      /** For a range (206): its first and last byte. */
      readonly span: { readonly start: number; readonly end: number } | undefined;
      readonly body: ReadableStream<Uint8Array>;
    }
  /** A range that starts past the file's end (416). */
  | { readonly status: "unsatisfiable"; readonly total: number }
  | { readonly status: "not-found" }
  | { readonly status: "unavailable" };

const notFound: FileAnswer = { status: "not-found" };
const unavailable: FileAnswer = { status: "unavailable" };

/** How a fetch of a preview ended, for every tile that waited for it. */
type PreviewFetch =
  | { readonly kind: "ok"; readonly preview: PreviewKind; readonly bytes: Uint8Array }
  | { readonly kind: "not-found" }
  | { readonly kind: "unavailable" };

/**
 * What a failed read of a file says: the token refused, the connection,
 * or else gone for the person (the file, its channel or its workspace is
 * not there for them, or the server refuses it: asking again would get
 * the same).
 */
const classifyReadFailure = (failure: FileReadFailure): "gone" | "refused" | "connection" =>
  failure instanceof NotSignedIn
    ? "refused"
    : failure instanceof ServerUnreachable
      ? "connection"
      : "gone";

/**
 * Where a failed read of a Slack file leaves its download: gone for the
 * person (the file, its channel or its workspace), unreachable through
 * Slack, Slack asking to wait, the person's own limits, the token refused, or else failed (the
 * connection, an unexpected answer), which a press tries again.
 */
const slackDownloadStatusOf = (
  failure: SlackFileReadFailure,
): "gone" | "unreachable" | "later" | "too-fast" | "refused" | "failed" =>
  failure instanceof FileNotFound ||
  failure instanceof ChannelNotFound ||
  failure instanceof WorkspaceNotFound
    ? "gone"
    : failure instanceof SlackFileUnreachable
      ? "unreachable"
      : failure instanceof SlackFileTryLater
        ? "later"
        : failure instanceof DownloadingTooFast
          ? "too-fast"
          : failure instanceof NotSignedIn
            ? "refused"
            : "failed";

/** A Slack file's key in the downloads' fiber map and saved paths, apart from a file's. */
const slackFiberKeyOf = (accountId: string, messageId: string, position: number) =>
  `slack ${slackDownloadKeyOf(accountId, messageId, position)}`;

/**
 * Which rendition a whole image serves: a tile's (`preview`, for an image
 * with no preview, bounded by `maxSize`) or the large view's (`image`).
 */
const renditionOf = (maxSize: number | undefined): FileRendition =>
  maxSize === undefined ? "image" : "preview";

const makeMessageFiles = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const messages = yield* Messages;
  const cache = yield* Cache;
  const server = yield* ServerApi;
  const listener = yield* MessageFilesListener;
  const downloadsFolder = yield* DownloadsFolder;
  const scope = yield* Effect.scope;
  // For the download's callbacks, which plain promises call.
  const context = yield* Effect.context();
  const runForkHere = Effect.runForkWith(context);
  const runPromiseHere = Effect.runPromiseWith(context);

  const state = yield* Ref.make<FilesState>(noFiles);
  // Each download's fiber, by `fileKeyOf`: one at a time per file.
  const downloads = yield* FiberMap.make<string>();
  const previewSlots = yield* Semaphore.make(previewFetchesAtOnce);
  // Taken for a whole image's request, and given back once its stream ends.
  const wholeSlots = yield* Semaphore.make(wholeImagesAtOnce);
  // The preview fetch out for each file, by `fileKeyOf`, which every tile
  // asking meanwhile waits for.
  const previewFetches = new Map<string, Deferred.Deferred<PreviewFetch>>();
  // Where each download of this run was saved, by `fileKeyOf`: memory only.
  const savedPaths = new Map<string, string>();
  // Whether this run's first download swept the temporary files a crash left.
  let staleDownloadsSwept = false;
  // Tokens the server answered 401 for a file: not used again by itself
  // until `Accounts` confirms them, and then only once per token, so a
  // server that refuses files while it answers the rest cannot loop (the
  // rule is `tokenDoubts.ts`). The person's own download uses them.
  const refusedTokens = new Set<string>();
  const tokenDoubts = yield* Ref.make<TokenDoubts>(noTokenDoubts);
  // How the requests of each video or sound for the window's player went
  // since its last failed play was judged, by `fileKeyOf`: `served` once
  // its bytes were answered as asked, `unreachable` once the connection
  // failed one (or cut its stream). A player asks several ranges, in any
  // order, so `unreachable` is never written over by a later `served`:
  // the doubt goes to the connection, and the tile shows its poster again.
  // A failed play is the file's own fault only after `served` alone
  // (`mediaPlayFailed`), which then starts the record afresh. Memory
  // only, one entry per file played this run.
  const mediaOutcomes = new Map<string, "served" | "unreachable">();
  // The PDFs whose bytes were handed to the window whole this run, by
  // `fileKeyOf`: only those can turn `unopenable` (`pdfOpenFailed`).
  const pdfsHanded = new Set<string>();
  // One PDF read at a time over the whole app: each holds a whole file in memory.
  const pdfSlots = yield* Semaphore.make(1);

  const publish = Effect.flatMap(Ref.get(state), (current) =>
    listener.changed(filesViewOf(current)),
  );

  /** Changes the state, and tells the window when it changed. */
  const update = (change: (current: FilesState) => FilesState) =>
    Effect.gen(function* () {
      const before = yield* Ref.get(state);
      const after = change(before);
      if (after === before) {
        return;
      }
      yield* Ref.set(state, after);
      yield* publish;
    });

  /** The session to read with for `accountId`: `signed-in`, and not refused unless the person asked. */
  const sessionFor = (accountId: string, byPerson: boolean) =>
    Effect.map(accounts.signedInSessions, (sessions) =>
      sessions.find(
        (session) =>
          session.accountId === accountId && (byPerson || !refusedTokens.has(session.token)),
      ),
    );

  /**
   * The server answered 401 for `session`'s token: not used again by
   * itself until `Accounts` confirms it, which it asks unless the token is
   * doubted already and the person did not ask (`tokenDoubts.ts`).
   */
  const refuse = (session: SignedInSession, byPerson: boolean) =>
    Effect.gen(function* () {
      const doubted = yield* Ref.modify(tokenDoubts, (doubts) => {
        const refusal = refusedOnSend(doubts, session.token);
        return [refusal.doubted, refusal.doubts] as const;
      });
      refusedTokens.add(session.token);
      if (!doubted || byPerson) {
        yield* Effect.forkIn(accounts.checkAccounts, scope);
      }
    });

  /** A read with `session`'s token was answered: the token goes on by itself again. */
  const worked = (session: SignedInSession) =>
    Effect.gen(function* () {
      refusedTokens.delete(session.token);
      yield* Ref.update(tokenDoubts, (doubts) => tokenWorked(doubts, session.token));
    });

  /**
   * Remembers what a failed read of `rendition` of `fileId` says, and what
   * the window shows for it: gone is the whole file's, waiting only that
   * rendition's, so a large view that failed never marks the tile.
   */
  const readFailed = (
    session: SignedInSession,
    fileId: string,
    rendition: FileRendition,
    failure: FileReadFailure,
  ) =>
    Effect.gen(function* () {
      const kind = classifyReadFailure(failure);
      if (kind === "gone") {
        yield* update((current) => withUnavailable(current, session.accountId, fileId));
        return "gone" as const;
      }
      yield* Effect.logWarning(`A message file could not be read: ${describeFailure(failure)}`);
      if (kind === "refused") {
        yield* refuse(session, false);
      }
      const now = yield* Clock.currentTimeMillis;
      yield* update((current) => withWaiting(current, session.accountId, fileId, rendition, now));
      return "waiting" as const;
    });

  /** The account cannot ask now (its sign-in is being checked): the picture waits. */
  const waitForSession = (accountId: string, fileId: string, rendition: FileRendition) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* update((current) => withWaiting(current, accountId, fileId, rendition, now));
      return unavailable;
    });

  /**
   * The whole image `held` from the server, streamed as it arrives; with
   * `maxSize`, only when it is at most that many bytes (a tile's picture
   * for an image with no preview, refused as its `preview` rendition),
   * else for the large view (its `image` rendition). Only once its header
   * says a size within the rendition's bound (`wholeImageMaxPixels`).
   */
  const serveWhole = (place: MessageFilePlace, held: HeldFile, maxSize: number | undefined) =>
    Effect.gen(function* () {
      const session = yield* sessionFor(place.accountId, false);
      if (session === undefined) {
        return yield* waitForSession(place.accountId, place.fileId, renditionOf(maxSize));
      }
      // The slot is given back here unless a stream took it, which gives
      // it back as it ends.
      let streaming = false;
      return yield* Effect.acquireUseRelease(
        Semaphore.take(wholeSlots, 1),
        () =>
          streamWhole(place, held, maxSize, session, () => {
            streaming = true;
          }),
        () => (streaming ? Effect.void : Semaphore.release(wholeSlots, 1).pipe(Effect.asVoid)),
      );
    });

  /** {@link serveWhole} once it holds a slot; `streams` when a stream took it. */
  const streamWhole = (
    place: MessageFilePlace,
    held: HeldFile,
    maxSize: number | undefined,
    session: SignedInSession,
    streams: () => void,
  ) =>
    Effect.gen(function* () {
      const rendition = renditionOf(maxSize);
      const opened = yield* server
        .readFile(session.token, place.workspaceId, place.channelId, place.fileId, "file")
        .pipe(Effect.result);
      if (Result.isFailure(opened)) {
        const failed = yield* readFailed(session, place.fileId, rendition, opened.failure);
        return failed === "gone" ? notFound : unavailable;
      }
      yield* worked(session);
      const body = opened.success;
      const size = held.file.size;
      // Served only as the kind the server detected, which the message and
      // the answer must both say, and with the file's length, which the
      // answer's must be when it says one.
      if (
        body.kind === null ||
        body.kind !== held.file.kind ||
        (body.size !== undefined && body.size !== size) ||
        (maxSize !== undefined && size > maxSize)
      ) {
        body.cancel();
        return notFound;
      }
      // Never decoded here: its own header must say a size the window may
      // decode, whatever the uploader said.
      const head = yield* readImageHead(body, size).pipe(Effect.result);
      if (Result.isFailure(head)) {
        const failed = yield* readFailed(session, place.fileId, rendition, head.failure);
        return failed === "gone" ? notFound : unavailable;
      }
      const imageSize = head.success.imageSize;
      if (
        imageSize === null ||
        imageSize.width * imageSize.height > wholeImageMaxPixels(rendition)
      ) {
        body.cancel();
        head.success.reader.cancel().catch(() => {});
        yield* update((current) =>
          withRefused(current, { accountId: place.accountId, fileId: place.fileId, rendition }),
        );
        return notFound;
      }
      yield* update((current) => withLoaded(current, place.accountId, place.fileId, rendition));
      streams();
      const stream = exactBody(resumedBody(body, head.success), size, () =>
        runForkHere(Semaphore.release(wholeSlots, 1)),
      );
      return { status: "ok", kind: body.kind, size, body: stream } as const;
    });

  /** One fetch of a preview from the server, kept on the disk when the cache may hold it. */
  const fetchPreviewOnce = (place: MessageFilePlace, held: HeldFile) =>
    Effect.gen(function* (): Effect.fn.Return<PreviewFetch> {
      const session = yield* sessionFor(place.accountId, false);
      if (session === undefined) {
        yield* waitForSession(place.accountId, place.fileId, "preview");
        return { kind: "unavailable" };
      }
      const read = yield* server
        .readFile(session.token, place.workspaceId, place.channelId, place.fileId, "preview")
        .pipe(Effect.flatMap(readPreviewBody), Semaphore.withPermit(previewSlots), Effect.result);
      if (Result.isFailure(read)) {
        if (read.failure instanceof PreviewRefused) {
          // Final for the run: the tile is a placeholder, and nothing asks again.
          yield* worked(session);
          yield* update((current) =>
            withRefused(current, {
              accountId: place.accountId,
              fileId: place.fileId,
              rendition: "preview",
            }),
          );
          return { kind: "not-found" };
        }
        const failed = yield* readFailed(session, place.fileId, "preview", read.failure);
        return failed === "gone" ? { kind: "not-found" } : { kind: "unavailable" };
      }
      yield* worked(session);
      const key: ChannelKey = place;
      yield* cache.savePreview(
        key,
        held.message,
        place.fileId,
        read.success.kind,
        read.success.bytes,
      );
      yield* update((current) => withLoaded(current, place.accountId, place.fileId, "preview"));
      return { kind: "ok", preview: read.success.kind, bytes: read.success.bytes };
    });

  /**
   * The preview of `held`: one fetch per file at a time, which every
   * request for it meanwhile shares. The fetch runs in the service's
   * scope, so a tile that goes away does not stop it for the others.
   */
  const fetchPreview = (place: MessageFilePlace, held: HeldFile) =>
    Effect.gen(function* () {
      const key = fileKeyOf(place.accountId, place.fileId);
      // Looked up and noted in one step, so two requests never both start one.
      const joined = yield* Effect.sync(() => {
        const out = previewFetches.get(key);
        if (out !== undefined) {
          return { deferred: out, started: false };
        }
        const deferred = Deferred.makeUnsafe<PreviewFetch>();
        previewFetches.set(key, deferred);
        return { deferred, started: true };
      });
      if (joined.started) {
        yield* Effect.forkIn(
          fetchPreviewOnce(place, held).pipe(
            Effect.catchCause(() => Effect.succeed<PreviewFetch>({ kind: "unavailable" })),
            Effect.flatMap((fetched) => Deferred.succeed(joined.deferred, fetched)),
            Effect.onInterrupt(() =>
              Deferred.succeed(joined.deferred, { kind: "unavailable" }).pipe(Effect.asVoid),
            ),
            Effect.ensuring(Effect.sync(() => previewFetches.delete(key))),
          ),
          scope,
        );
      }
      return yield* Deferred.await(joined.deferred);
    });

  const servePreview = (place: MessageFilePlace, held: HeldFile) =>
    Effect.gen(function* () {
      const key: ChannelKey = place;
      const kept = yield* cache.readPreview(key, held.message, place.fileId);
      if (kept !== undefined) {
        yield* update((current) => withLoaded(current, place.accountId, place.fileId, "preview"));
        return {
          status: "ok",
          kind: kept.kind,
          size: kept.bytes.length,
          body: kept.bytes,
        } as const;
      }
      const fetched = yield* fetchPreview(place, held);
      if (fetched.kind !== "ok") {
        return fetched.kind === "not-found" ? notFound : unavailable;
      }
      return {
        status: "ok",
        kind: fetched.preview,
        size: fetched.bytes.length,
        body: fetched.bytes,
      } as const;
    });

  const serve = (rendition: FileRendition, place: MessageFilePlace) =>
    Effect.gen(function* (): Effect.fn.Return<FileAnswer> {
      const held = yield* messages.heldFile(place, place.messageId, place.fileId);
      if (held === undefined) {
        return notFound;
      }
      const current = yield* Ref.get(state);
      // Never a file of no image kind (but a video's or a PDF's preview),
      // never one known gone, and never a picture refused for its header.
      if (
        (held.file.kind === null && rendition === "image") ||
        current.unavailable.has(fileKeyOf(place.accountId, place.fileId)) ||
        current.refused.has(renditionKeyOf(place.accountId, place.fileId, rendition))
      ) {
        return notFound;
      }
      if (rendition === "image") {
        return yield* serveWhole(place, held, undefined);
      }
      const source = previewSourceOf(held.file);
      if (source === "none") {
        return notFound;
      }
      return source === "image"
        ? yield* serveWhole(place, held, wholeImageAsPreviewMaxSize)
        : yield* servePreview(place, held);
    });

  /**
   * A video or a sound of a message on screen, for the window's player:
   * streamed from the server as it arrives, the player's range passed
   * through, kept nowhere. Only a file the message says is a video or a
   * sound, whose answer says that same kind, of the file's size.
   */
  const serveMedia = (place: MessageFilePlace, range: string | null) =>
    Effect.gen(function* (): Effect.fn.Return<MediaAnswer> {
      const held = yield* messages.heldFile(place, place.messageId, place.fileId);
      const media = held?.file.media?.kind;
      if (
        held === undefined ||
        held.file.kind !== null ||
        !isMediaKind(media) ||
        (mediaFamilyOf(media) !== "video" && mediaFamilyOf(media) !== "audio")
      ) {
        return notFound;
      }
      const current = yield* Ref.get(state);
      if (current.unavailable.has(fileKeyOf(place.accountId, place.fileId))) {
        return notFound;
      }
      const total = held.file.size;
      const asked = mediaSpanOf(range, total);
      if (asked === "unsatisfiable") {
        return { status: "unsatisfiable", total };
      }
      const outcomeKey = fileKeyOf(place.accountId, place.fileId);
      const session = yield* sessionFor(place.accountId, false);
      if (session === undefined) {
        mediaOutcomes.set(outcomeKey, "unreachable");
        return unavailable;
      }
      const opened = yield* server
        .readFile(
          session.token,
          place.workspaceId,
          place.channelId,
          place.fileId,
          "file",
          asked === "whole" ? undefined : `bytes=${asked.start}-${asked.end}`,
        )
        .pipe(Effect.result);
      if (Result.isFailure(opened)) {
        const kind = classifyReadFailure(opened.failure);
        if (kind === "gone") {
          yield* update((now) => withUnavailable(now, session.accountId, place.fileId));
          return notFound;
        }
        yield* Effect.logWarning(
          `A message file could not be played: ${describeFailure(opened.failure)}`,
        );
        if (kind === "refused") {
          yield* refuse(session, false);
        }
        mediaOutcomes.set(outcomeKey, "unreachable");
        return unavailable;
      }
      yield* worked(session);
      const body = opened.success;
      const answered = body.range;
      // The kind the message says, and exactly the bytes asked for: the
      // range asked, or the whole file when the server serves none.
      const fits =
        body.kind === null &&
        body.media === media &&
        (answered === undefined
          ? body.size === undefined || body.size === total
          : asked !== "whole" &&
            answered.total === total &&
            answered.start === asked.start &&
            answered.end === asked.end);
      if (!fits) {
        body.cancel();
        return notFound;
      }
      if (mediaOutcomes.get(outcomeKey) !== "unreachable") {
        mediaOutcomes.set(outcomeKey, "served");
      }
      return {
        status: "ok",
        kind: media,
        total,
        span: answered === undefined ? undefined : { start: answered.start, end: answered.end },
        body: mediaBody(
          body,
          answered === undefined ? total : answered.end - answered.start + 1,
          () => mediaOutcomes.set(outcomeKey, "unreachable"),
        ),
      };
    });

  /**
   * The PDF file at `place` and its media kind and size, while `Messages`
   * holds its message on screen and the message says it is a PDF of a
   * size that can be read whole (`pdfOpensInReader`: at most
   * `mediaSourceMaxSize`); `undefined` otherwise.
   */
  const heldPdf = (place: MessageFilePlace) =>
    Effect.map(messages.heldFile(place, place.messageId, place.fileId), (held) => {
      const media = held?.file.media?.kind;
      return held === undefined ||
        held.file.kind !== null ||
        !isMediaKind(media) ||
        mediaFamilyOf(media) !== "pdf" ||
        !pdfOpensInReader(held.file.size)
        ? undefined
        : { media, size: held.file.size };
    });

  /**
   * The whole PDF of a message on screen, for the window's reader: read
   * into memory, of exactly the file's size, and handed over; never
   * written anywhere. Only a file the message says is a PDF, whose answer
   * says that same kind. The person opened it, so a token refused before
   * is tried again (as a download is).
   */
  const readPdf = (place: MessageFilePlace) =>
    Effect.gen(function* (): Effect.fn.Return<MessagePdfAnswer> {
      const held = yield* heldPdf(place);
      if (held === undefined) {
        return { status: "unavailable" };
      }
      const { media, size } = held;
      const key = fileKeyOf(place.accountId, place.fileId);
      if ((yield* Ref.get(state)).unavailable.has(key)) {
        return { status: "gone" };
      }
      const session = yield* sessionFor(place.accountId, true);
      if (session === undefined) {
        return { status: "unavailable" };
      }
      return yield* Semaphore.withPermit(pdfSlots)(
        Effect.gen(function* (): Effect.fn.Return<MessagePdfAnswer> {
          // A read before this one may have taken long: the reader may be
          // closed and the message gone meanwhile.
          if ((yield* heldPdf(place)) === undefined) {
            return { status: "unavailable" };
          }
          const opened = yield* server
            .readFile(session.token, place.workspaceId, place.channelId, place.fileId, "file")
            .pipe(Effect.result);
          if (Result.isFailure(opened)) {
            const kind = classifyReadFailure(opened.failure);
            if (kind === "gone") {
              yield* update((now) => withUnavailable(now, session.accountId, place.fileId));
              return { status: "gone" };
            }
            yield* Effect.logWarning(`A PDF could not be read: ${describeFailure(opened.failure)}`);
            if (kind === "refused") {
              yield* refuse(session, true);
            }
            return { status: "unavailable" };
          }
          yield* worked(session);
          const body = opened.success;
          if (
            body.kind !== null ||
            body.media !== media ||
            body.range !== undefined ||
            (body.size !== undefined && body.size !== size)
          ) {
            body.cancel();
            yield* Effect.logWarning("A PDF could not be read: the answer was not the file.");
            return { status: "unavailable" };
          }
          const bytes = yield* readWholeBody(body, size).pipe(Effect.result);
          if (Result.isFailure(bytes)) {
            yield* Effect.logWarning("A PDF could not be read: it did not arrive whole.");
            return { status: "unavailable" };
          }
          pdfsHanded.add(key);
          return { status: "ok", bytes: bytes.success };
        }),
      );
    });

  /**
   * Writes where the download of `fileId` stands: the one way a download's
   * status is set, whoever sets it (a press, the download's own steps).
   */
  const setDownload = (
    accountId: string,
    fileId: string,
    size: number,
    status: FileDownloadStatus,
    received: number,
    savedName?: string,
  ) =>
    update((current) =>
      withDownload(current, {
        accountId,
        fileId,
        size,
        status,
        received,
        ...(savedName === undefined ? {} : { savedName }),
      }),
    );

  /**
   * Sends one download's progress to the window, at most every
   * `downloadProgressInterval`: a message file's or a Slack file's, read
   * from the state by `read` and written back by `write`. Progress only
   * moves forward, and only while the download is on its way.
   */
  const progressOf = <D extends { readonly status: string; readonly received: number }>(
    size: number,
    read: (current: FilesState) => D | undefined,
    write: (current: FilesState, download: D) => FilesState,
  ) => {
    // When the window was last sent this download's progress.
    let lastPush = 0;
    return (received: number) => {
      const now = Date.now();
      if (now - lastPush < downloadProgressInterval && received < size) {
        return;
      }
      lastPush = now;
      runForkHere(
        update((current) => {
          const download = read(current);
          return download === undefined ||
            download.status !== "downloading" ||
            download.received >= received
            ? current
            : write(current, { ...download, received });
        }),
      );
    };
  };

  /**
   * The Downloads folder for a download, sweeping at the run's first one
   * the temporary files a crash left; `undefined` when the system names none.
   */
  const downloadsFolderForRun = Effect.gen(function* () {
    const folder = yield* downloadsFolder.folder;
    if (folder === undefined) {
      yield* Effect.logWarning("A file could not be downloaded: the system names no folder.");
      return undefined;
    }
    if (!staleDownloadsSwept) {
      staleDownloadsSwept = true;
      // The files' times are the wall clock's.
      yield* Effect.forkIn(
        Effect.promise(() => removeStaleDownloads(folder, Date.now())),
        scope,
      );
    }
    return folder;
  });

  /**
   * Writes `body` of exactly `size` bytes into `folder` under a safe name
   * made from `name` (`writeDownload`): marked quarantined before it takes
   * its name, and never saved once `accountId` is signed out or removed,
   * or the download stopped.
   */
  const saveDownload = (input: {
    readonly accountId: string;
    readonly folder: string;
    readonly name: string;
    readonly size: number;
    readonly body: FileBody;
    readonly progress: (received: number) => void;
  }) =>
    Effect.promise((signal) => {
      // Stopped (the account signed out): the body ends, and the
      // temporary file goes.
      signal.addEventListener("abort", input.body.cancel);
      return writeDownload({
        folder: input.folder,
        name: safeDownloadName(input.name),
        size: input.size,
        body: input.body.body,
        progress: input.progress,
        beforePlacing: (temporary) =>
          runPromiseHere(downloadsFolder.markDownloaded(temporary)).then((marked) => {
            if (!marked) {
              throw new Error("not marked");
            }
          }),
        // Signed out (or removed) while it was written: never saved.
        stillWanted: () =>
          signal.aborted ? Promise.resolve(false) : runPromiseHere(isShownAccount(input.accountId)),
      });
    });

  const runDownload = (place: MessageFilePlace, held: HeldFile, session: SignedInSession) =>
    Effect.gen(function* () {
      const size = held.file.size;
      const setStatus = (status: FileDownloadStatus, received: number, savedName?: string) =>
        setDownload(place.accountId, place.fileId, size, status, received, savedName);
      yield* setStatus("downloading", 0);
      const folder = yield* downloadsFolderForRun;
      if (folder === undefined) {
        return yield* setStatus("failed", 0);
      }
      const opened = yield* server
        .readFile(session.token, place.workspaceId, place.channelId, place.fileId, "file")
        .pipe(Effect.result);
      if (Result.isFailure(opened)) {
        const kind = classifyReadFailure(opened.failure);
        if (kind === "gone") {
          yield* update((current) => withUnavailable(current, place.accountId, place.fileId));
          return yield* setStatus("gone", 0);
        }
        yield* Effect.logWarning(
          `A file could not be downloaded: ${describeFailure(opened.failure)}`,
        );
        if (opened.failure instanceof NotSignedIn) {
          yield* refuse(session, true);
        }
        return yield* setStatus("failed", 0);
      }
      yield* worked(session);
      const body = opened.success;
      // A proxy may drop the length: then the bytes written must add up to it.
      if (body.size !== undefined && body.size !== size) {
        body.cancel();
        yield* Effect.logWarning(
          "A file could not be downloaded: its length was not the one sent.",
        );
        return yield* setStatus("failed", 0);
      }
      const outcome = yield* saveDownload({
        accountId: place.accountId,
        folder,
        name: held.file.name,
        size,
        body,
        progress: progressOf(
          size,
          (current) => current.downloads.get(fileKeyOf(place.accountId, place.fileId)),
          withDownload,
        ),
      });
      if (!outcome.ok) {
        yield* Effect.logWarning(`A file could not be downloaded (${outcome.problem}).`);
        return yield* setStatus("failed", 0);
      }
      // The latest copy: what Show in Finder shows, and what it is named for.
      savedPaths.set(fileKeyOf(place.accountId, place.fileId), outcome.path);
      yield* setStatus("done", size, path.basename(outcome.path));
      return yield* downloadsFolder.showInFolder(outcome.path);
    });

  /**
   * Writes where the download of a Slack file stands: the one way its
   * status is set.
   */
  const setSlackDownload = (
    place: SlackFilePlaceView,
    size: number,
    status: SlackFileDownloadStatus,
    received: number,
    /** For `done`, the copy's name; for `later`, the wait the server answered. */
    extra: { readonly savedName?: string; readonly retryAfterSeconds?: number } = {},
  ) =>
    update((current) =>
      withSlackDownload(current, {
        accountId: place.accountId,
        messageId: place.messageId,
        position: place.position,
        size,
        status,
        received,
        ...(extra.savedName === undefined ? {} : { savedName: extra.savedName }),
        ...(extra.retryAfterSeconds === undefined
          ? {}
          : { retryAfterSeconds: extra.retryAfterSeconds }),
      }),
    );

  const runSlackDownload = (
    place: SlackFilePlaceView,
    held: HeldSlackFile,
    session: SignedInSession,
  ) =>
    Effect.gen(function* () {
      const heldSize = held.size ?? 0;
      yield* setSlackDownload(place, heldSize, "downloading", 0);
      const folder = yield* downloadsFolderForRun;
      if (folder === undefined) {
        return yield* setSlackDownload(place, heldSize, "failed", 0);
      }
      const opened = yield* server
        .readSlackFile(
          session.token,
          place.workspaceId,
          place.channelId,
          place.messageId,
          place.position,
        )
        .pipe(Effect.result);
      if (Result.isFailure(opened)) {
        const status = slackDownloadStatusOf(opened.failure);
        if (status === "failed" || status === "refused") {
          yield* Effect.logWarning(
            `A Slack file could not be downloaded: ${describeFailure(opened.failure)}`,
          );
        }
        if (status === "refused") {
          yield* refuse(session, true);
        }
        return yield* setSlackDownload(
          place,
          heldSize,
          status === "refused" ? "failed" : status,
          0,
          opened.failure instanceof SlackFileTryLater
            ? { retryAfterSeconds: opened.failure.retryAfterSeconds }
            : {},
        );
      }
      yield* worked(session);
      const body = opened.success;
      // The server's length is the file's; with none (a proxy dropped it),
      // Slack's word from the message, which the bytes must add up to.
      const size = body.size ?? held.size ?? undefined;
      if (size === undefined || !Number.isSafeInteger(size) || size < 0) {
        body.cancel();
        yield* Effect.logWarning("A Slack file could not be downloaded: its length is not known.");
        return yield* setSlackDownload(place, heldSize, "failed", 0);
      }
      yield* setSlackDownload(place, size, "downloading", 0);
      const outcome = yield* saveDownload({
        accountId: place.accountId,
        folder,
        name: held.name,
        size,
        body,
        progress: progressOf(
          size,
          (current) =>
            current.slackDownloads.get(
              slackDownloadKeyOf(place.accountId, place.messageId, place.position),
            ),
          withSlackDownload,
        ),
      });
      if (!outcome.ok) {
        yield* Effect.logWarning(`A Slack file could not be downloaded (${outcome.problem}).`);
        return yield* setSlackDownload(place, size, "failed", 0);
      }
      savedPaths.set(
        slackFiberKeyOf(place.accountId, place.messageId, place.position),
        outcome.path,
      );
      yield* setSlackDownload(place, size, "done", size, {
        savedName: path.basename(outcome.path),
      });
      return yield* downloadsFolder.showInFolder(outcome.path);
    });

  const downloadSlackFile = (place: SlackFilePlaceView) =>
    Effect.gen(function* () {
      const key = slackFiberKeyOf(place.accountId, place.messageId, place.position);
      if (yield* FiberMap.has(downloads, key)) {
        return;
      }
      const held = yield* messages.heldSlackFile(place, place.messageId, place.position);
      if (held === undefined) {
        yield* Effect.logWarning(
          "The window asked to download a Slack file it does not show; nothing was done.",
        );
        return;
      }
      // The person asked: a token refused by itself is tried all the same.
      const session = yield* sessionFor(place.accountId, true);
      if (session === undefined) {
        yield* setSlackDownload(place, held.size ?? 0, "failed", 0);
        return;
      }
      yield* FiberMap.run(downloads, key, runSlackDownload(place, held, session), {
        onlyIfMissing: true,
      });
    });

  const downloadFile = (place: MessageFilePlace) =>
    Effect.gen(function* () {
      const key = fileKeyOf(place.accountId, place.fileId);
      if (yield* FiberMap.has(downloads, key)) {
        return;
      }
      const held = yield* messages.heldFile(place, place.messageId, place.fileId);
      if (held === undefined) {
        yield* Effect.logWarning(
          "The window asked to download a file it does not show; nothing was done.",
        );
        return;
      }
      const setStatus = (status: FileDownloadStatus) =>
        setDownload(place.accountId, place.fileId, held.file.size, status, 0);
      if ((yield* Ref.get(state)).unavailable.has(key)) {
        yield* setStatus("gone");
        return;
      }
      // The person asked: a token refused by itself is tried all the same.
      const session = yield* sessionFor(place.accountId, true);
      if (session === undefined) {
        yield* setStatus("failed");
        return;
      }
      yield* FiberMap.run(downloads, key, runDownload(place, held, session), {
        onlyIfMissing: true,
      });
    });

  /** Whether `accountId` is an account the window shows: not signed out, not removed. */
  const isShownAccount = (accountId: string) =>
    Effect.map(accounts.view, (view) =>
      view.accounts.some((account) => account.id === accountId && account.status !== "signed-out"),
    );

  /**
   * A refused token confirmed again goes on by itself, once
   * (`followRefusals`). Run inside every accounts change, not later, so a
   * check that ends quickly is never missed.
   */
  const followTokens = Effect.gen(function* () {
    const signedIn = new Set((yield* accounts.signedInSessions).map((session) => session.token));
    const confirmed = yield* Ref.modify(tokenDoubts, (doubts) => {
      const followed = followRefusals(doubts, refusedTokens, signedIn);
      return [followed.confirmed, followed.doubts] as const;
    });
    for (const token of confirmed) {
      refusedTokens.delete(token);
    }
  });

  /** Follows the accounts: one signed out or removed is forgotten, its downloads stopped. */
  const accountsChanged = Effect.gen(function* () {
    const { accounts: listed } = yield* accounts.view;
    const shown = new Set(
      listed.filter((account) => account.status !== "signed-out").map((account) => account.id),
    );
    const current = yield* Ref.get(state);
    for (const [key, download] of current.downloads) {
      if (!shown.has(download.accountId)) {
        yield* FiberMap.remove(downloads, key);
        savedPaths.delete(key);
      }
    }
    for (const download of current.slackDownloads.values()) {
      if (!shown.has(download.accountId)) {
        const key = slackFiberKeyOf(download.accountId, download.messageId, download.position);
        yield* FiberMap.remove(downloads, key);
        savedPaths.delete(key);
      }
    }
    for (const key of mediaOutcomes.keys()) {
      if (!shown.has(accountOfFileKey(key))) {
        mediaOutcomes.delete(key);
      }
    }
    for (const key of pdfsHanded) {
      if (!shown.has(accountOfFileKey(key))) {
        pdfsHanded.delete(key);
      }
    }
    yield* update((files) => withoutAccounts(files, (accountId) => !shown.has(accountId)));
  });

  /** The server answered `accountId`: its pictures that waited long enough load again. */
  const serverAnswered = (accountId: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* update((current) =>
        withRetried(
          current,
          (entry) => entry.accountId === accountId && now - entry.since >= fileRetryPause,
        ),
      );
    });

  yield* accounts.follow(
    followTokens.pipe(Effect.andThen(Effect.forkIn(accountsChanged, scope)), Effect.asVoid),
  );
  yield* messages.followReachable((accountId) =>
    Effect.forkIn(serverAnswered(accountId), scope).pipe(Effect.asVoid),
  );

  return MessageFiles.of({
    view: Effect.map(Ref.get(state), filesViewOf),
    serve,
    serveMedia,
    readPdf,
    pdfOpenFailed: (accountId, fileId, reason) =>
      Effect.suspend(() =>
        // Only a PDF whose bytes were handed whole: anything else was
        // never read here, and is no judgment of the file.
        pdfsHanded.has(fileKeyOf(accountId, fileId))
          ? update((current) => withUnopenable(current, { accountId, fileId, reason }))
          : Effect.void,
      ),
    downloadFile,
    showDownloadedFile: (accountId, fileId) =>
      Effect.gen(function* () {
        const saved = savedPaths.get(fileKeyOf(accountId, fileId));
        if (saved !== undefined) {
          yield* downloadsFolder.showInFolder(saved);
        }
      }),
    downloadSlackFile,
    showDownloadedSlackFile: (accountId, messageId, position) =>
      Effect.gen(function* () {
        const saved = savedPaths.get(slackFiberKeyOf(accountId, messageId, position));
        if (saved !== undefined) {
          yield* downloadsFolder.showInFolder(saved);
        }
      }),
    retryFile: (accountId, fileId) =>
      update((current) =>
        withRetried(current, (entry) => entry.accountId === accountId && entry.fileId === fileId),
      ),
    mediaPlayFailed: (accountId, fileId) =>
      Effect.suspend(() => {
        // Only a file whose bytes were served as asked, with no failed or
        // cut request since the last judgment: anything else failed for
        // the connection, or was never asked of the server at all.
        const key = fileKeyOf(accountId, fileId);
        const outcome = mediaOutcomes.get(key);
        mediaOutcomes.delete(key);
        return outcome === "served"
          ? update((current) => withUnplayable(current, accountId, fileId))
          : Effect.void;
      }),
  });
});

export class MessageFiles extends Context.Service<
  MessageFiles,
  {
    readonly view: Effect.Effect<MessageFilesView>;
    /**
     * What the window's scheme answers for `rendition` of the file at
     * `place` (see the top of this file): never fails.
     */
    serve(rendition: FileRendition, place: MessageFilePlace): Effect.Effect<FileAnswer>;
    /** A video or a sound for the window's player, `range` its `range` header (`serveMedia`). */
    serveMedia(place: MessageFilePlace, range: string | null): Effect.Effect<MediaAnswer>;
    /** A PDF's whole bytes for the window's reader, in memory only (`readPdf`): never fails. */
    readPdf(place: MessageFilePlace): Effect.Effect<MessagePdfAnswer>;
    /**
     * The window's reader could not open the PDF: `unopenable` for the run,
     * for `reason`, when its bytes were handed whole, else nothing.
     */
    pdfOpenFailed(
      accountId: string,
      fileId: string,
      reason: PdfUnopenableReason,
    ): Effect.Effect<void>;
    /**
     * Saves the file at `place` to the Downloads folder and shows it in
     * Finder; nothing while its download is out already.
     */
    downloadFile(place: MessageFilePlace): Effect.Effect<void>;
    /** Shows this run's download of the file in Finder again. */
    showDownloadedFile(accountId: string, fileId: string): Effect.Effect<void>;
    /**
     * Saves the Slack file left in Slack at `place` to the Downloads
     * folder, streamed from Slack through the server, and shows it in
     * Finder; nothing while its download is out already.
     */
    downloadSlackFile(place: SlackFilePlaceView): Effect.Effect<void>;
    /** Shows this run's download of that Slack file in Finder again. */
    showDownloadedSlackFile(
      accountId: string,
      messageId: string,
      position: number,
    ): Effect.Effect<void>;
    /** Try again: the file's picture that waited for the connection loads again now. */
    retryFile(accountId: string, fileId: string): Effect.Effect<void>;
    /**
     * The window's player failed to play the file: `unplayable` for the
     * run when its bytes were served whole, else nothing (see the top of
     * `messageFileLists.ts`).
     */
    mediaPlayFailed(accountId: string, fileId: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/MessageFiles") {
  static readonly layer = Layer.effect(MessageFiles, makeMessageFiles);
}
