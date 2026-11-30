import { assert, describe, it } from "@effect/vitest";
import { storeMinPieceSize } from "@zeke/shared";
import { Effect, Result } from "effect";
import { makeMemoryFileStore } from "./memoryFileStore.ts";

/** The in-memory store refuses a complete as R2 does, so the routes' tests catch a mistake. */

const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(bytes);
      controller.close();
    },
  });

const uploadWith = (lengths: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const memory = makeMemoryFileStore();
    const uploadId = yield* memory.store.startUpload("key");
    const pieces = [];
    for (const [index, length] of lengths.entries()) {
      const tag = yield* memory.store.storePiece({
        key: "key",
        uploadId,
        piece: index + 1,
        body: streamOf(new Uint8Array(length)),
        length,
      });
      pieces.push({ piece: index + 1, tag });
    }
    return { memory, uploadId, pieces };
  });

/** Whether a complete of parts of `lengths`, listed as `change` lists them, is refused. */
const refused = (
  lengths: ReadonlyArray<number>,
  change: (
    pieces: ReadonlyArray<{ piece: number; tag: string }>,
  ) => ReadonlyArray<{ piece: number; tag: string }> = (pieces) => pieces,
) =>
  Effect.gen(function* () {
    const { memory, uploadId, pieces } = yield* uploadWith(lengths);
    const result = yield* Effect.result(
      memory.store.finishUpload({ key: "key", uploadId, pieces: change(pieces) }),
    );
    return Result.isFailure(result);
  });

describe("the in-memory file store", () => {
  it.effect("completes parts of one size of at least the minimum, the last no larger", () =>
    Effect.gen(function* () {
      const { memory, uploadId, pieces } = yield* uploadWith([storeMinPieceSize, 10]);
      yield* memory.store.finishUpload({ key: "key", uploadId, pieces });
      assert.strictEqual(memory.objects.get("key")?.length, storeMinPieceSize + 10);
    }),
  );

  it.effect("refuses small parts, parts of two sizes, a gap, and a wrong tag", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* refused([10, 10]));
      assert.isTrue(yield* refused([storeMinPieceSize, storeMinPieceSize + 1, 10]));
      assert.isTrue(yield* refused([storeMinPieceSize, storeMinPieceSize + 1]));
      assert.isTrue(yield* refused([storeMinPieceSize, 10], (pieces) => pieces.slice(1)));
      assert.isTrue(
        yield* refused([storeMinPieceSize, 10], (pieces) =>
          pieces.map((piece) => ({ ...piece, tag: "other" })),
        ),
      );
    }),
  );
});
