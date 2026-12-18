import { isStorableDocText } from "./docRules.ts";
import { uuidPattern } from "./uuids.ts";
import { hasOnlyRetryQuery, parseZekeFileUrl } from "./zekeFileUrl.ts";
import { imageSizeOf } from "./imageSizes.ts";
import { detectFileKind, type FileKind, fileKinds, maxImageSide } from "./messageFileRules.ts";

/**
 * The rules for images in docs, in a file with no Effect import, so the
 * desktop window and the iPhone app check an image before they upload it
 * without bundling Effect, and the server and `packages/db` hold it to the
 * same limits (`doc_images`' CHECK constraints are built from them).
 *
 * An image's kind is read from its bytes, never its name: only the four
 * kinds a message shows inline ({@link docImageKinds}). SVG, HTML and every
 * other file are refused, so the server never stores or serves markup.
 */

/** The largest image a doc takes, in bytes: 25 MiB. */
export const docImageMaxBytes = 25 * 1024 * 1024;

/**
 * The most pixels (width times height, as the image's own header says
 * them: `imageSizeOf`) an image may have: 50 megapixels, as a preview is
 * decoded at most (`previewDecodeMaxPixels`).
 */
export const docImageMaxPixels = 50_000_000;

/** The most images one Space publish may stage (`spacePublishImages.ts` in `@zeke/db`). */
export const docMaxImagesPerPublish = 256;

/** The widest and tallest side an image may have, as a message file's. */
export const docImageMaxSide = maxImageSide;

/** The kinds of image a doc takes: decided from the bytes, never the name. */
export const docImageKinds = fileKinds;

export type DocImageKind = FileKind;

/**
 * The `content-type` stored and answered for each kind, and only for those:
 * `fileContentTypes`' values, in the order of {@link docImageKinds}.
 */
export const docImageContentTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

export type DocImageContentType = (typeof docImageContentTypes)[number];

/** The `content-type` of a kind. */
export const docImageContentTypeOf = (kind: DocImageKind): DocImageContentType =>
  docImageContentTypes[fileKinds.indexOf(kind)]!;

/** The kind of an image from its first bytes (`fileKindSniffLength` of them), or `null`. */
export const docImageKindOf = (bytes: Uint8Array): DocImageKind | null => detectFileKind(bytes);

/** Whether an image of this size and these sides fits a doc. */
export const isDocImageSize = (size: number, width: number, height: number): boolean =>
  Number.isSafeInteger(size) &&
  size >= 1 &&
  size <= docImageMaxBytes &&
  isDocImageSide(width) &&
  isDocImageSide(height) &&
  width * height <= docImageMaxPixels;

const isDocImageSide = (side: number) =>
  Number.isSafeInteger(side) && side >= 1 && side <= docImageMaxSide;

/** Why an image's bytes cannot go in a doc: each client words it its own way. */
export type DocImageProblem =
  "empty" | "too-big" | "not-an-image" | "unreadable" | "too-many-pixels";

/**
 * Why `bytes` cannot go in a doc, or `null` when they can: the server's
 * own limits, for a client to check before an image leaves the machine.
 * The kind is read from the bytes, never a name; the size from the image's
 * own header (`imageSizeOf`), without decoding it.
 */
export const docImageProblem = (bytes: Uint8Array): DocImageProblem | null => {
  if (bytes.length === 0) return "empty";
  if (bytes.length > docImageMaxBytes) return "too-big";
  if (docImageKindOf(bytes) === null) return "not-an-image";
  const size = imageSizeOf(bytes);
  if (size === null) return "unreadable";
  return isDocImageSize(bytes.length, size.width, size.height) ? null : "too-many-pixels";
};

/**
 * The key of an image's bytes in the server's file store: ids only, never
 * a name. `doc_images.r2_key` must equal it (a CHECK constraint).
 */
export const docImageStoreKey = (workspaceId: string, imageId: string) =>
  `doc-images/${workspaceId}/${imageId}`;

// ---------------------------------------------------------------------------
// How an image sits in a doc.

/** The narrowest an image may be drawn, in percent of the text's width. */
export const docImageWidthPercentMin = 20;

/** The widest an image may be drawn, in percent of the text's width. */
export const docImageWidthPercentMax = 100;

/**
 * The step a width snaps to on the public page (`/p/<token>`), whose style
 * sheet holds one class per step ({@link docImageWidthClasses}): its
 * `style-src 'self'` allows no inline style.
 */
export const docImageWidthPercentStep = 5;

/**
 * A width as stored: a whole percent between {@link docImageWidthPercentMin}
 * and {@link docImageWidthPercentMax}. Anything not a finite number is the
 * full width.
 */
export const clampDocImageWidthPercent = (percent: unknown): number =>
  typeof percent === "number" && Number.isFinite(percent)
    ? Math.min(docImageWidthPercentMax, Math.max(docImageWidthPercentMin, Math.round(percent)))
    : docImageWidthPercentMax;

