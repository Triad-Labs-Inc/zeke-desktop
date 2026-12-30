import {
  appBuildQueryParameter,
  appLinkScheme,
  currentUserPath,
  desktopBuildQueryParameter,
  desktopCallbackPath,
  desktopLinkScheme,
  signOutPath,
} from "@zeke/shared/Server";
import { authBasePath } from "../Auth.ts";

/**
 * The readable cookie in which Better Auth's Electron plugin leaves the
 * one-time code after Google sign-in: `<cookiePrefix>.<clientID>` with the
 * plugin's defaults. Its value is the whole code the desktop app expects:
 * base64url of `{ identifier, state }`, not the bare 32-character
 * identifier inside it.
 */
export const desktopCodeCookieName = "better-auth.electron";

/**
 * Everything the script needs from the server, written into it as one JSON
 * value. Only the schemes in `appSchemes` can ever be redirected to: the
 * script picks one by name and never takes a scheme from the address.
 */
const scriptConfig = {
  appSchemes: appLinkScheme,
  fallbackScheme: desktopLinkScheme.installed,
  appBuildQueryParameter,
  desktopBuildQueryParameter,
  desktopCodeCookieName,
  desktopCallbackPath,
  currentUserPath,
  socialSignInPath: `${authBasePath}/sign-in/social`,
  signOutPath,
};

/**
 * The browser half of the sign-in page in `signInPage.ts`, served as its own
 * file so the page's Content-Security-Policy can forbid inline script.
 *
 * It is plain JavaScript in a string, with no build step and no imports, so
 * `alchemy dev` serves it as written. It reimplements the few lines of
 * `@better-auth/electron/proxy` the page needs, in place of bundling Better
 * Auth's browser client; `test/signInScript.test.ts` runs it beside the
 * plugin's own client and checks they agree.
 *
 * Two flows share the page:
 *
 * - Browser: "Continue with Google", then the page shows who is signed in
 *   and offers to sign out.
 * - App: the desktop or mobile app opens the page with `client_id`, `state` and
 *   `code_challenge` in the address. The page forwards them when it starts
 *   Google sign-in, so the server's Electron plugin binds the one-time code
 *   to them. Google returns the browser to this same address, now with the
 *   code in a readable cookie, and the page hands the code to the app
 *   through `<scheme>://auth/callback#token=<code>`. The code is useless
 *   without the PKCE verifier only the app holds, so the page also shows it
 *   for pasting when the link does not open the app.
 *
 * The session cookie is HttpOnly: the script never sees a session token. It
 * writes text with `textContent` only.
 */
