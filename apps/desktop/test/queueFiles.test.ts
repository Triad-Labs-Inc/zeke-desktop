import { assert, it as effectIt } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import * as fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { readCarriedFrom } from "../src/main/cache/cacheDatabase.ts";
import { cacheFileName, keptFileName, queueFileName } from "../src/main/cache/cacheFiles.ts";
import { reduceToQueue, writeQueueFile } from "../src/main/cache/queueFiles.ts";
import { noCarriedDocs } from "../src/main/cache/cacheDocs.ts";
import type { UnsentMessage } from "../src/main/cache/unsentMessages.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";

/**
 * A reduction to the queue (`reduceToQueue`) when moving a file to
 * deletion fails after the queue is on the disk. Its own file, since it
 * replaces `renameSync` for the whole file.
 */

/** The name of the next file whose move to deletion fails, `failMoves` times. */
let failMoveOf: string | undefined;
let failMoves = 1;

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: fs.PathLike, to: fs.PathLike) => {
      if (
        failMoveOf !== undefined &&
        path.basename(String(from)) === failMoveOf &&
        String(to).endsWith(".deleted")
      ) {
        failMoves -= 1;
        if (failMoves <= 0) {
          failMoveOf = undefined;
        }
        throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      }
      actual.renameSync(from, to);
    },
  };
});

afterEach(() => {
  failMoveOf = undefined;
  failMoves = 1;
  removeCacheFolders();
});

const ada = "adaUserId0000000000000000000000a";

const unsent = (n: number): UnsentMessage => ({
  accountId: ada,
  workspaceId: "00000000-0000-4000-8000-000000000001",
  channelId: "20000000-0000-4000-8000-000000000001",
  clientMessageId: `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  text: `Unsent ${n}`,
  status: "waiting",
  problem: null,
  workspaceName: "",
  channelName: "",
  reply: null,
});

/** Writes a kept file of Ada's, named for `time`, holding `queue`. */
const writeKeptFile = (folder: string, time: number, queue: ReadonlyArray<UnsentMessage>) => {
  const fileName = cacheFileName(ada);
  writeQueueFile(folder, fileName, queue, undefined, noCarriedDocs);
  const kept = keptFileName(fileName, time, 0);
  fs.renameSync(path.join(folder, queueFileName(fileName)), path.join(folder, kept));
  return kept;
};

describe("a reduction to the queue", () => {
  it("never throws once the queue is on the disk, and names the kept files it could not delete", () => {
    const folder = makeCacheFolder();
    fs.mkdirSync(folder, { recursive: true });
    const fileName = cacheFileName(ada);
    writeKeptFile(folder, 1, [unsent(1)]);
    const second = writeKeptFile(folder, 2, [unsent(2)]);
    const inputs = {
      folder,
      maxPageCount: undefined,
      now: 10,
      fileName,
      accountId: ada,
      inMemory: [unsent(3)],
      inMemoryIsWhole: true,
      alreadyHeld: new Set<string>(),
      skipBusyKept: false,
    };
    failMoveOf = second;
    const first = reduceToQueue(inputs);
    expect(first.queue.map((entry) => entry.text)).toEqual(["Unsent 1", "Unsent 2", "Unsent 3"]);
    expect(first.leftover).toEqual([second]);
    const texts = () =>
      readCarriedFrom(path.join(folder, fileName), ada).queue.map((entry) => entry.text);
    expect(texts()).toEqual(["Unsent 1", "Unsent 2", "Unsent 3"]);

    // A later reduction, from the memory that adopted that queue and holds
    // the kept file left over, loses nothing and deletes it.
    const again = reduceToQueue({
      ...inputs,
      inMemory: first.queue,
      alreadyHeld: new Set(first.leftover),
    });
    expect(again.queue.map((entry) => entry.text)).toEqual(["Unsent 1", "Unsent 2", "Unsent 3"]);
    expect(again.leftover).toEqual([]);
    expect(texts()).toEqual(["Unsent 1", "Unsent 2", "Unsent 3"]);
    expect(fs.existsSync(path.join(folder, second))).toBe(false);
  });
});

describe("an account's files reduced to the queue by the cache", () => {
  effectIt.effect(
    "adopts the queue on the disk when a kept file's move fails, and deletes that file later",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const fileName = cacheFileName(ada);
        const queue = yield* Effect.gen(function* () {
          const cache = yield* Cache;
          yield* cache.queueUnsent(unsent(3));
          // Kept files appear while the run holds the whole queue already.
          writeKeptFile(folder, 1, [unsent(1)]);
          const second = writeKeptFile(folder, 2, [unsent(2)]);
          failMoveOf = second;
          yield* cache.forgetAccount(ada, { keepUnsent: true });
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("2 seconds");
          return yield* cache.unsentMessages(ada);
        }).pipe(Effect.provide(Cache.layer({ folder })), Effect.scoped);
        assert.deepStrictEqual(
          queue.map((entry) => entry.text),
          ["Unsent 1", "Unsent 2", "Unsent 3"],
        );
        assert.deepStrictEqual(
          readCarriedFrom(path.join(folder, fileName), ada).queue.map((entry) => entry.text),
          ["Unsent 1", "Unsent 2", "Unsent 3"],
        );
        // The kept file left over was deleted by the retry.
        assert.deepStrictEqual(
          fs
            .readdirSync(folder)
            .filter((name) => name.includes(".kept-") && !name.endsWith(".deleted")),
          [],
        );
      }),
  );

  effectIt.effect(
    "deletes a kept file left over even once memory has changed since the reduction",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const fileName = cacheFileName(ada);
        const queue = yield* Effect.gen(function* () {
          const cache = yield* Cache;
          yield* cache.queueUnsent(unsent(3));
          writeKeptFile(folder, 1, [unsent(1)]);
          const second = writeKeptFile(folder, 2, [unsent(2)]);
          // Its move fails in the reduction and in the deletion right after.
          failMoveOf = second;
          failMoves = 2;
          yield* cache.forgetAccount(ada, { keepUnsent: true });
          // A change after the reduction: the forgotten account's file is
          // not opened, so memory now differs from it (`dirty`).
          yield* cache.deleteUnsent(ada, [unsent(3).clientMessageId]);
          yield* TestClock.adjust("1 second");
          yield* TestClock.adjust("2 seconds");
          return yield* cache.unsentMessages(ada);
        }).pipe(Effect.provide(Cache.layer({ folder })), Effect.scoped);
        assert.deepStrictEqual(
          queue.map((entry) => entry.text),
          ["Unsent 1", "Unsent 2"],
        );
        // The reduction's file holds the kept file's messages already.
        assert.deepStrictEqual(
          readCarriedFrom(path.join(folder, fileName), ada).queue.map((entry) => entry.text),
          ["Unsent 1", "Unsent 2", "Unsent 3"],
        );
        assert.deepStrictEqual(
          fs
            .readdirSync(folder)
            .filter((name) => name.includes(".kept-") && !name.endsWith(".deleted")),
          [],
        );
      }),
  );
});
