/**
 * The messages between the phone's doc screen (React Native) and the doc
 * editor in its WebView (`editor-web/`), and the queue that holds the
 * screen's messages until the editor says it is ready.
 *
 * Both sides import this module: it is plain ES2022 with no React Native,
 * DOM or Effect import, so Hermes and the WebView bundle run the same
 * checks. Every message is a JSON object with a `type`; a message this
 * side does not know (a newer side's) reads as `undefined` and is
 * ignored, so new kinds (formatting commands, presence, comment
 * highlights) can be added without breaking an older peer.
 *
 * Yjs updates travel as standard base64. A reader checks only that an
 * update looks like base64; its one receiver decodes it, so a snapshot of
 * several megabytes is decoded once. No token, cookie or credential ever
 * goes into the WebView: it only holds the doc's own bytes.
 *
 * Images and link previews: the page asks, the screen answers. The page's
 * Content-Security-Policy allows `data:` images and nothing else, so an
 * image or a preview's picture arrives as a `data:` address of one of the
 * four kinds a doc takes, and a preview as its plain texts; the screen
 * reads them from the server with the session. An image is uploaded by
 * the screen too, and only its id and sides go in (`insertImage`,
 * `replaceImage`).
 */

import {
  type DocImageAlignment,
  docImageAlignments,
  docImageAltMaxLength,
  docImageCaptionMaxLength,
  docImageMaxBytes,
  docImageMaxSide,
  docImageWidthPercentMax,
  docImageWidthPercentMin,
} from "@zeke/shared/docImageRules";
import {
  docCommentAnchorMaxBytes,
  docCommentQuoteMaxLength,
  docMaxCommentsPerDoc,
  isValidDocBlockId,
} from "@zeke/shared/docRules";
import {
  linkPreviewDescriptionMaxUnits,
  linkPreviewImageMaxSide,
  linkPreviewSiteNameMaxUnits,
  linkPreviewTitleMaxUnits,
} from "@zeke/shared/linkPreviewRules";
import { linkUrlMaxLength } from "@zeke/shared/messageLinks";
import {
  type DocRemoteCursor,
  docMaxCursorConnections,
  docMaxPresenceNameLength,
  isDocCursorPosition,
  isDocPresenceId,
} from "@zeke/shared/docSyncProtocol";
import type { DocCommentAnchor } from "./wire.ts";

/** What the body lets the person do: `DocEditor`'s mode. */
export type EditorMode = "edit" | "comment" | "view";

export type EditorTheme = "light" | "dark";

/**
 * How the editor shows the doc: everything a `snapshot` sets and a
 * `config` changes. The screen decides all of it (`docEditorConfig`); the
 * page shows what it says.
 */
export interface EditorConfig {
  /** `edit` only for an editor while the doc takes edits; the title is editable only then. */
  readonly mode: EditorMode;
  /** Whether comment marks show: never for a viewer. */
  readonly showComments: boolean;
  readonly theme: EditorTheme;
  /** Shown in an empty doc while editing. */
  readonly placeholder: string;
  /** The doc's title, shown above the body. */
  readonly title: string;
  /** A quiet line under the title, such as who owns it; empty for none. */
  readonly meta: string;
}

/** The inline marks the keyboard's bar toggles. */
export const inlineMarks = ["bold", "italic", "strike", "code"] as const;

export type InlineMark = (typeof inlineMarks)[number];

/**
 * What a text block can be made into from the keyboard's bar: the kinds
 * of `@zeke/doc-editor`'s `blocks.ts`, and a divider (as its slash menu).
 */
export const blockChoices = [
  "paragraph",
  "heading1",
  "heading2",
  "heading3",
  "bulletList",
  "orderedList",
  "taskList",
  "blockquote",
  "codeBlock",
  "divider",
] as const;

export type BlockChoice = (typeof blockChoices)[number];

/** A block's kind, as the bar shows the one around the caret. */
export type BlockKind = Exclude<BlockChoice, "divider">;

/** A formatting command from the keyboard's bar, run on the body's selection. */
export type FormatCommand =
  | { readonly kind: "mark"; readonly mark: InlineMark }
  | { readonly kind: "block"; readonly block: BlockChoice }
  /** What the person typed for the link: the page checks it (`parseLinkInput`). */
  | { readonly kind: "setLink"; readonly href: string }
  | { readonly kind: "unsetLink" };