export const signInScript = `"use strict";
(() => {
  const config = ${JSON.stringify(scriptConfig)};

  const query = new URLSearchParams(window.location.search);
  const element = (id) => document.getElementById(id);

  const status = element("status");
  const signInSection = element("sign-in");
  const continueButton = element("continue");
  const desktopNote = element("desktop-note");
  const signedInSection = element("signed-in");
  const userName = element("user-name");
  const userEmail = element("user-email");
  const signOutButton = element("sign-out");
  const fallbackSection = element("fallback");
  const codeField = element("code");

  const show = (text) => {
    status.textContent = text;
  };

  // The three values the desktop app's Better Auth client adds to the
  // address. All are required for the desktop flow.
  const readDesktopRequest = () => {
    const clientId = query.get("client_id");
    const state = query.get("state");
    const codeChallenge = query.get("code_challenge");
    if (!clientId || !state || !codeChallenge) return null;
    return { client_id: clientId, state, code_challenge: codeChallenge };
  };

  // Only a known build's scheme, named by app_build, or else by the older
  // desktop_build. Anything else means the installed desktop app.
  const appScheme = () => {
    const build = query.has(config.appBuildQueryParameter)
      ? query.get(config.appBuildQueryParameter)
      : query.get(config.desktopBuildQueryParameter);
    return build !== null && Object.hasOwn(config.appSchemes, build)
      ? config.appSchemes[build]
      : config.fallbackScheme;
  };

  // Reads a cookie as Better Auth's own browser code does: split on ";",
  // trim, and URL-decode the value.
  const readCookie = (name) => {
    for (const chunk of document.cookie.split(";")) {
      const separator = chunk.indexOf("=");
      if (separator === -1) continue;
      if (chunk.slice(0, separator).trim() !== name) continue;
      const value = chunk.slice(separator + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
    return null;
  };

  // The address to come back to after Google: this page, with the same
  // query minus an error from an earlier attempt.
  const returnAddress = () => {
    const next = new URLSearchParams(query);
    next.delete("error");
    next.delete("error_description");
    const search = next.toString();
    return window.location.pathname + (search === "" ? "" : "?" + search);
  };

  const showSignedOut = () => {
    signedInSection.hidden = true;
    signInSection.hidden = false;
    continueButton.disabled = false;
  };

  // Fetch options for every call to the server. The page's Referrer-Policy
  // is no-referrer, under which a browser sends "Origin: null" with a POST;
  // Better Auth checks the Origin, so these calls use same-origin instead.
  const sameOrigin = { credentials: "same-origin", referrerPolicy: "same-origin" };

  const startGoogleSignIn = async () => {
    continueButton.disabled = true;
    show("Opening Google…");
    const url = new URL(config.socialSignInPath, window.location.origin);
    const desktopRequest = readDesktopRequest();
    if (desktopRequest !== null) {
      for (const [key, value] of Object.entries(desktopRequest)) {
        url.searchParams.set(key, value);
      }
    }
    const back = returnAddress();
    const response = await fetch(url, {
      ...sameOrigin,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "google", callbackURL: back, errorCallbackURL: back }),
    });
    const body = response.ok ? await response.json() : null;
    if (body === null || typeof body.url !== "string") {
      show("Google sign-in could not start. Try again.");
      continueButton.disabled = false;
      return;
    }
    window.location.assign(body.url);
  };

  const showCurrentUser = async () => {
    const response = await fetch(config.currentUserPath, {
      ...sameOrigin,
      headers: { accept: "application/json" },
    });
    if (response.status === 401) {
      showSignedOut();
      return;
    }
    if (!response.ok) {
      show("Sign-in is not available right now. Try again later.");
      return;
    }
    const user = await response.json();
    userName.textContent = user.name;
    userEmail.textContent = user.email;
    signInSection.hidden = true;
    signedInSection.hidden = false;
  };

  const signOut = async () => {
    signOutButton.disabled = true;
    await fetch(config.signOutPath, {
      ...sameOrigin,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    signOutButton.disabled = false;
    show("Signed out.");
    await showCurrentUser();
  };

  // Hands the one-time code to the app, as the plugin's proxy client does:
  // forget the cookie, then open the app's link. A code is base64url, which
  // encodeURIComponent leaves as it is; anything else cannot add to the
  // fragment.
  const handOffToApp = (code) => {
    document.cookie =
      config.desktopCodeCookieName + "=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/";
    codeField.value = code;
    fallbackSection.hidden = false;
    show("Signed in. Opening Zeke…");
    window.location.replace(
      appScheme() + ":/" + config.desktopCallbackPath + "#token=" + encodeURIComponent(code),
    );
  };

  const failed = () => {
    show("Something went wrong. Reload the page and try again.");
  };

  continueButton.addEventListener("click", () => {
    startGoogleSignIn().catch(failed);
  });
  signOutButton.addEventListener("click", () => {
    signOut().catch(failed);
  });
  codeField.addEventListener("focus", () => codeField.select());

  if (query.has("error")) {
    show("Sign-in did not finish. Try again.");
  }

  const desktopCode = readCookie(config.desktopCodeCookieName);
  if (desktopCode !== null && desktopCode !== "") {
    handOffToApp(desktopCode);
  } else if (readDesktopRequest() !== null) {
    desktopNote.hidden = false;
    showSignedOut();
  } else {
    showCurrentUser().catch(failed);
  }
})();
`;
