import { describe, expect, it } from "vitest";
import { imageSizeOf } from "../src/imageSizes.ts";

/** An image's size read from its header, without decoding it (`imageSizes.ts`). */

const bytes = (...parts: ReadonlyArray<ReadonlyArray<number> | string>) =>
  new Uint8Array(
    parts.flatMap((part) =>
      typeof part === "string" ? Array.from(part, (character) => character.charCodeAt(0)) : part,
    ),
  );
const u32be = (value: number) => [
  value >>> 24,
  (value >>> 16) & 255,
  (value >>> 8) & 255,
  value & 255,
];
const u16be = (value: number) => [value >>> 8, value & 255];
const u16le = (value: number) => [value & 255, value >>> 8];
const u24le = (value: number) => [value & 255, (value >>> 8) & 255, value >>> 16];

const png = (width: number, height: number) =>
  bytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    u32be(13),
    "IHDR",
    u32be(width),
    u32be(height),
    [8, 6, 0, 0, 0],
  );

const riff = (chunk: string, body: ReadonlyArray<number>) =>
  bytes("RIFF", u32be(0), "WEBP", chunk, u32be(0), body);

describe("an image's size from its header", () => {
  it("reads a PNG's", () => {
    expect(imageSizeOf(png(1600, 1200))).toEqual({ width: 1600, height: 1200 });
    expect(imageSizeOf(png(100_000, 100_000))).toEqual({ width: 100_000, height: 100_000 });
  });

  it("reads a GIF's", () => {
    expect(imageSizeOf(bytes("GIF89a", u16le(640), u16le(480), [0, 0, 0]))).toEqual({
      width: 640,
      height: 480,
    });
  });

  it("reads a JPEG's past its metadata and fill bytes", () => {
    const exif = Array.from(bytes([0xff, 0xe1], u16be(10), "Exif", [0, 0, 0, 0]));
    const jpeg = bytes(
      [0xff, 0xd8],
      exif,
      [0xff, 0xff, 0xc2],
      u16be(17),
      [8],
      u16be(3024),
      u16be(4032),
      [3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1],
    );
    expect(imageSizeOf(jpeg)).toEqual({ width: 4032, height: 3024 });
    // The image data before any frame header: no size.
    expect(imageSizeOf(bytes([0xff, 0xd8, 0xff, 0xda], u16be(8), [0, 0, 0, 0, 0, 0]))).toBeNull();
  });

  it("reads a WebP's, lossy, lossless and extended", () => {
    expect(
      imageSizeOf(riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(800), ...u16le(600)])),
    ).toEqual({ width: 800, height: 600 });
    const lossless = (799 & 0x3fff) | ((599 & 0x3fff) << 14);
    expect(
      imageSizeOf(
        riff("VP8L", [
          0x2f,
          lossless & 255,
          (lossless >>> 8) & 255,
          (lossless >>> 16) & 255,
          lossless >>> 24,
          0,
          0,
          0,
          0,
          0,
        ]),
      ),
    ).toEqual({ width: 800, height: 600 });
    expect(
      imageSizeOf(riff("VP8X", [0, 0, 0, 0, ...u24le(16_383), ...u24le(9_999), 0, 0])),
    ).toEqual({ width: 16_384, height: 10_000 });
  });

  it("is none for anything else or a header cut short", () => {
    expect(imageSizeOf(bytes("<svg width='10' height='10'>"))).toBeNull();
    expect(imageSizeOf(png(10, 10).subarray(0, 20))).toBeNull();
    expect(imageSizeOf(png(0, 10))).toBeNull();
    expect(imageSizeOf(new Uint8Array())).toBeNull();
  });
});