/** What the keyboard's bar shows as on, and whether Comment applies. */
export interface ToolbarState {
  readonly block: BlockKind;
  /** In a code block: no inline formatting there. */
  readonly inCode: boolean;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly code: boolean;
  /** The address of the link at the selection, or `null`. */
  readonly link: string | null;
  /** Whether the selection may take a comment: text, and not only code. */
  readonly canComment: boolean;
}

/** A doc range, in the editor's own positions. */
export interface DocRange {
  readonly from: number;
  readonly to: number;
}

/**
 * The text someone asked to comment on, as `@zeke/doc-editor`'s
 * `CommentSelection`: `anchor` is `null` when the doc could not map it.
 */
export interface CommentSelection {
  readonly from: number;
  readonly to: number;
  readonly text: string;
  /** Where the text starts and ends: base64 Yjs relative positions. */
  readonly anchor: DocCommentAnchor | null;
}

/** Why Comment found nothing to comment on. */
export type CommentRefusal = "empty" | "code";

/** One image block as the page draws it (`DocImageViewInfo` in `@zeke/doc-editor`). */
export interface ImageInfo {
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

/** What may change on an image block in place (`DocImageEditableAttrs`). */
export interface ImagePatch {
  readonly widthPercent?: number | null;
  readonly align?: DocImageAlignment;
  readonly caption?: string;
  readonly alt?: string;
}

/** An image the server stored: its id and the sides it read from the bytes. */
export interface PlacedImage {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

/** A link's preview as the server answered it (`DocLinkPreview`), as the page draws it. */
export interface LinkPreviewData {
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

export type LinkPreviewPicture = "image" | "icon";

/** The open comments standing on one whole block (an image). */
export interface BlockComments {
  readonly blockId: string;
  readonly commentIds: ReadonlyArray<string>;
}

export type NativeToEditorMessage =
  /** Replaces the editor's whole doc with this Yjs update (base64), and its config. */
  | { readonly type: "snapshot"; readonly update: string; readonly config: EditorConfig }
  /** One of the room's edits (base64), applied without being sent back. */
  | { readonly type: "update"; readonly update: string }
  /** Changes how the editor shows the doc, keeping the same doc and editor. */
  | { readonly type: "config"; readonly config: EditorConfig }
  /** Takes the focus out of the editor, closing the keyboard ("Done"). */
  | { readonly type: "blur" }
  /** A button of the keyboard's bar was pressed. */
  | { readonly type: "command"; readonly command: FormatCommand }
  /** Comment was tapped (iOS's selection menu or the bar): the page reads the selection. */
  | { readonly type: "requestComment" }
  /** Highlights the text a comment is being written about, or nothing. */
  | { readonly type: "draftComment"; readonly range: DocRange | null }
  /**
   * The comments to draw, replacing the last list: the open ones' ids
   * (their text is marked in the doc), and the one selected, drawn on
   * the warm highlight. Empty for a viewer, who sees none.
   */
  | {
      readonly type: "comments";
      readonly openIds: ReadonlyArray<string>;
      readonly activeId: string | null;
      /** The open comments on whole blocks (images): each block's count and ring. */
      readonly blocks: ReadonlyArray<BlockComments>;
    }
  /** Rings the block a comment is being written about, or nothing. */
  | { readonly type: "draftBlockComment"; readonly blockId: string | null }
  /** Brings a block (an image) into view. */
  | { readonly type: "scrollToBlock"; readonly blockId: string }
  /** An image the page asked for: its `data:` address, or `null` when it cannot be read now. */
  | { readonly type: "image"; readonly imageId: string; readonly dataUrl: string | null }
  /** A link's preview the page asked for (`read`) or an editor's paste resolved (`resolve`). */
  | {
      readonly type: "linkPreview";
      readonly kind: "read" | "resolve";
      readonly url: string;
      readonly preview: LinkPreviewData | null;
    }
  /** A preview's picture the page asked for: its `data:` address, or `null` for none. */
  | {
      readonly type: "picture";
      readonly pageId: string;
      readonly picture: LinkPreviewPicture;
      readonly dataUrl: string | null;
    }
  /** An image the screen uploaded: added at the caret, as a block of its own. */
  | { readonly type: "insertImage"; readonly image: PlacedImage }
  /** The image block `blockId` shows a newly uploaded image, keeping everything else. */
  | { readonly type: "replaceImage"; readonly blockId: string; readonly image: PlacedImage }
  /** Changes how the image block `blockId` is drawn. */
  | { readonly type: "updateImage"; readonly blockId: string; readonly patch: ImagePatch }
  /** Removes the block `blockId` (undoable in the page). */
  | { readonly type: "deleteBlock"; readonly blockId: string }
  /** Brings the text of an open comment into view. */
  | { readonly type: "scrollToComment"; readonly commentId: string }
  /**
   * Everyone else's caret or selection to draw now, replacing the last
   * list; empty while the doc is not live. Each has both positions.
   */
  | { readonly type: "cursors"; readonly cursors: ReadonlyArray<DocRemoteCursor> };

/** Why the editor reports an error: never any of the doc's text. */
export type EditorErrorReason = "snapshot" | "update" | "render";

export type EditorToNativeMessage =
  /** The editor loaded and waits for its first `snapshot`. */
  | { readonly type: "ready" }
  /** The person's own edit (typing, pasting, undoing), as a Yjs update in base64. */
  | { readonly type: "update"; readonly update: string }
  /** A link in the doc was tapped; its address passed `isSafeDocLinkUrl`. */
  | { readonly type: "openLink"; readonly href: string }
  /** The person finished editing the title. */
  | { readonly type: "rename"; readonly title: string }
  /** The editor gained or lost the keyboard's focus; `body` when the body (not the title) has it. */
  | { readonly type: "focus"; readonly focused: boolean; readonly body: boolean }
  /** What the keyboard's bar shows changed. */
  | { readonly type: "toolbarState"; readonly state: ToolbarState }
  /** The selection Comment was asked for. */
  | { readonly type: "commentRequested"; readonly selection: CommentSelection }
  /** The text of an open comment was tapped: the screen shows that comment. */
  | { readonly type: "commentSelected"; readonly commentId: string }
  /** Comment was asked for with nothing to comment on. */
  | { readonly type: "commentUnavailable"; readonly reason: CommentRefusal }
  /** The link typed cannot be used; `message` says why. */
  | { readonly type: "linkRejected"; readonly message: string }
  /**
   * The person's own caret or selection in the body, as base64 Yjs
   * relative positions, at most ten a second; both `null` when the body
   * lost the focus or they may only view.
   */
  | { readonly type: "cursor"; readonly anchor: string | null; readonly head: string | null }
  /** Something unexpected happened in the editor. */
  | { readonly type: "error"; readonly reason: EditorErrorReason }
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
  | { readonly type: "imageTapped"; readonly image: ImageInfo }
  /** Someone who may comment asked to comment on a whole block (an image). */
  | { readonly type: "blockCommentRequested"; readonly blockId: string; readonly quote: string };

// --- Base64 -----------------------------------------------------------------

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const decodeTable = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < alphabet.length; index += 1) {
    table[alphabet.charCodeAt(index)] = index;
  }
  return table;
})();

