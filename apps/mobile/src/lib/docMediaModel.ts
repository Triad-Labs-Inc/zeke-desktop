import {
  type DocImageAlignment,
  type DocImageKind,
  type DocImageProblem,
  docImageAlignments,
  docImageContentTypeOf,
  docImageKindOf,
  docImageMaxBytes,
  normalizeDocImageAlt,
  normalizeDocImageCaption,
} from "@zeke/shared/docImageRules";
import { docCommentQuoteMaxLength } from "@zeke/shared/docRules";
import {
  linkPreviewDescriptionMaxUnits,
  linkPreviewImageMaxSide,
  linkPreviewSiteNameMaxUnits,
  linkPreviewTitleMaxUnits,
  type LinkPreviewPicture,
} from "@zeke/shared/linkPreviewRules";
import { linkUrlMaxLength } from "@zeke/shared/messageLinks";
import { uuidPattern } from "@zeke/shared/uuids";
import { bytesToBase64, isBase64 } from "./base64.ts";

/**
 * A doc's images and link previews on the phone, as pure functions: the
 * one shape of an image block, an uploaded image and a link's preview
 * that the server's answers (`wire.ts`), the WebView bridge
 * (`docEditorMediaBridge.ts`), the session's media (`docMedia.ts`) and the
 * editor's page (`editor-web/`) all share; the words a refused image is
 * said with; the `data:` address the editor's WebView draws an image from
 * (its Content-Security-Policy allows no other); a bounded memory for
 * those addresses; and what the image sheet (Paper I4) offers each role.
 *
 * Plain ES2022 with no React Native, DOM or Effect import: the WebView
 * bundle imports it too.
 */

export type { LinkPreviewPicture };

// --- Shapes -----------------------------------------------------------------

/** One image block as the page draws it (`DocImageViewInfo` in `@zeke/doc-editor`). */
export interface DocImageInfo {
  readonly blockId: string;
  readonly imageId: string;
  readonly width: number | null;
  readonly height: number | null;
  /** A whole percent from 20 to 100 of the text's width, or `null` for its natural width. */
  readonly widthPercent: number | null;
  readonly align: DocImageAlignment;
  readonly caption: string;
  readonly alt: string;
  /** Open comments on the block; always 0 for someone who may not see comments. */
  readonly openCommentCount: number;
}

