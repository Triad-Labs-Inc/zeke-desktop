import {
  appBuildQueryParameter,
  desktopCallbackPath,
  desktopClientId,
  mobileLinkScheme,
  type MobileBuild,
  signInPagePath,
} from "@zeke/shared/desktopSignIn";
import { readSignInLink } from "./deepLinks.ts";
import { makeSignInSecrets, type CryptoProvider, type SignInSecrets } from "./pkce.ts";
import { readSignInCode, type SignInCodeContents } from "./signInCode.ts";

/**
 * Google sign-in through the system browser, the way the desktop app does
 * it: the app opens the server's sign-in page with a PKCE challenge, the
 * page sends the browser back to `<scheme>://auth/callback#token=<code>`,
 * and the app exchanges the code and its verifier for a session of its own
 * (`apiClient.exchangeSignInCode`).
 */

/**
 * This build's name in `appLinkScheme`: the `app_build` value the sign-in
 * page reads, and the `desktopBuild` a Slack connection names, so each
 * server page opens this build and never another copy.
 */
export const appBuildOf = (build: MobileBuild): "mobile" | "mobile-development" =>
  build === "development" ? "mobile-development" : "mobile";

/** The address the sign-in page sends the browser back to, for `build`. */
export const signInRedirectUrl = (build: MobileBuild) =>
  `${mobileLinkScheme[build]}:/${desktopCallbackPath}`;

/** The sign-in page's address for one attempt. */
export const signInPageUrl = (
  serverOrigin: string,
  build: MobileBuild,
  secrets: Pick<SignInSecrets, "state" | "codeChallenge">,
) => {
  const url = new URL(signInPagePath, serverOrigin);
  url.searchParams.set("client_id", desktopClientId);
  url.searchParams.set("state", secrets.state);
  url.searchParams.set("code_challenge", secrets.codeChallenge);
  url.searchParams.set(appBuildQueryParameter, appBuildOf(build));
  return url.toString();
};

/**
 * How long a started sign-in waits for its code. Better Auth's one-time
 * code lives for minutes, not hours; a code that comes back later than this
 * belongs to an attempt the person gave up on.
 */
export const pendingSignInLifetimeMs = 10 * 60 * 1000;

/** One sign-in that has started and waits for its code. Held in memory only. */
export interface PendingSignIn {
  readonly secrets: SignInSecrets;
  readonly startedAt: number;
}

export const startPendingSignIn = async (
  crypto: CryptoProvider,
  now: number,
): Promise<PendingSignIn> => ({ secrets: await makeSignInSecrets(crypto), startedAt: now });

export type CodeCheck =
  | { readonly ok: true; readonly code: SignInCodeContents; readonly codeVerifier: string }
  | { readonly ok: false; readonly reason: "malformed" | "no-pending" | "expired" | "mismatch" };

/**
 * Whether `code` finishes `pending`: it must belong to a sign-in that is
 * still waiting, and carry the state that sign-in put in the page's address.
 */
export const checkSignInCode = (
  pending: PendingSignIn | undefined,
  code: SignInCodeContents | undefined,
  now: number,
): CodeCheck => {
  if (code === undefined) {
    return { ok: false, reason: "malformed" };
  }
  if (pending === undefined) {
    return { ok: false, reason: "no-pending" };
  }
  if (now - pending.startedAt > pendingSignInLifetimeMs || now < pending.startedAt) {
    return { ok: false, reason: "expired" };
  }
  if (code.state !== pending.secrets.state) {
    return { ok: false, reason: "mismatch" };
  }
  return { ok: true, code, codeVerifier: pending.secrets.codeVerifier };
};

/** {@link checkSignInCode} for text pasted into "Paste sign-in code". */
export const checkPastedSignInCode = (
  pending: PendingSignIn | undefined,
  text: string,
  now: number,
) => checkSignInCode(pending, readSignInCode(text), now);

/** {@link checkSignInCode} for the link the browser came back with. */
export const checkReturnedLink = (
  pending: PendingSignIn | undefined,
  link: string,
  build: MobileBuild,
  now: number,
) => checkSignInCode(pending, readSignInLink(link, mobileLinkScheme[build]), now);

/**
 * How the browser session ended, as `expo-web-browser`'s
 * `openAuthSessionAsync` says it (`platform/browserAuth.ts`): with the link
 * the page sent the browser to, or closed without one.
 */
export type BrowserResult =
  { readonly type: "returned"; readonly url: string } | { readonly type: "closed" };

export type OpenAuthSession = (url: string, redirectUrl: string) => Promise<BrowserResult>;
