/**
 * The image and link preview messages between the phone's doc screen and
 * the doc editor in its WebView: their shapes and their readers.
 * `docEditorBridge.ts` reads every other message and hands these here.
 *
 * The page asks, the screen answers. The page's Content-Security-Policy
 * allows `data:` images and nothing else, so an image or a preview's
 * picture arrives as a `data:` address of one of the four kinds a doc
 * takes, and a preview as its plain texts; the screen reads them from the
 * server with the session. An image is uploaded by the screen too, and
 * only its id and sides go in (`insertImage`, `replaceImage`): its bytes
 * never cross the bridge into the page.
 *
 * Plain ES2022 with no React Native, DOM or Effect import: both sides
 * import it.
 */

import {
  type DocImageAlignment,
  docImageAlignments,
  docImageAltMaxLength,
  docImageCaptionMaxLength,
  docImageMaxSide,
  docImageWidthPercentMax,
  docImageWidthPercentMin,
} from "@zeke/shared/docImageRules";
import {
  docCommentQuoteMaxLength,
  docMaxCommentsPerDoc,
  isValidDocBlockId,
} from "@zeke/shared/docRules";
import { linkUrlMaxLength } from "@zeke/shared/messageLinks";
import {
  type DocImageInfo,
  type DocLinkPreview,
  type Fields,
  fieldsOfValue,
  isImageDataUrl,
  isTextUpToCodePoints,
  isUuid,
  type LinkPreviewPicture,
  readDocLinkPreview,
  type UploadedImage,
} from "./docMediaModel.ts";

/** What may change on an image block in place (`DocImageEditableAttrs`). */
export interface ImagePatch {
  readonly widthPercent?: number | null;
  readonly align?: DocImageAlignment;
  readonly caption?: string;
  readonly alt?: string;
}

/** The open comments standing on one whole block (an image). */
export interface BlockComments {
  readonly blockId: string;
  readonly commentIds: ReadonlyArray<string>;
}

export type MediaNativeToEditorMessage =
  /** An image the page asked for: its `data:` address, or `null` when it cannot be read now. */
  | { readonly type: "image"; readonly imageId: string; readonly dataUrl: string | null }
  /** A link's preview the page asked for (`read`) or an editor's paste resolved (`resolve`). */
  | {
      readonly type: "linkPreview";
      readonly kind: "read" | "resolve";
      readonly url: string;
      readonly preview: DocLinkPreview | null;
    }
  /** A preview's picture the page asked for: its `data:` address, or `null` for none. */
  | {
      readonly type: "picture";
      readonly pageId: string;
      readonly picture: LinkPreviewPicture;
      readonly dataUrl: string | null;
    }
  /** An image the screen uploaded: added at the caret, as a block of its own. */
  | { readonly type: "insertImage"; readonly image: UploadedImage }
  /** The image block `blockId` shows a newly uploaded image, keeping everything else. */
  | { readonly type: "replaceImage"; readonly blockId: string; readonly image: UploadedImage }
  /** Changes how the image block `blockId` is drawn. */
  | { readonly type: "updateImage"; readonly blockId: string; readonly patch: ImagePatch }
  /** Removes the block `blockId` (undoable in the page). */
  | { readonly type: "deleteBlock"; readonly blockId: string };

export type MediaEditorToNativeMessage =
  /** The page draws an image it has no `data:` address of yet. */
  | { readonly type: "imageRequested"; readonly imageId: string }
  /** The page draws a preview block: the doc's list's preview of its link, never read anew. */
  | { readonly type: "linkPreviewRequested"; readonly url: string }
  /** An editor pasted a link alone on a line: the server reads its page (editors only). */
  | { readonly type: "linkPreviewResolveRequested"; readonly url: string }
  /** The page draws a preview's picture it has no `data:` address of yet. */
  | {
      readonly type: "pictureRequested";
      readonly pageId: string;
      readonly picture: LinkPreviewPicture;
    }
  /** An image was tapped: the screen opens its sheet. */
  | { readonly type: "imageTapped"; readonly image: DocImageInfo }
  /** Someone who may comment asked to comment on a whole block (an image). */
  | { readonly type: "blockCommentRequested"; readonly blockId: string; readonly quote: string };

