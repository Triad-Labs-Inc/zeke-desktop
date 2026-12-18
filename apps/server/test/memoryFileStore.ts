import { Effect, Option } from "effect";
import { storeMinPieceSize } from "@zeke/shared";
import {
  FileStore,
  FileStoreUnavailable,
  storeMaxKeysPerRemove,
  type StoredPiece,
} from "../src/FileStore.ts";

/** Every byte of `body`; a stream that errors fails, as a store's piece would. */
const readAll = (body: ReadableStream<Uint8Array>) =>
  Effect.tryPromise({
    try: async () => new Uint8Array(await new Response(body).arrayBuffer()),
    catch: () => new FileStoreUnavailable(),
  });

/**
 * The parts a complete names, in order, as R2 takes them, or `undefined`
 * where R2 would refuse: they must be numbered 1, 2, 3 and on with no gap,
 * each with the tag its stored part got, and every part but the last of
 * one size of at least `storeMinPieceSize`, the last no larger.
 */
const completedParts = (
  stored: ReadonlyMap<number, { readonly tag: string; readonly bytes: Uint8Array }>,
  pieces: ReadonlyArray<StoredPiece>,
): ReadonlyArray<Uint8Array> | undefined => {
  const parts: Array<Uint8Array> = [];
  for (const [index, { piece, tag }] of pieces.entries()) {
    const part = stored.get(piece);
    if (piece !== index + 1 || part === undefined || part.tag !== tag) {
      return undefined;
    }
    parts.push(part.bytes);
  }
  const [first] = parts;
  if (first === undefined) {
    return undefined;
  }
  const partSize = first.length;
  const allButLast = parts.slice(0, -1);
  if (allButLast.length > 0 && partSize < storeMinPieceSize) {
    return undefined;
  }
  if (allButLast.some((part) => part.length !== partSize)) {
    return undefined;
  }
  if (parts.length > 1 && (parts.at(-1)?.length ?? 0) > partSize) {
    return undefined;
  }
  return parts;
};

/**
 * A `FileStore` in memory, for tests: what R2's multipart uploads do, as
 * far as the routes can tell, and as strict: a piece's body must hold
 * exactly its length (as R2's fixed length stream insists), a stream that
 * errors fails the piece, a complete is refused as R2 refuses one
 * ({@link completedParts}), and a removal of more keys than R2 takes in
 * one call fails, so a test catches a mistake in the protocol. Aborting
 * an upload already finished or aborted succeeds, as with R2.
 * `failNext` makes the next call of a kind fail, as an outage would.
 */
export const makeMemoryFileStore = () => {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<
    string,
    { readonly key: string; readonly pieces: Map<number, { tag: string; bytes: Uint8Array }> }
  >();
  const failing = new Set<string>();
  /** Uploads finished or aborted: aborting one again succeeds, as with R2. */
  const ended = new Set<string>();
  /** How many aborts were asked for, and how many removal and piece calls made. */
  const calls = { aborts: 0, removes: 0, pieces: 0 };
  let nextId = 0;
  /** What the next `put` waits for before it stores. */
  let heldPut: Effect.Effect<void> | undefined;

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
        calls.pieces += 1;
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
        const parts = completedParts(upload.pieces, pieces);
        if (parts === undefined) return yield* unavailable;
        const total = parts.reduce((sum, part) => sum + part.length, 0);
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          bytes.set(part, offset);
          offset += part.length;
        }
        objects.set(key, bytes);
        uploads.delete(uploadId);
        ended.add(uploadId);
        // Finished, but the answer is lost on the way back.
        if (failsNow("finishUploadAnswer")) return yield* unavailable;
        return yield* Effect.void;
      }),
    abortUpload: ({ key, uploadId }) => {
      calls.aborts += 1;
      if (ended.has(uploadId)) return Effect.void;
      const upload = uploads.get(uploadId);
      if (upload === undefined || upload.key !== key) return unavailable;
      uploads.delete(uploadId);
      ended.add(uploadId);
      return Effect.void;
    },
    put: (key, bytes) => {
      if (failsNow("put")) return unavailable;
      const hold = heldPut ?? Effect.void;
      heldPut = undefined;
      return Effect.andThen(
        hold,
        Effect.sync(() => void objects.set(key, bytes.slice())),
      );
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
    exists: (key) => {
      if (failsNow("exists")) return unavailable;
      return Effect.succeed(objects.has(key));
    },
    remove: (keys) => {
      calls.removes += 1;
      // R2 takes at most this many keys in one delete.
      if (keys.length > storeMaxKeysPerRemove) return unavailable;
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
    /** How many aborts, removal and piece calls the store was asked for. */
    calls,
    /** Makes the next `put` wait for `gate` before it stores, as a slow upload does. */
    holdNextPut: (gate: Effect.Effect<void>) => {
      heldPut = gate;
    },
    /** Makes the next call of `call` fail. */
    failNext: (
      call:
        | "startUpload"
        | "storePiece"
        | "finishUpload"
        | "finishUploadAnswer"
        | "put"
        | "read"
        | "exists"
        | "remove",
    ) => failing.add(call),
  };
};