/** How many characters one `String.fromCharCode` call takes: under every engine's argument limit. */
const chunkSize = 0x2000;

/** Standard base64 (`+/`, padded) of `bytes`, without `Buffer` or `btoa`. */
export const bytesToBase64 = (bytes: Uint8Array): string => {
  const parts: Array<string> = [];
  const codes: Array<number> = [];
  const full = bytes.length - (bytes.length % 3);
  for (let index = 0; index < full; index += 3) {
    const triple = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    codes.push(
      alphabet.charCodeAt(triple >> 18),
      alphabet.charCodeAt((triple >> 12) & 63),
      alphabet.charCodeAt((triple >> 6) & 63),
      alphabet.charCodeAt(triple & 63),
    );
    if (codes.length >= chunkSize) {
      parts.push(String.fromCharCode(...codes));
      codes.length = 0;
    }
  }
  const rest = bytes.length - full;
  if (rest === 1) {
    const value = bytes[full]!;
    codes.push(alphabet.charCodeAt(value >> 2), alphabet.charCodeAt((value & 3) << 4), 61, 61);
  } else if (rest === 2) {
    const value = (bytes[full]! << 8) | bytes[full + 1]!;
    codes.push(
      alphabet.charCodeAt(value >> 10),
      alphabet.charCodeAt((value >> 4) & 63),
      alphabet.charCodeAt((value & 15) << 2),
      61,
    );
  }
  parts.push(String.fromCharCode(...codes));
  return parts.join("");
};

