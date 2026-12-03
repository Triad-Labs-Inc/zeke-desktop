/**
 * An image's width and height as its own header says them, read from its
 * first bytes without decoding it, in a file that imports nothing: for the
 * desktop app to refuse a picture before a browser decodes it (the
 * window's preview maker, and the main process's previews of messages).
 * Only the four kinds a message shows (PNG, JPEG, GIF, WebP); anything
 * else, or a header cut short, is `null`, and so is a GIF whose first
 * frame does not fit the size it states (`gifSize`). A JPEG's EXIF
 * orientation is not read: the pixel count is the same either way.
 */

/** How many first bytes {@link imageSizeOf} reads: enough for a JPEG's header after its metadata, and a GIF's first frame after its colour table and extensions. */
export const imageHeaderBytes = 512 * 1024;

/** An image's size in pixels. */
export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

const startsWith = (bytes: Uint8Array, signature: ReadonlyArray<number>, at = 0) =>
  bytes.length >= at + signature.length &&
  signature.every((byte, index) => bytes[at + index] === byte);

const ascii = (text: string) => Array.from(text, (character) => character.charCodeAt(0));

const sizeOrNull = (width: number, height: number): ImageSize | null =>
  width > 0 && height > 0 ? { width, height } : null;

const pngSize = (bytes: Uint8Array, view: DataView): ImageSize | null =>
  bytes.length >= 24 && startsWith(bytes, ascii("IHDR"), 12)
    ? sizeOrNull(view.getUint32(16), view.getUint32(20))
    : null;

/**
 * A GIF's size is its logical screen, but only once its first frame is
 * known to fit it: a browser enlarges the picture to where its first frame
 * ends (its left plus its width, its top plus its height), so a GIF that
 * says 1 by 1 can decode to gigabytes. The first image descriptor is
 * therefore read too, past the colour table and any extension blocks, and
 * the GIF has no size (`null`) when that frame ends outside the screen, or
 * is not found in `bytes`. Later frames are clipped to the screen, so only
 * the first counts.
 */
const gifSize = (bytes: Uint8Array, view: DataView): ImageSize | null => {
  if (bytes.length < 13) {
    return null;
  }
  const screen = sizeOrNull(view.getUint16(6, true), view.getUint16(8, true));
  if (screen === null) {
    return null;
  }
  const flags = bytes[10]!;
  // The global colour table, when the flag says there is one: 3 bytes per colour.
  let at = 13 + ((flags & 0x80) === 0 ? 0 : 3 * 2 ** ((flags & 0x07) + 1));
  while (at < bytes.length) {
    const block = bytes[at]!;
    if (block === 0x2c) {
      // The image descriptor: left, top, width, height, two bytes each.
      if (at + 9 > bytes.length) {
        return null;
      }
      const right = view.getUint16(at + 1, true) + view.getUint16(at + 5, true);
      const bottom = view.getUint16(at + 3, true) + view.getUint16(at + 7, true);
      return right > screen.width || bottom > screen.height ? null : screen;
    }
    if (block !== 0x21) {
      // The trailer before any frame, or bytes that are not a GIF's.
      return null;
    }
    // An extension: its label, then data blocks, each led by its length, until one of length 0.
    at += 2;
    while (at < bytes.length && bytes[at] !== 0) {
      at += 1 + bytes[at]!;
    }
    at += 1;
  }
  return null;
};

