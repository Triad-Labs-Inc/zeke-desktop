import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  blockedFileExtensions,
  detectExecutable,
  detectFileKind,
  executableSniffLength,
  fileNameMaxLength,
  cleanFileName,
  fileNameProblem,
  filePieceSize,
  isBlockedFileName,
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

/**
 * The start of a Windows program: a DOS header whose `e_lfanew` (at 0x3C)
 * points at `PE\0\0`, `peAt` bytes in, and the stub between.
 */
const windowsProgram = (peAt: number) => {
  const program = new Uint8Array(peAt + 24);
  program.set(bytes("MZ", 0x90, 0));
  new DataView(program.buffer).setUint32(0x3c, peAt, true);
  program.set(bytes("PE", 0, 0, 0x64, 0x86), peAt);
  return program;
};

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

describe("blocked files", () => {
  it("blocks programs and installers by the last extension, in any case", () => {
    for (const name of [
      "setup.exe",
      "SETUP.EXE",
      "Installer.Msi",
      "run.bat",
      "script.ps1",
      "link.lnk",
      "invoice.js",
      "Invoice.JS",
      "update.wsc",
      "site.url",
      "help.chm",
      "setup.inf",
      "console.msc",
      "open.SettingContent-ms",
      "folder.library-ms",
      "launch.appref-ms",
      "disk.iso",
      "disk.img",
      "disk.vhd",
      "disk.vhdx",
      "page.webloc",
      "page.inetloc",
      "file.fileloc",
      "Zeke.app",
      "Zeke.pkg",
      "start.command",
      "deploy.sh",
      "tool.AppImage",
      "photo.jpg.exe",
      // Windows drops trailing dots and spaces when it saves a file.
      "setup.exe.",
      "setup.exe . ",
      // Characters the name loses when it is cleaned do not hide it.
      "setup.e\u200bxe",
      "C:\\Users\\a\\setup.exe",
    ]) {
      assert.isTrue(isBlockedFileName(name), name);
    }
    for (const extension of blockedFileExtensions) {
      assert.isTrue(isBlockedFileName(`a.${extension}`), extension);
    }
  });

  it("takes code, archives, disk images and names with no extension", () => {
    for (const name of [
      "main.py",
      "app.jar",
      "index.json",
      "notes.js.txt",
      // Only the whole last extension counts.
      "open.settingcontent",
      "a.ms",
      "archive.zip",
      "Zeke.dmg",
      "exe",
      "notes.exe.txt",
      "application form.pdf",
      ".exe-notes",
      "",
    ]) {
      assert.isFalse(isBlockedFileName(name), name);
    }
  });

  it("reads programs from their first bytes", () => {
    for (const start of [
      windowsProgram(0x80),
      windowsProgram(0xf8),
      windowsProgram(executableSniffLength - 4).subarray(0, executableSniffLength),
      bytes(0x7f, "ELF", 2, 1, 1),
      bytes(0xfe, 0xed, 0xfa, 0xce),
      bytes(0xfe, 0xed, 0xfa, 0xcf),
      bytes(0xce, 0xfa, 0xed, 0xfe),
      bytes(0xcf, 0xfa, 0xed, 0xfe),
      bytes(0xca, 0xfe, 0xba, 0xbe),
      bytes(0xca, 0xfe, 0xba, 0xbf),
    ]) {
      assert.isTrue(detectExecutable(start), Array.from(start).join(" "));
    }
    for (const start of [
      bytes("%PDF-1.7"),
      bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a),
      bytes("PK", 3, 4),
      bytes("M"),
      bytes(0x7f, "EL"),
      bytes(0xca, 0xfe, 0xba),
      new Uint8Array(),
    ]) {
      assert.isFalse(detectExecutable(start), Array.from(start).join(" "));
    }
  });

  it("takes text that only starts with MZ", () => {
    const text = bytes("MZ is where the meeting notes begin.\n".repeat(40));
    assert.isFalse(detectExecutable(text));
    assert.isFalse(detectExecutable(bytes("MZ")));
    assert.isFalse(detectExecutable(bytes("MZ", 0x90, 0)));
    // A DOS header whose offset names no PE signature.
    const noSignature = windowsProgram(0x80);
    noSignature.set(bytes("NE"), 0x80);
    assert.isFalse(detectExecutable(noSignature));
  });

  it("does not refuse a header cut short of what it points at", () => {
    const program = windowsProgram(0x80);
    // Cut before e_lfanew, and before the signature it names.
    assert.isFalse(detectExecutable(program.subarray(0, 0x3e)));
    assert.isFalse(detectExecutable(program.subarray(0, 0x82)));
    // The whole signature is enough.
    assert.isTrue(detectExecutable(program.subarray(0, 0x84)));
    // An offset past every byte read, a huge one included.
    const far = windowsProgram(0x80);
    new DataView(far.buffer).setUint32(0x3c, 0xffff_fff0, true);
    assert.isFalse(detectExecutable(far));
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
    // The largest file is 128 pieces, far inside R2's 10,000 parts.
    assert.strictEqual(piecesOf(maxFileSize, filePieceSize), 128);
    assert.strictEqual(
      Array.from({ length: 128 }, (_, index) =>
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
  it("may hold anything but controls, path separators, direction and zero-width characters, and odd spacing", () => {
    for (const name of [
      "photo.png",
      "rapport d'été.pdf",
      "名前.txt",
      '"a".txt',
      ".hidden",
      "CON",
      "a b.txt",
    ]) {
      assert.strictEqual(fileNameProblem(name), undefined, name);
    }
    for (const name of ["", "   ", ".", "..", "..."]) {
      assert.strictEqual(fileNameProblem(name), "empty", JSON.stringify(name));
    }
    assert.strictEqual(fileNameProblem("a".repeat(fileNameMaxLength + 1)), "too-long");
    for (const name of [
      "a\r\nb",
      "a\u0000b",
      "a\u007fb",
      "a\u0085b",
      "a\u2028b",
      "photo\u202egnp.exe",
      "a\u2066b",
      "a\u061cb",
      "a\u200eb",
      "a\u200fb",
      "\u200b",
      "a\u200cb",
      "a\u200db",
      "a\u2060b",
      "\ufeffa",
      "a\ud800b",
      "../../x",
      "a/b",
      "a\\b",
    ]) {
      assert.strictEqual(fileNameProblem(name), "not-allowed", JSON.stringify(name));
    }
    for (const name of [
      `invoice.pdf${" ".repeat(200)}.exe`,
      " a.txt",
      "a.txt ",
      "a  b",
      "a\u00a0b",
      "a\u3000b",
      "a\tb",
    ]) {
      // A tab is a control too: refused as not allowed, before the spacing.
      assert.include(["spacing", "not-allowed"], fileNameProblem(name), JSON.stringify(name));
    }
    assert.strictEqual(fileNameProblem(`invoice.pdf${" ".repeat(200)}.exe`), "spacing");
    assert.strictEqual(fileNameProblem("a\u00a0b"), "spacing");
  });

  it("are cleaned into names the server takes, but an empty one", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["photo.png", "photo.png"],
      ["../../x", "x"],
      ["C:\\Users\\ada\\b.txt", "b.txt"],
      ["dir/", ""],
      [`invoice.pdf${" ".repeat(200)}.exe`, "invoice.pdf .exe"],
      ["  a \t\n b  ", "a b"],
      ["a\u00a0\u3000b", "a b"],
      ["photo\u202egnp.exe", "photognp.exe"],
      ["a\u061cb\u200e\u200f\u2066c", "abc"],
      ["\u200b", ""],
      ["\ufeffa\u2060b\u200c\u200d", "ab"],
      ["a\u0000b\u007f", "ab"],
      ["a\u2028b", "a b"],
      ["a\ud800b", "a\ufffdb"],
      ["..", ".."],
      ["CON", "CON"],
      [".bashrc", ".bashrc"],
    ];
    for (const [name, expected] of cases) {
      const cleaned = cleanFileName(name);
      assert.strictEqual(cleaned, expected, JSON.stringify(name));
      assert.include([undefined, "empty"], fileNameProblem(cleaned), JSON.stringify(name));
      // Cleaning is done once: a clean name stays as it is.
      assert.strictEqual(cleanFileName(cleaned), cleaned);
    }
    // Too long: cut in the stem, keeping the extension, never inside a character.
    const long = cleanFileName(`${"é😀".repeat(200)}.tar.gz`);
    assert.isAtMost(long.length, fileNameMaxLength);
    assert.isTrue(long.endsWith(".gz"));
    assert.isTrue(long.isWellFormed());
    assert.strictEqual(fileNameProblem(long), undefined);
    const noExtension = cleanFileName("a".repeat(fileNameMaxLength + 10));
    assert.strictEqual(noExtension, "a".repeat(fileNameMaxLength));
  });

  it("treat blank-looking characters as spaces, and refuse invisible marks outside an emoji", () => {
    const blankLooking = ["\u2800", "\u3164", "\u115f", "\u1160", "\uffa0"];
    for (const blank of blankLooking) {
      const name = JSON.stringify(blank);
      // The `invoice.pdf … .exe` trick, and a name that looks empty.
      assert.strictEqual(fileNameProblem(`invoice.pdf${blank.repeat(200)}.exe`), "spacing", name);
      assert.strictEqual(fileNameProblem(`a${blank}b`), "spacing", name);
      assert.strictEqual(fileNameProblem(blank), "empty", name);
      assert.strictEqual(fileNameProblem(`${blank} ${blank}`), "empty", name);
      assert.strictEqual(cleanFileName(`invoice.pdf${blank.repeat(200)}.exe`), "invoice.pdf .exe");
      assert.strictEqual(cleanFileName(`a ${blank}\t${blank} b.txt`), "a b.txt", name);
      assert.strictEqual(cleanFileName(`${blank}a${blank}`), "a", name);
      assert.strictEqual(cleanFileName(blank.repeat(30)), "", name);
    }
    // The combining grapheme joiner, anywhere.
    assert.strictEqual(fileNameProblem("a\u034fb"), "not-allowed");
    assert.strictEqual(fileNameProblem("😀\u034f"), "not-allowed");
    assert.strictEqual(cleanFileName(`invoice.pdf${"\u034f".repeat(200)}.exe`), "invoice.pdf.exe");
    // Variation selectors: refused and dropped outside an emoji.
    for (const selector of ["\ufe00", "\ufe0e", "\ufe0f", "\u{e0100}", "\u{e01ef}"]) {
      const name = JSON.stringify(selector);
      assert.strictEqual(fileNameProblem(`a${selector}b`), "not-allowed", name);
      assert.strictEqual(fileNameProblem(selector), "not-allowed", name);
      assert.strictEqual(fileNameProblem(`a ${selector}.txt`), "not-allowed", name);
      assert.strictEqual(cleanFileName(`a${selector.repeat(50)}b.txt`), "ab.txt", name);
      assert.strictEqual(cleanFileName(`a ${selector} b`), "a b", name);
    }
    // Straight after an emoji, one selector picks its look, and stays.
    for (const name of ["❤\ufe0f.png", "😀\ufe0e notes.txt", "☺\ufe0f"]) {
      assert.strictEqual(fileNameProblem(name), undefined, JSON.stringify(name));
      assert.strictEqual(cleanFileName(name), name, JSON.stringify(name));
    }
    // A second one follows the first selector, not the emoji.
    assert.strictEqual(fileNameProblem("❤\ufe0f\ufe0f"), "not-allowed");
    assert.strictEqual(cleanFileName("❤\ufe0f\ufe0f.png"), "❤\ufe0f.png");
    // A keycap's base is a digit, not an emoji: it loses its selector.
    assert.strictEqual(cleanFileName("1\ufe0f\u20e3.txt"), "1\u20e3.txt");
  });

  it("remove a control before collapsing spaces, so none leaves two side by side", () => {
    assert.strictEqual(cleanFileName("a \u0001 b.txt"), "a b.txt");
    assert.strictEqual(cleanFileName("a \u0000\u007f\u0085 b"), "a b");
    assert.strictEqual(fileNameProblem(cleanFileName("a \u0001 b.txt")), undefined);
  });

  it("are cleaned, whatever the name, into one the server takes or an empty one, and cleaned once", () => {
    // Every class of character the rules treat apart, a few of each.
    const pool: ReadonlyArray<string> = [
      "a",
      "b",
      "X",
      "0",
      "9",
      "-",
      "_",
      "(",
      "'",
      "é",
      "名",
      // Dots and path separators.
      ".",
      "..",
      "/",
      "\\",
      // Controls: C0, DEL, C1, and the whitespace ones.
      "\u0000",
      "\u0001",
      "\u001f",
      "\u007f",
      "\u0080",
      "\u0085",
      "\u009f",
      "\t",
      "\n",
      "\r",
      "\u000b",
      "\u000c",
      // Spaces and separators.
      " ",
      "\u00a0",
      "\u1680",
      "\u2000",
      "\u200a",
      "\u2028",
      "\u2029",
      "\u202f",
      "\u205f",
      "\u3000",
      // Format characters: direction, zero-width, soft hyphen, BOM.
      "\u00ad",
      "\u061c",
      "\u180e",
      "\u200b",
      "\u200c",
      "\u200d",
      "\u200e",
      "\u202e",
      "\u2060",
      "\u2066",
      "\ufeff",
      "\u{e0001}",
      // Blank-looking characters, the grapheme joiner and variation selectors.
      "\u2800",
      "\u3164",
      "\u115f",
      "\u1160",
      "\uffa0",
      "\u034f",
      "\ufe00",
      "\ufe0e",
      "\ufe0f",
      "\u{e0100}",
      "\u{e01ef}",
      // Surrogates, lone and paired, and emoji.
      "\ud800",
      "\udfff",
      "\ud83d",
      "\ude00",
      "😀",
      "👍🏽",
      "❤",
      "1️⃣",
      "👨‍👩‍👧",
      // Long runs.
      " ".repeat(40),
      ".".repeat(40),
      "a".repeat(120),
      "\u3164".repeat(30),
      ".exe",
      ".pdf",
    ];
    // A small seeded generator (mulberry32), so a failure repeats.
    let seed = 0x5eed;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let round = 0; round < 5000; round += 1) {
      const parts = Math.floor(random() * 40);
      let name = "";
      for (let part = 0; part < parts; part += 1) {
        name += pool[Math.floor(random() * pool.length)];
      }
      const cleaned = cleanFileName(name);
      assert.include([undefined, "empty"], fileNameProblem(cleaned), JSON.stringify(name));
      assert.strictEqual(cleanFileName(cleaned), cleaned, JSON.stringify(name));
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
      const installationId = crypto.randomUUID();
      assert.deepStrictEqual(yield* decode({ name: "a", size: 1, installationId }), {
        name: "a",
        size: 1,
        installationId,
      });
      for (const body of [
        { name: "a", size: 1, installationId: "not-a-uuid" },
        { name: "a", size: 1, installationId: null },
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