// --- Checks -------------------------------------------------------------------

export const isBlockId = (value: unknown): value is string =>
  typeof value === "string" && isValidDocBlockId(value);

/** The open comments' ids, all well formed and no more than a doc may have; else `undefined`. */
export const readCommentIds = (value: unknown): ReadonlyArray<string> | undefined => {
  if (!Array.isArray(value) || value.length > docMaxCommentsPerDoc) return undefined;
  const ids: Array<string> = [];
  for (const each of value) {
    if (!isUuid(each)) return undefined;
    ids.push(each);
  }
  return ids;
};

const isDataUrlOrNull = (value: unknown): value is string | null =>
  value === null || isImageDataUrl(value);

/** A link a message names: never empty. */
const isLinkUrl = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= linkUrlMaxLength;

const isPicture = (value: unknown): value is LinkPreviewPicture =>
  value === "image" || value === "icon";

const isAlignment = (value: unknown): value is DocImageAlignment =>
  typeof value === "string" && (docImageAlignments as ReadonlyArray<string>).includes(value);

const isSide = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 1 &&
  value <= docImageMaxSide;

const isWidthPercent = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= docImageWidthPercentMin &&
  value <= docImageWidthPercentMax;

const readUploadedImage = (value: unknown): UploadedImage | undefined => {
  const field = fieldsOfValue(value);
  const id = field?.("id");
  const width = field?.("width");
  const height = field?.("height");
  return isUuid(id) && isSide(width) && isSide(height) ? { id, width, height } : undefined;
};

const readImageInfo = (value: unknown): DocImageInfo | undefined => {
  const field = fieldsOfValue(value);
  if (field === undefined) return undefined;
  const blockId = field("blockId");
  const imageId = field("imageId");
  const width = field("width");
  const height = field("height");
  const widthPercent = field("widthPercent");
  const align = field("align");
  const caption = field("caption");
  const alt = field("alt");
  const openCommentCount = field("openCommentCount");
  return isBlockId(blockId) &&
    isUuid(imageId) &&
    (width === null || isSide(width)) &&
    (height === null || isSide(height)) &&
    (widthPercent === null || isWidthPercent(widthPercent)) &&
    isAlignment(align) &&
    isTextUpToCodePoints(caption, docImageCaptionMaxLength) &&
    isTextUpToCodePoints(alt, docImageAltMaxLength) &&
    typeof openCommentCount === "number" &&
    Number.isSafeInteger(openCommentCount) &&
    openCommentCount >= 0 &&
    openCommentCount <= docMaxCommentsPerDoc
    ? { blockId, imageId, width, height, widthPercent, align, caption, alt, openCommentCount }
    : undefined;
};

/** A patch with at least one field, each one well formed; unknown fields are not read. */
const readImagePatch = (value: unknown): ImagePatch | undefined => {
  const field = fieldsOfValue(value);
  if (field === undefined) return undefined;
  const widthPercent = field("widthPercent");
  const align = field("align");
  const caption = field("caption");
  const alt = field("alt");
  if (widthPercent !== undefined && widthPercent !== null && !isWidthPercent(widthPercent)) {
    return undefined;
  }
  if (align !== undefined && !isAlignment(align)) return undefined;
  if (caption !== undefined && !isTextUpToCodePoints(caption, docImageCaptionMaxLength)) {
    return undefined;
  }
  if (alt !== undefined && !isTextUpToCodePoints(alt, docImageAltMaxLength)) return undefined;
  const patch: ImagePatch = {
    ...(widthPercent === undefined ? {} : { widthPercent }),
    ...(align === undefined ? {} : { align }),
    ...(caption === undefined ? {} : { caption }),
    ...(alt === undefined ? {} : { alt }),
  };
  return Object.keys(patch).length === 0 ? undefined : patch;
};