/** An image the server stored: its id and the sides it read from the bytes. */
export interface UploadedImage {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

/**
 * A page a doc's preview block names (`DocLinkPreview` in `@zeke/shared`):
 * `loading` while the server still reads it, `ready` with something to
 * show, `none` when nothing could be read.
 */
export interface DocLinkPreview {
  readonly pageId: string;
  readonly url: string;
  readonly state: "loading" | "ready" | "none";
  readonly siteName?: string;
  readonly title?: string;
  readonly description?: string;
  readonly hasImage: boolean;
  readonly hasIcon: boolean;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
}

/**
 * A preview the page should ask for again: the doc's list could not be
 * read just now, or the screen did not answer in time. It names no page.
 */
export const stillLoadingPreview = (url: string): DocLinkPreview => ({
  pageId: "",
  url,
  state: "loading",
  hasImage: false,
  hasIcon: false,
});

// --- Reading ------------------------------------------------------------------

/** A JSON object's own fields, read one at a time. */
export type Fields = (key: string) => unknown;

/** The fields of a JSON object (never an array); `undefined` for anything else. */
export const fieldsOfValue = (value: unknown): Fields | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (key) => (Object.hasOwn(value, key) ? (Reflect.get(value, key) as unknown) : undefined)
    : undefined;

/** A UUID, as the server issues ids (any case). */
export const isUuid = (value: unknown): value is string =>
  typeof value === "string" && uuidPattern.test(value);

/** Text of at most `max` UTF-16 units, as the server's `isMaxLength` counts. */
export const isTextUpToUnits = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;

/** Text of at most `max` code points, each up to two UTF-16 units. */
export const isTextUpToCodePoints = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max * 2;

const isPreviewSide = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 1 &&
  value <= linkPreviewImageMaxSide;

const isOptionalTextUpTo = (value: unknown, max: number) =>
  value === undefined || isTextUpToUnits(value, max);

/**
 * A link's preview, as the shared `DocLinkPreview` Schema accepts it;
 * unknown fields are not read. `stillLoading` also takes
 * {@link stillLoadingPreview}'s preview with no page, which only the
 * WebView bridge carries (never the server).
 */
export const readDocLinkPreview = (
  value: unknown,
  options: { readonly stillLoading?: boolean } = {},
): DocLinkPreview | undefined => {
  const field = fieldsOfValue(value);
  if (field === undefined) return undefined;
  const pageId = field("pageId");
  const url = field("url");
  const state = field("state");
  const siteName = field("siteName");
  const title = field("title");
  const description = field("description");
  const hasImage = field("hasImage");
  const hasIcon = field("hasIcon");
  const imageWidth = field("imageWidth");
  const imageHeight = field("imageHeight");
  const pageOk =
    isUuid(pageId) || (options.stillLoading === true && pageId === "" && state === "loading");
  if (
    !pageOk ||
    typeof pageId !== "string" ||
    !isTextUpToUnits(url, linkUrlMaxLength) ||
    (state !== "loading" && state !== "ready" && state !== "none") ||
    !isOptionalTextUpTo(siteName, linkPreviewSiteNameMaxUnits) ||
    !isOptionalTextUpTo(title, linkPreviewTitleMaxUnits) ||
    !isOptionalTextUpTo(description, linkPreviewDescriptionMaxUnits) ||
    typeof hasImage !== "boolean" ||
    typeof hasIcon !== "boolean" ||
    !(imageWidth === undefined || isPreviewSide(imageWidth)) ||
    !(imageHeight === undefined || isPreviewSide(imageHeight))
  ) {
    return undefined;
  }
  return {
    pageId,
    url,
    state,
    ...(typeof siteName === "string" ? { siteName } : {}),
    ...(typeof title === "string" ? { title } : {}),
    ...(typeof description === "string" ? { description } : {}),
    hasImage,
    hasIcon,
    ...(imageWidth === undefined ? {} : { imageWidth }),
    ...(imageHeight === undefined ? {} : { imageHeight }),
  };
};

// --- Words ------------------------------------------------------------------

/** What people read when an image they picked cannot go in a doc. */
export const docImageCopy = {
  empty: "This file is empty.",
  tooBig: "This image is over 25 MB.",
  notAnImage: "Only PNG, JPEG, GIF and WebP images can go in a doc.",
  unreadable: "This image can't be read.",
  tooManyPixels: "This image is too large to add (over 50 megapixels).",
  notPicked: "Zeke couldn't read that image. Try another one.",
  uploading: "Adding image…",
  replacing: "Replacing image…",
  notLoaded: "Zeke couldn't load this image. Try again in a moment.",
  notPlaced: "You can no longer edit this doc, so the image wasn't added.",
  notAdded: "The image wasn't added. Try adding it again.",
  shareUnavailable: "Sharing isn't available right now.",
} as const;

const problemCopy: Readonly<Record<DocImageProblem, string>> = {
  empty: docImageCopy.empty,
  "too-big": docImageCopy.tooBig,
  "not-an-image": docImageCopy.notAnImage,
  unreadable: docImageCopy.unreadable,
  "too-many-pixels": docImageCopy.tooManyPixels,
};

/** How a problem of an image's bytes (`docImageProblem`) reads on the phone. */
export const docImageProblemCopy = (problem: DocImageProblem): string => problemCopy[problem];

/**
 * What to do with a picked file's bytes before they go up. iOS's camera
 * and Files hand HEIC, TIFF or huge photos the server refuses: those are
 * drawn again as a JPEG that fits once (`convert`); a file already drawn
 * again, or an empty one, is refused with what is wrong with it.
 */
export type DocImagePickPlan =
  | { readonly kind: "upload" }
  | { readonly kind: "convert" }
  | { readonly kind: "refuse"; readonly problem: string };

export const docImagePickPlan = (
  problem: DocImageProblem | null,
  converted: boolean,
): DocImagePickPlan => {
  if (problem === null) return { kind: "upload" };
  if (problem === "empty" || converted) return { kind: "refuse", problem: problemCopy[problem] };
  return { kind: "convert" };
};

/** The longest side a converted photo is drawn at: sharp on any phone or laptop screen. */
export const docImageConvertedMaxSide = 4096;

/** The JPEG quality a converted photo is saved at. */
export const docImageConvertedQuality = 0.85;

/** The file extension each kind is saved with, for Share and the large view. */
export const docImageExtensions: Readonly<Record<DocImageKind, string>> = {
  png: "png",
  jpeg: "jpg",
  gif: "gif",
  webp: "webp",
};

/**
 * The `data:` address of an image's bytes, its type read from the bytes
 * (never a name or a header); `null` for bytes that are not one of the
 * four kinds a doc takes.
 */
export const imageDataUrlOf = (bytes: Uint8Array): string | null => {
  const kind = docImageKindOf(bytes);
  return kind === null
    ? null
    : `data:${docImageContentTypeOf(kind)};base64,${bytesToBase64(bytes)}`;
};

const dataUrlShape = /^data:image\/(png|jpeg|gif|webp);base64,/;

/** The kind of an image a `data:` address of {@link imageDataUrlOf}'s holds, or `null`. */
export const dataUrlKindOf = (dataUrl: string): DocImageKind | null => {
  const match = dataUrlShape.exec(dataUrl);
  switch (match?.[1]) {
    case "png":
      return "png";
    case "jpeg":
      return "jpeg";
    case "gif":
      return "gif";
    case "webp":
      return "webp";
    default:
      return null;
  }
};

/** The base64 part of a `data:` address of {@link imageDataUrlOf}'s. */
export const dataUrlBase64Of = (dataUrl: string): string => dataUrl.slice(dataUrl.indexOf(",") + 1);

/** The longest `data:` address: the base64 of the largest image a doc takes, and its prefix. */
const dataUrlMaxLength = Math.ceil(docImageMaxBytes / 3) * 4 + 32;

/**
 * A `data:` address of one of the four kinds a doc takes, its base64
 * well formed: never another scheme, so the page never loads anything.
 */
export const isImageDataUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > dataUrlMaxLength) return false;
  const prefix = dataUrlShape.exec(value);
  return prefix !== null && isBase64(value.slice(prefix[0].length));
};

