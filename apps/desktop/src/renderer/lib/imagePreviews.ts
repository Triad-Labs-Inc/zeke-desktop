import { imageHeaderBytes, imageSizeOf } from "@zeke/shared/imageSizes";
import {
  canDecodeForPreview,
  filePreviewMaxSize,
  maxImageSide,
  maxPdfPages,
  mediaSourceMaxSize,
  previewDecodeMaxPixels,
  previewSourceMaxSize,
} from "@zeke/shared/messageFileRules";
import { playerDurationMillis } from "./mediaPlayback.ts";
import { pdfWork } from "./pdf.ts";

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
  bitmap: ImageBitmap | HTMLVideoElement | HTMLCanvasElement,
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

/**
 * Resolves once `video` fires `event`, rejects on `error` or when it has
 * not come within `previewTimeLimitMillis`, so a stalled player lets its
 * bytes go.
 */
const videoEvent = (video: HTMLVideoElement, event: "loadeddata" | "seeked") =>
  new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      video.removeEventListener(event, done);
      video.removeEventListener("error", failed);
    };
    const done = () => {
      stop();
      resolve();
    };
    const failed = () => {
      stop();
      reject(new Error("The video could not be read."));
    };
    const timer = setTimeout(failed, previewTimeLimitMillis);
    video.addEventListener(event, done);
    video.addEventListener("error", failed);
  });

/**
 * Reads `video` in a player of its own, muted and never shown, from an
 * object URL of the person's own bytes (the page's policy allows `blob:`
 * in `media-src` for this), and draws one frame as its poster, encoded as
 * an image's preview is. The URL and the player go when it ends, also
 * when a step stalls past its time limit (`videoEvent`), as a sound's
 * length does.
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
    const durationMillis = playerDurationMillis(player.duration);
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

/** How long a sound's player may take to read its length before it gives none. */
export const soundLengthReadMillis = previewTimeLimitMillis;

/**
 * Reads `sound`'s length in a player of its own, never heard, from an
 * object URL of the person's own bytes (`blob:` in `media-src`, as for a
 * video's poster): `null` when its player gives none, or none within
 * {@link soundLengthReadMillis}. It settles on its own time limit, and
 * the URL and the player go then, so a stalled read never holds the
 * bytes.
 */
function readSoundLengthInBrowser(sound: Blob): Promise<number | null> {
  const url = URL.createObjectURL(sound);
  const player = document.createElement("audio");
  player.muted = true;
  player.preload = "metadata";
  return new Promise<number | null>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (length: number | null) => {
      clearTimeout(timer);
      player.removeEventListener("loadedmetadata", loaded);
      player.removeEventListener("error", failed);
      player.removeAttribute("src");
      player.load();
      URL.revokeObjectURL(url);
      resolve(length);
    };
    const loaded = () => settle(playerDurationMillis(player.duration));
    const failed = () => settle(null);
    player.addEventListener("loadedmetadata", loaded);
    player.addEventListener("error", failed);
    timer = setTimeout(failed, soundLengthReadMillis);
    player.src = url;
  });
}

/**
 * A PDF's preview and page count, as the window read them: the preview its
 * first page drawn and encoded as an image's preview is (`null` when it
 * could not be drawn under the cap), `pages` how many it has (`null` past
 * `maxPdfPages`, more than any message says).
 */
export interface MadePdfPreview {
  readonly preview: MadePreview | null;
  readonly pages: number | null;
}

/**
 * Opens `pdf` from the person's own bytes (`pdfWork`, the same safe open
 * the reader uses) and draws its first page on a canvas at the preview's
 * size, encoded as an image's preview is. `null`, no preview and no page
 * count, when it does not open: locked with a password, broken, or pdf.js
 * could not open it now. Once `signal` aborts (the preview's time limit
 * passed), the open is cancelled or the drawing stopped, and the document
 * is destroyed; it is destroyed when it ends anyway, its bytes with it,
 * and the canvas's bitmap is let go whatever happened.
 */
