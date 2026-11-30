/**
 * An image's width and height as its own header says them, read from its
 * first bytes without decoding it, in a file that imports nothing: for the
 * desktop app to refuse a picture before a browser decodes it (the
 * window's preview maker, and the main process's previews of messages).
 * Only the four kinds a message shows (PNG, JPEG, GIF, WebP); anything
 * else, or a header cut short, is `null`. A JPEG's EXIF orientation is
 * not read: the pixel count is the same either way.
 */

/** How many first bytes {@link imageSizeOf} reads: enough for a JPEG's header after its metadata. */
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

const gifSize = (bytes: Uint8Array, view: DataView): ImageSize | null =>
  bytes.length >= 10 ? sizeOrNull(view.getUint16(6, true), view.getUint16(8, true)) : null;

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
