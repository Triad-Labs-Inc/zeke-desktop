import { describe, expect, it } from "vitest";
import {
  readStudioFileUrl,
  studioFileKindForPath,
  studioFileUrl,
  studioMimeTypeForPath,
  studioSafeServeMimeType,
} from "../src/studioFileUrls.ts";

describe("studioFileUrls", () => {
  it("round-trips valid zeke-file://studio/<fileId>/<version> URLs", () => {
    const cases: ReadonlyArray<readonly [string, number]> = [
      ["file-1", 1],
      ["abc_DEF-123", 42],
      ["a".repeat(128), 999_999_999],
    ];
    for (const [fileId, versionNumber] of cases) {
      const url = studioFileUrl(fileId, versionNumber);
      expect(url).toBe(`zeke-file://studio/${fileId}/${versionNumber}`);
      expect(readStudioFileUrl(url)).toEqual({ fileId, versionNumber });
    }
  });

  it("rejects traversal, query, fragment, percent-encoding, userinfo, port, leading zeros, and normalization tricks", () => {
    const invalidUrls = [
      "",
      "https://studio/file-1/1",
      "file:///etc/passwd",
      "zeke-file://preview/file-1/1",
      "zeke-file://STUDIO/file-1/1",
      "ZEKE-FILE://studio/file-1/1",
      "zeke-file://user@studio/file-1/1",
      "zeke-file://user:pass@studio/file-1/1",
      "zeke-file://studio:8080/file-1/1",
      "zeke-file://studio/file-1/1?download=1",
      "zeke-file://studio/file-1/1#page=2",
      "zeke-file://studio/file-1/1/",
      "zeke-file://studio//file-1/1",
      "zeke-file://studio/file-1/1/extra",
      "zeke-file://studio/file-1",
      "zeke-file://studio/../file-1/1",
      "zeke-file://studio/./file-1/1",
      "zeke-file://studio/file-1/../2",
      "zeke-file://studio/%2e%2e/1",
      "zeke-file://studio/file%2f1/1",
      "zeke-file://studio/file-1/0",
      "zeke-file://studio/file-1/01",
      "zeke-file://studio/file-1/-1",
      "zeke-file://studio/file-1/1.5",
      "zeke-file://studio/file-1/1000000000",
      `zeke-file://studio/${"a".repeat(129)}/1`,
      "zeke-file://studio/file.with.dot/1",
      "zeke-file://studio/file\\1/1",
      "zeke-file://studio/file\0/1",
      " zeke-file://studio/file-1/1",
      "zeke-file://studio/file-1/1 ",
    ];

    for (const candidate of invalidUrls) {
      expect(readStudioFileUrl(candidate)).toBeUndefined();
    }
  });

  it("maps file extensions to MIME types and downgrades active markup in studioSafeServeMimeType", () => {
    expect(studioMimeTypeForPath("report.PDF")).toBe("application/pdf");
    expect(studioMimeTypeForPath("/dir/sheet.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(studioMimeTypeForPath("deck.pptx")).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    expect(studioMimeTypeForPath("photo.png")).toBe("image/png");
    expect(studioMimeTypeForPath("vector.svg")).toBe("image/svg+xml");
    expect(studioMimeTypeForPath("page.html")).toBe("text/html");
    expect(studioMimeTypeForPath("page.xhtml")).toBe("application/xhtml+xml");
    expect(studioMimeTypeForPath("script.js")).toBe("text/javascript");
    expect(studioMimeTypeForPath("README")).toBe("application/octet-stream");
    expect(studioMimeTypeForPath(".env")).toBe("application/octet-stream");
    expect(studioMimeTypeForPath("report.constructor")).toBe("application/octet-stream");
    expect(studioMimeTypeForPath("file.__proto__")).toBe("application/octet-stream");
    expect(studioSafeServeMimeType(studioMimeTypeForPath("report.constructor"))).toBe(
      "application/octet-stream",
    );
    expect(studioSafeServeMimeType(studioMimeTypeForPath("file.__proto__"))).toBe(
      "application/octet-stream",
    );

    // Safe MIME types pass through.
    expect(studioSafeServeMimeType("application/pdf")).toBe("application/pdf");
    expect(studioSafeServeMimeType("image/png")).toBe("image/png");
    expect(studioSafeServeMimeType("IMAGE/JPEG")).toBe("image/jpeg");
    expect(studioSafeServeMimeType("text/markdown")).toBe("text/markdown");
    expect(studioSafeServeMimeType("text/csv")).toBe("text/csv");
    expect(studioSafeServeMimeType("application/json")).toBe("application/json");

    // Active markup and parameterized/unknown types ALWAYS downgrade to octet-stream.
    const blockedMimes = [
      "text/html",
      "TEXT/HTML",
      "text/html; charset=utf-8",
      "image/svg+xml",
      "IMAGE/SVG+XML",
      "application/xhtml+xml",
      "text/javascript",
      "application/javascript",
      "application/xml",
      "text/xml",
      "image/png; charset=utf-8",
      "application/octet-stream",
    ];
    for (const mime of blockedMimes) {
      expect(studioSafeServeMimeType(mime)).toBe("application/octet-stream");
    }
  });

  it("classifies Studio file kinds without treating SVG as a safe raster image", () => {
    expect(studioFileKindForPath("q4.pdf")).toBe("pdf");
    expect(studioFileKindForPath("model.xlsx")).toBe("spreadsheet");
    expect(studioFileKindForPath("model.xls")).toBe("spreadsheet");
    expect(studioFileKindForPath("slides.pptx")).toBe("presentation");
    expect(studioFileKindForPath("chart.png")).toBe("image");
    expect(studioFileKindForPath("chart.webp")).toBe("image");
    expect(studioFileKindForPath("icon.svg")).toBe("other");
    expect(studioFileKindForPath("notes.md")).toBe("markdown");
    expect(studioFileKindForPath("data.csv")).toBe("csv");
    expect(studioFileKindForPath("data.tsv")).toBe("csv");
    expect(studioFileKindForPath("app.ts")).toBe("code");
    expect(studioFileKindForPath("index.html")).toBe("code");
    expect(studioFileKindForPath("notes.txt")).toBe("text");
    expect(studioFileKindForPath("archive.bin")).toBe("other");
  });
});
