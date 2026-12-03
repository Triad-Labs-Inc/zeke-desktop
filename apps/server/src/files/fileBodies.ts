import { fileKindSniffLength } from "@zeke/shared";
import { Effect, Option } from "effect";

/**
 * The bytes of a request body as the file routes read them: a piece held
 * to its exact length while it streams to the store, and a preview read
 * whole up to its cap. Neither reads more than one chunk past its bound:
 * the source is cancelled at the first byte too many.
 */

/** What {@link limitPiece} saw of a piece while it streamed through. */
export interface PieceWatch {
  /** The piece's bytes, to hand to the store: they error at a wrong length. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Whether the body held more or fewer bytes than the piece's length. */
  readonly wrongLength: () => boolean;
  /** The first bytes of the piece, up to `fileKindSniffLength`, for its kind. */
  readonly head: () => Uint8Array;
}

/**
 * `body` held to exactly `length` bytes: the stream errors at the first
 * byte past `length`, or at its end when it held fewer, and
 * {@link PieceWatch.wrongLength} then says why the store failed. Nothing
 * is buffered but the first few bytes.
 */
export const limitPiece = (body: ReadableStream<Uint8Array>, length: number): PieceWatch => {
  let received = 0;
  let wrong = false;
  let head = new Uint8Array(0);
  const limit = new TransformStream<Uint8Array, Uint8Array>({
    transform: (chunk, controller) => {
      received += chunk.byteLength;
      if (received > length) {
        wrong = true;
        controller.error(new Error("The piece holds more bytes than its length."));
        return;
      }
      if (head.length < fileKindSniffLength) {
        const more = chunk.subarray(0, fileKindSniffLength - head.length);
        const joined = new Uint8Array(head.length + more.length);
        joined.set(head);
        joined.set(more, head.length);
        head = joined;
      }
      controller.enqueue(chunk);
    },
    flush: (controller) => {
      if (received !== length) {
        wrong = true;
        controller.error(new Error("The piece holds fewer bytes than its length."));
      }
    },
  });
  return {
    stream: body.pipeThrough(limit),
    wrongLength: () => wrong,
    head: () => head,
  };
};

/**
 * The whole of `body` when it holds at most `maxBytes` bytes, else
 * `None`: reading stops, and the body is cancelled, at the first byte
 * past the cap, and when the effect is interrupted (a time limit).
 */
export const readAtMost = (body: ReadableStream<Uint8Array>, maxBytes: number) =>
  Effect.promise(async (signal): Promise<Option.Option<Uint8Array>> => {
    const reader = body.getReader();
    signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), {
      once: true,
    });
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return Option.none();
        }
        chunks.push(value);
      }
    } catch {
      return Option.none();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return Option.some(bytes);
  });

/**
 * The headers every download answers with, whatever the file: a message
 * file's (`fileRoutes.ts`) and a Slack file's streamed from Slack
 * (`slackFileRoutes.ts`). `nosniff`, a sandboxing Content Security Policy
 * that allows nothing and no page to frame it, `private, no-store,
 * no-transform` (Cloudflare neither compresses it nor drops its length;
 * access can be taken away, so no cache keeps a copy), and `same-origin`
 * for other sites' pages.
 */
export const downloadHeaders = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
  "cache-control": "private, no-store, no-transform",
  "cross-origin-resource-policy": "same-origin",
} as const;

/** Whether a character may stand in a quoted `filename="…"`: printable ASCII but `"` and `\`. */
const isPlainNameCharacter = (character: string) => {
  const code = character.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e && character !== '"' && character !== "\\";
};

/**
 * A `content-disposition` header for a file called `name`: `inline` or
 * `attachment`, with an ASCII `filename` (every other character an
 * underscore) for old clients and the exact name as RFC 8187's
 * `filename*`, percent-encoded. Nothing of the name reaches the header
 * unencoded but plain printable ASCII, so no name can end the header or
 * add another (a name never holds a control character either:
 * `fileNameProblem`).
 */
export const contentDispositionOf = (disposition: "inline" | "attachment", name: string) => {
  const plain = Array.from(name, (character) =>
    isPlainNameCharacter(character) ? character : "_",
  ).join("");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${plain}"; filename*=UTF-8''${encoded}`;
};

/**
 * `body`, calling `onEnd` once when it ends: read to its end, errored, or
 * cancelled by its reader (a person who stopped the download, a length
 * check that errored). The end waits for `onEnd` before it is passed on,
 * so a request stays alive until it is done; a cancel cancels `body`
 * first. Nothing is buffered: one chunk is read per pull.
 */
export const whenStreamEnds = (
  body: ReadableStream<Uint8Array>,
  onEnd: () => Promise<void>,
): ReadableStream<Uint8Array> => {
  const reader = body.getReader();
  let ended = false;
  const end = async () => {
    if (!ended) {
      ended = true;
      await onEnd();
    }
  };
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      let read: Awaited<ReturnType<typeof reader.read>>;
      try {
        read = await reader.read();
      } catch (error) {
        await end();
        controller.error(error);
        return;
      }
      if (read.done) {
        await end();
        controller.close();
      } else {
        controller.enqueue(read.value);
      }
    },
    cancel: async (reason) => {
      await reader.cancel(reason).catch(() => {});
      await end();
    },
  });
};
