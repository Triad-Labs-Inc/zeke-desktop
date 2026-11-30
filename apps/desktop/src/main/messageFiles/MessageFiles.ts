import {
  type FileRendition,
  type MessageFilePlace,
  type MessageFilesView,
  NotSignedIn,
  previewSourceOf,
  wholeImageAsPreviewMaxSize,
  wholeImageMaxPixels,
} from "@zeke/shared";
import {
  type FileKind,
  filePreviewMaxSize,
  isPreviewKind,
  type PreviewKind,
} from "@zeke/shared/messageFileRules";
import {
  Clock,
  Context,
  Deferred,
  Effect,
  FiberMap,
  Layer,
  Ref,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { imageHeaderBytes, type ImageSize, imageSizeOf } from "@zeke/shared/imageSizes";
import path from "node:path";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import type { ChannelKey } from "../channelKey.ts";
import { Messages } from "../messages/Messages.ts";
import type { HeldFile } from "../messages/messagesState.ts";
import { type FileBody, type FileReadFailure, ServerApi, ServerUnreachable } from "../ServerApi.ts";
import {
  followRefusals,
  noTokenDoubts,
  refusedOnSend,
  type TokenDoubts,
  tokenWorked,
} from "../tokenDoubts.ts";
import { nextChunk, removeStaleDownloads, writeDownload } from "./downloadFiles.ts";
import {
  bodyStallMillis,
  downloadProgressInterval,
  type FilesState,
  filesViewOf,
  fileKeyOf,
  fileRetryPause,
  refusedKeyOf,
  noFiles,
  isDrawablePreview,
  previewBodyTimeout,
  previewFetchesAtOnce,
  safeDownloadName,
  withDownload,
  withLoaded,
  withoutAccounts,
  withRefused,
  withRetried,
  withUnavailable,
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
 *   ({@link readImageHead}), says a size within the rendition's bound
 *   (`wholeImageMaxPixels`): the uploader's width and height are claims,
 *   and may be missing. One that says none or more is `refused` for the
 *   run, and the stream goes on from the bytes read, with no second
 *   request.
 * - A download streams to the Downloads folder (`downloadFiles.ts`), one
 *   per file at a time, then shows in Finder; it is never opened. On
 *   macOS one that cannot be marked quarantined fails, and nothing is
 *   saved: a script saved unmarked would run with no Gatekeeper prompt.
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

const notFound: FileAnswer = { status: "not-found" };
const unavailable: FileAnswer = { status: "unavailable" };

/** How a fetch of a preview ended, for every tile that waited for it. */
type PreviewFetch =
  | { readonly kind: "ok"; readonly preview: PreviewKind; readonly bytes: Uint8Array }
  | { readonly kind: "not-found" }
  | { readonly kind: "unavailable" };

/**
 * A preview whose own header says no size, or more than the window may
 * decode (`isDrawablePreview`): the same bytes would come again, so it is
 * refused for the run, never waited for.
 */
class PreviewRefused extends Schema.TaggedError<
  PreviewRefused,
  { readonly brand: unique symbol }
>()("PreviewRefused", {}) {}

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
 * The whole body of a preview, at most `filePreviewMaxSize` bytes of one
 * of the preview kinds as the server's `content-type` names it, exactly
 * as many as its `content-length` says when it says (a proxy may drop
 * it); any other answer is unexpected, and the body is cancelled.
 */
const readPreviewBody = (body: FileBody) =>
  Effect.gen(function* () {
    const kind = body.kind;
    if (
      !isPreviewKind(kind) ||
      body.size === 0 ||
      (body.size !== undefined && body.size > filePreviewMaxSize)
    ) {
      body.cancel();
      return yield* new ServerUnreachable({ reason: "unexpected-answer" });
    }
    const limit = body.size ?? filePreviewMaxSize;
    const bytes = yield* Effect.tryPromise({
      try: async () => {
        const reader = body.body.getReader();
        const chunks: Array<Uint8Array> = [];
        let received = 0;
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) {
            break;
          }
          if (received + chunk.value.length > limit) {
            await reader.cancel();
            throw new Error("longer than said");
          }
          chunks.push(chunk.value);
          received += chunk.value.length;
        }
        if (received === 0 || (body.size !== undefined && received !== body.size)) {
          throw new Error("shorter than said");
        }
        const joined = new Uint8Array(received);
        let at = 0;
        for (const chunk of chunks) {
          joined.set(chunk, at);
          at += chunk.length;
        }
        return joined;
      },
      catch: () => new ServerUnreachable({ reason: "network" }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: previewBodyTimeout,
        orElse: () => Effect.fail(new ServerUnreachable({ reason: "timeout" })),
      }),
      Effect.onError(() => Effect.sync(body.cancel)),
    );
    // Never decoded here: its header must say a size the window may decode.
    if (!isDrawablePreview(imageSizeOf(bytes))) {
      return yield* new PreviewRefused();
    }
    return { kind, bytes };
  });

