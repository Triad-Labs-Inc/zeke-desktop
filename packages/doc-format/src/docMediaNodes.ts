import { mergeAttributes, Node } from "@tiptap/core";
import {
  clampDocImageWidthPercent,
  defaultDocImageAlignment,
  docImageAltMaxLength,
  docImageCaptionMaxLength,
  normalizeDocImageAlignment,
  normalizeDocImageAlt,
  normalizeDocImageCaption,
} from "@zeke/shared/docImageRules";
import { isSafeDocLinkUrl } from "./docLinks.ts";

/**
 * The two media blocks a doc holds (format version 2). Each is an atom: a
 * whole block with no text inside, selected and dragged as one, carrying
 * a permanent `blockId` (`blockIds.ts`) so a comment can stand on it.
 *
 * The Yjs doc keeps only ids and how the block is drawn, never bytes or
 * an image's address: an image is named by its `imageId` (a row of the
 * doc's images on the server, read through a route that checks who may
 * open the doc), a link preview by the page's `url` (the doc's list of
 * previews on the server holds what was read of it). So a doc copied to
 * another place shows nothing it may not.
 */

/** A whole positive number from an attribute, or `null`. */
const readSide = (element: HTMLElement, name: string): number | null => {
  const raw = element.getAttribute(name);
  if (raw === null || !/^[0-9]{1,6}$/.test(raw)) {
    return null;
  }
  const side = Number(raw);
  return side >= 1 ? side : null;
};

/**
 * An image of the doc's own. `width` and `height` are its intrinsic size
 * (the server read them from the bytes), for the box's shape before it
 * loads; `widthPercent` is how wide it is drawn, a whole percent from 20
 * to 100 (`clampDocImageWidthPercent`), or `null` for its natural width
 * up to the text's.
 */
export const DocImage = Node.create({
  name: "docImage",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      imageId: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-image-id"),
        renderHTML: (attributes: { imageId?: string | null }) =>
          attributes.imageId ? { "data-image-id": attributes.imageId } : {},
      },
      width: {
        default: null,
        parseHTML: (element) => readSide(element, "data-width"),
        renderHTML: (attributes: { width?: number | null }) =>
          typeof attributes.width === "number" ? { "data-width": String(attributes.width) } : {},
      },
      height: {
        default: null,
        parseHTML: (element) => readSide(element, "data-height"),
        renderHTML: (attributes: { height?: number | null }) =>
          typeof attributes.height === "number" ? { "data-height": String(attributes.height) } : {},
      },
      widthPercent: {
        default: null,
        parseHTML: (element) => {
          const raw = element.getAttribute("data-width-percent");
          return raw === null ? null : clampDocImageWidthPercent(Number(raw));
        },
        renderHTML: (attributes: { widthPercent?: number | null }) =>
          typeof attributes.widthPercent === "number"
            ? { "data-width-percent": String(clampDocImageWidthPercent(attributes.widthPercent)) }
            : {},
      },
      align: {
        default: defaultDocImageAlignment,
        parseHTML: (element) => normalizeDocImageAlignment(element.getAttribute("data-align")),
        renderHTML: (attributes: { align?: unknown }) => ({
          "data-align": normalizeDocImageAlignment(attributes.align),
        }),
      },
      caption: {
        default: "",
        parseHTML: (element) => {
          const raw = element.getAttribute("data-caption");
          if (raw === null) {
            return "";
          }
          const clipped = Array.from(raw.trim()).slice(0, docImageCaptionMaxLength).join("");
          return normalizeDocImageCaption(clipped) ?? "";
        },
        renderHTML: (attributes: { caption?: string }) =>
          attributes.caption ? { "data-caption": attributes.caption } : {},
      },
      alt: {
        default: "",
        parseHTML: (element) => {
          const raw = element.getAttribute("data-alt");
          if (raw === null) {
            return "";
          }
          const clipped = Array.from(raw.trim()).slice(0, docImageAltMaxLength).join("");
          return normalizeDocImageAlt(clipped) ?? "";
        },
        renderHTML: (attributes: { alt?: string }) =>
          attributes.alt ? { "data-alt": attributes.alt } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: "figure[data-doc-image]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["figure", mergeAttributes({ "data-doc-image": "" }, HTMLAttributes)];
  },
});

/**
 * A link's preview card, by the page's `url` as the server's resolve
 * answered it (`linkPreviewUrlOf`'s form): the card's texts and pictures
 * come from the doc's list of previews, never from the Yjs doc.
 */
export const DocLinkPreview = Node.create({
  name: "docLinkPreview",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      url: {
        default: null,
        parseHTML: (element) => {
          const url = element.getAttribute("data-url");
          return url !== null && isSafeDocLinkUrl(url) ? url : null;
        },
        renderHTML: (attributes: { url?: string | null }) =>
          attributes.url ? { "data-url": attributes.url } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: "div[data-doc-link-preview]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes({ "data-doc-link-preview": "" }, HTMLAttributes)];
  },
});
