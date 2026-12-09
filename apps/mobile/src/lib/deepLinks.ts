import { desktopCallbackPath, mobileLinkScheme } from "@zeke/shared/desktopSignIn";
import {
  desktopInviteCodeParameter,
  desktopInviteLinkPath,
  inviteCodeMaxLength,
  invitePagePath,
} from "@zeke/shared/desktopInvites";
import {
  desktopSlackAttemptParameter,
  desktopSlackCodeParameter,
  desktopSlackLinkPath,
  slackFinishCodeMaxLength,
} from "@zeke/shared/desktopSlackLinks";
import { readSignInCode, type SignInCodeContents } from "./signInCode.ts";

/**
 * The links iOS hands the app, read as strictly as the desktop app reads
 * its own (`apps/desktop/src/main/readAppLink.ts`):
 *
 * - `<scheme>://auth/callback#token=<code>`, from the sign-in page;
 * - `<scheme>://invite#code=<code>`, from the invite page;
 * - `<scheme>://slack#code=<code>&attempt=<id>`, from the server's Slack
 *   page once Slack approved a connection (`desktopSlackLinks.ts`);
 * - the Universal Links people share, `<server>/invite#<code>` and
 *   `<server>/invite/<code>`, only on the server the app talks to.
 *
 * `<scheme>` is only ever one of the two in `mobileLinkScheme`. Only the code
 * is ever taken from a link, never an address: the app asks its own server
 * about it. Nothing here logs what it reads.
 */
export type AppLink =
  | { readonly kind: "sign-in"; readonly code: SignInCodeContents }
  | { readonly kind: "invite"; readonly code: string }
  | { readonly kind: "slack"; readonly code: SlackFinishCode };

/** A Slack finish code, and the attempt it belongs to when the link said. */
export interface SlackFinishCode {
  readonly code: string;
  /** `undefined` for a link from a server before the attempt's id was added. */
  readonly attemptId: string | undefined;
}

/** The schemes the mobile app may read links for. */
const mobileSchemes: ReadonlyArray<string> = Object.values(mobileLinkScheme);

/** Whether `scheme` is one of the mobile app's own. */
const isMobileScheme = (scheme: string) => mobileSchemes.includes(scheme);

/** Longer than any real link; anything longer is not ours. */
const maxLinkLength = 1024;

const tokenPrefix = "#token=";

/** An invite code as the server reads one: trimmed, 1 to `inviteCodeMaxLength` long. */
export const readInviteCode = (text: string): string | undefined => {
  const code = text.trim();
  return code.length === 0 || code.length > inviteCodeMaxLength ? undefined : code;
};

/**
 * A custom-scheme link for `scheme`, parsed, or `null` when it is not one.
 * Relies on Expo's winter runtime WHATWG `URL.parse` (RN's legacy URL lacks it).
 */
const parseSchemeLink = (link: string, scheme: string): URL | null => {
  if (!isMobileScheme(scheme) || link.length > maxLinkLength || !link.startsWith(`${scheme}://`)) {
    return null;
  }
  const url = URL.parse(link);
  if (url === null || url.protocol !== `${scheme}:`) {
    return null;
  }
  if (url.search !== "" || url.username !== "" || url.password !== "" || url.port !== "") {
    return null;
  }
  return url;
};

/** The code in `<scheme>://auth/callback#token=<code>`, or `undefined`. */
export const readSignInLink = (link: string, scheme: string): SignInCodeContents | undefined => {
  const url = parseSchemeLink(link, scheme);
  // `scheme://auth/callback` parses with host `auth` and path `/callback`.
  if (url === null || `/${url.hostname}${url.pathname}` !== desktopCallbackPath) {
    return undefined;
  }
  if (!url.hash.startsWith(tokenPrefix)) {
    return undefined;
  }
  return readSignInCode(url.hash.slice(tokenPrefix.length));
};

/**
 * The code in `<scheme>://invite#code=<code>`, or `undefined`. A `/` after
 * the host is read too: some systems add one to a custom-scheme link.
 */
