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
}

/**
 * `body` held to exactly `length` bytes: the stream errors at the first
 * byte past `length`, or at its end when it held fewer, and
 * {@link PieceWatch.wrongLength} then says why the store failed. Nothing
 * is buffered.
 */
export const limitPiece = (body: ReadableStream<Uint8Array>, length: number): PieceWatch => {
  let received = 0;
  let wrong = false;
  const limit = new TransformStream<Uint8Array, Uint8Array>({
    transform: (chunk, controller) => {
      received += chunk.byteLength;
      if (received > length) {
        wrong = true;
        controller.error(new Error("The piece holds more bytes than its length."));
        return;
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
  };
};

/** A body's first bytes, read before anything else reads it, and the whole body again. */
export interface BodyHead {
  /** The body's first `length` bytes, or all of them when it held fewer. */
  readonly head: Uint8Array;
  /** The whole body, those first bytes included, as it came. */
  readonly body: ReadableStream<Uint8Array>;
}

/**
 * Reads `body` until its first `length` bytes are in (or it ends), so
 * they can be judged before anything is stored, and answers them with
 * the whole body again: the chunks read go first, then the rest as it
 * comes. Only the chunks that hold those first bytes are held, never
 * more than one past them. A body that fails while its head is read
 * answers the bytes it had, and its stream fails where the body did.
 */
export const readHead = (body: ReadableStream<Uint8Array>, length: number) =>
  Effect.promise(async (signal): Promise<BodyHead> => {
    const reader = body.getReader();
    signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), {
      once: true,
    });
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    let ended = false;
    let failure: { readonly error: unknown } | null = null;
    try {
      while (total < length) {
        const read = await reader.read();
        if (read.done) {
          ended = true;
          break;
        }
        chunks.push(read.value);
        total += read.value.byteLength;
      }
    } catch (error) {
      failure = { error };
    }
    const head = new Uint8Array(Math.min(total, length));
    let offset = 0;
    for (const chunk of chunks) {
      if (offset >= head.length) {
        break;
      }
      const part = chunk.subarray(0, head.length - offset);
      head.set(part, offset);
      offset += part.length;
    }
    const again = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const held = chunks.shift();
        if (held !== undefined) {
          controller.enqueue(held);
        } else if (failure !== null) {
          controller.error(failure.error);
        } else if (ended) {
          controller.close();
        } else {
          try {
            const read = await reader.read();
            if (read.done) {
              controller.close();
            } else {
              controller.enqueue(read.value);
            }
          } catch (error) {
            controller.error(error);
          }
        }
      },
      cancel: (reason) => reader.cancel(reason).catch(() => undefined),
    });
    return { head, body: again };
  });

/**
 * The whole of `body` when it holds at most `maxBytes` bytes, else
 * `None`: reading stops, and the body is cancelled, at the first byte
 * past the cap, and when the effect is interrupted (a time limit). A body
 * that breaks off is `None` too; `onBroken` tells it from one too long.
 */
export const readAtMost = (
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  onBroken?: () => void,
) =>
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
          await reader.cancel().catch(() => undefined);
          return Option.none();
        }
        chunks.push(value);
      }
    } catch {
      onBroken?.();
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
