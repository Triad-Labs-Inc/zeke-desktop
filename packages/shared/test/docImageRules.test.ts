import { describe, expect, it } from "vitest";
import {
  clampDocImageWidthPercent,
  defaultDocImageAlignment,
  docImageAlignmentClass,
  docImageAltMaxLength,
  docImageCaptionMaxLength,
  docImageContentTypeOf,
  docImageContentTypes,
  docImageKindOf,
  docImageKinds,
  docImageMaxBytes,
  docImageMaxPixels,
  docImageProblem,
  docImageStoreKey,
  docImageUrl,
  docImageWidthClass,
  docImageWidthClasses,
  docImageWidthPercents,
  isDocImageSize,
  normalizeDocImageAlignment,
  normalizeDocImageAlt,
  normalizeDocImageCaption,
  quantizeDocImageWidthPercent,
  readDocImageUrl,
} from "../src/docImageRules.ts";
import { fileContentTypes } from "../src/messageFileRules.ts";

const ascii = (text: string) => Array.from(text, (character) => character.charCodeAt(0));
const bytesOf = (...parts: ReadonlyArray<ReadonlyArray<number>>) =>
  new Uint8Array([...parts.flat(), ...Array.from({ length: 64 }, () => 0)]);

const u32 = (value: number) => [
  value >>> 24,
  (value >>> 16) & 255,
  (value >>> 8) & 255,
  value & 255,
];
/** A PNG's first bytes, up to its header's size. */
const png = (width: number, height: number) =>
  bytesOf(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    u32(13),
    ascii("IHDR"),
    u32(width),
    u32(height),
    [8, 6, 0, 0, 0],
  );

