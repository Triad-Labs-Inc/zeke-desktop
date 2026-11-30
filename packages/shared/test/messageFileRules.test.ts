import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  detectFileKind,
  fileNameMaxLength,
  fileNameProblem,
  filePieceSize,
  isPreviewKind,
  maxFileSize,
  pieceLengthOf,
  piecesOf,
  storeMinPieceSize,
} from "../src/messageFileRules.ts";
import { StartFileUploadRequest } from "../src/MessageFiles.ts";

const bytes = (...values: Array<number | string>) =>
  new Uint8Array(
    values.flatMap((value) =>
      typeof value === "number" ? [value] : Array.from(value, (c) => c.charCodeAt(0)),
    ),
  );

describe("detectFileKind", () => {
  it("reads the four image kinds from their first bytes, and nothing else", () => {
    assert.strictEqual(
      detectFileKind(bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0)),
      "png",
    );
    assert.strictEqual(detectFileKind(bytes(0xff, 0xd8, 0xff, 0xe0)), "jpeg");
    assert.strictEqual(detectFileKind(bytes("GIF89a")), "gif");
    assert.strictEqual(detectFileKind(bytes("GIF87a")), "gif");
    assert.strictEqual(detectFileKind(bytes("RIFF", 1, 2, 3, 4, "WEBP")), "webp");
    // SVG, HTML, a WAV (RIFF but not WebP), a truncated PNG signature, nothing.
    assert.strictEqual(detectFileKind(bytes('<svg xmlns="')), null);
    assert.strictEqual(detectFileKind(bytes("<!DOCTYPE html>")), null);
    assert.strictEqual(detectFileKind(bytes("RIFF", 1, 2, 3, 4, "WAVE")), null);
    assert.strictEqual(detectFileKind(bytes(0x89, "PNG")), null);
    assert.strictEqual(detectFileKind(new Uint8Array()), null);
    assert.isTrue(isPreviewKind("webp"));
    assert.isFalse(isPreviewKind("gif"));
    assert.isFalse(isPreviewKind(null));
  });
});

describe("pieces", () => {
  it("are all one size but the last, which holds the rest", () => {
    assert.strictEqual(piecesOf(1, filePieceSize), 1);
    assert.strictEqual(pieceLengthOf(1, 1, filePieceSize), 1);
    assert.strictEqual(piecesOf(filePieceSize, filePieceSize), 1);
    assert.strictEqual(pieceLengthOf(filePieceSize, 1, filePieceSize), filePieceSize);
    assert.strictEqual(piecesOf(filePieceSize + 1, filePieceSize), 2);
    assert.strictEqual(pieceLengthOf(filePieceSize + 1, 1, filePieceSize), filePieceSize);
    assert.strictEqual(pieceLengthOf(filePieceSize + 1, 2, filePieceSize), 1);
    assert.strictEqual(piecesOf(maxFileSize, filePieceSize), 13);
    assert.strictEqual(
      Array.from({ length: 13 }, (_, index) =>
        pieceLengthOf(maxFileSize, index + 1, filePieceSize),
      ).reduce((sum, length) => sum + length, 0),
      maxFileSize,
    );
    // Another piece size, as a server could answer it.
    assert.strictEqual(piecesOf(10, 4), 3);
    assert.deepStrictEqual(
      [1, 2, 3].map((piece) => pieceLengthOf(10, piece, 4)),
      [4, 4, 2],
    );
    assert.isAtLeast(filePieceSize, storeMinPieceSize);
  });
});

describe("file names", () => {
  it("may hold anything but controls, separators and direction marks", () => {
    for (const name of [
      "photo.png",
      "../../etc/passwd",
      "rapport d'été.pdf",
      "名前.txt",
      '"a".txt',
    ]) {
      assert.strictEqual(fileNameProblem(name), undefined, name);
    }
    assert.strictEqual(fileNameProblem(""), "empty");
    assert.strictEqual(fileNameProblem("   "), "empty");
    assert.strictEqual(fileNameProblem("a".repeat(fileNameMaxLength + 1)), "too-long");
    for (const name of [
      "a\r\nb",
      "a\u0000b",
      "a\u007fb",
      "a\u0085b",
      "a\u2028b",
      "photo\u202egnp.exe",
      "a\u2066b",
      "a\ud800b",
    ]) {
      assert.strictEqual(fileNameProblem(name), "not-allowed", JSON.stringify(name));
    }
  });

  it.effect("are checked when an upload starts, with the size and an image's sides", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(StartFileUploadRequest);
      assert.deepStrictEqual(yield* decode({ name: "a.png", size: 1, width: 2, height: 3 }), {
        name: "a.png",
        size: 1,
        width: 2,
        height: 3,
      });
      for (const body of [
        { name: "a", size: 0 },
        { name: "a", size: maxFileSize + 1 },
        { name: "a", size: 1.5 },
        { name: "a\nb", size: 1 },
        { name: "a", size: 1, width: 2 },
        { name: "a", size: 1, width: 0, height: 1 },
        { name: "a", size: 1, width: 70_000, height: 1 },
      ]) {
        const exit = yield* Effect.exit(decode(body));
        assert.isTrue(Exit.isFailure(exit), JSON.stringify(body));
      }
    }),
  );
});
