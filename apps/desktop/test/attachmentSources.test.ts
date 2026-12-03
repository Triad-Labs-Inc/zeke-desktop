import { assert, describe, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { fileNameProblem, maxFileSize, pastedFileMaxSize } from "@zeke/shared/messageFileRules";
import {
  checkPasted,
  checkPath,
  readPiece,
  readWhole,
  usableFileName,
} from "../src/main/attachments/attachmentSources.ts";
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

  it.each([
    ["  holiday\u00a0\u00a0photo .png ", "png", "holiday photo .png"],
    ["photo\u202egnp.exe", null, "photognp.exe"],
    ["line\nbreak.txt", null, "line break.txt"],
    ["zero\u200bwidth.txt", null, "zerowidth.txt"],
    ["...", null, "Pasted file"],
    [" \u200b ", "jpeg", "Pasted image.jpg"],
    [`${"a".repeat(300)}.pdf`, null, `${"a".repeat(251)}.pdf`],
  ] as const)("names %j as %j would start its upload", (name, kind, expected) => {
    const usable = usableFileName(name, kind);
    assert.strictEqual(usable, expected);
    assert.isUndefined(fileNameProblem(usable));
  });

  it.effect("cleans the name of a file on the disk, never refusing it for its name", () =>
    Effect.gen(function* () {
      const folder = makeFileFolder();
      const filePath = writeTestFile(folder, "two  spaces\u200f.txt", patternBytes(10));
      const checked = yield* checkPath(filePath);
      assert.strictEqual(checked.kind === "file" ? checked.name : checked.kind, "two spaces.txt");
    }),
  );

  it("cleans a pasted name, and names one with nothing left for its kind", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const named = (name: string) => {
      const checked = checkPasted(name, png.length, png);
      return checked.kind === "file" ? checked.name : checked.kind;
    };
    assert.strictEqual(named(" shot\t1.png"), "shot 1.png");
    assert.strictEqual(named(".."), "Pasted image.png");
  });

  it("takes pasted bytes only up to their own limit: past it they are not read, past a file's too large", () => {
    // Held in memory until sent, so not taken: left out and counted.
    assert.strictEqual(checkPasted("clip.bin", pastedFileMaxSize + 1, null).kind, "unreadable");
    assert.strictEqual(checkPasted("clip.bin", maxFileSize, null).kind, "unreadable");
    const tooLarge = checkPasted("clip.bin", maxFileSize + 1, null);
    assert.deepInclude(tooLarge, { kind: "file", size: maxFileSize + 1, source: null });
  });
});
