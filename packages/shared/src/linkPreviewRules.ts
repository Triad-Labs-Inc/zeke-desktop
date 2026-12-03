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

/**
 * Whether the person looking may remove and show again the previews of
 * `message`, as the desktop app holds it: their own written message from
 * Zeke, not deleted. The one rule of the main process (which acts on
 * nothing else) and the window (which offers the × and the More items
 * only then, and only while the person may post). The server still
 * decides (`canRemoveLinkPreview` in `workspacePermissions.ts`).
 */
export const mayChangeLinkPreviews = (message: {
  readonly isOwn: boolean;
  readonly fromSlack?: boolean | undefined;
  readonly deleted: boolean;
  readonly event: unknown;
}): boolean =>
  message.isOwn && message.fromSlack !== true && !message.deleted && message.event === null;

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
 * The words that make a link look like a one-time link (a password reset,
 * a sign-in or confirmation link, an unsubscribe or invite link): a
 * preview must never open it, since reading the page can spend it, sign
 * someone in, or confirm something for the person who sent it.
 */
const oneTimePathWords = [
  "reset",
  "password",
  "verify",
  "confirm",
  "magic",
  "login",
  "signin",
  "sign-in",
  "auth",
  "unsubscribe",
  "invite",
  "invitation",
  "invitations",
  "accept",
  "activate",
  "token",
  "otp",
  "sso",
  "unsub",
  "onetime",
  "one-time",
] as const;

/** The query (or fragment) keys that carry a secret: a token, a code, a key or a signature. */
const secretKeyWords = new Set([
  "token",
  "code",
  "otp",
  "key",
  "apikey",
  "signature",
  "sig",
  "hash",
  "secret",
  "ticket",
  "jwt",
  "nonce",
  "passcode",
  "pwd",
]);

/**
 * `text` as words joined by `-`: camelCase split, lower case, `_`, `.`,
 * `~` and spaces read as `-`, wrapped in `-` so a word is found with
 * `includes("-word-")`.
 */
const asWords = (text: string) =>
  `-${text
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[_.~\s]+/g, "-")}-`;

/** `text` percent-decoded, or as it is when it does not decode. */
const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** Whether one of `params`' keys names a secret ({@link secretKeyWords}, as a word of the key). */
const hasSecretKey = (params: URLSearchParams) => {
  for (const key of params.keys()) {
    const words = asWords(key).split("-");
    if (words.some((word) => secretKeyWords.has(word))) {
      return true;
    }
  }
  return false;
};

/**
 * Whether `url` (an absolute URL, as a string or parsed) looks like a
 * one-time link, which gets no preview: never fetched, only shown as the
 * link it is. True when
 *
 * - a segment of its path holds one of {@link oneTimePathWords} as a
 *   word, whole or among words joined by `-`, `_`, `.` or camelCase
 *   (`/reset`, `/reset-password`, `/verify_email`, `/login.php`,
 *   `/magicLink`, `/password/new`), never as part of a longer word
 *   (`/author`, `/oauthors`); or
 * - a key of its query, or of its fragment read as a query, holds one of
 *   {@link secretKeyWords} as a word (`token`, `access_token`,
 *   `auth-token`, `apiKey`, `X-Amz-Signature`, `sig`, `code`, `otp`),
 *   never as part of a longer word (`zipcode`, `keyboard`).
 *
 * It errs towards no preview: a page about passwords loses its card, never
 * a reset link its secret. A text that is not a URL is false (the address
 * rule refuses it anyway).
 */
export const looksLikeOneTimeLink = (url: string | URL): boolean => {
  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return false;
  }
  for (const segment of parsed.pathname.split("/")) {
    if (segment === "") {
      continue;
    }
    const words = asWords(decoded(segment));
    if (oneTimePathWords.some((word) => words.includes(`-${word}-`))) {
      return true;
    }
  }
  if (hasSecretKey(parsed.searchParams)) {
    return true;
  }
  const fragment = parsed.hash.slice(1);
  return fragment.includes("=") && hasSecretKey(new URLSearchParams(fragment));
};

/**
 * The address a preview of the link `link` reads and is kept under, or
 * `undefined` when it gets none. The address rule must allow it
 * (`publicWebAddress`) and it must not look like a one-time link
 * ({@link looksLikeOneTimeLink}). It is then normalised so that one page
 * is one preview: `https:` for `http:` (`http://a.example/x` and
 * `https://a.example/x` are one link, read over https only: a site that
 * answers only over plain http shows no preview) and no trailing dot on
 * the host (`a.example.` is `a.example`).
 */
export const linkPreviewUrlOf = (link: string): string | undefined => {
  const address = publicWebAddress(link);
  if (address === undefined) {
    return undefined;
  }
  const url = new URL(address);
  if (looksLikeOneTimeLink(url)) {
    return undefined;
  }
  url.protocol = "https:";
  if (url.hostname.endsWith(".")) {
    url.hostname = url.hostname.slice(0, -1);
  }
  return publicWebAddress(url.href);
};

/**
 * The links of `text` that get a preview: the first
 * {@link maxLinkPreviewsPerMessage} different ones, in the order the text
 * holds them, read by the message parser (`messageMarkdown.ts`: never in
 * code, a full `http(s)://` URL or a bare domain as `https://`, or a
 * Markdown link's address), each as {@link linkPreviewUrlOf} normalises
 * it. A link that gets none (`http://localhost/`, Zeke's own addresses, a
 * one-time link) is left out and does not count, so it never shows as a
 * preview being loaded. Two links are the same when their normalised URLs
 * are, so `http://` and `https://` of one page, or its host with a
 * trailing dot, count once.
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
    const url = linkPreviewUrlOf(link);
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
