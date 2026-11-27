import { signInPagePath } from "@zeke/shared";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { signInScript } from "./signInScript.ts";
import { signInStyles } from "./signInStyles.ts";

/** The page, its script and its stylesheet, all served by the Worker. */
export const signInPageRoutes = {
  page: signInPagePath,
  script: `${signInPagePath}/script.js`,
  style: `${signInPagePath}/style.css`,
} as const;

/**
 * Sent with the page and its two files, and with the invite page's. The
 * policy allows only this origin's script, stylesheet and fetches: no inline
 * script or style, no images, no other site, no framing. `no-referrer` keeps
 * the address, which holds the desktop app's sign-in values, out of other
 * sites' logs.
 */
export const securityHeaders = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/** Escapes text for HTML element content and quoted attribute values. */
export const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const pageHead = `<meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Sign in to Zeke</title>
    <link rel="stylesheet" href="${escapeHtml(signInPageRoutes.style)}" />`;

/**
 * The page for both sign-in flows. Every element starts hidden; the script
 * in `signInScript.ts` shows the ones that apply. Nothing in it comes from
 * the request.
 */
const availablePage = `<!doctype html>
<html lang="en">
  <head>
    ${pageHead}
    <script type="module" src="${escapeHtml(signInPageRoutes.script)}"></script>
  </head>
  <body>
    <main>
      <h1>Sign in to Zeke</h1>
      <p id="status" role="status" aria-live="polite"></p>
      <noscript><p>This page needs JavaScript to sign in.</p></noscript>

      <section id="sign-in" hidden>
        <p id="desktop-note" class="muted" hidden>
          After you sign in, your browser opens the Zeke app.
        </p>
        <button id="continue" type="button">Continue with Google</button>
      </section>

      <section id="signed-in" hidden>
        <p class="identity">
          Signed in as <strong id="user-name"></strong> <span id="user-email" class="muted"></span>
        </p>
        <button id="sign-out" type="button" class="secondary">Sign out</button>
      </section>

      <section id="fallback" aria-labelledby="fallback-title" hidden>
        <h2 id="fallback-title">The app did not open?</h2>
        <p class="muted">Paste this code into the app. It works once, within five minutes.</p>
        <label for="code">Sign-in code</label>
        <input id="code" type="text" readonly spellcheck="false" autocomplete="off" />
      </section>
    </main>
  </body>
</html>
`;

/** The page on a server without sign-in: no button, and no script. */
const unavailablePage = `<!doctype html>
<html lang="en">
  <head>
    ${pageHead}
  </head>
  <body>
    <main>
      <h1>Sign in to Zeke</h1>
      <p role="status">Sign-in is not available on this server.</p>
    </main>
  </body>
</html>
`;

const respond = (body: string, contentType: string) =>
  HttpServerResponse.text(body, { contentType, headers: securityHeaders });

/**
 * The response for `GET` on one of {@link signInPageRoutes}, or `undefined`
 * for any other path.
 */
export const signInPageResponse = (pathname: string, signInAvailable: boolean) => {
  switch (pathname) {
    case signInPageRoutes.page:
      return respond(signInAvailable ? availablePage : unavailablePage, "text/html; charset=utf-8");
    case signInPageRoutes.script:
      return respond(signInScript, "text/javascript; charset=utf-8");
    case signInPageRoutes.style:
      return respond(signInStyles, "text/css; charset=utf-8");
    default:
      return undefined;
  }
};
