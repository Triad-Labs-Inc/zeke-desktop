import { filePreviewMaxSize, maxImageSide } from "@zeke/shared/messageFileRules";

/**
 * The preview the window makes of an image it attaches (the main process
 * waits for it before the upload starts: `wantsPreview`): a WebP of at
 * most `filePreviewMaxSize` bytes, with the image's full width and height.
 *
 * A message shows one image at up to 360 by 280, so the preview's longest
 * side is {@link previewLongestSide}, enough for that on a 2x display. When
 * the encoding is over the cap, the next of {@link previewAttempts} tries
 * a lower quality, then a smaller size. An animated GIF gives its first
 * frame, which is what `createImageBitmap` decodes.
 *
 * The decoding and drawing are the browser's (`createImageBitmap`, a
 * canvas), which jsdom has none of: tests replace {@link imageWork}'s
 * `makePreview`, and the sizing rule is a pure function.
 */

/** The preview's longest side, in pixels, for an image shown at up to 360 wide on a 2x display. */
export const previewLongestSide = 720;

/** How long the window tries to make a preview before it hands over none (the main process waits 10 s at most). */
export const previewTimeLimitMillis = 8_000;

/** One way to encode the preview: its size and the WebP quality. */
export interface PreviewAttempt {
  readonly width: number;
  readonly height: number;
  readonly quality: number;
}

const scales = [1, 0.75, 0.5, 0.35] as const;
const qualities = [0.82, 0.7, 0.55] as const;

/**
 * The encodings to try for an image of `width` by `height`, in order,
 * until one fits the cap: at the preview's size (the longest side
 * {@link previewLongestSide}, never larger than the image), each quality,
 * then smaller sizes. None for a size that is not a real image's.
 */
export function previewAttempts(width: number, height: number): ReadonlyArray<PreviewAttempt> {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > maxImageSide ||
    height > maxImageSide
  ) {
    return [];
  }
  const fit = Math.min(1, previewLongestSide / Math.max(width, height));
  return scales.flatMap((scale) =>
    qualities.map((quality) => ({
      width: Math.max(1, Math.round(width * fit * scale)),
      height: Math.max(1, Math.round(height * fit * scale)),
      quality,
    })),
  );
}

/** A preview made: its bytes, and the full image's width and height. */
export interface MadePreview {
  readonly bytes: ArrayBuffer;
  readonly width: number;
  readonly height: number;
}

async function encode(bitmap: ImageBitmap, attempt: PreviewAttempt): Promise<Blob | null> {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(attempt.width, attempt.height);
    const context = canvas.getContext("2d");
    if (context === null) {
      return null;
    }
    context.drawImage(bitmap, 0, 0, attempt.width, attempt.height);
    return canvas.convertToBlob({ type: "image/webp", quality: attempt.quality });
  }
  const canvas = document.createElement("canvas");
  canvas.width = attempt.width;
  canvas.height = attempt.height;
  const context = canvas.getContext("2d");
  if (context === null) {
    return null;
  }
  context.drawImage(bitmap, 0, 0, attempt.width, attempt.height);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/webp", attempt.quality));
}

/** Decodes `image` and encodes its preview; `null` when it cannot (not an image it can decode, or never under the cap). */
async function makePreviewInBrowser(image: Blob): Promise<MadePreview | null> {
  const bitmap = await createImageBitmap(image);
  try {
    const { width, height } = bitmap;
    for (const attempt of previewAttempts(width, height)) {
      const blob = await encode(bitmap, attempt);
      // A browser that cannot write WebP writes PNG instead: still a kind
      // a preview may be, so its size alone decides.
      if (blob !== null && blob.size <= filePreviewMaxSize) {
        return { bytes: await blob.arrayBuffer(), width, height };
      }
    }
    return null;
  } finally {
    bitmap.close();
  }
}

/** The browser's image work; tests replace `makePreview` (jsdom decodes no image). */
export const imageWork = {
  makePreview: makePreviewInBrowser,
};

/**
 * {@link imageWork}'s preview of `image`, or `null` when it fails or takes
 * longer than {@link previewTimeLimitMillis}.
 */
export async function previewOf(image: Blob): Promise<MadePreview | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), previewTimeLimitMillis);
  });
  try {
    return await Promise.race([imageWork.makePreview(image).catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}