async function makePdfPreviewInBrowser(
  pdf: Blob,
  signal?: AbortSignal,
): Promise<MadePdfPreview | null> {
  // A function, so each check reads the signal as it is then.
  const aborted = () => signal?.aborted === true;
  const bytes = new Uint8Array(await pdf.arrayBuffer());
  if (aborted()) {
    return null;
  }
  const opening = pdfWork.open(bytes);
  const stopOpen = () => opening.cancel();
  signal?.addEventListener("abort", stopOpen, { once: true });
  const opened = await opening.document.catch(() => null);
  signal?.removeEventListener("abort", stopOpen);
  if (opened === null) {
    opening.cancel();
    return null;
  }
  const canvas = document.createElement("canvas");
  let drawing: { cancel(): void } | null = null;
  const stopDrawing = () => drawing?.cancel();
  signal?.addEventListener("abort", stopDrawing, { once: true });
  try {
    if (aborted()) {
      return null;
    }
    const pages =
      Number.isInteger(opened.pageCount) && opened.pageCount >= 1 && opened.pageCount <= maxPdfPages
        ? opened.pageCount
        : null;
    const page = await opened.pageSize(1);
    const width = Math.max(1, Math.round(page.width));
    const height = Math.max(1, Math.round(page.height));
    const [first] = previewAttempts(width, height);
    if (first === undefined) {
      return { preview: null, pages };
    }
    const task = opened.draw(1, canvas, first.width / page.width, 1);
    drawing = task;
    if ((await task.done) !== "drawn" || aborted()) {
      return { preview: null, pages };
    }
    for (const attempt of previewAttempts(width, height)) {
      const blob = await encode(canvas, attempt);
      if (aborted()) {
        return null;
      }
      if (blob !== null && blob.size <= filePreviewMaxSize) {
        return { preview: { bytes: await blob.arrayBuffer(), width, height }, pages };
      }
    }
    return { preview: null, pages };
  } finally {
    signal?.removeEventListener("abort", stopDrawing);
    canvas.width = 0;
    canvas.height = 0;
    await opened.close().catch(() => undefined);
  }
}

/**
 * The browser's image work, which includes a sound's length (read by a
 * player, as a video's poster is) and a PDF's first page (drawn by
 * `pdf.ts`); tests replace each (jsdom decodes no image, plays no media
 * and draws no PDF).
 */
export const imageWork = {
  makePreview: makePreviewInBrowser,
  makeVideoPoster: makeVideoPosterInBrowser,
  readSoundLength: readSoundLengthInBrowser,
  makePdfPreview: makePdfPreviewInBrowser,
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
 * `work` run in turn with every other preview (one decode at a time),
 * answering `null` when it fails or takes longer than
 * {@link previewTimeLimitMillis} once begun, when `work`'s signal aborts.
 */
const inTurn = <T>(work: (signal: AbortSignal) => Promise<T | null>): Promise<T | null> =>
  previewQueue(() => {
    // Aborted once the time limit passed: work that can stop (a PDF's) does.
    const limit = new AbortController();
    const busy = work(limit.signal).catch(() => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        limit.abort();
        resolve(null);
      }, previewTimeLimitMillis);
    });
    const result = Promise.race([busy, late]).finally(() => clearTimeout(timer));
    return { busy, result };
  });

/** {@link imageWork}'s poster and length of `video`, in turn ({@link inTurn}). */
export const videoPosterOf = (video: Blob): Promise<MadeVideoPoster | null> =>
  inTurn(() => imageWork.makeVideoPoster(video));

/** {@link imageWork}'s length of `sound`, in turn ({@link inTurn}). */
export const soundLengthOf = (sound: Blob): Promise<number | null> =>
  inTurn(() => imageWork.readSoundLength(sound));

/** {@link imageWork}'s preview of `image`, in turn ({@link inTurn}). */
export const previewOf = (image: Blob): Promise<MadePreview | null> =>
  inTurn(() => imageWork.makePreview(image));

/**
 * {@link imageWork}'s preview and page count of `pdf`, in turn
 * ({@link inTurn}). pdf.js reads the whole file into memory, so one past
 * `mediaSourceMaxSize` is never opened: no preview and no page count.
 */
export const pdfPreviewOf = (pdf: Blob): Promise<MadePdfPreview | null> =>
  pdf.size > mediaSourceMaxSize
    ? Promise.resolve(null)
    : inTurn((signal) => imageWork.makePdfPreview(pdf, signal));
