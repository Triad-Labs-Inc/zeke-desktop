import { signInPagePath } from "@zeke/shared/Server";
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

/** Google's "G" in its own four colours, beside "Continue with Google". */
const googleMark = `<svg viewBox="0 0 48 48" width="16" height="16" aria-hidden="true" focusable="false">
            <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
            <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
            <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
            <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
          </svg>`;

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