/**
 * A whole image's body as the window's `<img>` reads it: exactly `size`
 * bytes (the file's, from its message), else it breaks, so a body a proxy
 * cut short, compressed or lengthened never passes for the picture. It
 * breaks too once the server sends nothing for {@link bodyStallMillis},
 * or the window reads nothing for as long, so a stream never holds its
 * slot for good. `ended` runs once, however it ends.
 */
export const exactBody = (
  body: FileBody,
  size: number,
  ended: () => void,
  stallMillis = bodyStallMillis,
): ReadableStream<Uint8Array> => {
  const reader = body.body.getReader();
  let received = 0;
  let over = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    clearTimeout(idle);
    if (!over) {
      over = true;
      ended();
    }
  };
  const stop = () => {
    body.cancel();
    reader.cancel().catch(() => {});
    end();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      idle = setTimeout(() => {
        stop();
        controller.error(new Error("The picture was not read."));
      }, stallMillis);
    },
    async pull(controller) {
      clearTimeout(idle);
      try {
        const chunk = await nextChunk(reader, stallMillis);
        if (chunk.done) {
          if (received !== size) {
            throw new Error("shorter than said");
          }
          end();
          controller.close();
          return;
        }
        received += chunk.value.length;
        if (received > size) {
          throw new Error("longer than said");
        }
        controller.enqueue(chunk.value);
      } catch {
        stop();
        controller.error(new Error("The picture did not arrive whole."));
        return;
      }
      // The window reads on, or the stream stops.
      idle = setTimeout(() => {
        stop();
        controller.error(new Error("The picture was not read."));
      }, stallMillis);
    },
    cancel: stop,
  });
};

/** What {@link readImageHead} read of a whole image's stream before it answers. */
interface ImageHead {
  /** The size the image's own header says, or `null` for none in what was read. */
  readonly imageSize: ImageSize | null;
  /** The bytes read, in order: the stream goes on after them. */
  readonly chunks: ReadonlyArray<Uint8Array>;
  /** Whether the stream ended within them. */
  readonly done: boolean;
  /** Reads on after them. */
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
}

/**
 * Reads the first bytes of a whole image's body until its header says a
 * size (`imageSizeOf`), at most `imageHeaderBytes` (or the file's `size`,
 * when smaller) or the stream's end, each chunk within `stallMillis`.
 * Fails as the connection when the stream breaks or stalls; the body is
 * then cancelled.
 */
export const readImageHead = (body: FileBody, size: number, stallMillis = bodyStallMillis) =>
  Effect.tryPromise({
    try: async (): Promise<ImageHead> => {
      const reader = body.body.getReader();
      const chunks: Array<Uint8Array> = [];
      const enough = Math.min(imageHeaderBytes, size);
      let head = new Uint8Array(0);
      while (true) {
        const imageSize = imageSizeOf(head);
        if (imageSize !== null || head.length >= enough) {
          return { imageSize, chunks, done: false, reader };
        }
        const chunk = await nextChunk(reader, stallMillis);
        if (chunk.done) {
          return { imageSize: null, chunks, done: true, reader };
        }
        chunks.push(chunk.value);
        // Only up to the header's bound is joined, so this stays small.
        const joined = new Uint8Array(Math.min(head.length + chunk.value.length, enough));
        joined.set(head);
        joined.set(chunk.value.subarray(0, joined.length - head.length), head.length);
        head = joined;
      }
    },
    catch: () => new ServerUnreachable({ reason: "network" }),
  }).pipe(Effect.onError(() => Effect.sync(body.cancel)));

