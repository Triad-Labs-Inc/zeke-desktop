import type { FileKind } from "./messageFileRules.ts";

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
 * The most pixels (width times height, as the uploader said them) of an
 * image a tile shows whole when it has no preview: 16 megapixels, the
 * most a preview may have in the desktop app. A size past it, said in a
 * few bytes, could still decode to gigabytes.
 */
export const wholeImageAsPreviewMaxPixels = 16 * 1024 * 1024;

/**
 * Where a tile's picture comes from: the server's `preview` when the file
 * has one, the whole image when it is an image kind of at most
 * {@link wholeImageAsPreviewMaxSize} bytes and no size said past
 * {@link wholeImageAsPreviewMaxPixels}, else `none` (a placeholder tile;
 * the large view still shows the image). A file of no image kind is never
 * shown, only saved: `none`.
 */
export const previewSourceOf = (file: {
  readonly kind: FileKind | null;
  readonly size: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly hasPreview: boolean;
}): "preview" | "image" | "none" => {
  if (file.kind === null) {
    return "none";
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
  `${messageFileScheme}://${rendition}/${[
    place.accountId,
    place.workspaceId,
    place.channelId,
    place.messageId,
    place.fileId,
  ]
    .map(encodeURIComponent)
    .join("/")}`;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (url.protocol !== `${messageFileScheme}:` || url.username !== "" || url.port !== "") {
    return undefined;
  }
  const rendition = fileRenditions.find((candidate) => candidate === url.hostname);
  if (rendition === undefined) {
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
  return { rendition, place: { accountId, workspaceId, channelId, messageId, fileId } };
};