const webpSize = (bytes: Uint8Array, view: DataView): ImageSize | null => {
  if (bytes.length < 30) {
    return null;
  }
  if (startsWith(bytes, ascii("VP8 "), 12) && startsWith(bytes, [0x9d, 0x01, 0x2a], 23)) {
    return sizeOrNull(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
  }
  if (startsWith(bytes, ascii("VP8L"), 12) && bytes[20] === 0x2f) {
    const bits = view.getUint32(21, true);
    return sizeOrNull((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (startsWith(bytes, ascii("VP8X"), 12)) {
    const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
    const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
    return sizeOrNull(width, height);
  }
  return null;
};

/** The start-of-frame markers, whose segment holds the frame's height and width. */
const jpegFrameMarkers = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

const jpegSize = (bytes: Uint8Array, view: DataView): ImageSize | null => {
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) {
      return null;
    }
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      // A fill byte before the marker.
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      // A marker with no segment.
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      // The end, or the image data: no frame header before it.
      return null;
    }
    const length = view.getUint16(at + 2);
    if (length < 2) {
      return null;
    }
    if (jpegFrameMarkers.has(marker)) {
      return at + 9 <= bytes.length
        ? sizeOrNull(view.getUint16(at + 7), view.getUint16(at + 5))
        : null;
    }
    at += 2 + length;
  }
  return null;
};

/** The width and height `bytes` (an image's first bytes) say, or `null`. */
export const imageSizeOf = (bytes: Uint8Array): ImageSize | null => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return pngSize(bytes, view);
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return jpegSize(bytes, view);
  }
  if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"))) {
    return gifSize(bytes, view);
  }
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) {
    return webpSize(bytes, view);
  }
  return null;
};

/** Whether a PNG has an `acTL` chunk before its first `IDAT`: an animated PNG. */
const pngIsAnimated = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  while (at + 8 <= bytes.length) {
    const length = view.getUint32(at);
    if (startsWith(bytes, ascii("acTL"), at + 4)) {
      return true;
    }
    if (startsWith(bytes, ascii("IDAT"), at + 4)) {
      return false;
    }
    at += 12 + length;
  }
  return false;
};

/** Skips a GIF's data sub-blocks from `at`: answers where they end, or `undefined` when cut short. */
const afterSubBlocks = (bytes: Uint8Array, start: number): number | undefined => {
  let at = start;
  while (at < bytes.length) {
    const size = bytes[at] ?? 0;
    if (size === 0) {
      return at + 1;
    }
    at += 1 + size;
  }
  return undefined;
};

/** Whether a GIF holds more than one frame (image descriptor). */
const gifIsAnimated = (bytes: Uint8Array) => {
  const packed = bytes[10] ?? 0;
  let at = 13 + ((packed & 0x80) === 0 ? 0 : 3 * 2 ** ((packed & 0x07) + 1));
  let frames = 0;
  while (at < bytes.length) {
    const block = bytes[at];
    if (block === 0x2c) {
      frames += 1;
      if (frames > 1) {
        return true;
      }
      const localPacked = bytes[at + 9] ?? 0;
      const table = (localPacked & 0x80) === 0 ? 0 : 3 * 2 ** ((localPacked & 0x07) + 1);
      // The descriptor, its colour table, the LZW code size, then the data.
      const end = afterSubBlocks(bytes, at + 10 + table + 1);
      if (end === undefined) {
        return false;
      }
      at = end;
    } else if (block === 0x21) {
      const end = afterSubBlocks(bytes, at + 2);
      if (end === undefined) {
        return false;
      }
      at = end;
    } else {
      return false;
    }
  }
  return false;
};

/** Whether a WebP's extended header (`VP8X`) has its animation flag. */
const webpIsAnimated = (bytes: Uint8Array) =>
  startsWith(bytes, ascii("VP8X"), 12) && ((bytes[20] ?? 0) & 0x02) !== 0;

/** An image's size, as {@link imageSizeOf} reads it, and whether it moves. */
export interface ImageFacts extends ImageSize {
  /** A GIF of more than one frame, an animated PNG (APNG), or an animated WebP. */
  readonly animated: boolean;
}

/**
 * The size `bytes` (an image's bytes) say and whether the image moves, or
 * `null` when {@link imageSizeOf} says no size. Whether it moves reads the
 * whole of what it is given: a PNG's chunks before its first `IDAT`, a
 * GIF's blocks until a second frame, a WebP's extended header.
 */
export const imageFactsOf = (bytes: Uint8Array): ImageFacts | null => {
  const size = imageSizeOf(bytes);
  if (size === null) {
    return null;
  }
  const animated = startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    ? pngIsAnimated(bytes)
    : startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"))
      ? gifIsAnimated(bytes)
      : startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)
        ? webpIsAnimated(bytes)
        : false;
  return { ...size, animated };
};