/** The bytes of standard, padded base64; `undefined` for anything else. */
export const base64ToBytes = (text: string): Uint8Array | undefined => {
  if (text.length % 4 !== 0) {
    return undefined;
  }
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const bytes = new Uint8Array((text.length / 4) * 3 - padding);
  let out = 0;
  for (let index = 0; index < text.length; index += 4) {
    const last = index + 4 === text.length;
    let value = 0;
    for (let offset = 0; offset < 4; offset += 1) {
      const code = text.charCodeAt(index + offset);
      const padded = code === 61 && last && offset >= 4 - padding;
      const digit = padded ? 0 : code < 128 ? decodeTable[code]! : -1;
      if (digit < 0) {
        return undefined;
      }
      value = (value << 6) | digit;
    }
    bytes[out] = value >> 16;
    if (out + 1 < bytes.length) bytes[out + 1] = (value >> 8) & 255;
    if (out + 2 < bytes.length) bytes[out + 2] = value & 255;
    out += 3;
  }
  return bytes;
};

// --- Reading messages --------------------------------------------------------

/** The longest title or address a message may carry; a longer one is not a message of ours. */
const maxTextLength = 4096;

/** A JSON object's fields, read one at a time. */
type Fields = (key: string) => unknown;

const fieldsOfValue = (value: unknown): Fields | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (key) => (Object.hasOwn(value, key) ? (Reflect.get(value, key) as unknown) : undefined)
    : undefined;

const fieldsOf = (text: string): Fields | undefined => {
  try {
    return fieldsOfValue(JSON.parse(text));
  } catch {
    return undefined;
  }
};

const isShortText = (value: unknown): value is string =>
  typeof value === "string" && value.length <= maxTextLength;

/**
 * Looks like standard, padded base64, without decoding it: a run of one
 * character class (no backtracking on a long snapshot), then up to two `=`.
 * Its receiver decodes it, refusing what still is not.
 */
const base64Shape = /^[A-Za-z0-9+/]*={0,2}$/;

const isBase64 = (value: unknown): value is string =>
  typeof value === "string" && value.length % 4 === 0 && base64Shape.test(value);

const isMode = (value: unknown): value is EditorMode =>
  value === "edit" || value === "comment" || value === "view";

const isTheme = (value: unknown): value is EditorTheme => value === "light" || value === "dark";

const isErrorReason = (value: unknown): value is EditorErrorReason =>
  value === "snapshot" || value === "update" || value === "render";

const isInlineMark = (value: unknown): value is InlineMark =>
  typeof value === "string" && (inlineMarks as ReadonlyArray<string>).includes(value);

const isBlockChoice = (value: unknown): value is BlockChoice =>
  typeof value === "string" && (blockChoices as ReadonlyArray<string>).includes(value);

const isBlockKind = (value: unknown): value is BlockKind =>
  isBlockChoice(value) && value !== "divider";

const isPosition = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const readRange = (value: unknown): DocRange | undefined => {
  const field = fieldsOfValue(value);
  const from = field?.("from");
  const to = field?.("to");
  return isPosition(from) && isPosition(to) && from < to ? { from, to } : undefined;
};

const readCommand = (value: unknown): FormatCommand | undefined => {
  const field = fieldsOfValue(value);
  switch (field?.("kind")) {
    case "mark": {
      const mark = field?.("mark");
      return isInlineMark(mark) ? { kind: "mark", mark } : undefined;
    }
    case "block": {
      const block = field?.("block");
      return isBlockChoice(block) ? { kind: "block", block } : undefined;
    }
    case "setLink": {
      const href = field?.("href");
      return isShortText(href) ? { kind: "setLink", href } : undefined;
    }
    case "unsetLink":
      return { kind: "unsetLink" };
    default:
      return undefined;
  }
};

