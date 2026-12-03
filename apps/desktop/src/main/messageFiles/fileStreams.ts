import { imageHeaderBytes, type ImageSize, imageSizeOf } from "@zeke/shared/imageSizes";
import { filePreviewMaxSize, isPreviewKind } from "@zeke/shared/messageFileRules";
import { Effect, Schema } from "effect";
import { type FileBody, ServerUnreachable } from "../ServerApi.ts";
import { nextChunk } from "./downloadFiles.ts";
import { bodyStallMillis, isDrawablePreview, previewBodyTimeout } from "./messageFileLists.ts";

/**
 * How `MessageFiles.ts` reads the body of a file the server answered: a
 * preview whole and bounded ({@link readPreviewBody}), a whole image's
 * first bytes until its header says a size ({@link readImageHead}), the
 * rest after them ({@link resumedBody}), and the stream the window's
 * `<img>` reads, exactly the file's size ({@link exactBody}). Plain
 * streams and one Effect each; the service decides what to do with them.
 */

/**
 * A preview whose own header says no size, or more than the window may
 * decode (`isDrawablePreview`): the same bytes would come again, so it is
 * refused for the run, never waited for.
 */
export class PreviewRefused extends Schema.TaggedError<
  PreviewRefused,
  { readonly brand: unique symbol }
>()("PreviewRefused", {}) {}

/**
 * The whole body of a preview, at most `filePreviewMaxSize` bytes of one
 * of the preview kinds as the server's `content-type` names it, exactly
 * as many as its `content-length` says when it says (a proxy may drop
 * it); any other answer is unexpected, and the body is cancelled.
 */
export const readPreviewBody = (body: FileBody) =>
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
export interface ImageHead {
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
export const resumedBody = (body: FileBody, head: ImageHead): FileBody => ({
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

/**
 * A video's or a sound's body as the window's `<video>` or `<audio>` reads
 * it: exactly `length` bytes (the range asked for, or the whole file),
 * else it breaks, as {@link exactBody} does. Unlike a picture's, it waits
 * as long as the window does: a paused player stops reading, and the
 * player itself drops the request when it no longer wants the bytes,
 * which cancels the server's read. No slot is held for it. `onCut` hears
 * a body that broke (shorter or longer than said, or the read failed), not
 * one the player cancelled.
 */
export const mediaBody = (
  body: FileBody,
  length: number,
  onCut: () => void = () => {},
): ReadableStream<Uint8Array> => {
  const reader = body.body.getReader();
  let received = 0;
  // The player dropping the request (a seek, the tile closed) is no cut,
  // though the read it leaves waiting then fails.
  let cancelled = false;
  const stop = () => {
    body.cancel();
    reader.cancel().catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          if (received !== length) {
            throw new Error("shorter than said");
          }
          controller.close();
          return;
        }
        received += chunk.value.length;
        if (received > length) {
          throw new Error("longer than said");
        }
        controller.enqueue(chunk.value);
      } catch {
        stop();
        if (!cancelled) {
          onCut();
        }
        controller.error(new Error("The file did not arrive whole."));
      }
    },
    cancel: () => {
      cancelled = true;
      stop();
    },
  });
};

/**
 * A whole file's body read into memory, for the window's PDF reader:
 * exactly `size` bytes (the file's, from its message), each chunk within
 * `stallMillis`, else it fails as the connection and the body is
 * cancelled, so a body a proxy cut short, compressed or lengthened never
 * passes for the file. Memory only: nothing is written anywhere.
 */
export const readWholeBody = (body: FileBody, size: number, stallMillis = bodyStallMillis) =>
  Effect.tryPromise({
    try: async () => {
      const reader = body.body.getReader();
      const joined = new Uint8Array(size);
      let received = 0;
      try {
        while (true) {
          const chunk = await nextChunk(reader, stallMillis);
          if (chunk.done) {
            break;
          }
          if (received + chunk.value.length > size) {
            throw new Error("longer than said");
          }
          joined.set(chunk.value, received);
          received += chunk.value.length;
        }
      } catch (error) {
        reader.cancel().catch(() => {});
        throw error;
      }
      if (received !== size) {
        throw new Error("shorter than said");
      }
      return joined;
    },
    catch: () => new ServerUnreachable({ reason: "network" }),
  }).pipe(Effect.onError(() => Effect.sync(body.cancel)));
