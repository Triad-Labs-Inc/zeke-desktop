import { electronProxyClient } from "@better-auth/electron/proxy";
import {
  desktopBuildQueryParameter,
  desktopLinkScheme,
  parseDesktopBuild,
} from "@zeke/shared/desktopLinks";
import { createAuthClient } from "better-auth/client";

/**
 * THROWAWAY first-days check, not product code.
 *
 * The browser half of desktop sign-in. Vite bundles this file into
 * `out/sign-in-page/desktop-sign-in.js` (`pnpm --filter @zeke/server build`),
 * and the Worker serves it as a static asset next to the page in
 * `desktopSignInPage.ts`.
 *
 * The desktop app opens this page in the system browser with `client_id`,
 * `state` and `code_challenge` in the address. The page:
 *
 * 1. Starts Google sign-in and forwards those three values, so the server's
 *    `electron()` plugin remembers them in a signed cookie.
 * 2. After Google, Better Auth returns the browser to this same address with
 *    a short-lived, readable cookie that holds a one-time authorization code.
 * 3. `ensureElectronRedirect()` reads that cookie and sends the browser to
 *    `<scheme>://auth/callback#token=<code>`, which opens the desktop app.
 *    The app exchanges the code, with its PKCE verifier, for its own session.
 */

const query = new URLSearchParams(window.location.search);
const scheme = desktopLinkScheme[parseDesktopBuild(query.get(desktopBuildQueryParameter))];

const authClient = createAuthClient({
  baseURL: window.location.origin,
  plugins: [electronProxyClient({ protocol: { scheme } })],
});

const status = document.getElementById("status");
const manualCode = document.getElementById("manual-code");
const signInButton = document.getElementById("sign-in");

const show = (text: string) => {
  if (status !== null) status.textContent = text;
};

/** The three values the app put in the address; all are required. */
const readAppRequest = () => {
  const clientId = query.get("client_id");
  const state = query.get("state");
  const codeChallenge = query.get("code_challenge");
  if (clientId === null || state === null || codeChallenge === null) return undefined;
  return { client_id: clientId, state, code_challenge: codeChallenge };
};

async function signInWithGoogle() {
  const appRequest = readAppRequest();
  if (appRequest === undefined) {
    show("Open this page from the desktop app's Sign in button.");
    return;
  }
  show("Redirecting to Google...");
  const { error } = await authClient.signIn.social({
    provider: "google",
    // Come back to this exact address, so step 3 runs with the same query.
    callbackURL: window.location.pathname + window.location.search,
    // Forwarded so the `electron()` plugin can bind the code to the app's
    // PKCE challenge and state.
    fetchOptions: { query: appRequest },
  });
  if (error !== null) {
    show(`Could not start Google sign-in: ${error.message ?? error.statusText}`);
  }
}

const authorizationCode = authClient.electron.getAuthorizationCode();
if (authorizationCode !== null) {
  // Shown for the manual fallback in development: when the operating system
  // does not hand the link to the app, paste this code into the app. It is
  // useless without the PKCE verifier that only the app holds.
  if (manualCode !== null) manualCode.textContent = authorizationCode;
  show("Signed in. Opening Zeke...");
  authClient.ensureElectronRedirect();
} else {
  show(readAppRequest() === undefined ? "Open this page from the desktop app." : "");
}

signInButton?.addEventListener("click", () => {
  signInWithGoogle().catch((error: unknown) => show(String(error)));
});
