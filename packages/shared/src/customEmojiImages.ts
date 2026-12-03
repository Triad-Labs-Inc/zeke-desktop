import { customEmojiMaxBytes, customEmojiMaxSide } from "./customEmojiNames.ts";
import { detectFileKind, type FileKind } from "./messageFileRules.ts";
import { imageFactsOf } from "./imageSizes.ts";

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
 * - Whether it moves (`imageFactsOf`): a GIF of more than one frame, a
 *   PNG with an animation control chunk (APNG), or a WebP whose extended
 *   header says it is animated.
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
export const customEmojiImageProblems = ["too-large", "not-an-image", "too-many-pixels"] as const;

export type CustomEmojiImageProblem = (typeof customEmojiImageProblems)[number];

/** `bytes` as a custom emoji's image, or why they cannot be one. */
export const customEmojiImageOf = (
  bytes: Uint8Array,
): CustomEmojiImage | { readonly problem: CustomEmojiImageProblem } => {
  if (bytes.length === 0 || bytes.length > customEmojiMaxBytes) {
    return { problem: "too-large" };
  }
  const kind = detectFileKind(bytes);
  const facts = kind === null ? null : imageFactsOf(bytes);
  if (kind === null || facts === null) {
    return { problem: "not-an-image" };
  }
  if (facts.width > customEmojiMaxSide || facts.height > customEmojiMaxSide) {
    return { problem: "too-many-pixels" };
  }
  return {
    kind,
    width: facts.width,
    height: facts.height,
    animated: facts.animated,
    size: bytes.length,
  };
};
