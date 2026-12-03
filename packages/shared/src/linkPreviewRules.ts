import { publicWebAddress } from "./linkPreviewAddresses.ts";
import { type MessageInline, parseMessage } from "./messageMarkdown.ts";

/**
 * Link previews: which links of a message get one and their limits, in a
 * file that imports no Effect, so the window uses it as it is (the paths
 * of their routes are beside their Schemas, in `Messages.ts` and
 * `Workspaces.ts`). The server fetches the pages and pictures
 * (`apps/server/src/linkPreviews`); the desktop app never does.
 */

/** At most this many previews per message: its first different links. The same cap holds Slack's unfurls. */
export const maxLinkPreviewsPerMessage = 3;

/** The longest title a preview keeps, in characters (code points). */
export const linkPreviewTitleMaxLength = 200;

/** The longest description a preview keeps, in characters (code points). */
export const linkPreviewDescriptionMaxLength = 300;

/** The longest site name a preview keeps, in characters (code points). */
export const linkPreviewSiteNameMaxLength = 100;

/**
 * The most UTF-16 code units a text of {@link maxLength} code points can
 * take: each code point is one or two units. What the wire and a read
 * check a kept text against.
 */
export const utf16UnitsOf = (maxLength: number) => maxLength * 2;

/** {@link linkPreviewTitleMaxLength} in UTF-16 units. */
export const linkPreviewTitleMaxUnits = utf16UnitsOf(linkPreviewTitleMaxLength);

/** {@link linkPreviewDescriptionMaxLength} in UTF-16 units. */
export const linkPreviewDescriptionMaxUnits = utf16UnitsOf(linkPreviewDescriptionMaxLength);

/** {@link linkPreviewSiteNameMaxLength} in UTF-16 units. */
export const linkPreviewSiteNameMaxUnits = utf16UnitsOf(linkPreviewSiteNameMaxLength);

/** The largest picture of a preview the server serves, in bytes. */
export const linkPreviewImageMaxBytes = 2 * 1024 * 1024;

/** The largest site icon the server serves, in bytes. */
export const linkPreviewIconMaxBytes = 256 * 1024;

/**
 * The pictures of a preview are served only up to this many pixels, by
 * their own header (`imageSizeOf`), whatever the page claimed.
 */
export const linkPreviewImageMaxPixels = 40_000_000;

/** The largest side a preview's claimed image size may give, as the files' rule. */
export const linkPreviewImageMaxSide = 65_535;

/**
 * A preview image's claimed size: both sides whole numbers of 1 to
 * {@link linkPreviewImageMaxSide}, else `undefined` (the window then
 * draws the unknown box). The one rule for a page's `og:image:width` and
 * `height`, Slack's `image_width` and `height`, and a read of either.
 */
export const previewImageSize = (
  width: unknown,
  height: unknown,
): { readonly width: number; readonly height: number } | undefined =>
  isImageSide(width) && isImageSide(height) ? { width, height } : undefined;

/** One side of {@link previewImageSize}. */
const isImageSide = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 1 &&
  value <= linkPreviewImageMaxSide;

/** The rendition of a preview's picture: its page's image, or its site's icon. */
export type LinkPreviewPicture = "image" | "icon";

/** The links of a text: every link the parser reads, in order (see {@link linkPreviewUrlsOf}). */
const linksOf = (inlines: ReadonlyArray<MessageInline>, found: Array<string>) => {
  for (const inline of inlines) {
    switch (inline.kind) {
      case "link":
        found.push(inline.url);
        break;
      case "bold":
      case "italic":
      case "strike":
        linksOf(inline.children, found);
        break;
      default:
        break;
    }
  }
};

/**
 * The links of `text` that get a preview: the first
 * {@link maxLinkPreviewsPerMessage} different ones, in the order the text
 * holds them, read by the message parser (`messageMarkdown.ts`: never in
 * code, a full `http(s)://` URL or a bare domain as `https://`, or a
 * Markdown link's address), each as `safeLinkUrl` normalised it. Only
 * `http:` and `https:` links that the address rule allows
 * (`publicWebAddress`) count, so `http://localhost/` never shows as a
 * preview being loaded. Two links are the same when their normalised
 * URLs are.
 */
export const linkPreviewUrlsOf = (text: string): ReadonlyArray<string> => {
  const links: Array<string> = [];
  for (const block of parseMessage(text)) {
    switch (block.kind) {
      case "paragraph":
      case "quote":
        linksOf(block.children, links);
        break;
      case "list":
        for (const item of block.items) {
          linksOf(item, links);
        }
        break;
      case "code-block":
        break;
    }
  }
  const urls: Array<string> = [];
  for (const link of links) {
    const url = publicWebAddress(link);
    if (url !== undefined && !urls.includes(url)) {
      urls.push(url);
      if (urls.length === maxLinkPreviewsPerMessage) {
        break;
      }
    }
  }
  return urls;
};

/**
 * Cuts `text` to at most `maxLength` characters (code points), never in
 * the middle of one.
 */
export const cutToCodePoints = (text: string, maxLength: number) => {
  let length = 0;
  let index = 0;
  for (const character of text) {
    if (length === maxLength) {
      return text.slice(0, index);
    }
    length += 1;
    index += character.length;
  }
  return text;
};
