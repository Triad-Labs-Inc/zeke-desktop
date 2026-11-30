import { Effect, Option } from "effect";
import { FileStore, FileStoreUnavailable } from "../src/FileStore.ts";

/** Every byte of `body`; a stream that errors fails, as a store's piece would. */
const readAll = (body: ReadableStream<Uint8Array>) =>
  Effect.tryPromise({
    try: async () => new Uint8Array(await new Response(body).arrayBuffer()),
    catch: () => new FileStoreUnavailable(),
  });

/**
 * A `FileStore` in memory, for tests: what R2's multipart uploads do, as
 * far as the routes can tell. A piece's body must hold exactly its length
 * (as R2's fixed length stream insists), and a stream that errors fails
 * the piece. `failNext` makes the next call of a kind fail, as an outage
 * would.
 */
export const makeMemoryFileStore = () => {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<
    string,
    { readonly key: string; readonly pieces: Map<number, { tag: string; bytes: Uint8Array }> }
  >();
  const failing = new Set<string>();
  let nextId = 0;

  const unavailable = Effect.fail(new FileStoreUnavailable());
  const failsNow = (call: string) => {
    if (failing.has(call)) {
      failing.delete(call);
      return true;
    }
    return false;
  };

  const store = FileStore.of({
    startUpload: (key) => {
      if (failsNow("startUpload")) return unavailable;
      nextId += 1;
      const uploadId = `upload-${nextId}`;
      uploads.set(uploadId, { key, pieces: new Map() });
      return Effect.succeed(uploadId);
    },
    storePiece: ({ key, uploadId, piece, body, length }) =>
      Effect.gen(function* () {
        if (failsNow("storePiece")) return yield* unavailable;
        const upload = uploads.get(uploadId);
        const bytes = yield* readAll(body);
        if (upload === undefined || upload.key !== key || bytes.length !== length) {
          return yield* unavailable;
        }
        nextId += 1;
        const tag = `tag-${nextId}`;
        upload.pieces.set(piece, { tag, bytes });
        return tag;
      }),
    finishUpload: ({ key, uploadId, pieces }) =>
      Effect.gen(function* () {
        if (failsNow("finishUpload")) return yield* unavailable;
        const upload = uploads.get(uploadId);
        if (upload === undefined || upload.key !== key) return yield* unavailable;
        const parts = pieces.map(({ piece, tag }) => {
          const stored = upload.pieces.get(piece);
          return stored?.tag === tag ? stored.bytes : undefined;
        });
        if (parts.some((part) => part === undefined)) return yield* unavailable;
        const total = parts.reduce((sum, part) => sum + (part?.length ?? 0), 0);
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          bytes.set(part ?? new Uint8Array(), offset);
          offset += part?.length ?? 0;
        }
        objects.set(key, bytes);
        uploads.delete(uploadId);
        // Finished, but the answer is lost on the way back.
        if (failsNow("finishUploadAnswer")) return yield* unavailable;
        return yield* Effect.void;
      }),
    abortUpload: ({ key, uploadId }) => {
      const upload = uploads.get(uploadId);
      if (upload === undefined || upload.key !== key) return unavailable;
      uploads.delete(uploadId);
      return Effect.void;
    },
    put: (key, bytes) => {
      if (failsNow("put")) return unavailable;
      objects.set(key, bytes.slice());
      return Effect.void;
    },
    read: (key, span) => {
      if (failsNow("read")) return unavailable;
      const bytes = objects.get(key);
      if (bytes === undefined) return Effect.succeed(Option.none());
      const part = span === undefined ? bytes : bytes.slice(span.offset, span.offset + span.length);
      return Effect.succeed(
        Option.some(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              controller.enqueue(part);
              controller.close();
            },
          }),
        ),
      );
    },
    remove: (keys) => {
      if (failsNow("remove")) return unavailable;
      for (const key of keys) objects.delete(key);
      return Effect.void;
    },
  });

  return {
    store,
    /** The stored objects, by key. */
    objects,
    /** The unfinished uploads, by id. */
    uploads,
    /** Makes the next call of `call` fail. */
    failNext: (
      call:
        | "startUpload"
        | "storePiece"
        | "finishUpload"
        | "finishUploadAnswer"
        | "put"
        | "read"
        | "remove",
    ) => failing.add(call),
  };
};
