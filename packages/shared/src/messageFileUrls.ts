import { uuidPattern } from "./uuids.ts";
import { type FileKind, isMediaKind, mediaKindsWithPreview } from "./messageFileRules.ts";

/**
 * How the desktop window shows the images of a saved message, in a file
 * that imports nothing, so the window builds the addresses without
 * bundling Effect and the main process reads them back with the same
 * rules.
 *
 * The window never holds a sign-in token, nor an address of the server.
 * It puts a {@link messageFileScheme} address in an `<img>`: the main
 * process answers it (`fileProtocol.ts` in the desktop app), fetching the
 * bytes with the account's token from the server, which checks on every
 * request that the person may read the channel. An address names only
 * ids, never a token, a name or a path:
 *
 * `zeke-file://<rendition>/<accountId>/<workspaceId>/<channelId>/<messageId>/<fileId>`
 *
 * - `preview`: the small picture a tile shows, from the disk cache when
 *   the main process has it ({@link previewSourceOf} says which bytes).
 * - `image`: the whole image, for the large view, streamed from the
 *   server and never kept on the disk.
 *
 * Anything after the path (a `?attempt=2` the window adds to load an image
 * again) is ignored.
 *
 * A video or a sound plays from its own address, `zeke-file://media/…`
 * ({@link messageMediaUrl}), which is not a rendition: the main process
 * streams it from the server with the player's range, keeps nothing, and
 * the page names the scheme for it in `media-src` alone. A video's poster
 * and a PDF's first page are its `preview`, as an image's.
 */

/** The scheme the main process answers for message images. */
export const messageFileScheme = "zeke-file";

/** What an address asks for: a tile's preview, or the whole image. */
export const fileRenditions = ["preview", "image"] as const;

export type FileRendition = (typeof fileRenditions)[number];

/** The ids that name one file of one message, as the window has them. */
export interface MessageFilePlace {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly fileId: string;
}

/**
 * The largest image a tile shows whole when it has no preview, in bytes:
 * 2 MiB. A larger one with no preview shows a placeholder tile, and opens
 * whole only in the large view.
 */
export const wholeImageAsPreviewMaxSize = 2 * 1024 * 1024;

/**
 * The most pixels (width times height) of an image a tile shows whole when
 * it has no preview: 4 megapixels (2,048 by 2,048), 16 MB once decoded,
 * so a channel of ten such tiles stays near 160 MB however large the
 * pictures. A tile always shows a preview when the file has one; a larger
 * image with no preview is a placeholder tile, and opens whole only in the
 * large view. A size past it, said in a few bytes, could decode to
 * gigabytes. The window checks the size the uploader said; the main
 * process checks the size the image's own header says before it hands
 * the window a byte (see {@link wholeImageMaxPixels}).
 */
export const wholeImageAsPreviewMaxPixels = 4 * 1024 * 1024;

/**
 * The most pixels (width times height) of a picture the large view loads
 * whole: 100 megapixels, 400 MB once decoded. Checked as
 * {@link wholeImageAsPreviewMaxPixels} is.
 */
export const largeViewMaxPixels = 100_000_000;

/**
 * The most pixels a whole image may have for `rendition`, by the size its
 * own header says: {@link wholeImageAsPreviewMaxPixels} for a tile's
 * picture (`preview`, an image shown whole for want of a preview),
 * {@link largeViewMaxPixels} for the large view's (`image`). The main
 * process reads the header of the stream's first bytes and refuses an
 * image whose header says no size or a larger one, whatever the uploader
 * said: the uploader's width and height are claims, and may be missing.
 * What a header says can still be a lie about the real decode; that much
 * is the browser's to survive (a GIF has a size only once its first frame
 * fits the screen it states: `gifSize`).
 */
export const wholeImageMaxPixels = (rendition: FileRendition): number =>
  rendition === "preview" ? wholeImageAsPreviewMaxPixels : largeViewMaxPixels;

