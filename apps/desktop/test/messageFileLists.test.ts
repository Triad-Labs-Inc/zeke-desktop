import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { temporaryDownloadPrefix, writeDownload } from "../src/main/messageFiles/downloadFiles.ts";
import {
  downloadNameMaxBytes,
  fileKeyOf,
  fileRetryPause,
  noFiles,
  numberedName,
  safeDownloadName,
  withLoaded,
  withRefused,
  withRetried,
  withUnavailable,
  withUnopenable,
  withoutAccounts,
  withWaiting,
  mediaSpanOf,
  filesViewOf,
} from "../src/main/messageFiles/messageFileLists.ts";

/** Which paths `rm` refuses, to make the tidying after a placed download fail. */
const fsControl = vi.hoisted(() => ({ refuseRm: undefined as RegExp | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: (target: string, options?: Parameters<typeof actual.rm>[1]) =>
      fsControl.refuseRm?.test(path.basename(target)) === true
        ? Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }))
        : actual.rm(target, options),
  };
});

/**
 * The rules of the files of saved messages (`messageFileLists.ts`): the
 * names downloads get, and what is remembered of a file; and writing a
 * download (`downloadFiles.ts`) on a real temporary folder.
 */

const folders: Array<string> = [];
const makeFolder = () => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-downloads-"));
  folders.push(folder);
  return folder;
};

