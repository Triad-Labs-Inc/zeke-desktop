import { signInPagePath } from "@zeke/shared";
import { escapeHtml, pageFileResponse, pageStylePath } from "../pages.ts";
import { signInScript } from "./signInScript.ts";

/**
 * The page and its script, served by the Worker. Its stylesheet is the one
 * both pages share (`pages.ts`).
 */
const signInPageRoutes = {
  page: signInPagePath,
  script: `${signInPagePath}/script.js`,
} as const;

const pageHead = `<meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Sign in to Zeke</title>
    <link rel="stylesheet" href="${escapeHtml(pageStylePath)}" />`;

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

/**
 * The response for `GET` on one of {@link signInPageRoutes}, or `undefined`
 * for any other path.
 */
export const signInPageResponse = (pathname: string, signInAvailable: boolean) => {
  switch (pathname) {
    case signInPageRoutes.page:
      return pageFileResponse(
        signInAvailable ? availablePage : unavailablePage,
        "text/html; charset=utf-8",
      );
    case signInPageRoutes.script:
      return pageFileResponse(signInScript, "text/javascript; charset=utf-8");
    default:
      return undefined;
  }
};
