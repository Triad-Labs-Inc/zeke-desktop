import { assert, describe, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { checkPath, readPiece, readWhole } from "../src/main/attachments/attachmentSources.ts";
import {
  makeFileFolder,
  patternBytes,
  removeFileFolders,
  writeTestFile,
} from "./attachmentsFakes.ts";

/**
 * Reading an attached file from the disk: a FIFO put in the file's place
 * after it was checked must never make a read wait for ever (it is opened
 * without blocking, and refused once its handle says it is no file).
 */

afterEach(removeFileFolders);

/** Puts a FIFO at `filePath`, in place of what was there. */
const fifoAt = (filePath: string) => {
  rmSync(filePath, { force: true });
  execFileSync("mkfifo", [filePath]);
};

describe("attachmentSources", () => {
  it.effect("refuses a FIFO when checking a path", () =>
    Effect.gen(function* () {
      const folder = makeFileFolder();
      const filePath = path.join(folder, "pipe");
      fifoAt(filePath);
      assert.deepStrictEqual(yield* checkPath(filePath), { kind: "unreadable" });
    }),
  );

  it.effect("fails a piece and a whole read of a file swapped for a FIFO, without waiting", () =>
    Effect.gen(function* () {
      const folder = makeFileFolder();
      const bytes = patternBytes(100);
      const filePath = writeTestFile(folder, "notes.txt", bytes);
      const checked = yield* checkPath(filePath);
      assert.strictEqual(checked.kind, "file");
      const source = checked.kind === "file" ? checked.source : null;
      if (source === null) throw new Error("No source");
      assert.deepStrictEqual(yield* readPiece(source, 100, 1, 64), bytes.subarray(0, 64));

      fifoAt(filePath);
      const piece = yield* readPiece(source, 100, 1, 64).pipe(Effect.result);
      assert.isTrue(Result.isFailure(piece));
      assert.isUndefined(yield* readWhole(source, 1000));
    }),
  );
});