afterEach(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

describe("safeDownloadName", () => {
  it("keeps an ordinary name as it is", () => {
    expect(safeDownloadName("Quarterly report (final).pdf")).toBe("Quarterly report (final).pdf");
    expect(safeDownloadName("café ☕.png")).toBe("café ☕.png");
  });

  it("keeps only the base name, never a path", () => {
    expect(safeDownloadName("../../x")).toBe("x");
    expect(safeDownloadName("a/b")).toBe("b");
    expect(safeDownloadName("a\\b")).toBe("b");
    expect(safeDownloadName("C:\\Users\\ada\\report.pdf")).toBe("report.pdf");
    expect(safeDownloadName("a:b")).toBe("a_b");
    expect(safeDownloadName("/etc/passwd")).toBe("passwd");
    expect(safeDownloadName("..")).toBe("download");
    expect(safeDownloadName("x/..")).toBe("download");
  });

  it("takes out control characters and direction controls, and makes whitespace one space", () => {
    expect(safeDownloadName("evil\u0000name\n.txt")).toBe("evilname .txt");
    expect(safeDownloadName("photo‮gpj.exe")).toBe("photogpj.exe");
    expect(safeDownloadName("line break")).toBe("line break");
    expect(safeDownloadName("wide\u3000\u3000gap   .exe")).toBe("wide gap .exe");
  });

  it("takes out the invisible characters that could hide in a name", () => {
    // The Arabic letter mark, the zero-width space, non-joiner and joiner,
    // and the byte order mark.
    for (const hidden of ["\u061c", "\u200b", "\u200c", "\u200d", "\ufeff"]) {
      expect(safeDownloadName(`report${hidden}.exe`)).toBe("report.exe");
    }
  });

  it("makes no hidden file, and no device name", () => {
    expect(safeDownloadName(".bashrc")).toBe("bashrc");
    expect(safeDownloadName("  . notes.txt . ")).toBe("notes.txt");
    expect(safeDownloadName("CON.txt")).toBe("_CON.txt");
    expect(safeDownloadName("nul")).toBe("_nul");
  });

  it("gives an empty name one", () => {
    expect(safeDownloadName("")).toBe("download");
    expect(safeDownloadName("   ")).toBe("download");
    expect(safeDownloadName("...")).toBe("download");
  });

  it("cuts a very long name, keeping its extension and whole characters", () => {
    const long = safeDownloadName(`${"é".repeat(300)}.pdf`);
    expect(utf8Length(long)).toBeLessThanOrEqual(downloadNameMaxBytes);
    expect(long.endsWith("é.pdf")).toBe(true);
    const emoji = safeDownloadName(`${"🙂".repeat(100)}.tar`);
    expect(utf8Length(emoji)).toBeLessThanOrEqual(downloadNameMaxBytes);
    expect(emoji.isWellFormed()).toBe(true);
    expect(emoji.endsWith(".tar")).toBe(true);
  });
});

describe("numberedName", () => {
  it("numbers a copy as Finder does", () => {
    expect(numberedName("report.pdf", 0)).toBe("report.pdf");
    expect(numberedName("report.pdf", 2)).toBe("report (2).pdf");
    expect(numberedName("README", 1)).toBe("README (1)");
  });
});

describe("what is remembered of a file", () => {
  it("a gone file stops waiting and never waits again", () => {
    const waiting = withWaiting(noFiles, "ada", "file", "preview", 0);
    const both = withWaiting(waiting, "ada", "file", "image", 0);
    const gone = withUnavailable(both, "ada", "file");
    expect(gone.waiting.size).toBe(0);
    expect(gone.unavailable.has(fileKeyOf("ada", "file"))).toBe(true);
    expect(withWaiting(gone, "ada", "file", "preview", 5)).toBe(gone);
  });

  it("a waiting picture loads again only past the pause, and once loaded stops waiting", () => {
    const waiting = withWaiting(noFiles, "ada", "file", "preview", 1000);
    const early = withRetried(
      waiting,
      (entry) => 1000 + fileRetryPause - 1 - entry.since >= fileRetryPause,
    );
    expect(early).toBe(waiting);
    const retried = withRetried(
      waiting,
      (entry) => 1000 + fileRetryPause - entry.since >= fileRetryPause,
    );
    expect(retried.waiting.size).toBe(0);
    expect([...retried.attempts.values()]).toEqual([
      { accountId: "ada", fileId: "file", attempt: 1 },
    ]);
    expect(withLoaded(waiting, "ada", "file", "preview").waiting.size).toBe(0);
  });

  it("waits per rendition, and counts attempts per file, once per retry", () => {
    const tile = withWaiting(noFiles, "ada", "photo", "preview", 0);
    const both = withWaiting(tile, "ada", "photo", "image", 0);
    const other = withWaiting(both, "ada", "other", "preview", 0);
    expect(other.waiting.size).toBe(3);
    // The large view loaded: the tile still waits.
    const viewLoaded = withLoaded(other, "ada", "photo", "image");
    expect([...viewLoaded.waiting.values()].map((entry) => entry.rendition)).toEqual([
      "preview",
      "preview",
    ]);
    // Both renditions of one file retried: its attempt grows once, the other file's not at all.
    const retried = withRetried(other, (entry) => entry.fileId === "photo");
    expect([...retried.attempts.values()]).toEqual([
      { accountId: "ada", fileId: "photo", attempt: 1 },
    ]);
    expect(withRetried(retried, (entry) => entry.fileId === "photo")).toBe(retried);
    // Refusing a rendition stops that rendition's wait alone.
    const refused = withRefused(other, { accountId: "ada", fileId: "photo", rendition: "image" });
    expect(refused.waiting.size).toBe(2);
  });
  it("remembers why a PDF did not open, per account, and forgets it with its account", () => {
    const locked = withUnopenable(noFiles, { accountId: "ada", fileId: "pdf", reason: "locked" });
    expect(withUnopenable(locked, { accountId: "ada", fileId: "pdf", reason: "locked" })).toBe(
      locked,
    );
    const broken = withUnopenable(locked, { accountId: "ada", fileId: "pdf", reason: "broken" });
    const both = withUnopenable(broken, { accountId: "lin", fileId: "pdf", reason: "locked" });
    expect(filesViewOf(both).unopenable).toEqual([
      { accountId: "ada", fileId: "pdf", reason: "broken" },
      { accountId: "lin", fileId: "pdf", reason: "locked" },
    ]);
    expect(
      filesViewOf(withoutAccounts(both, (accountId) => accountId === "ada")).unopenable,
    ).toEqual([{ accountId: "lin", fileId: "pdf", reason: "locked" }]);
  });
});

/** A body that answers `bytes` in chunks of `chunk`, then breaks when `breakAt` is reached. */
const bodyOf = (bytes: Uint8Array, chunk: number, breakAt?: number) => {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (breakAt !== undefined && offset >= breakAt) {
        controller.error(new TypeError("terminated"));
        return;
      }
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunk));
      offset += chunk;
    },
  });
};

const patternOf = (size: number) => {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 7) % 251;
  return bytes;
};

