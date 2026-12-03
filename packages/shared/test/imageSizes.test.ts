import { describe, expect, it } from "vitest";
import { imageFactsOf, imageSizeOf } from "../src/imageSizes.ts";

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

/** A GIF up to its first frame's descriptor: `before` goes between the screen and the frame. */
const gif = (
  screen: readonly [number, number],
  frame: readonly [number, number] | null,
  before: ReadonlyArray<number> = [],
  flags = 0,
  at: readonly [number, number] = [0, 0],
) =>
  bytes(
    "GIF89a",
    u16le(screen[0]),
    u16le(screen[1]),
    [flags, 0, 0],
    before,
    frame === null
      ? [0x3b]
      : [0x2c, ...u16le(at[0]), ...u16le(at[1]), ...u16le(frame[0]), ...u16le(frame[1]), 0],
  );
/** A looping extension and a graphic control extension, as an animated GIF has before its frame. */
const extensions = Array.from(
  bytes([0x21, 0xff, 11], "NETSCAPE2.0", [3, 1, 0, 0, 0], [0x21, 0xf9, 4, 0, 10, 0, 0, 0]),
);

describe("an image's size from its header", () => {
  it("reads a PNG's", () => {
    expect(imageSizeOf(png(1600, 1200))).toEqual({ width: 1600, height: 1200 });
    expect(imageSizeOf(png(100_000, 100_000))).toEqual({ width: 100_000, height: 100_000 });
  });

  it("reads a GIF's, once its first frame is seen to fit", () => {
    expect(imageSizeOf(gif([640, 480], [640, 480]))).toEqual({ width: 640, height: 480 });
    expect(imageSizeOf(gif([640, 480], [20, 10]))).toEqual({ width: 640, height: 480 });
    // Past a global colour table of 4 colours (12 bytes) and the extensions.
    // Filled with the descriptor's byte, so a reader that does not skip the table finds a false frame.
    const table = Array.from({ length: 12 }, () => 0x2c);
    expect(imageSizeOf(gif([640, 480], [640, 480], [...table, ...extensions], 0x81))).toEqual({
      width: 640,
      height: 480,
    });
  });

  it("gives no size to a GIF whose first frame is larger than the screen it states", () => {
    // A browser enlarges the picture to the frame: 1 by 1 would decode as 20,000 by 20,000.
    expect(imageSizeOf(gif([1, 1], [20_000, 20_000]))).toBeNull();
    expect(imageSizeOf(gif([640, 480], [641, 480]))).toBeNull();
    expect(imageSizeOf(gif([640, 480], [640, 481], extensions))).toBeNull();
    expect(imageSizeOf(gif([0, 0], [20_000, 20_000]))).toBeNull();
    // A small frame placed far outside the screen enlarges it as much.
    expect(imageSizeOf(gif([1, 1], [1, 1], [], 0, [0xfffe, 0xfffe]))).toBeNull();
    expect(imageSizeOf(gif([640, 480], [20, 10], [], 0, [621, 0]))).toBeNull();
    expect(imageSizeOf(gif([640, 480], [20, 10], [], 0, [0, 471]))).toBeNull();
    // Placed inside it, the frame fits.
    expect(imageSizeOf(gif([640, 480], [20, 10], [], 0, [620, 470]))).toEqual({
      width: 640,
      height: 480,
    });
  });

  it("gives no size to a GIF whose first frame is not in the bytes read", () => {
    // Only the screen, as the header alone.
    expect(imageSizeOf(bytes("GIF89a", u16le(640), u16le(480), [0, 0, 0]))).toBeNull();
    // No frame at all, a descriptor cut short, an extension that never ends, and other bytes.
    expect(imageSizeOf(gif([640, 480], null))).toBeNull();
    expect(imageSizeOf(gif([640, 480], [640, 480]).subarray(0, 20))).toBeNull();
    expect(imageSizeOf(gif([640, 480], [640, 480], [0x21, 0xfe, 255, 1, 2, 3]))).toBeNull();
    expect(imageSizeOf(gif([640, 480], [640, 480], [0x00]))).toBeNull();
    // A colour table the flag promises but the bytes do not hold.
    expect(imageSizeOf(gif([640, 480], [640, 480], [], 0x87))).toBeNull();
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

/**
 * Whole small images as their makers write them, for whether one moves: a
 * PNG's chunks (an APNG's `acTL` must come before its first `IDAT`, and its
 * frames follow as `fcTL` and `fdAT`), and a WebP's extended header with
 * its animation flag and the `ANIM` and `ANMF` chunks behind it.
 */
const u32le = (value: number) => [
  value & 255,
  (value >>> 8) & 255,
  (value >>> 16) & 255,
  value >>> 24,
];
const pngChunk = (type: string, data: ReadonlyArray<number>) =>
  // The CRC is never read.
  Array.from(bytes(u32be(data.length), type, data, [0, 0, 0, 0]));
const fcTL = (sequence: number) =>
  pngChunk("fcTL", [
    ...u32be(sequence),
    ...u32be(16),
    ...u32be(16),
    ...u32be(0),
    ...u32be(0),
    ...u16be(1),
    ...u16be(10),
    0,
    0,
  ]);
const wholePng = (chunks: ReadonlyArray<ReadonlyArray<number>>) =>
  bytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    pngChunk("IHDR", [...u32be(16), ...u32be(16), 8, 6, 0, 0, 0]),
    ...chunks,
    pngChunk("IEND", []),
  );
const idat = pngChunk("IDAT", [0x78, 0x9c, 0, 0]);
const acTL = pngChunk("acTL", [...u32be(2), ...u32be(0)]);
const apng = wholePng([
  pngChunk("tEXt", Array.from(bytes("Software\0maker"))),
  acTL,
  fcTL(0),
  idat,
  fcTL(1),
  pngChunk("fdAT", [...u32be(2), 0x78, 0x9c, 0, 0]),
]);

const webpChunk = (type: string, data: ReadonlyArray<number>) =>
  Array.from(bytes(type, u32le(data.length), data, data.length % 2 === 1 ? [0] : []));
const wholeWebp = (flags: number, chunks: ReadonlyArray<ReadonlyArray<number>>) => {
  const body = [
    ...webpChunk("VP8X", [flags, 0, 0, 0, ...u24le(31), ...u24le(31)]),
    ...chunks.flat(),
  ];
  return bytes("RIFF", u32le(4 + body.length), "WEBP", body);
};
const anmf = webpChunk("ANMF", [
  ...u24le(0),
  ...u24le(0),
  ...u24le(31),
  ...u24le(31),
  ...u24le(100),
  0,
  ...webpChunk("VP8L", [0x2f, 31, 0xc0, 0x07, 0, 0]),
]);
const animatedWebp = wholeWebp(0x02 | 0x10, [webpChunk("ANIM", [0, 0, 0, 0, 0, 0]), anmf, anmf]);

describe("whether an image moves", () => {
  it("counts an APNG as animated: a PNG with an animation control chunk before its first IDAT", () => {
    expect(imageFactsOf(apng)).toEqual({ width: 16, height: 16, animated: true });
    expect(imageFactsOf(wholePng([idat]))).toEqual({ width: 16, height: 16, animated: false });
    // An acTL after the image data is not an APNG: browsers draw it still.
    expect(imageFactsOf(wholePng([idat, acTL]))?.animated).toBe(false);
  });

  it("counts an animated WebP by its extended header's flag", () => {
    expect(imageFactsOf(animatedWebp)).toEqual({ width: 32, height: 32, animated: true });
    const still = wholeWebp(0x10, [
      webpChunk("ALPH", [0, 0]),
      webpChunk("VP8L", [0x2f, 31, 0xc0, 0x07, 0, 0]),
    ]);
    expect(imageFactsOf(still)).toEqual({ width: 32, height: 32, animated: false });
    const lossy = bytes(
      "RIFF",
      u32le(22),
      "WEBP",
      webpChunk("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(32), ...u16le(32), 0, 0]),
    );
    expect(imageFactsOf(lossy)).toEqual({ width: 32, height: 32, animated: false });
  });

  it("counts a GIF of more than one frame", () => {
    const frame = [0x2c, ...u16le(0), ...u16le(0), ...u16le(8), ...u16le(8), 0, 2, 1, 0, 0];
    const gifOf = (frames: number) =>
      bytes(
        "GIF89a",
        u16le(8),
        u16le(8),
        [0, 0, 0],
        extensions,
        ...Array.from({ length: frames }, () => frame),
        [0x3b],
      );
    expect(imageFactsOf(gifOf(1))?.animated).toBe(false);
    expect(imageFactsOf(gifOf(2))?.animated).toBe(true);
  });
});
