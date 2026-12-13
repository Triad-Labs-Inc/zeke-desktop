import { mergeAttributes, Node } from "@tiptap/core";
import {
  clampDocImageWidthPercent,
  defaultDocImageAlignment,
  normalizeDocImageAlignment,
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
 *
 * Neither block is read from HTML (`parseHTML` answers no rules): a paste
 * of another doc's, or another site's, markup would add a block whose
 * image this doc does not have, or that the server never resolved, to a
 * doc whose stored format may still be 1. The app adds them only through
 * the upload and resolve routes, which raise the format first. Each still
 * draws a plain fallback (`renderHTML`) for an editor without the app's
 * node views, and for the clipboard's HTML.
 */

/** A text attribute trimmed, or `""` when it is not text. */
const textAttribute = (value: unknown) => (typeof value === "string" ? value.trim() : "");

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
        renderHTML: (attributes: { imageId?: string | null }) =>
          attributes.imageId ? { "data-image-id": attributes.imageId } : {},
      },
      width: {
        default: null,
        renderHTML: (attributes: { width?: number | null }) =>
          typeof attributes.width === "number" ? { "data-width": String(attributes.width) } : {},
      },
      height: {
        default: null,
        renderHTML: (attributes: { height?: number | null }) =>
          typeof attributes.height === "number" ? { "data-height": String(attributes.height) } : {},
      },
      widthPercent: {
        default: null,
        renderHTML: (attributes: { widthPercent?: number | null }) =>
          typeof attributes.widthPercent === "number"
            ? { "data-width-percent": String(clampDocImageWidthPercent(attributes.widthPercent)) }
            : {},
      },
      align: {
        default: defaultDocImageAlignment,
        renderHTML: (attributes: { align?: unknown }) => ({
          "data-align": normalizeDocImageAlignment(attributes.align),
        }),
      },
      caption: {
        default: "",
        renderHTML: (attributes: { caption?: string }) =>
          attributes.caption ? { "data-caption": attributes.caption } : {},
      },
      alt: {
        default: "",
        renderHTML: (attributes: { alt?: string }) =>
          attributes.alt ? { "data-alt": attributes.alt } : {},
      },
    };
  },

  parseHTML() {
    return [];
  },

  renderHTML({ node, HTMLAttributes }) {
    const label =
      textAttribute(node.attrs["caption"]) || textAttribute(node.attrs["alt"]) || "Image";
    return [
      "figure",
      mergeAttributes({ "data-doc-image": "" }, HTMLAttributes),
      ["figcaption", label],
    ];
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
        renderHTML: (attributes: { url?: string | null }) =>
          attributes.url ? { "data-url": attributes.url } : {},
      },
    };
  },

  parseHTML() {
    return [];
  },

  renderHTML({ node, HTMLAttributes }) {
    const url: unknown = node.attrs["url"];
    const attributes = mergeAttributes({ "data-doc-link-preview": "" }, HTMLAttributes);
    return typeof url === "string" && isSafeDocLinkUrl(url)
      ? ["div", attributes, ["a", { href: url, rel: "noopener noreferrer", target: "_blank" }, url]]
      : ["div", attributes, ["span", "Link preview"]];
  },
});