/**
 * A memory of at most `maxEntries` values and `maxSize` in all (as
 * `sizeOf` measures each), the least recently used going first. One value
 * larger than `maxSize` alone is never kept.
 */
export const createBoundedMemory = <V>(options: {
  readonly maxEntries: number;
  readonly maxSize: number;
  readonly sizeOf: (value: V) => number;
}) => {
  const entries = new Map<string, V>();
  let size = 0;

  const remove = (key: string) => {
    const value = entries.get(key);
    if (value === undefined) return;
    entries.delete(key);
    size -= options.sizeOf(value);
  };

  return {
    get: (key: string): V | undefined => {
      const value = entries.get(key);
      if (value !== undefined) {
        // The Map keeps insertion order: a read moves it to the newest end.
        entries.delete(key);
        entries.set(key, value);
      }
      return value;
    },
    has: (key: string) => entries.has(key),
    set: (key: string, value: V) => {
      remove(key);
      const valueSize = options.sizeOf(value);
      if (valueSize > options.maxSize) return;
      entries.set(key, value);
      size += valueSize;
      for (const oldest of entries.keys()) {
        if (entries.size <= options.maxEntries && size <= options.maxSize) break;
        remove(oldest);
      }
    },
    delete: remove,
    clear: () => {
      entries.clear();
      size = 0;
    },
    /** How much is kept, as `sizeOf` measures it (for tests). */
    size: () => size,
    count: () => entries.size,
  };
};

