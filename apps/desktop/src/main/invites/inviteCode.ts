import {
  desktopInviteCodeParameter,
  desktopInviteLinkPath,
  desktopLinkScheme,
  InviteCode,
  invitePagePath,
  maxPastedInviteCodeLength,
} from "@zeke/shared";
import { Option, Schema } from "effect";

/**
 * An invite code, from the two places it reaches the app:
 *
 * - the link the invite page opens, `<scheme>://invite#code=<code>`, which
 *   the operating system hands over (`appLinks.ts`);
 * - text pasted into "Join with a code": the bare code, the link people
 *   share (`https://<server>/invite#<code>`), or the app link above.
 *
 * Both are untrusted. Only the code is ever taken from them, never an
 * address: the app asks its own server about the code (`serverAddress.ts`),
 * whatever server a pasted link names. A code is only checked for its
 * length here (`InviteCode`): a code the server does not know gets the same
 * answer whatever it looks like. These functions never log what they read.
 */

/** Longer than any real app link; anything longer is not ours. */
const maxLinkLength = 1024;

const decodeCode = Schema.decodeUnknownOption(InviteCode);

const codeFrom = (text: string) => Option.getOrUndefined(decodeCode(text));

/**
 * The code in an invite link for `scheme`, or `undefined` when the link is
 * anything else: another scheme, another path, a query, a user or port, or
 * a fragment that is not exactly `#code=<code>`. `<scheme>://invite/#…` is
 * read too: some systems add a `/` after the host of a custom-scheme link.
 */
export const readInviteLink = (link: string, scheme: string): string | undefined => {
  if (link.length > maxLinkLength || !link.startsWith(`${scheme}://`)) {
    return undefined;
  }
  const url = URL.parse(link);
  if (url === null || url.protocol !== `${scheme}:`) {
    return undefined;
  }
  // `scheme://invite` parses with host `invite` and an empty path, and
  // `scheme://invite/` with the path `/`.
  if (
    `/${url.hostname}` !== desktopInviteLinkPath ||
    (url.pathname !== "" && url.pathname !== "/")
  ) {
    return undefined;
  }
  if (url.search !== "" || url.username !== "" || url.password !== "" || url.port !== "") {
    return undefined;
  }
  // The invite page percent-encodes the code, so it is read back with
  // `URLSearchParams`, which decodes it.
  const fragment = [...new URLSearchParams(url.hash.slice(1))];
  const [only] = fragment;
  if (fragment.length !== 1 || only === undefined || only[0] !== desktopInviteCodeParameter) {
    return undefined;
  }
  return codeFrom(only[1]);
};

/**
 * The code in text pasted into "Join with a code", or `undefined` when the
 * text holds none. Text longer than `maxPastedInviteCodeLength` is refused
 * before it is even trimmed.
 */
export const readPastedInviteCode = (text: string): string | undefined => {
  if (text.length > maxPastedInviteCodeLength) {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed.includes("://")) {
    return codeFrom(trimmed);
  }
  // Either app's link: a development run may be handed an installed one.
  for (const scheme of Object.values(desktopLinkScheme)) {
    if (trimmed.startsWith(`${scheme}://`)) {
      return readInviteLink(trimmed, scheme);
    }
  }
  // The link people share: `<origin>/invite#<code>`, with any query (a
  // development link carries one). Only the fragment is kept.
  const url = URL.parse(trimmed);
  if (
    url === null ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.pathname !== invitePagePath
  ) {
    return undefined;
  }
  return codeFrom(url.hash.slice(1));
};
