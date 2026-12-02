/**
 * The picture a Zeke Sync bot post shows beside its author's Zeke name in
 * Slack (`icon_url`): its public address, and which pictures it may serve,
 * for the server and the database. This file imports nothing.
 *
 * A member's Zeke picture has one source today: `users.image`, the
 * address Google's sign-in gave (its `picture` claim, kept by Better Auth
 * when the account was made). Zeke stores no picture of its own: no
 * upload, no copy in a bucket. Slack fetches `icon_url` itself, from
 * anywhere, so the address it gets names no person and no workspace: a
 * random token per member of a workspace, which the server reads back
 * (`slack_icons` in `@zeke/db`) and answers with the member's picture,
 * fetched from Google's picture hosts alone.
 *
 * `GET /api/slack/icons/<token>`: the picture, or one same 404 for any
 * other token (unknown, retired, of a member without a picture or with
 * one Zeke will not serve), and for every token while `SLACK_BOT=off`.
 */

/** Where the icons are answered: the token follows. */
export const slackIconsPathPrefix = "/api/slack/icons/";

/** The path of the icon of `token`. */
export const slackIconPath = (token: string) => `${slackIconsPathPrefix}${token}`;

/**
 * A token's shape: 16 random bytes as base64url without padding, 22
 * characters. 128 bits: nobody finds one by trying.
 */
export const slackIconTokenShape = /^[A-Za-z0-9_-]{22}$/;

/** The token of an icon's path, or `undefined` for anything else (an extra segment, a bad shape). */
export const slackIconTokenOf = (pathname: string): string | undefined => {
  if (!pathname.startsWith(slackIconsPathPrefix)) {
    return undefined;
  }
  const token = pathname.slice(slackIconsPathPrefix.length);
  return slackIconTokenShape.test(token) ? token : undefined;
};

/**
 * The hosts a member's picture is served from, over `https`: Google's,
 * for the address its sign-in gives as the `picture` claim
 * (https://developers.google.com/identity/openid-connect/openid-connect#an-id-tokens-payload
 * defines the claim, not its hosts). Seen on `lh3.googleusercontent.com`;
 * `lh4` to `lh6` are kept for older accounts (untried).
 */
const memberPictureHosts: ReadonlySet<string> = new Set([
  "lh3.googleusercontent.com",
  "lh4.googleusercontent.com",
  "lh5.googleusercontent.com",
  "lh6.googleusercontent.com",
]);

/** The longest picture address served: anything longer is no picture. */
export const memberPictureAddressMaxLength = 2048;

/**
 * Whether `address` is a member's picture Zeke may serve: `https` on
 * one of Google's picture hosts, the default port, no user or
 * password, at most {@link memberPictureAddressMaxLength} characters.
 */
export const isMemberPictureAddress = (address: string) => {
  if (address.length > memberPictureAddressMaxLength) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    memberPictureHosts.has(url.hostname)
  );
};

/**
 * The most bytes of a member's picture the server reads and answers:
 * 256 KiB. Google's pictures are a few KiB; anything larger is refused,
 * never cut.
 */
export const slackIconMaxBytes = 256 * 1024;

/**
 * The kinds an icon may be, read from its bytes: PNG, JPEG and GIF. Not
 * WebP: Google is asked for the other three, and Zeke stores no picture
 * of its own that could be one.
 */
export const slackIconKinds = ["png", "jpeg", "gif"] as const;