/** A width snapped to the nearest {@link docImageWidthPercentStep}, clamped first. */
export const quantizeDocImageWidthPercent = (percent: unknown): number =>
  Math.round(clampDocImageWidthPercent(percent) / docImageWidthPercentStep) *
  docImageWidthPercentStep;

/** Every width the public page has a class for, narrowest first. */
export const docImageWidthPercents: ReadonlyArray<number> = Array.from(
  {
    length: (docImageWidthPercentMax - docImageWidthPercentMin) / docImageWidthPercentStep + 1,
  },
  (_, index) => docImageWidthPercentMin + index * docImageWidthPercentStep,
);

/** The public page's class for a width: `doc-image-w-<percent>`, snapped. */
export const docImageWidthClass = (percent: unknown) =>
  `doc-image-w-${quantizeDocImageWidthPercent(percent)}`;

/** Every width class of the public page's style sheet, narrowest first. */
export const docImageWidthClasses: ReadonlyArray<string> = docImageWidthPercents.map(
  (percent) => `doc-image-w-${percent}`,
);

/** Where an image sits across the text's width. */
export const docImageAlignments = ["left", "center", "right"] as const;

export type DocImageAlignment = (typeof docImageAlignments)[number];

/** An image is centred unless it says otherwise. */
export const defaultDocImageAlignment: DocImageAlignment = "center";

/** An alignment as read from a doc: one of {@link docImageAlignments}, else the default. */
export const normalizeDocImageAlignment = (alignment: unknown): DocImageAlignment =>
  docImageAlignments.find((candidate) => candidate === alignment) ?? defaultDocImageAlignment;

/** The public page's class for an alignment: `doc-image-align-<alignment>`. */
export const docImageAlignmentClass = (alignment: unknown) =>
  `doc-image-align-${normalizeDocImageAlignment(alignment)}`;

/** The longest caption, in characters (Unicode code points), once trimmed. */
export const docImageCaptionMaxLength = 1000;

/** The longest alternative text, in characters (Unicode code points), once trimmed. */
export const docImageAltMaxLength = 500;

const boundedText = (text: string, maxLength: number): string | null => {
  if (!isStorableDocText(text)) {
    return null;
  }
  const trimmed = text.trim();
  return Array.from(trimmed).length <= maxLength ? trimmed : null;
};

/**
 * A caption as stored: trimmed, at most {@link docImageCaptionMaxLength}
 * characters (an empty caption is none), storable as a doc title is;
 * `null` for any other.
 */
export const normalizeDocImageCaption = (caption: string): string | null =>
  boundedText(caption, docImageCaptionMaxLength);

/**
 * An alternative text as stored: trimmed, at most
 * {@link docImageAltMaxLength} characters, storable as a doc title is;
 * `null` for any other.
 */
export const normalizeDocImageAlt = (alt: string): string | null =>
  boundedText(alt, docImageAltMaxLength);

// ---------------------------------------------------------------------------
// The desktop window's address of an image.

/**
 * The host of a doc image's address in the app's scheme. The window puts
 * an address of ids only in an `<img>`; the main process answers it with
 * the account's token from `GET …/docs/<docId>/images/<imageId>`
 * (`docImagePath` in `docUrls.ts`), which checks the person may open the
 * doc on every request:
 *
 * `zeke-file://doc-image/<accountId>/<workspaceId>/<docId>/<imageId>`
 *
 * Only a `?attempt=<n>` (Try again) may follow the path, and it is
 * ignored; any other query or a fragment refuses the address.
 */
export const docImageHost = "doc-image";

/** The ids that name one image of one doc, as the window has them. */
export interface DocImagePlace {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
  readonly imageId: string;
}

/** The address of the image at `place`. */
export const docImageUrl = (place: DocImagePlace) =>
  `zeke-file://${docImageHost}/${[place.accountId, place.workspaceId, place.docId, place.imageId]
    .map(encodeURIComponent)
    .join("/")}`;

/**
 * {@link docImageUrl}'s address read back, or `undefined` for anything
 * else: another scheme or host, a part missing or extra, an account id
 * that is not one, another id that is not a UUID, or anything after the
 * path but `?attempt=<n>`.
 */
export const readDocImageUrl = (address: string): DocImagePlace | undefined => {
  const read = hasOnlyRetryQuery(address) ? parseZekeFileUrl(address, docImageHost, 3) : undefined;
  const [workspaceId = "", docId = "", imageId = ""] = read?.parts ?? [];
  if (read === undefined || ![workspaceId, docId, imageId].every((id) => uuidPattern.test(id))) {
    return undefined;
  }
  return { accountId: read.accountId, workspaceId, docId, imageId };
};
