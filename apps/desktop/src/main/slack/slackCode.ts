import {
  desktopLinkScheme,
  desktopSlackCodeParameter,
  desktopSlackLinkPath,
  maxPastedSlackCodeLength,
  slackFinishCodeMaxLength,
} from "@zeke/shared";

/**
 * A Slack finish code, from the two places it reaches the app:
 *
 * - the link the server's Slack page opens, `<scheme>://slack#code=<code>`,
 *   which the operating system hands over (`appLinks.ts`);
 * - text pasted in Settings › Slack: the bare code, or that link.
 *
 * Both are untrusted, and only the code is taken from them, never an
 * address: the app finishes with its own server. A code is the server's
 * shape only: base64url characters, at most `slackFinishCodeMaxLength`.
 * These functions never log what they read.
 */

/** Longer than any real app link; anything longer is not ours. */
const maxLinkLength = 1024;

const codePattern = new RegExp(`^[A-Za-z0-9_-]{16,${slackFinishCodeMaxLength}}$`);

const codeFrom = (text: string) => (codePattern.test(text) ? text : undefined);

/**
 * The code in a Slack link for `scheme`, or `undefined` when the link is
 * anything else: another scheme, another path, a query, a user or port, or
 * a fragment that is not exactly `#code=<code>`. `<scheme>://slack/#…` is
 * read too: some systems add a `/` after the host of a custom-scheme link.
 */
export const readSlackLink = (link: string, scheme: string): string | undefined => {
  if (link.length > maxLinkLength || !link.startsWith(`${scheme}://`)) {
    return undefined;
  }
  const url = URL.parse(link);
  if (url === null || url.protocol !== `${scheme}:`) {
    return undefined;
  }
  if (
    `/${url.hostname}` !== desktopSlackLinkPath ||
    (url.pathname !== "" && url.pathname !== "/")
  ) {
    return undefined;
  }
  if (url.search !== "" || url.username !== "" || url.password !== "" || url.port !== "") {
    return undefined;
  }
  const fragment = [...new URLSearchParams(url.hash.slice(1))];
  const [only] = fragment;
  if (fragment.length !== 1 || only === undefined || only[0] !== desktopSlackCodeParameter) {
    return undefined;
  }
  return codeFrom(only[1]);
};

/**
 * The code in text pasted in Settings › Slack, or `undefined` when it
 * holds none. Text longer than `maxPastedSlackCodeLength` is refused
 * before it is even trimmed.
 */
export const readPastedSlackCode = (text: string): string | undefined => {
  if (text.length > maxPastedSlackCodeLength) {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed.includes("://")) {
    return codeFrom(trimmed);
  }
  // Either app's link: a development run may be handed an installed one.
  for (const scheme of Object.values(desktopLinkScheme)) {
    if (trimmed.startsWith(`${scheme}://`)) {
      return readSlackLink(trimmed, scheme);
    }
  }
  return undefined;
};