const readToolbarState = (value: unknown): ToolbarState | undefined => {
  const field = fieldsOfValue(value);
  if (field === undefined) return undefined;
  const flag = (key: keyof ToolbarState) => {
    const each = field(key);
    return typeof each === "boolean" ? each : undefined;
  };
  const block = field("block");
  const link = field("link");
  const inCode = flag("inCode");
  const bold = flag("bold");
  const italic = flag("italic");
  const strike = flag("strike");
  const code = flag("code");
  const canComment = flag("canComment");
  return isBlockKind(block) &&
    (link === null || isShortText(link)) &&
    inCode !== undefined &&
    bold !== undefined &&
    italic !== undefined &&
    strike !== undefined &&
    code !== undefined &&
    canComment !== undefined
    ? { block, inCode, bold, italic, strike, code, link, canComment }
    : undefined;
};

/** The longest anchor end: padded base64 of `docCommentAnchorMaxBytes` bytes. */
const anchorMaxLength = Math.ceil(docCommentAnchorMaxBytes / 3) * 4;

/** The longest quote: `docCommentQuoteMaxLength` code points, each up to two UTF-16 units. */
const quoteMaxLength = docCommentQuoteMaxLength * 2;

const isAnchorEnd = (value: unknown): value is string =>
  isBase64(value) && value.length > 0 && value.length <= anchorMaxLength;

const readCommentSelection = (value: unknown): CommentSelection | undefined => {
  const field = fieldsOfValue(value);
  const range = readRange(value);
  const text = field?.("text");
  const anchorValue = field?.("anchor");
  if (range === undefined || typeof text !== "string" || text.length > quoteMaxLength) {
    return undefined;
  }
  if (anchorValue === null) return { ...range, text, anchor: null };
  const anchor = fieldsOfValue(anchorValue);
  const start = anchor?.("start");
  const end = anchor?.("end");
  return isAnchorEnd(start) && isAnchorEnd(end)
    ? { ...range, text, anchor: { start, end } }
    : undefined;
};

/** A comment's id: a UUID, as the server issues them (`DocCommentId`). */
const commentIdShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isCommentId = (value: unknown): value is string =>
  typeof value === "string" && commentIdShape.test(value);

/** The open comments' ids, all well formed and no more than a doc may have; else `undefined`. */
const readCommentIds = (value: unknown): ReadonlyArray<string> | undefined => {
  if (!Array.isArray(value) || value.length > docMaxCommentsPerDoc) return undefined;
  const ids: Array<string> = [];
  for (const each of value) {
    if (!isCommentId(each)) return undefined;
    ids.push(each);
  }
  return ids;
};

/** A position a cursor in a list has: never `null` (a cursor without one is not drawn). */
const isCursorPosition = (value: unknown): value is string =>
  typeof value === "string" && isDocCursorPosition(value);

const readRemoteCursor = (value: unknown): DocRemoteCursor | undefined => {
  const field = fieldsOfValue(value);
  const connectionId = field?.("connectionId");
  const userId = field?.("userId");
  const name = field?.("name");
  const anchor = field?.("anchor");
  const head = field?.("head");
  return isDocPresenceId(connectionId) &&
    isDocPresenceId(userId) &&
    typeof name === "string" &&
    name.length <= docMaxPresenceNameLength &&
    isCursorPosition(anchor) &&
    isCursorPosition(head)
    ? { connectionId, userId, name, anchor, head }
    : undefined;
};

/** The others' cursors, all well formed and no more than the room lists; else `undefined`. */
const readRemoteCursors = (value: unknown): ReadonlyArray<DocRemoteCursor> | undefined => {
  if (!Array.isArray(value) || value.length > docMaxCursorConnections) return undefined;
  const cursors: Array<DocRemoteCursor> = [];
  for (const each of value) {
    const cursor = readRemoteCursor(each);
    if (cursor === undefined) return undefined;
    cursors.push(cursor);
  }
  return cursors;
};

// --- Images and link previews --------------------------------------------------

/** An image's or a picture's id, and a preview's page id: a UUID, as the server issues them. */
const isMediaId = (value: unknown): value is string =>
  typeof value === "string" && commentIdShape.test(value);

const isBlockId = (value: unknown): value is string =>
  typeof value === "string" && isValidDocBlockId(value);

/** The longest `data:` address: the base64 of the largest image a doc takes, and its prefix. */
const dataUrlMaxLength = Math.ceil(docImageMaxBytes / 3) * 4 + 32;

const dataUrlPrefix = /^data:image\/(?:png|jpeg|gif|webp);base64,/;

/**
 * A `data:` address of one of the four kinds a doc takes, its base64
 * well formed: never another scheme, so the page never loads anything.
 */