/**
 * Where a tile's picture comes from: the server's `preview` when the file
 * has one, the whole image when it is an image kind of at most
 * {@link wholeImageAsPreviewMaxSize} bytes and no size said past
 * {@link wholeImageAsPreviewMaxPixels}, else `none` (a placeholder tile;
 * the large view still shows the image). A size not said counts as none
 * here: the main process refuses the whole image all the same unless its
 * own header says a size within the bound ({@link wholeImageMaxPixels}). A file of no image kind is never
 * shown, only saved: `none`.
 */
export const previewSourceOf = (file: {
  readonly kind: FileKind | null;
  readonly size: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly hasPreview: boolean;
  /** A video's or a PDF's preview (its poster, its first page) is its `preview`, never the file. */
  readonly media?: { readonly kind: string } | null | undefined;
}): "preview" | "image" | "none" => {
  if (file.kind === null) {
    const media = file.media?.kind;
    return file.hasPreview &&
      media !== undefined &&
      isMediaKind(media) &&
      (mediaKindsWithPreview as ReadonlyArray<string>).includes(media)
      ? "preview"
      : "none";
  }
  if (file.hasPreview) {
    return "preview";
  }
  const pixels = file.width === null || file.height === null ? 0 : file.width * file.height;
  return file.size <= wholeImageAsPreviewMaxSize && pixels <= wholeImageAsPreviewMaxPixels
    ? "image"
    : "none";
};

/** The address of `rendition` of the file at `place`. */
export const messageFileUrl = (place: MessageFilePlace, rendition: FileRendition) =>
  addressOf(rendition, place);

const addressOf = (host: string, place: MessageFilePlace) =>
  `${messageFileScheme}://${host}/${[
    place.accountId,
    place.workspaceId,
    place.channelId,
    place.messageId,
    place.fileId,
  ]
    .map(encodeURIComponent)
    .join("/")}`;

/** The host of a video's or a sound's address: {@link messageMediaUrl}. */
const mediaHost = "media";

/** The address a `<video>` or `<audio>` plays the file at `place` from. */
export const messageMediaUrl = (place: MessageFilePlace) => addressOf(mediaHost, place);

/** An account id as `AccountId` in `DesktopAccounts.ts` allows it. */
const accountIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * {@link messageFileUrl}'s address read back, or `undefined` for anything
 * else: another scheme, an unknown rendition, a part missing or extra, an
 * account id that is not one, or another id that is not a UUID.
 * Nothing in it is decoded: no id has a character to decode.
 */
export const readMessageFileUrl = (
  address: string,
): { readonly place: MessageFilePlace; readonly rendition: FileRendition } | undefined => {
  const read = readAddress(address, fileRenditions);
  return read === undefined ? undefined : { place: read.place, rendition: read.host };
};

/** {@link messageMediaUrl}'s address read back, by the same rules; `undefined` for anything else. */
export const readMessageMediaUrl = (address: string): MessageFilePlace | undefined =>
  readAddress(address, [mediaHost] as const)?.place;

const readAddress = <Host extends string>(
  address: string,
  hosts: ReadonlyArray<Host>,
): { readonly place: MessageFilePlace; readonly host: Host } | undefined => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (url.protocol !== `${messageFileScheme}:` || url.username !== "" || url.port !== "") {
    return undefined;
  }
  const host = hosts.find((candidate) => candidate === url.hostname);
  if (host === undefined) {
    return undefined;
  }
  const parts = url.pathname.split("/");
  if (parts.length !== 6 || parts[0] !== "") {
    return undefined;
  }
  const [, accountId = "", workspaceId = "", channelId = "", messageId = "", fileId = ""] = parts;
  if (
    !accountIdPattern.test(accountId) ||
    ![workspaceId, channelId, messageId, fileId].every((id) => uuidPattern.test(id))
  ) {
    return undefined;
  }
  return { host, place: { accountId, workspaceId, channelId, messageId, fileId } };
};
