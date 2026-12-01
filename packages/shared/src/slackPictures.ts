/**
 * How the desktop window shows the Slack picture of someone only in Slack,
 * or of a Slack app, in a file that imports nothing, so the window builds
 * the address without bundling Effect and the main process reads it back
 * with the same rules.
 *
 * Nobody but the server ever holds a Slack picture's address: the server
 * fetches it from Slack's own picture hosts and answers it at
 * `GET /api/workspaces/<id>/slack/people/<personId>/picture`
 * ({@link workspaceSlackPersonPicturePath} in `Slack.ts`) to any active
 * member of the workspace. The window puts a `zeke-file:` address of ids
 * only in an `<img>`, which the main process answers (`fileProtocol.ts`
 * in the desktop app) with the account's token:
 *
 * `zeke-file://slack-picture/<accountId>/<workspaceId>/<slackPersonId>`
 */

/** The host of a Slack picture's address in the app's scheme (`messageFileScheme`). */
export const slackPictureHost = "slack-picture";

/**
 * The most bytes of a Slack picture the server reads from Slack and the
 * desktop app reads from the server: 256 KiB. Slack's 72-pixel pictures
 * are a few KiB; anything larger is refused, never cut.
 */
export const slackPictureMaxBytes = 256 * 1024;

/**
 * The widest and tallest Slack picture the desktop app hands the window,
 * by its own header (`imageSizeOf`): 512 pixels a side, 1 MB once decoded.
 */
export const slackPictureMaxSide = 512;

/** The ids that name one Slack person's picture, as the window has them. */
export interface SlackPicturePlace {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly slackPersonId: string;
}

/**
 * The Slack person's id of a thread's recent replier named
 * `slack:<slackPersonId>` (someone only in Slack, as reactions name them
 * too), or `null` for a member's user id.
 */
export const slackReplierPersonId = (userId: string): string | null =>
  userId.startsWith("slack:") ? userId.slice("slack:".length) : null;

/** The address of the Slack picture at `place`. */
export const slackPictureUrl = (place: SlackPicturePlace) =>
  `zeke-file://${slackPictureHost}/${[place.accountId, place.workspaceId, place.slackPersonId]
    .map(encodeURIComponent)
    .join("/")}`;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An account id as `AccountId` in `DesktopAccounts.ts` allows it. */
const accountIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * {@link slackPictureUrl}'s address read back, or `undefined` for anything
 * else: another scheme or host, a part missing or extra, an account id
 * that is not one, or another id that is not a UUID. Anything after the
 * path is ignored.
 */
export const readSlackPictureUrl = (address: string): SlackPicturePlace | undefined => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "zeke-file:" ||
    url.hostname !== slackPictureHost ||
    url.username !== "" ||
    url.port !== ""
  ) {
    return undefined;
  }
  const parts = url.pathname.split("/");
  if (parts.length !== 4 || parts[0] !== "") {
    return undefined;
  }
  const [, accountId = "", workspaceId = "", slackPersonId = ""] = parts;
  if (
    !accountIdPattern.test(accountId) ||
    !uuidPattern.test(workspaceId) ||
    !uuidPattern.test(slackPersonId)
  ) {
    return undefined;
  }
  return { accountId, workspaceId, slackPersonId };
};