export const isImageDataUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > dataUrlMaxLength) return false;
  const prefix = dataUrlPrefix.exec(value);
  return prefix !== null && isBase64(value.slice(prefix[0].length));
};

const isDataUrlOrNull = (value: unknown): value is string | null =>
  value === null || isImageDataUrl(value);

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

/** Text of at most `maxLength` code points, each up to two UTF-16 units. */
const isTextUpTo = (value: unknown, maxLength: number): value is string =>
  typeof value === "string" && value.length <= maxLength * 2;

const readPlacedImage = (value: unknown): PlacedImage | undefined => {
  const field = fieldsOfValue(value);
  const id = field?.("id");
  const width = field?.("width");
  const height = field?.("height");
  return isMediaId(id) && isSide(width) && isSide(height) ? { id, width, height } : undefined;
};

const readImageInfo = (value: unknown): ImageInfo | undefined => {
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
    isMediaId(imageId) &&
    (width === null || isSide(width)) &&
    (height === null || isSide(height)) &&
    (widthPercent === null || isWidthPercent(widthPercent)) &&
    isAlignment(align) &&
    isTextUpTo(caption, docImageCaptionMaxLength) &&
    isTextUpTo(alt, docImageAltMaxLength) &&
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
  if (caption !== undefined && !isTextUpTo(caption, docImageCaptionMaxLength)) return undefined;
  if (alt !== undefined && !isTextUpTo(alt, docImageAltMaxLength)) return undefined;
  const patch: ImagePatch = {
    ...(widthPercent === undefined ? {} : { widthPercent }),
    ...(align === undefined ? {} : { align }),
    ...(caption === undefined ? {} : { caption }),
    ...(alt === undefined ? {} : { alt }),
  };
  return Object.keys(patch).length === 0 ? undefined : patch;
};

const isPreviewSide = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 1 &&
  value <= linkPreviewImageMaxSide;

/** An optional text: absent, or text of at most `max` UTF-16 units. */
const isOptionalText = (text: unknown, max: number) =>
  text === undefined || (typeof text === "string" && text.length <= max);

