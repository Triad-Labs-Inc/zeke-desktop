import { uuidPattern } from "./uuids.ts";

/**
 * How the desktop window shows a workspace's custom emoji, in a file that
 * imports nothing, so the window builds the address without bundling
 * Effect and the main process reads it back with the same rules.
 *
 * The window never holds a token or the server's address: the server
 * answers an emoji's image at `GET …/emoji/<emojiId>/image`
 * (`customEmojiImagePath` in `CustomEmoji.ts`), and the window puts a
 * `zeke-file:` address of ids only in an `<img>`, which the main process
 * answers (`fileProtocol.ts` in the desktop app) with the account's token:
 *
 * `zeke-file://custom-emoji/<accountId>/<workspaceId>/<emojiId>`
 *
 * Anything after the path is ignored.
 */

/** The host of a custom emoji's address in the app's scheme (`messageFileScheme`). */
export const customEmojiPictureHost = "custom-emoji";

/** The ids that name one custom emoji's image, as the window has them. */
export interface CustomEmojiPicturePlace {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly emojiId: string;
}

/** The address of the custom emoji's image at `place`. */
export const customEmojiPictureUrl = (place: CustomEmojiPicturePlace) =>
  `zeke-file://${customEmojiPictureHost}/${[place.accountId, place.workspaceId, place.emojiId]
    .map(encodeURIComponent)
    .join("/")}`;

/** An account id as `AccountId` in `DesktopAccounts.ts` allows it. */
const accountIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * {@link customEmojiPictureUrl}'s address read back, or `undefined` for
 * anything else: another scheme or host, a user, password or port, a part
 * missing or extra, an account id that is not one, or another id that is
 * not a UUID. Nothing in it is decoded: no part has a character to decode.
 */
export const readCustomEmojiPictureUrl = (address: string): CustomEmojiPicturePlace | undefined => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "zeke-file:" ||
    url.hostname !== customEmojiPictureHost ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== ""
  ) {
    return undefined;
  }
  const parts = url.pathname.split("/");
  if (parts.length !== 4 || parts[0] !== "") {
    return undefined;
  }
  const [, accountId = "", workspaceId = "", emojiId = ""] = parts;
  if (
    !accountIdPattern.test(accountId) ||
    !uuidPattern.test(workspaceId) ||
    !uuidPattern.test(emojiId)
  ) {
    return undefined;
  }
  return { accountId, workspaceId, emojiId };
};
