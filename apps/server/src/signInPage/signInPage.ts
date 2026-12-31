import { signInPagePath } from "@zeke/shared/Server";
import { googleMark } from "../googleMark.ts";
import { pageDocument, pageFileResponse, pageLogo } from "../pages.ts";
import { signInScript } from "./signInScript.ts";

/**
 * The page and its script, served by the Worker. Its stylesheet, theme
 * script and surrounding markup are the ones the server's pages share
 * (`pages.ts`).
 */
const signInPageRoutes = {
  page: signInPagePath,
  script: `${signInPagePath}/script.js`,
} as const;

const title = "Sign in to Zeke";

/**
 * The page for both sign-in flows. Every element starts hidden; the script
 * in `signInScript.ts` shows the ones that apply. Nothing in it comes from
 * the request.
 */
const availablePage = pageDocument({
  title,
  scriptPath: signInPageRoutes.script,
  content: `${pageLogo("small")}
      <div class="intro">
        <h1>Sign in to Zeke</h1>
        <p id="status" role="status" aria-live="polite"></p>
        <p id="desktop-note" class="muted" hidden>
          After you sign in, your browser opens the Zeke app.
        </p>
        <noscript><p>This page needs JavaScript to sign in.</p></noscript>
      </div>

      <section id="sign-in" class="group" hidden>
        <button id="continue" type="button">
          ${googleMark}
          Continue with Google
        </button>
      </section>

      <section id="signed-in" class="group" hidden>
        <p class="identity lede">
          Signed in as <strong id="user-name"></strong> <span id="user-email" class="muted"></span>
        </p>
        <button id="sign-out" type="button" class="secondary">Sign out</button>
      </section>

      <section id="fallback" class="fallback" aria-labelledby="fallback-title" hidden>
        <h2 id="fallback-title">The app did not open?</h2>
        <p class="muted">Paste this code into the app. It works once, within five minutes.</p>
        <div class="field">
          <label for="code">Sign-in code</label>
          <input id="code" type="text" readonly spellcheck="false" autocomplete="off" />
        </div>
      </section>`,
});

/** The page on a server without sign-in: no button, and no script. */
const unavailablePage = pageDocument({
  title,
  content: `${pageLogo("small")}
      <div class="intro">
        <h1>Sign in to Zeke</h1>
        <p role="status">Sign-in is not available on this server.</p>
      </div>`,
});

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
