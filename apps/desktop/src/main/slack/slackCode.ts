import {
  desktopLinkScheme,
  desktopSlackAttemptParameter,
  desktopSlackCodeParameter,
  desktopSlackLinkPath,
  maxPastedSlackCodeLength,
  slackFinishCodeMaxLength,
} from "@zeke/shared";

/**
 * A Slack finish code, from the two places it reaches the app:
 *
 * - the link the server's Slack page opens,
 *   `<scheme>://slack#code=<code>&attempt=<id>`, which the operating system
 *   hands over (`appLinks.ts`): the attempt's id says which of the
 *   connections started here the code belongs to;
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

/** An attempt's id: a UUID, as the server answers it. */
const attemptPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A finish code, and the attempt it belongs to when the link said. */
export interface SlackFinishCode {
  readonly code: string;
  /** `undefined` for a bare pasted code, or a link from before the id was added. */
  readonly attemptId: string | undefined;
}

/**
 * The code (and attempt) in a Slack link for `scheme`, or `undefined` when
 * the link is anything else: another scheme, another path, a query, a user
 * or port, or a fragment that is not exactly `#code=<code>`, optionally
 * followed by `&attempt=<id>`. `<scheme>://slack/#…` is read too: some
 * systems add a `/` after the host of a custom-scheme link.
 */
export const readSlackLink = (link: string, scheme: string): SlackFinishCode | undefined => {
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
  const [first, second, ...rest] = fragment;
  if (first === undefined || first[0] !== desktopSlackCodeParameter || rest.length > 0) {
    return undefined;
  }
  const code = codeFrom(first[1]);
  if (code === undefined) {
    return undefined;
  }
  if (second === undefined) {
    return { code, attemptId: undefined };
  }
  return second[0] === desktopSlackAttemptParameter && attemptPattern.test(second[1])
    ? { code, attemptId: second[1].toLowerCase() }
    : undefined;
};

/**
 * The code in text pasted in Settings › Slack (with its attempt, for a
 * pasted link), or `undefined` when it holds none. Text longer than `maxPastedSlackCodeLength` is refused
 * before it is even trimmed.
 */
export const readPastedSlackCode = (text: string): SlackFinishCode | undefined => {
  if (text.length > maxPastedSlackCodeLength) {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed.includes("://")) {
    const code = codeFrom(trimmed);
    return code === undefined ? undefined : { code, attemptId: undefined };
  }
  // Either app's link: a development run may be handed an installed one.
  for (const scheme of Object.values(desktopLinkScheme)) {
    if (trimmed.startsWith(`${scheme}://`)) {
      return readSlackLink(trimmed, scheme);
    }
  }
  return undefined;
};