/** The blocks' open comments, all well formed and no more than a doc may have; else `undefined`. */
export const readBlockComments = (value: unknown): ReadonlyArray<BlockComments> | undefined => {
  // An older screen sends no blocks: none.
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > docMaxCommentsPerDoc) return undefined;
  const blocks: Array<BlockComments> = [];
  for (const each of value) {
    const field = fieldsOfValue(each);
    const blockId = field?.("blockId");
    const commentIds = readCommentIds(field?.("commentIds"));
    if (!isBlockId(blockId) || commentIds === undefined || commentIds.length === 0) {
      return undefined;
    }
    blocks.push({ blockId, commentIds });
  }
  return blocks;
};

// --- Readers ------------------------------------------------------------------

/** A media message from the screen, by its `type`; `undefined` for any other or a malformed one. */
export const readMediaNativeToEditor = (
  type: unknown,
  field: Fields,
): MediaNativeToEditorMessage | undefined => {
  switch (type) {
    case "image": {
      const imageId = field("imageId");
      const dataUrl = field("dataUrl");
      return isUuid(imageId) && isDataUrlOrNull(dataUrl)
        ? { type: "image", imageId, dataUrl }
        : undefined;
    }
    case "linkPreview": {
      const kind = field("kind");
      const url = field("url");
      const value = field("preview");
      // A read the screen could not answer yet names no page: the page asks again.
      const preview = value === null ? null : readDocLinkPreview(value, { stillLoading: true });
      return (kind === "read" || kind === "resolve") && isLinkUrl(url) && preview !== undefined
        ? { type: "linkPreview", kind, url, preview }
        : undefined;
    }
    case "picture": {
      const pageId = field("pageId");
      const picture = field("picture");
      const dataUrl = field("dataUrl");
      return isUuid(pageId) && isPicture(picture) && isDataUrlOrNull(dataUrl)
        ? { type: "picture", pageId, picture, dataUrl }
        : undefined;
    }
    case "insertImage": {
      const image = readUploadedImage(field("image"));
      return image === undefined ? undefined : { type: "insertImage", image };
    }
    case "replaceImage": {
      const blockId = field("blockId");
      const image = readUploadedImage(field("image"));
      return isBlockId(blockId) && image !== undefined
        ? { type: "replaceImage", blockId, image }
        : undefined;
    }
    case "updateImage": {
      const blockId = field("blockId");
      const patch = readImagePatch(field("patch"));
      return isBlockId(blockId) && patch !== undefined
        ? { type: "updateImage", blockId, patch }
        : undefined;
    }
    case "deleteBlock": {
      const blockId = field("blockId");
      return isBlockId(blockId) ? { type: "deleteBlock", blockId } : undefined;
    }
    default:
      return undefined;
  }
};

/** A media message from the page, by its `type`; `undefined` for any other or a malformed one. */
export const readMediaEditorToNative = (
  type: unknown,
  field: Fields,
): MediaEditorToNativeMessage | undefined => {
  switch (type) {
    case "imageRequested": {
      const imageId = field("imageId");
      return isUuid(imageId) ? { type: "imageRequested", imageId } : undefined;
    }
    case "linkPreviewRequested": {
      const url = field("url");
      return isLinkUrl(url) ? { type: "linkPreviewRequested", url } : undefined;
    }
    case "linkPreviewResolveRequested": {
      const url = field("url");
      return isLinkUrl(url) ? { type: "linkPreviewResolveRequested", url } : undefined;
    }
    case "pictureRequested": {
      const pageId = field("pageId");
      const picture = field("picture");
      return isUuid(pageId) && isPicture(picture)
        ? { type: "pictureRequested", pageId, picture }
        : undefined;
    }
    case "imageTapped": {
      const image = readImageInfo(field("image"));
      return image === undefined ? undefined : { type: "imageTapped", image };
    }
    case "blockCommentRequested": {
      const blockId = field("blockId");
      const quote = field("quote");
      return isBlockId(blockId) && isTextUpToCodePoints(quote, docCommentQuoteMaxLength)
        ? { type: "blockCommentRequested", blockId, quote }
        : undefined;
    }
    default:
      return undefined;
  }
};