const readLinkPreviewData = (value: unknown): LinkPreviewData | undefined => {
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
  // A preview still loading may have no page yet: the page asks again.
  const pageOk = isMediaId(pageId) || (pageId === "" && state === "loading");
  if (
    !pageOk ||
    typeof pageId !== "string" ||
    !isLinkUrl(url) ||
    (state !== "loading" && state !== "ready" && state !== "none") ||
    !isOptionalText(siteName, linkPreviewSiteNameMaxUnits) ||
    !isOptionalText(title, linkPreviewTitleMaxUnits) ||
    !isOptionalText(description, linkPreviewDescriptionMaxUnits) ||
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

/** The blocks' open comments, all well formed and no more than a doc may have; else `undefined`. */
const readBlockComments = (value: unknown): ReadonlyArray<BlockComments> | undefined => {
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

const readConfig = (value: unknown): EditorConfig | undefined => {
  const field = fieldsOfValue(value);
  if (field === undefined) {
    return undefined;
  }
  const mode = field("mode");
  const showComments = field("showComments");
  const theme = field("theme");
  const placeholder = field("placeholder");
  const title = field("title");
  const meta = field("meta");
  return isMode(mode) &&
    typeof showComments === "boolean" &&
    isTheme(theme) &&
    isShortText(placeholder) &&
    isShortText(title) &&
    isShortText(meta)
    ? { mode, showComments, theme, placeholder, title, meta }
    : undefined;
};

/** A message from the screen, read in the WebView; `undefined` for one it does not know. */
export const readNativeToEditor = (text: string): NativeToEditorMessage | undefined => {
  const field = fieldsOf(text);
  const update = field?.("update");
  switch (field?.("type")) {
    case "snapshot": {
      const config = readConfig(field?.("config"));
      return config !== undefined && isBase64(update)
        ? { type: "snapshot", update, config }
        : undefined;
    }
    case "update":
      return isBase64(update) ? { type: "update", update } : undefined;
    case "config": {
      const config = readConfig(field?.("config"));
      return config === undefined ? undefined : { type: "config", config };
    }
    case "blur":
      return { type: "blur" };
    case "command": {
      const command = readCommand(field?.("command"));
      return command === undefined ? undefined : { type: "command", command };
    }
    case "requestComment":
      return { type: "requestComment" };
    case "draftComment": {
      const value = field?.("range");
      const range = value === null ? null : readRange(value);
      return range === undefined ? undefined : { type: "draftComment", range };
    }
    case "cursors": {
      const cursors = readRemoteCursors(field?.("cursors"));
      return cursors === undefined ? undefined : { type: "cursors", cursors };
    }
    case "comments": {
      const openIds = readCommentIds(field?.("openIds"));
      const activeId = field?.("activeId");
      const blocks = readBlockComments(field?.("blocks"));
      return openIds !== undefined &&
        blocks !== undefined &&
        (activeId === null || isCommentId(activeId))
        ? { type: "comments", openIds, activeId, blocks }
        : undefined;
    }
    case "scrollToComment": {
      const commentId = field?.("commentId");
      return isCommentId(commentId) ? { type: "scrollToComment", commentId } : undefined;
    }
    case "draftBlockComment": {
      const blockId = field?.("blockId");
      return blockId === null || isBlockId(blockId)
        ? { type: "draftBlockComment", blockId }
        : undefined;
    }
    case "scrollToBlock": {
      const blockId = field?.("blockId");
      return isBlockId(blockId) ? { type: "scrollToBlock", blockId } : undefined;
    }
    case "image": {
      const imageId = field?.("imageId");
      const dataUrl = field?.("dataUrl");
      return isMediaId(imageId) && isDataUrlOrNull(dataUrl)
        ? { type: "image", imageId, dataUrl }
        : undefined;
    }
    case "linkPreview": {
      const kind = field?.("kind");
      const url = field?.("url");
      const value = field?.("preview");
      const preview = value === null ? null : readLinkPreviewData(value);
      return (kind === "read" || kind === "resolve") && isLinkUrl(url) && preview !== undefined
        ? { type: "linkPreview", kind, url, preview }
        : undefined;
    }
    case "picture": {
      const pageId = field?.("pageId");
      const picture = field?.("picture");
      const dataUrl = field?.("dataUrl");
      return isMediaId(pageId) && isPicture(picture) && isDataUrlOrNull(dataUrl)
        ? { type: "picture", pageId, picture, dataUrl }
        : undefined;
    }
    case "insertImage": {
      const image = readPlacedImage(field?.("image"));
      return image === undefined ? undefined : { type: "insertImage", image };
    }
    case "replaceImage": {
      const blockId = field?.("blockId");
      const image = readPlacedImage(field?.("image"));
      return isBlockId(blockId) && image !== undefined
        ? { type: "replaceImage", blockId, image }
        : undefined;
    }
    case "updateImage": {
      const blockId = field?.("blockId");
      const patch = readImagePatch(field?.("patch"));
      return isBlockId(blockId) && patch !== undefined
        ? { type: "updateImage", blockId, patch }
        : undefined;
    }
    case "deleteBlock": {
      const blockId = field?.("blockId");
      return isBlockId(blockId) ? { type: "deleteBlock", blockId } : undefined;
    }
    default:
      return undefined;
  }
};

/** A message from the WebView, read on the phone; `undefined` for one it does not know. */
export const readEditorToNative = (text: string): EditorToNativeMessage | undefined => {
  const field = fieldsOf(text);
  if (field === undefined) {
    return undefined;
  }
  switch (field("type")) {
    case "ready":
      return { type: "ready" };
    case "update": {
      const update = field("update");
      return isBase64(update) ? { type: "update", update } : undefined;
    }
    case "openLink": {
      const href = field("href");
      return isShortText(href) && href.length > 0 ? { type: "openLink", href } : undefined;
    }
    case "rename": {
      const title = field("title");
      return isShortText(title) ? { type: "rename", title } : undefined;
    }
    case "focus": {
      const focused = field("focused");
      const body = field("body");
      return typeof focused === "boolean" && typeof body === "boolean"
        ? { type: "focus", focused, body }
        : undefined;
    }
    case "toolbarState": {
      const state = readToolbarState(field("state"));
      return state === undefined ? undefined : { type: "toolbarState", state };
    }
    case "commentRequested": {
      const selection = readCommentSelection(field("selection"));
      return selection === undefined ? undefined : { type: "commentRequested", selection };
    }
    case "commentSelected": {
      const commentId = field("commentId");
      return isCommentId(commentId) ? { type: "commentSelected", commentId } : undefined;
    }
    case "commentUnavailable": {
      const reason = field("reason");
      return reason === "empty" || reason === "code"
        ? { type: "commentUnavailable", reason }
        : undefined;
    }
    case "linkRejected": {
      const message = field("message");
      return isShortText(message) ? { type: "linkRejected", message } : undefined;
    }
    case "cursor": {
      const anchor = field("anchor");
      const head = field("head");
      if (anchor === null && head === null) return { type: "cursor", anchor, head };
      return isCursorPosition(anchor) && isCursorPosition(head)
        ? { type: "cursor", anchor, head }
        : undefined;
    }
    case "error": {
      const reason = field("reason");
      return isErrorReason(reason) ? { type: "error", reason } : undefined;
    }
    case "imageRequested": {
      const imageId = field("imageId");
      return isMediaId(imageId) ? { type: "imageRequested", imageId } : undefined;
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
      return isMediaId(pageId) && isPicture(picture)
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
      return isBlockId(blockId) && typeof quote === "string" && quote.length <= quoteMaxLength
        ? { type: "blockCommentRequested", blockId, quote }
        : undefined;
    }
    default:
      return undefined;
  }
};

export const encodeMessage = (message: NativeToEditorMessage | EditorToNativeMessage): string =>
  JSON.stringify(message);

// --- The screen's outbox -----------------------------------------------------

/**
 * Holds the screen's messages until the editor is `ready`, then sends
 * them in order; after that, sends each at once. A `snapshot` replaces
 * the whole doc, so one queued drops everything queued before it but the
 * others' cursors, the comments to draw and the block a comment is being
 * written about, which outlive the doc's copy (a comment's mark, and a
 * block's id, is in every copy of it); a `config` queued after a
 * snapshot goes into it; only the latest `cursors` and `comments` wait.
 * The latest `scrollToComment` or `scrollToBlock` waits too, past a
 * snapshot, and goes last: the text or block it scrolls to is in the doc
 * and drawn by then. Media answers, edits to blocks and inserted images
 * are for the page that asked or the doc it shows: a snapshot drops them
 * with the rest. When the WebView loads again (its process ended),
 * `reset` holds messages until it is ready.
 */
export const createEditorOutbox = (post: (text: string) => void) => {
  let ready = false;
  let queued: Array<NativeToEditorMessage> = [];
  let scroll: Extract<
    NativeToEditorMessage,
    { readonly type: "scrollToComment" } | { readonly type: "scrollToBlock" }
  > | null = null;

  const enqueue = (message: NativeToEditorMessage) => {
    switch (message.type) {
      case "snapshot":
        queued = [
          message,
          ...queued.filter(
            (each) =>
              each.type === "cursors" ||
              each.type === "comments" ||
              each.type === "draftBlockComment",
          ),
        ];
        return;
      case "cursors":
      case "comments":
      case "draftBlockComment":
        queued = [...queued.filter((each) => each.type !== message.type), message];
        return;
      case "scrollToComment":
      case "scrollToBlock":
        scroll = message;
        return;
      case "config": {
        const first = queued[0];
        if (first?.type === "snapshot") {
          queued[0] = { ...first, config: message.config };
          return;
        }
        queued = [...queued.filter((each) => each.type !== "config"), message];
        return;
      }
      default:
        queued.push(message);
    }
  };

  return {
    send: (message: NativeToEditorMessage) => {
      if (ready) {
        post(encodeMessage(message));
      } else {
        enqueue(message);
      }
    },
    /** The editor said `ready`: everything queued goes, in order. */
    ready: () => {
      ready = true;
      const flushing = scroll === null ? queued : [...queued, scroll];
      queued = [];
      scroll = null;
      for (const message of flushing) {
        post(encodeMessage(message));
      }
    },
    /** The WebView is loading again: hold messages until its next `ready`. */
    reset: () => {
      ready = false;
      queued = [];
      scroll = null;
    },
    /** What waits for `ready`, in the order it goes (for tests). */
    pending: (): ReadonlyArray<NativeToEditorMessage> =>
      scroll === null ? queued : [...queued, scroll],
  };
};

export type EditorOutbox = ReturnType<typeof createEditorOutbox>;