export type BoundedMemory<V> = ReturnType<typeof createBoundedMemory<V>>;

// --- The image sheet (Paper I4) ---------------------------------------------

export type DocImageTile = "fullscreen" | "comment" | "share" | "replace";

export type DocImageRow = "caption" | "size" | "alt";

/** What the sheet over a tapped image shows. */
export interface DocImageSheetView {
  readonly title: string;
  /** "1200 × 800", or empty when the block does not say its size. */
  readonly dimensions: string;
  /** "2 open comments", only for someone who may comment; else `null`. */
  readonly commentsLine: string | null;
  readonly tiles: ReadonlyArray<DocImageTile>;
  readonly rows: ReadonlyArray<DocImageRow>;
  readonly canDelete: boolean;
}

/**
 * The image sheet for a role: everyone may open an image large and share
 * it; who may comment also comments on it (never a viewer); an editor of
 * a doc that takes edits also replaces it, edits its caption, size and
 * alternative text, and deletes it.
 */
export const docImageSheetOf = (
  image: DocImageInfo,
  access: { readonly mode: "edit" | "comment" | "view"; readonly showComments: boolean },
): DocImageSheetView => {
  const comments = access.mode !== "view" && access.showComments;
  const edits = access.mode === "edit";
  const count = comments ? image.openCommentCount : 0;
  return {
    title: image.caption.trim() === "" ? "Image" : image.caption.trim(),
    dimensions:
      image.width === null || image.height === null
        ? ""
        : `${String(image.width)} × ${String(image.height)}`,
    commentsLine:
      count === 0 ? null : count === 1 ? "1 open comment" : `${String(count)} open comments`,
    tiles: [
      "fullscreen",
      ...(comments ? (["comment"] as const) : []),
      "share",
      ...(edits ? (["replace"] as const) : []),
    ],
    rows: edits ? ["caption", "size", "alt"] : [],
    canDelete: edits,
  };
};

/** The width presets the sheet offers, in percent of the text's width; `null` is Reset. */
export const docImageWidthPresets: ReadonlyArray<{
  readonly label: string;
  readonly widthPercent: number | null;
}> = [
  { label: "40%", widthPercent: 40 },
  { label: "60%", widthPercent: 60 },
  { label: "80%", widthPercent: 80 },
  { label: "100%", widthPercent: 100 },
  { label: "Reset", widthPercent: null },
];

export const docImageAlignmentLabels: Readonly<Record<DocImageAlignment, string>> = {
  left: "Left",
  center: "Center",
  right: "Right",
};

export const docImageAlignmentChoices = docImageAlignments;

/** What the size row says now: "60% · Center", or "Natural · Left". */
export const docImageSizeLine = (image: Pick<DocImageInfo, "widthPercent" | "align">) =>
  `${image.widthPercent === null ? "Natural" : `${String(image.widthPercent)}%`} · ${
    docImageAlignmentLabels[image.align]
  }`;

/** A caption or alternative text typed in the sheet, as stored, or why not. */
export type DocImageTextResult =
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly problem: string };

export const docImageCaptionOf = (typed: string): DocImageTextResult => {
  const value = normalizeDocImageCaption(typed);
  return value === null
    ? { ok: false, problem: "Captions can be up to 1,000 characters." }
    : { ok: true, value };
};

export const docImageAltOf = (typed: string): DocImageTextResult => {
  const value = normalizeDocImageAlt(typed);
  return value === null
    ? { ok: false, problem: "Alt text can be up to 500 characters." }
    : { ok: true, value };
};

/**
 * What a comment on an image quotes: its caption, else its alternative
 * text, else nothing, cut to what a comment's quote holds.
 */
export const docImageQuoteOf = (image: Pick<DocImageInfo, "caption" | "alt">): string => {
  const words = image.caption.trim() !== "" ? image.caption.trim() : image.alt.trim();
  return Array.from(words).slice(0, docCommentQuoteMaxLength).join("");
};
