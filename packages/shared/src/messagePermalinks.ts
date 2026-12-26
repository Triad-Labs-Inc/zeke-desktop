import { uuidPattern } from "./uuids.ts";

/**
 * The link to one message, which "Copy link" puts on the clipboard:
 * `<server origin>/workspaces/<workspaceId>/channels/<channelId>/messages/<messageId>`,
 * on the origin of the server the app talks to (`serverOrigins.ts`).
 *
 * An https link on the server's own origin, not a `<scheme>://` one: it
 * is linked in message text by the same strict rule as any web address
 * (`safeLinkUrl` in `messageLinks.ts`, which stays as it is), and the
 * desktop app recognises it when one is clicked inside a message, so it
 * opens the message in the app instead of the browser. Only a link on the
 * app's own server origin is taken; the same path on any other origin is
 * an ordinary web address.
 *
 * The ids are only a place to look: the app opens the message only in a
 * workspace of the signed-in account, through its usual channel list and
 * the server's own checks, so a link names nothing anyone may not see.
 *
 * This file imports nothing but `uuids.ts`, so the desktop main process
 * and the window can use it without pulling in Effect.
 */

/** Where a message link points. */
export interface MessageLinkTarget {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
}

/** The path of the link to message `target`, ids lowercased as Postgres writes them. */
export const messageLinkPath = (target: MessageLinkTarget) =>
  `/workspaces/${target.workspaceId.toLowerCase()}/channels/${target.channelId.toLowerCase()}/messages/${target.messageId.toLowerCase()}`;

/**
 * The link to message `target` on the server at `origin` (an origin as
 * `serverOriginProblem` accepts it, with no trailing slash), or
 * `undefined` when an id is not a uuid.
 */
export const messageLinkOf = (origin: string, target: MessageLinkTarget): string | undefined =>
  [target.workspaceId, target.channelId, target.messageId].every((id) => uuidPattern.test(id))
    ? `${origin}${messageLinkPath(target)}`
    : undefined;

/** The longest link read; a real one is well under it. */
const linkMaxLength = 512;

/**
 * The path of `link` when it is a plain address on the server at `origin`,
 * exactly: that origin, no user name or password, no query or fragment.
 * As written: `URL` would resolve `..` and percent-escapes away.
 */
export const plainPathOn = (link: string, origin: string): string | undefined => {
  if (link.length > linkMaxLength || !URL.canParse(link) || !URL.canParse(origin)) {
    return undefined;
  }
  const url = new URL(link);
  // `URL` drops an empty `?` or `#`; the text itself must have neither.
  const isPlain =
    url.origin === new URL(origin).origin &&
    url.username === "" &&
    url.password === "" &&
    !link.includes("?") &&
    !link.includes("#");
  return isPlain ? link.slice(url.origin.length) : undefined;
};

/** `uuidPattern` without its anchors, to place inside {@link pathPattern}. */
const uuid = uuidPattern.source.slice(1, -1);

const pathPattern = new RegExp(
  `^/workspaces/(${uuid})/channels/(${uuid})/messages/(${uuid})$`,
  "i",
);

/**
 * Where `link` points when it is a message link on the server at
 * `origin`, exactly: that origin, no user name or password, no query or
 * fragment, the path above with three uuids and nothing after them.
 * Anything else, another origin included, is `undefined`. The ids come
 * back lowercased.
 */
export const readMessageLink = (link: string, origin: string): MessageLinkTarget | undefined => {
  const written = plainPathOn(link, origin);
  if (written === undefined) {
    return undefined;
  }
  const match = pathPattern.exec(written);
  if (match === null) {
    return undefined;
  }
  const [, workspaceId, channelId, messageId] = match;
  if (workspaceId === undefined || channelId === undefined || messageId === undefined) {
    return undefined;
  }
  return {
    workspaceId: workspaceId.toLowerCase(),
    channelId: channelId.toLowerCase(),
    messageId: messageId.toLowerCase(),
  };
};
