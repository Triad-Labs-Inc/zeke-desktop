import { imageHeaderBytes, imageSizeOf } from "@zeke/shared/imageSizes";
import {
  canDecodeForPreview,
  filePreviewMaxSize,
  maxImageSide,
  maxMediaDurationMillis,
  previewDecodeMaxPixels,
  previewSourceMaxSize,
} from "@zeke/shared/messageFileRules";

/**
 * The preview the window makes of an image it attaches (the main process
 * waits for it before the upload starts: `wantsPreview`): a WebP of at
 * most `filePreviewMaxSize` bytes, with the image's full width and height
 * as it shows, a rotated photo turned upright. The tray's tile draws this
 * preview, never the original, which the browser would decode at full
 * size.
 *
 * A message shows one image at up to 360 by 280, so the preview's longest
 * side is {@link previewLongestSide}, enough for that on a 2x display. When
 * the encoding is over the cap, the next of {@link previewAttempts} tries
 * a lower quality, then a smaller size. An animated GIF gives its first
 * frame, which is what `createImageBitmap` decodes.
 *
 * Nothing is decoded unless the file is within `previewSourceMaxSize` and
 * its own header, read from its first bytes, says a size it may decode
 * (`canDecodeForPreview`: at most `previewDecodeMaxPixels`): even the
 * person's own file could be a picture whose pixels would take gigabytes,
 * and one with no such header gets no preview either. And previews are
 * made one at a time ({@link oneAtATime}), so ten images dropped at once
 * never decode together.
 *
 * The decoding and drawing are the browser's (`createImageBitmap`, a
 * canvas), which jsdom has none of: tests replace {@link imageWork}'s
 * `makePreview`, and the checks, the sizing rule and the queue are pure.
 */

export { canDecodeForPreview, previewDecodeMaxPixels };

/** The preview's longest side, in pixels, for an image shown at up to 360 wide on a 2x display. */
export const previewLongestSide = 720;

/** How long the window tries to make a preview before it hands over none (the main process waits 10 s at most). */
export const previewTimeLimitMillis = 8_000;

/**
 * How long the next preview waits at most for one still decoding past its
 * time limit: a decode cannot be stopped, so the queue waits for it, but
 * never for ever.
 */
export const previewQueueHoldMillis = 30_000;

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

/** A preview made: its bytes, and the full image's width and height as it shows. */
export interface MadePreview {
  readonly bytes: ArrayBuffer;
  readonly width: number;
  readonly height: number;
}

/**
 * Whether `image` may be decoded for a preview: within
 * `previewSourceMaxSize`, and its header (its first `imageHeaderBytes`)
 * says a size `canDecodeForPreview` allows. Reads only those first bytes.
 */
export async function mayDecodeForPreview(image: Blob): Promise<boolean> {
  if (image.size > previewSourceMaxSize) {
    return false;
  }
  const header = new Uint8Array(await image.slice(0, imageHeaderBytes).arrayBuffer());
  return canDecodeForPreview(imageSizeOf(header));
}

