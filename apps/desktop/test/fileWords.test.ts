import { describe, expect, it } from "vitest";
import {
  fileDetail,
  fileTypeWord,
  isFileDrag,
  middleCut,
  pastedFileName,
  uploadPercent,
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
    expect(fileDetail("Northwind renewal.pdf", 2.4 * 1024 * 1024)).toBe("PDF · 2.4 MB");
    expect(fileDetail("all-hands-recording.mov", 312 * 1024 * 1024)).toBe("MOV · 312 MB");
    expect(fileDetail("LICENSE", 512)).toBe("File · 512 bytes");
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
    expect(uploadPercent(0, 1000)).toBe(0);
    expect(uploadPercent(399, 1000)).toBe(39);
    expect(uploadPercent(1000, 1000)).toBe(100);
    expect(uploadPercent(2000, 1000)).toBe(100);
    expect(uploadPercent(0, 0)).toBe(100);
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
