/**
 * THROWAWAY first-days check, not product code.
 *
 * `GET /check/desktop-sign-in`: the page the desktop app opens in the system
 * browser (`alchemy dev` only). The logic is in `desktopSignInScript.ts`,
 * which Vite bundles and the Worker serves as a static asset.
 */

/** Where the Worker's static assets serve the bundled script. */
export const desktopSignInScriptPath = "/desktop-sign-in.js";

export const desktopSignInPage = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sign in to Zeke</title>
    <style>
      body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; }
      button { font: inherit; padding: 0.5rem 1rem; }
      code { word-break: break-all; background: #f4f4f4; padding: 0.25rem; }
    </style>
  </head>
  <body>
    <h1>Sign in to Zeke</h1>
    <p>First-days check. Signs in with Google, then returns you to the desktop app.</p>
    <button id="sign-in" type="button">Continue with Google</button>
    <p id="status"></p>
    <details>
      <summary>The app did not open?</summary>
      <p>Paste this code into the app's "Paste code" box:</p>
      <p><code id="manual-code">(no code yet)</code></p>
    </details>
    <script type="module" src="${desktopSignInScriptPath}"></script>
  </body>
</html>
`;