/** The body `head` came from, whole again: the bytes read, then the rest of the stream. */
const resumedBody = (body: FileBody, head: ImageHead): FileBody => ({
  ...body,
  body: new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of head.chunks) {
        controller.enqueue(chunk);
      }
      if (head.done) {
        controller.close();
      }
    },
    async pull(controller) {
      const chunk = await head.reader.read();
      if (chunk.done) {
        controller.close();
      } else {
        controller.enqueue(chunk.value);
      }
    },
    cancel: () => head.reader.cancel(),
  }),
});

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

  /** Remembers what a failed read of `fileId` says, and what the window shows for it. */
  const readFailed = (session: SignedInSession, fileId: string, failure: FileReadFailure) =>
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
      yield* update((current) => withWaiting(current, session.accountId, fileId, now));
      return "waiting" as const;
    });

  /** The account cannot ask now (its sign-in is being checked): the picture waits. */
  const waitForSession = (accountId: string, fileId: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* update((current) => withWaiting(current, accountId, fileId, now));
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
        return yield* waitForSession(place.accountId, place.fileId);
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
      const opened = yield* server
        .readFile(session.token, place.workspaceId, place.channelId, place.fileId, "file")
        .pipe(Effect.result);
      if (Result.isFailure(opened)) {
        const failed = yield* readFailed(session, place.fileId, opened.failure);
        return failed === "gone" ? notFound : unavailable;
      }
      yield* worked(session);
      const body = opened.success;
      const size = held.file.size;
      const rendition: FileRendition = maxSize === undefined ? "image" : "preview";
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
        const failed = yield* readFailed(session, place.fileId, head.failure);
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
      yield* update((current) => withLoaded(current, place.accountId, place.fileId));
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
        yield* waitForSession(place.accountId, place.fileId);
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
        const failed = yield* readFailed(session, place.fileId, read.failure);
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
      yield* update((current) => withLoaded(current, place.accountId, place.fileId));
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
        yield* update((current) => withLoaded(current, place.accountId, place.fileId));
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
      // Never a file of no image kind, never one known gone, and never a
      // picture refused for its header.
      if (
        held.file.kind === null ||
        current.unavailable.has(fileKeyOf(place.accountId, place.fileId)) ||
        current.refused.has(refusedKeyOf(place.accountId, place.fileId, rendition))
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

  /** Sends one download's progress to the window, at most every `downloadProgressInterval`. */
  const progressOf = (place: MessageFilePlace, size: number) => {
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
          const download = current.downloads.get(fileKeyOf(place.accountId, place.fileId));
          return download?.status !== "downloading" || download.received >= received
            ? current
            : withDownload(current, { ...download, received });
        }),
      );
    };
  };

  const runDownload = (place: MessageFilePlace, held: HeldFile, session: SignedInSession) =>
    Effect.gen(function* () {
      const size = held.file.size;
      const base = { accountId: place.accountId, fileId: place.fileId, size };
      const setStatus = (status: "downloading" | "done" | "failed" | "gone", received: number) =>
        update((current) => withDownload(current, { ...base, status, received }));
      yield* setStatus("downloading", 0);
      const folder = yield* downloadsFolder.folder;
      if (folder === undefined) {
        yield* Effect.logWarning("A file could not be downloaded: the system names no folder.");
        return yield* setStatus("failed", 0);
      }
      if (!staleDownloadsSwept) {
        staleDownloadsSwept = true;
        // The files' times are the wall clock's.
        yield* Effect.forkIn(
          Effect.promise(() => removeStaleDownloads(folder, Date.now())),
          scope,
        );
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
      const outcome = yield* Effect.promise((signal) => {
        // Stopped (the account signed out): the body ends, and the
        // temporary file goes.
        signal.addEventListener("abort", body.cancel);
        return writeDownload({
          folder,
          name: safeDownloadName(held.file.name),
          size,
          body: body.body,
          progress: progressOf(place, size),
          beforePlacing: (temporary) =>
            runPromiseHere(downloadsFolder.markDownloaded(temporary)).then((marked) => {
              if (!marked) {
                throw new Error("not marked");
              }
            }),
          // Signed out (or removed) while it was written: never saved.
          stillWanted: () =>
            signal.aborted
              ? Promise.resolve(false)
              : runPromiseHere(isShownAccount(place.accountId)),
        });
      });
      if (!outcome.ok) {
        yield* Effect.logWarning(`A file could not be downloaded (${outcome.problem}).`);
        return yield* setStatus("failed", 0);
      }
      // The latest copy: what Show in Finder shows, and what it is named for.
      savedPaths.set(fileKeyOf(place.accountId, place.fileId), outcome.path);
      yield* update((current) =>
        withDownload(current, {
          ...base,
          status: "done",
          received: size,
          savedName: path.basename(outcome.path),
        }),
      );
      return yield* downloadsFolder.showInFolder(outcome.path);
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
      const base = { accountId: place.accountId, fileId: place.fileId, size: held.file.size };
      if ((yield* Ref.get(state)).unavailable.has(key)) {
        yield* update((current) => withDownload(current, { ...base, status: "gone", received: 0 }));
        return;
      }
      // The person asked: a token refused by itself is tried all the same.
      const session = yield* sessionFor(place.accountId, true);
      if (session === undefined) {
        yield* update((current) =>
          withDownload(current, { ...base, status: "failed", received: 0 }),
        );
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
    downloadFile,
    showDownloadedFile: (accountId, fileId) =>
      Effect.gen(function* () {
        const saved = savedPaths.get(fileKeyOf(accountId, fileId));
        if (saved !== undefined) {
          yield* downloadsFolder.showInFolder(saved);
        }
      }),
    retryFile: (accountId, fileId) =>
      update((current) =>
        withRetried(current, (entry) => entry.accountId === accountId && entry.fileId === fileId),
      ),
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
    /**
     * Saves the file at `place` to the Downloads folder and shows it in
     * Finder; nothing while its download is out already.
     */
    downloadFile(place: MessageFilePlace): Effect.Effect<void>;
    /** Shows this run's download of the file in Finder again. */
    showDownloadedFile(accountId: string, fileId: string): Effect.Effect<void>;
    /** Try again: the file's picture that waited for the connection loads again now. */
    retryFile(accountId: string, fileId: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/MessageFiles") {
  static readonly layer = Layer.effect(MessageFiles, makeMessageFiles);
}
