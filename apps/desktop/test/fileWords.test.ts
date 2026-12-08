import { describe, expect, it } from "vitest";
import {
  attachmentCountLine,
  blockedFilesLine,
  fileCardDetail,
  fileDetail,
  fileTypeWord,
  isDownloadOnlyName,
  isFileDrag,
  middleCut,
  pastedFileName,
  percentOf,
  trayFileDetail,
} from "../src/renderer/lib/fileWords.ts";

/** How a file reads in the window (`lib/fileWords.ts`). */

describe("a file's type word", () => {
  it("is its extension in capitals", () => {
    expect(fileTypeWord("Northwind renewal.pdf")).toBe("PDF");
    expect(fileTypeWord("photo.final.JpEg")).toBe("JPEG");
    expect(fileTypeWord("archive.tar.gz")).toBe("GZ");
  });

  it("is File with no extension, a leading dot only, or an ending that is not one", () => {
    expect(fileTypeWord("README")).toBe("File");
    expect(fileTypeWord(".env")).toBe("File");
    expect(fileTypeWord("notes.")).toBe("File");
    expect(fileTypeWord("Meeting at 10.30 am")).toBe("File");
    expect(fileTypeWord("draft.backup2026")).toBe("File");
  });
});

describe("the line under a file's name", () => {
  it("is its type and size, as the design writes them", () => {
    expect(fileDetail("Northwind renewal.pdf", 2_400_077)).toBe("PDF · 2.4 MB");
    expect(fileDetail("all-hands-recording.mov", 312_000_000)).toBe("MOV · 312 MB");
    expect(fileDetail("LICENSE", 512)).toBe("File · 512 bytes");
  });
});

describe("a saved message's file card line", () => {
  it("says an SVG or an HTML page only downloads, by its extension in any case", () => {
    expect(fileCardDetail("shell.svg", 18_000)).toBe("SVG · 18 KB · Download only");
    expect(fileCardDetail("landing.html", 42_000)).toBe("HTML · 42 KB · Download only");
    expect(fileCardDetail("old.HTM", 42_000)).toBe("HTM · 42 KB · Download only");
    expect(fileCardDetail("feed.xhtml", 42_000)).toBe("XHTML · 42 KB · Download only");
    expect(["a.svg", "b.SVG", "c.Html", "d.htm", "e.xhtml"].every(isDownloadOnlyName)).toBe(true);
  });

  it("is the plain type and size for every other file, or a name that only looks like one", () => {
    expect(fileCardDetail("Northwind renewal.pdf", 2_400_077)).toBe("PDF · 2.4 MB");
    expect(isDownloadOnlyName("svg")).toBe(false);
    expect(isDownloadOnlyName(".html")).toBe(false);
    expect(isDownloadOnlyName("logo.svg.png")).toBe(false);
    expect(isDownloadOnlyName("page.html5")).toBe(false);
    expect(isDownloadOnlyName("notes.shtml")).toBe(false);
  });
});

describe("a long name cut in the middle", () => {
  it("keeps a name that fits", () => {
    expect(middleCut("site-plan.png")).toBe("site-plan.png");
    expect(middleCut("a".repeat(22))).toBe("a".repeat(22));
  });

  it("keeps the ending with the extension, and as many characters as fit", () => {
    const cut = middleCut("Northwind renewal final v3.pdf");
    expect(cut).toBe("Northwind ren…l v3.pdf");
    expect(Array.from(cut)).toHaveLength(22);
    expect(middleCut("abcdefghijklmnopqrstuvwxyz", 10)).toBe("abcde…wxyz");
  });

  it("never splits an emoji", () => {
    const cut = middleCut(`${"😀".repeat(30)}.png`, 12);
    expect(Array.from(cut)).toHaveLength(12);
    expect(cut.isWellFormed()).toBe(true);
    expect(cut.endsWith(".png")).toBe(true);
  });
});

describe("an upload's percent", () => {
  it("is whole, between 0 and 100", () => {
    expect(percentOf(0, 1000)).toBe(0);
    expect(percentOf(399, 1000)).toBe(39);
    expect(percentOf(1000, 1000)).toBe(100);
    expect(percentOf(2000, 1000)).toBe(100);
    expect(percentOf(0, 0)).toBe(100);
  });
});

describe("a pasted file's name", () => {
  const now = new Date(2026, 10, 30, 14, 5);

  it("names a picture with no useful name after when it was pasted", () => {
    expect(pastedFileName("image.png", "image/png", now)).toBe(
      "Pasted image 2026-11-30 at 14.05.png",
    );
    expect(pastedFileName("", "image/jpeg", now)).toBe("Pasted image 2026-11-30 at 14.05.jpg");
  });

  it("keeps any other name", () => {
    expect(pastedFileName("Q3 report.pdf", "application/pdf", now)).toBe("Q3 report.pdf");
    expect(pastedFileName("image-1.png", "image/png", now)).toBe("image-1.png");
  });
});

describe("a drag of files", () => {
  it("is one whose types hold Files, never a text or link drag", () => {
    expect(isFileDrag(["Files"])).toBe(true);
    expect(isFileDrag(["text/plain", "Files"])).toBe(true);
    expect(isFileDrag(["text/plain", "text/html"])).toBe(false);
    expect(isFileDrag(undefined)).toBe(false);
    expect(isFileDrag(null)).toBe(false);
  });
});

describe("a tray file's line", () => {
  it("says where it stands: ready or waiting with its size, uploading with its percent", () => {
    const size = 1_200_000;
    expect(trayFileDetail({ status: "ready", uploadedBytes: size, size })).toBe("Ready · 1.2 MB");
    expect(trayFileDetail({ status: "waiting", uploadedBytes: 0, size })).toBe("Waiting · 1.2 MB");
    expect(trayFileDetail({ status: "uploading", uploadedBytes: 768_000, size })).toBe(
      "Uploading · 64%",
    );
  });
});

describe("the tray's count", () => {
  it("counts the files toward the message's limit, and the uploads a send would wait for", () => {
    expect(attachmentCountLine(3, 0)).toBe("3 / 10 files");
    expect(attachmentCountLine(3, 1)).toBe("3 / 10 files · Waiting for 1 upload…");
    expect(attachmentCountLine(10, 4)).toBe("10 / 10 files · Waiting for 4 uploads…");
  });
});

describe("the blocked files' notice", () => {
  it("names one file, and counts several", () => {
    expect(blockedFilesLine(["setup.exe"])).toBe("setup.exe couldn't be attached");
    expect(blockedFilesLine(["setup.exe", "disk.iso"])).toBe("2 files couldn't be attached");
  });
});
