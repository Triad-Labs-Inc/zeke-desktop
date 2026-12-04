import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { limitPiece, readHead } from "../src/files/fileBodies.ts";

const streamOf = (chunks: ReadonlyArray<Uint8Array>, failAtEnd = false) => {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull: (controller) => {
      const chunk = chunks[index];
      index += 1;
      if (chunk !== undefined) {
        controller.enqueue(chunk);
      } else if (failAtEnd) {
        controller.error(new Error("cut"));
      } else {
        controller.close();
      }
    },
  });
};

const bytesUpTo = (length: number) => Uint8Array.from({ length }, (_, index) => index % 251);

const readAll = (body: ReadableStream<Uint8Array>) =>
  Effect.promise(async () => new Uint8Array(await new Response(body).arrayBuffer()));

describe("readHead", () => {
  it.effect("answers the first bytes across chunks, and the whole body again", () =>
    Effect.gen(function* () {
      const all = bytesUpTo(3000);
      const chunks = [all.subarray(0, 10), all.subarray(10, 700), all.subarray(700)];
      const read = yield* readHead(streamOf(chunks), 1024);
      assert.deepStrictEqual(read.head, all.subarray(0, 1024));
      assert.deepStrictEqual(yield* readAll(read.body), all);
    }),
  );

  it.effect("answers every byte of a body shorter than the head", () =>
    Effect.gen(function* () {
      const all = bytesUpTo(100);
      const read = yield* readHead(streamOf([all.subarray(0, 40), all.subarray(40)]), 1024);
      assert.deepStrictEqual(read.head, all);
      assert.deepStrictEqual(yield* readAll(read.body), all);
    }),
  );

  it.effect("keeps a piece held to its length through limitPiece", () =>
    Effect.gen(function* () {
      const all = bytesUpTo(2000);
      const read = yield* readHead(streamOf([all.subarray(0, 500), all.subarray(500)]), 1024);
      const short = limitPiece(read.body, 2001);
      const failed = yield* Effect.promise(() =>
        new Response(short.stream).arrayBuffer().then(
          () => false,
          () => true,
        ),
      );
      assert.isTrue(failed);
      assert.isTrue(short.wrongLength());
    }),
  );

  it.effect("fails the body again where it failed while its head was read", () =>
    Effect.gen(function* () {
      const read = yield* readHead(streamOf([bytesUpTo(20)], true), 1024);
      assert.strictEqual(read.head.length, 20);
      const failed = yield* Effect.promise(() =>
        new Response(read.body).arrayBuffer().then(
          () => false,
          () => true,
        ),
      );
      assert.isTrue(failed);
    }),
  );
});
