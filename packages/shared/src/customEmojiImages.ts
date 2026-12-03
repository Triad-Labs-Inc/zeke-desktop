import { customEmojiMaxBytes, customEmojiMaxSide } from "./customEmojiNames.ts";
import { detectFileKind, type FileKind } from "./messageFileRules.ts";
import { imageSizeOf } from "./imageSizes.ts";

/**
 * What a custom emoji's image is, read from its bytes alone, never from a
 * name, a type or what an uploader or Slack says: the server's check of an
 * upload and of an image imported from Slack, and the window's check before
 * it sends one. It imports no Effect, so the window can use it.
 *
 * - The kind from the first bytes (`detectFileKind`): PNG, JPEG, GIF or
 *   WebP. SVG, and anything else, is refused: an SVG can carry script.
 * - The width and height from the image's own header (`imageSizeOf`), each
 *   at most {@link customEmojiMaxSide}. A GIF counts only once its first
 *   frame fits the size it states.
 * - Whether it moves: a GIF of more than one frame, a PNG with an
 *   animation control chunk (APNG), or a WebP whose extended header says
 *   it is animated.
 */

/** A custom emoji's image as its bytes say. */
export interface CustomEmojiImage {
  readonly kind: FileKind;
  readonly width: number;
  readonly height: number;
  readonly animated: boolean;
  readonly size: number;
}

/**
 * Why an image cannot be a custom emoji: `too-large`, more than
 * {@link customEmojiMaxBytes} (or none at all); `not-an-image`, not a PNG,
 * JPEG, GIF or WebP by its bytes, or a header that says no size;
 * `too-many-pixels`, a side over {@link customEmojiMaxSide}.
 */
export type CustomEmojiImageProblem = "too-large" | "not-an-image" | "too-many-pixels";

const startsWith = (bytes: Uint8Array, text: string, at = 0) =>
  bytes.length >= at + text.length &&
  Array.from(text).every((character, index) => bytes[at + index] === character.charCodeAt(0));

/** Whether a PNG has an `acTL` chunk before its first `IDAT`: an animated PNG. */
const pngIsAnimated = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  while (at + 8 <= bytes.length) {
    const length = view.getUint32(at);
    if (startsWith(bytes, "acTL", at + 4)) {
      return true;
    }
    if (startsWith(bytes, "IDAT", at + 4)) {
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
  startsWith(bytes, "VP8X", 12) && ((bytes[20] ?? 0) & 0x02) !== 0;

/** Whether the image of `kind` in `bytes` moves. */
const isAnimated = (bytes: Uint8Array, kind: FileKind) =>
  kind === "png"
    ? pngIsAnimated(bytes)
    : kind === "gif"
      ? gifIsAnimated(bytes)
      : kind === "webp"
        ? webpIsAnimated(bytes)
        : false;

/** `bytes` as a custom emoji's image, or why they cannot be one. */
export const customEmojiImageOf = (
  bytes: Uint8Array,
): CustomEmojiImage | { readonly problem: CustomEmojiImageProblem } => {
  if (bytes.length === 0 || bytes.length > customEmojiMaxBytes) {
    return { problem: "too-large" };
  }
  const kind = detectFileKind(bytes);
  const size = kind === null ? null : imageSizeOf(bytes);
  if (kind === null || size === null) {
    return { problem: "not-an-image" };
  }
  if (size.width > customEmojiMaxSide || size.height > customEmojiMaxSide) {
    return { problem: "too-many-pixels" };
  }
  return {
    kind,
    width: size.width,
    height: size.height,
    animated: isAnimated(bytes, kind),
    size: bytes.length,
  };
};