describe("writeDownload", () => {
  it("streams a large body to its name, marked before it takes it", async () => {
    const folder = makeFolder();
    const bytes = patternOf(20 * 1024 * 1024 + 3);
    const seen: Array<number> = [];
    const marked: Array<string> = [];
    const outcome = await writeDownload({
      folder,
      name: "big.bin",
      size: bytes.length,
      body: bodyOf(bytes, 64 * 1024),
      progress: (received) => seen.push(received),
      beforePlacing: async (temporary) => {
        marked.push(path.basename(temporary));
      },
    });
    expect(outcome).toEqual({ ok: true, path: path.join(folder, "big.bin") });
    expect(readFileSync(path.join(folder, "big.bin")).equals(Buffer.from(bytes))).toBe(true);
    expect(seen.at(-1)).toBe(bytes.length);
    expect(marked[0]?.startsWith(temporaryDownloadPrefix)).toBe(true);
    expect(readdirSync(folder)).toEqual(["big.bin"]);
  });

  it("takes the first free name, never replacing a file", async () => {
    const folder = makeFolder();
    writeFileSync(path.join(folder, "a.txt"), "first");
    writeFileSync(path.join(folder, "a (1).txt"), "second");
    const outcome = await writeDownload({
      folder,
      name: "a.txt",
      size: 3,
      body: bodyOf(new Uint8Array([1, 2, 3]), 3),
      progress: () => {},
      beforePlacing: async () => {},
    });
    expect(outcome).toEqual({ ok: true, path: path.join(folder, "a (2).txt") });
    expect(readFileSync(path.join(folder, "a.txt"), "utf8")).toBe("first");
    expect(readFileSync(path.join(folder, "a (1).txt"), "utf8")).toBe("second");
  });

  it("leaves nothing behind when the body breaks, is short, is long or stalls", async () => {
    const bytes = patternOf(100_000);
    const cases = [
      { body: bodyOf(bytes, 10_000, 50_000), size: bytes.length, problem: "read" },
      { body: bodyOf(bytes.slice(0, 90_000), 10_000), size: bytes.length, problem: "length" },
      { body: bodyOf(bytes, 10_000), size: 50_000, problem: "length" },
      {
        body: new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }),
        size: 10,
        problem: "read",
      },
    ];
    for (const { body, size, problem } of cases) {
      const folder = makeFolder();
      const outcome = await writeDownload({
        folder,
        name: "x.bin",
        size,
        body,
        progress: () => {},
        beforePlacing: async () => {},
        stallMillis: 50,
      });
      expect(outcome).toEqual({ ok: false, problem });
      expect(readdirSync(folder)).toEqual([]);
    }
  });

  it("is done once the file has its name, even when its temporary name cannot go", async () => {
    const folder = makeFolder();
    fsControl.refuseRm = /^\.zeke-download-/;
    try {
      const outcome = await writeDownload({
        folder,
        name: "x.bin",
        size: 3,
        body: bodyOf(new Uint8Array([1, 2, 3]), 3),
        progress: () => {},
        beforePlacing: async () => {},
      });
      expect(outcome).toEqual({ ok: true, path: path.join(folder, "x.bin") });
    } finally {
      fsControl.refuseRm = undefined;
    }
  });

  it("places nothing once it is no longer wanted", async () => {
    const folder = makeFolder();
    const outcome = await writeDownload({
      folder,
      name: "x.bin",
      size: 3,
      body: bodyOf(new Uint8Array([1, 2, 3]), 3),
      progress: () => {},
      beforePlacing: async () => {},
      stillWanted: async () => false,
    });
    expect(outcome).toEqual({ ok: false, problem: "stopped" });
    expect(readdirSync(folder)).toEqual([]);
  });

  it("leaves nothing behind when the mark fails", async () => {
    const folder = makeFolder();
    const outcome = await writeDownload({
      folder,
      name: "x.bin",
      size: 3,
      body: bodyOf(new Uint8Array([1, 2, 3]), 3),
      progress: () => {},
      beforePlacing: () => Promise.reject(new Error("no")),
    });
    expect(outcome).toEqual({ ok: false, problem: "mark" });
    expect(readdirSync(folder)).toEqual([]);
  });
});

describe("A player's range", () => {
  it("reads one range of bytes, cut to the file, and nothing else", () => {
    expect(mediaSpanOf(null, 1000)).toBe("whole");
    expect(mediaSpanOf("bytes=0-", 1000)).toEqual({ start: 0, end: 999 });
    expect(mediaSpanOf("bytes=10-19", 1000)).toEqual({ start: 10, end: 19 });
    expect(mediaSpanOf("bytes=990-5000", 1000)).toEqual({ start: 990, end: 999 });
    expect(mediaSpanOf("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(mediaSpanOf("bytes=-5000", 1000)).toEqual({ start: 0, end: 999 });
    expect(mediaSpanOf("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(mediaSpanOf("bytes=-0", 1000)).toBe("unsatisfiable");
    // Several ranges, another unit or a malformed one: the whole file.
    expect(mediaSpanOf("bytes=0-1,5-6", 1000)).toBe("whole");
    expect(mediaSpanOf("items=0-1", 1000)).toBe("whole");
    expect(mediaSpanOf("bytes=20-10", 1000)).toBe("whole");
    expect(mediaSpanOf("bytes=abc", 1000)).toBe("whole");
  });
});