async function encode(
  bitmap: ImageBitmap | HTMLVideoElement,
  attempt: PreviewAttempt,
): Promise<Blob | null> {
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

/**
 * Decodes `image` and encodes its preview; `null` when it cannot (too
 * large a file, no header that says a size it may decode, not an image it
 * can decode, or never under the cap).
 */
async function makePreviewInBrowser(image: Blob): Promise<MadePreview | null> {
  if (!(await mayDecodeForPreview(image))) {
    return null;
  }
  // Turned as its EXIF orientation says, so the preview stands upright and
  // its width and height are the picture's as it shows.
  const bitmap = await createImageBitmap(image, { imageOrientation: "from-image" });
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

/**
 * A video's poster and length, as the window's player read them: the
 * poster `null` when no frame could be drawn under the cap, the length
 * `null` when the player gave none (a live stream's `Infinity`, `NaN`).
 */
export interface MadeVideoPoster {
  readonly poster: MadePreview | null;
  readonly durationMillis: number | null;
}

/** Where a poster's frame is taken: a second in, or a tenth of a shorter video. */
export const posterFrameSeconds = (durationSeconds: number | null) =>
  durationSeconds === null ? 0 : Math.min(1, durationSeconds / 10);

/** A player's `duration` in whole milliseconds, or `null` for none it can say. */
export const durationMillisOf = (seconds: number): number | null => {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  const millis = Math.max(1, Math.round(seconds * 1000));
  return millis <= maxMediaDurationMillis ? millis : null;
};

/** Resolves once `video` fires `event`, rejects on `error`. */
const videoEvent = (video: HTMLVideoElement, event: "loadeddata" | "seeked") =>
  new Promise<void>((resolve, reject) => {
    const done = () => {
      video.removeEventListener(event, done);
      video.removeEventListener("error", failed);
      resolve();
    };
    const failed = () => {
      video.removeEventListener(event, done);
      video.removeEventListener("error", failed);
      reject(new Error("The video could not be read."));
    };
    video.addEventListener(event, done);
    video.addEventListener("error", failed);
  });

/**
 * Reads `video` in a player of its own, muted and never shown, from an
 * object URL of the person's own bytes (the page's policy allows `blob:`
 * in `media-src` for this), and draws one frame as its poster, encoded as
 * an image's preview is. The URL and the player go when it ends.
 */
async function makeVideoPosterInBrowser(video: Blob): Promise<MadeVideoPoster | null> {
  const url = URL.createObjectURL(video);
  const player = document.createElement("video");
  player.muted = true;
  player.playsInline = true;
  player.preload = "auto";
  try {
    const loaded = videoEvent(player, "loadeddata");
    player.src = url;
    await loaded;
    const durationMillis = durationMillisOf(player.duration);
    const at = posterFrameSeconds(durationMillis === null ? null : durationMillis / 1000);
    if (at > 0) {
      const seeked = videoEvent(player, "seeked");
      player.currentTime = at;
      await seeked;
    }
    const width = player.videoWidth;
    const height = player.videoHeight;
    for (const attempt of previewAttempts(width, height)) {
      const blob = await encode(player, attempt);
      if (blob !== null && blob.size <= filePreviewMaxSize) {
        return { poster: { bytes: await blob.arrayBuffer(), width, height }, durationMillis };
      }
    }
    return { poster: null, durationMillis };
  } finally {
    player.removeAttribute("src");
    player.load();
    URL.revokeObjectURL(url);
  }
}

/** The browser's image work; tests replace both (jsdom decodes no image and plays no video). */
export const imageWork = {
  makePreview: makePreviewInBrowser,
  makeVideoPoster: makeVideoPosterInBrowser,
};

/**
 * A queue that runs its tasks one at a time, in order. Each task starts
 * as `start()`, which answers `busy` (the work itself, which the next task
 * waits for, at most `holdMillis` once it began) and `result` (what the
 * caller gets, which may come sooner: a time limit).
 */
export function oneAtATime(holdMillis: number) {
  let free: Promise<void> = Promise.resolve();
  return <T>(
    start: () => { readonly busy: Promise<unknown>; readonly result: Promise<T> },
  ): Promise<T> => {
    const begun = free.then(start);
    free = begun.then(
      ({ busy }) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, holdMillis);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          busy.then(done, done);
        }),
      () => undefined,
    );
    return begun.then(({ result }) => result);
  };
}

/** The window's one queue of previews. */
const previewQueue = oneAtATime(previewQueueHoldMillis);

/**
 * {@link imageWork}'s poster and length of `video`, read in turn with
 * every preview (one decode at a time), or `null` when it fails or takes
 * longer than {@link previewTimeLimitMillis} once begun.
 */
export function videoPosterOf(video: Blob): Promise<MadeVideoPoster | null> {
  return previewQueue(() => {
    const busy = imageWork.makeVideoPoster(video).catch(() => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), previewTimeLimitMillis);
    });
    const result = Promise.race([busy, late]).finally(() => clearTimeout(timer));
    return { busy, result };
  });
}

/**
 * {@link imageWork}'s preview of `image`, made in turn with every other
 * (one decode at a time), or `null` when it fails or takes longer than
 * {@link previewTimeLimitMillis} once begun.
 */
export function previewOf(image: Blob): Promise<MadePreview | null> {
  return previewQueue(() => {
    const busy = imageWork.makePreview(image).catch(() => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), previewTimeLimitMillis);
    });
    const result = Promise.race([busy, late]).finally(() => clearTimeout(timer));
    return { busy, result };
  });
}