export const readInviteSchemeLink = (link: string, scheme: string): string | undefined => {
  const url = parseSchemeLink(link, scheme);
  if (
    url === null ||
    `/${url.hostname}` !== desktopInviteLinkPath ||
    (url.pathname !== "" && url.pathname !== "/")
  ) {
    return undefined;
  }
  // The invite page percent-encodes the code; `URLSearchParams` decodes it.
  const fragment = [...new URLSearchParams(url.hash.slice(1))];
  const [only] = fragment;
  if (fragment.length !== 1 || only === undefined || only[0] !== desktopInviteCodeParameter) {
    return undefined;
  }
  return readInviteCode(only[1]);
};

/** A finish code as the server makes them: base64url, 16 to `slackFinishCodeMaxLength` long. */
const slackCodePattern = new RegExp(`^[A-Za-z0-9_-]{16,${String(slackFinishCodeMaxLength)}}$`);

/** An attempt's id: a UUID, as the server answers it. */
const slackAttemptPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The code (and attempt) in `<scheme>://slack#code=<code>&attempt=<id>`,
 * or `undefined` for anything else: another scheme or path, a query, a
 * user or port, or a fragment that is not exactly `code`, optionally
 * followed by `attempt` (`readSlackLink` in the desktop app's
 * `slackCode.ts`). A `/` after the host is read too.
 */
export const readSlackSchemeLink = (link: string, scheme: string): SlackFinishCode | undefined => {
  const url = parseSchemeLink(link, scheme);
  if (
    url === null ||
    `/${url.hostname}` !== desktopSlackLinkPath ||
    (url.pathname !== "" && url.pathname !== "/")
  ) {
    return undefined;
  }
  const fragment = [...new URLSearchParams(url.hash.slice(1))];
  const [first, second, ...rest] = fragment;
  if (first === undefined || first[0] !== desktopSlackCodeParameter || rest.length > 0) {
    return undefined;
  }
  if (!slackCodePattern.test(first[1])) {
    return undefined;
  }
  if (second === undefined) {
    return { code: first[1], attemptId: undefined };
  }
  return second[0] === desktopSlackAttemptParameter && slackAttemptPattern.test(second[1])
    ? { code: first[1], attemptId: second[1].toLowerCase() }
    : undefined;
};

/**
 * The code in a Universal Link on `serverOrigin`: `<origin>/invite#<code>`
 * or `<origin>/invite/<code>`, or `undefined`. A query is allowed and
 * ignored (a development link carries one); a user, password or other
 * origin is not.
 */
export const readInviteUniversalLink = (link: string, serverOrigin: string): string | undefined => {
  if (link.length > maxLinkLength) {
    return undefined;
  }
  const url = URL.parse(link);
  if (url === null || url.origin !== serverOrigin || url.username !== "" || url.password !== "") {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return undefined;
  }
  if (url.pathname === invitePagePath || url.pathname === `${invitePagePath}/`) {
    return readInviteCode(url.hash.slice(1));
  }
  const prefix = `${invitePagePath}/`;
  if (!url.pathname.startsWith(prefix) || url.hash !== "") {
    return undefined;
  }
  const segment = url.pathname.slice(prefix.length);
  if (segment.includes("/")) {
    return undefined;
  }
  try {
    return readInviteCode(decodeURIComponent(segment));
  } catch {
    return undefined;
  }
};

export interface AppLinkContext {
  /** The scheme this build claims: one of `mobileLinkScheme`. */
  readonly scheme: string;
  /** The origin of the server this app talks to. */
  readonly serverOrigin: string;
}

/** What a link carries, or `undefined` when it is not one of ours. */
export const readAppLink = (link: string, context: AppLinkContext): AppLink | undefined => {
  const signInCode = readSignInLink(link, context.scheme);
  if (signInCode !== undefined) {
    return { kind: "sign-in", code: signInCode };
  }
  const slackCode = readSlackSchemeLink(link, context.scheme);
  if (slackCode !== undefined) {
    return { kind: "slack", code: slackCode };
  }
  const inviteCode =
    readInviteSchemeLink(link, context.scheme) ??
    readInviteUniversalLink(link, context.serverOrigin);
  return inviteCode === undefined ? undefined : { kind: "invite", code: inviteCode };
};
