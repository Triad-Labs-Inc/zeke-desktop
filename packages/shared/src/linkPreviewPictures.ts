import { uuidPattern } from "./uuids.ts";
import {
  linkPreviewIconMaxBytes,
  linkPreviewImageMaxBytes,
  type LinkPreviewPicture,
  maxLinkPreviewsPerMessage,
} from "./linkPreviewRules.ts";

/**
 * How the desktop window shows a link preview's pictures (its page's
 * image, its site's icon), in a file with no Effect import, so the window
 * builds the address without bundling Effect and the main process reads
 * it back with the same rules.
 *
 * The window never holds a page's address, a picture's or a token: the
 * server fetches the picture and answers it at
 * `GET …/messages/<id>/link-previews/<position>/<image|icon>`
 * (`linkPreviewPicturePath` in `Messages.ts`). The window puts a
 * `zeke-file:` address of ids only in an `<img>`, which the main process
 * answers (`fileProtocol.ts` in the desktop app) with the account's token:
 *
 * `zeke-file://link-preview/<accountId>/<workspaceId>/<channelId>/<messageId>/<position>/<image|icon>`
 *
 * Anything after the path (a `?attempt=2` the window adds for Try again)
 * is ignored.
 */

/** The host of a link preview picture's address in the app's scheme (`messageFileScheme`). */
export const linkPreviewPictureHost = "link-preview";

/** The pictures a preview has. */
export const linkPreviewPictures = [
  "image",
  "icon",
] as const satisfies ReadonlyArray<LinkPreviewPicture>;

/** The ids that name one picture of one preview, as the window has them. */
export interface LinkPreviewPicturePlace {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
  /** The preview's `position` among the message's previews. */
  readonly position: number;
  readonly picture: LinkPreviewPicture;
}

/**
 * The most bytes the desktop app reads of a preview's picture: what the
 * server serves at most (`linkPreviewImageMaxBytes`, an icon
 * `linkPreviewIconMaxBytes`). Anything larger is refused, never cut.
 */
export const linkPreviewPictureMaxBytes = (picture: LinkPreviewPicture): number =>
  picture === "image" ? linkPreviewImageMaxBytes : linkPreviewIconMaxBytes;

/**
 * The most pixels a preview's page image may have, by its own header,
 * before the main process hands it to the window: 4 megapixels (2,048 by
 * 2,048), 16 MB once decoded, as a message file's tile shows whole at
 * most. A page's image is drawn at most 440 pixels wide.
 */
export const linkPreviewImageShownMaxPixels = 4 * 1024 * 1024;

/** The widest and tallest site icon handed to the window, by its own header: 512 pixels a side. */
export const linkPreviewIconShownMaxSide = 512;

/** Whether a picture of `width` by `height`, read from its own header, may reach the window. */
export const isShownPictureSize = (
  picture: LinkPreviewPicture,
  width: number,
  height: number,
): boolean =>
  picture === "image"
    ? width * height <= linkPreviewImageShownMaxPixels
    : width <= linkPreviewIconShownMaxSide && height <= linkPreviewIconShownMaxSide;

/** The address of the picture at `place`. */
export const linkPreviewPictureUrl = (place: LinkPreviewPicturePlace) =>
  `zeke-file://${linkPreviewPictureHost}/${[
    place.accountId,
    place.workspaceId,
    place.channelId,
    place.messageId,
    String(place.position),
  ]
    .map(encodeURIComponent)
    .join("/")}/${place.picture}`;

/** An account id as `AccountId` in `DesktopAccounts.ts` allows it. */
const accountIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

/** A position as a preview has it: one digit, below the cap, never with a sign or a leading zero. */
const positionPattern = /^\d$/;

/**
 * {@link linkPreviewPictureUrl}'s address read back, or `undefined` for
 * anything else: another scheme or host, a part missing or extra, an
 * account id that is not one, another id that is not a UUID, a position
 * that is not one a preview can have, or a picture that is neither
 * `image` nor `icon`. Nothing in it is decoded: no part has a character
 * to decode.
 */
export const readLinkPreviewPictureUrl = (address: string): LinkPreviewPicturePlace | undefined => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "zeke-file:" ||
    url.hostname !== linkPreviewPictureHost ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== ""
  ) {
    return undefined;
  }
  const parts = url.pathname.split("/");
  if (parts.length !== 7 || parts[0] !== "") {
    return undefined;
  }
  const [, accountId = "", workspaceId = "", channelId = "", messageId = "", at = "", name = ""] =
    parts;
  const picture = linkPreviewPictures.find((candidate) => candidate === name);
  if (
    picture === undefined ||
    !accountIdPattern.test(accountId) ||
    !uuidPattern.test(workspaceId) ||
    !uuidPattern.test(channelId) ||
    !uuidPattern.test(messageId) ||
    !positionPattern.test(at) ||
    Number(at) >= maxLinkPreviewsPerMessage
  ) {
    return undefined;
  }
  return { accountId, workspaceId, channelId, messageId, position: Number(at), picture };
};