describe("doc image kinds", () => {
  it("are the four inline kinds, each with its content type", () => {
    expect(docImageKinds).toEqual(["png", "jpeg", "gif", "webp"]);
    expect(docImageContentTypes).toEqual(docImageKinds.map((kind) => fileContentTypes[kind]));
    for (const kind of docImageKinds) {
      expect(docImageContentTypeOf(kind)).toBe(fileContentTypes[kind]);
    }
  });

  it("are read from the bytes, never SVG or HTML", () => {
    expect(docImageKindOf(bytesOf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("png");
    expect(docImageKindOf(bytesOf([0xff, 0xd8, 0xff]))).toBe("jpeg");
    expect(docImageKindOf(bytesOf(ascii("GIF89a")))).toBe("gif");
    expect(docImageKindOf(bytesOf(ascii("RIFF"), [0, 0, 0, 0], ascii("WEBP")))).toBe("webp");
    expect(docImageKindOf(bytesOf(ascii("<svg xmlns='http://www.w3.org/2000/svg'>")))).toBeNull();
    expect(docImageKindOf(bytesOf(ascii("<!doctype html>")))).toBeNull();
  });
});

describe("doc image sizes", () => {
  it("allow up to 25 MiB and 50 megapixels", () => {
    expect(docImageMaxBytes).toBe(25 * 1024 * 1024);
    expect(isDocImageSize(docImageMaxBytes, 10_000, 5_000)).toBe(true);
    expect(isDocImageSize(docImageMaxBytes + 1, 10, 10)).toBe(false);
    expect(isDocImageSize(0, 10, 10)).toBe(false);
    expect(isDocImageSize(10, 10_000, 5_001)).toBe(false);
    expect(10_000 * 5_000).toBe(docImageMaxPixels);
    expect(isDocImageSize(10, 0, 10)).toBe(false);
    expect(isDocImageSize(10, 65_536, 1)).toBe(false);
    expect(isDocImageSize(10, 1.5, 10)).toBe(false);
  });

  it("name each problem of an image's bytes, the size read from its own header", () => {
    expect(docImageProblem(png(1920, 1080))).toBeNull();
    expect(docImageProblem(new Uint8Array())).toBe("empty");
    expect(docImageProblem(new Uint8Array(docImageMaxBytes + 1))).toBe("too-big");
    expect(docImageProblem(bytesOf(ascii("<svg xmlns='http://www.w3.org/2000/svg'>")))).toBe(
      "not-an-image",
    );
    expect(docImageProblem(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      "unreadable",
    );
    expect(docImageProblem(png(10_000, 5_001))).toBe("too-many-pixels");
    expect(docImageProblem(png(65_536, 1))).toBe("too-many-pixels");
  });

  it("are stored under a key of ids only", () => {
    expect(docImageStoreKey("w", "i")).toBe("doc-images/w/i");
  });
});

describe("doc image widths", () => {
  it("clamp to 20–100 percent, whole, the full width for anything not a number", () => {
    expect(clampDocImageWidthPercent(5)).toBe(20);
    expect(clampDocImageWidthPercent(140)).toBe(100);
    expect(clampDocImageWidthPercent(47.6)).toBe(48);
    expect(clampDocImageWidthPercent(Number.NaN)).toBe(100);
    expect(clampDocImageWidthPercent("50")).toBe(100);
    expect(clampDocImageWidthPercent(undefined)).toBe(100);
  });

  it("snap to 5 percent steps, with one public class per step", () => {
    expect(quantizeDocImageWidthPercent(47)).toBe(45);
    expect(quantizeDocImageWidthPercent(48)).toBe(50);
    expect(quantizeDocImageWidthPercent(1)).toBe(20);
    expect(docImageWidthClass(73)).toBe("doc-image-w-75");
    expect(docImageWidthClass(null)).toBe("doc-image-w-100");
    expect(docImageWidthPercents[0]).toBe(20);
    expect(docImageWidthPercents.at(-1)).toBe(100);
    expect(docImageWidthPercents).toHaveLength(17);
    for (let percent = -10; percent <= 120; percent += 1) {
      expect(docImageWidthClasses).toContain(docImageWidthClass(percent));
    }
  });
});

describe("doc image alignments", () => {
  it("are left, center or right, centred by default", () => {
    expect(defaultDocImageAlignment).toBe("center");
    expect(normalizeDocImageAlignment("left")).toBe("left");
    expect(normalizeDocImageAlignment("right")).toBe("right");
    expect(normalizeDocImageAlignment("justify")).toBe("center");
    expect(normalizeDocImageAlignment(undefined)).toBe("center");
    expect(docImageAlignmentClass("right")).toBe("doc-image-align-right");
    expect(docImageAlignmentClass("<x>")).toBe("doc-image-align-center");
  });
});

describe("doc image captions and alternative texts", () => {
  it("are trimmed, may be empty, and count characters", () => {
    expect(normalizeDocImageCaption("  A harbour at dawn  ")).toBe("A harbour at dawn");
    expect(normalizeDocImageCaption("   ")).toBe("");
    expect(normalizeDocImageCaption("🌿".repeat(docImageCaptionMaxLength))).toBe(
      "🌿".repeat(docImageCaptionMaxLength),
    );
    expect(normalizeDocImageCaption("a".repeat(docImageCaptionMaxLength + 1))).toBeNull();
    expect(normalizeDocImageAlt("a".repeat(docImageAltMaxLength))).toBe(
      "a".repeat(docImageAltMaxLength),
    );
    expect(normalizeDocImageAlt("a".repeat(docImageAltMaxLength + 1))).toBeNull();
  });

  it("refuse what Postgres cannot store", () => {
    expect(normalizeDocImageCaption("Dawn\u0000")).toBeNull();
    expect(normalizeDocImageAlt("Dawn \ud83c")).toBeNull();
  });
});

const place = {
  accountId: "account_1",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  docId: "20000000-0000-4000-8000-000000000001",
  imageId: "30000000-0000-4000-8000-000000000001",
} as const;

describe("doc image addresses", () => {
  it("are ids only, and read back exactly, a Try again query ignored", () => {
    const address = docImageUrl(place);
    expect(address).toBe(
      "zeke-file://doc-image/account_1/00000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000001/30000000-0000-4000-8000-000000000001",
    );
    expect(readDocImageUrl(address)).toEqual(place);
    expect(readDocImageUrl(`${address}?attempt=2`)).toEqual(place);
  });

  it("refuse anything else", () => {
    const address = docImageUrl(place);
    for (const other of [
      "not an address",
      address.replace("zeke-file:", "https:"),
      address.replace("doc-image", "link-preview"),
      `${address}/extra`,
      address.replace(`/${place.imageId}`, ""),
      address.replace(place.docId, "not-a-uuid"),
      address.replace("account_1", "account%201"),
      `${address}?attempt=0`,
      `${address}?attempt=2&x=1`,
      `${address}?other=1`,
      `${address}?`,
      `${address}#attempt=2`,
      `${address}?attempt=2#x`,
      address.replace("zeke-file://doc-image", "zeke-file://user@doc-image"),
    ]) {
      expect(readDocImageUrl(other)).toBeUndefined();
    }
  });
});
