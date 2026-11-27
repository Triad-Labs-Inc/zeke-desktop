import { invitePagePath } from "@zeke/shared";
import { escapeHtml, pageFileResponse, pageStylePath } from "../pages.ts";
import { inviteScript } from "./inviteScript.ts";

/**
 * The page an invite link opens, and its script. Its stylesheet and
 * security headers are the ones both pages share (`pages.ts`). Nothing in
 * the HTML comes from the request: the code stays in the address's
 * fragment, and the script writes what the server says about it as text.
 */
const invitePageRoutes = {
  page: invitePagePath,
  script: `${invitePagePath}/script.js`,
} as const;

const pageHead = `<meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Join a workspace on Zeke</title>
    <link rel="stylesheet" href="${escapeHtml(pageStylePath)}" />`;

/** Every element starts hidden; the script in `inviteScript.ts` shows the ones that apply. */
const availablePage = `<!doctype html>
<html lang="en">
  <head>
    ${pageHead}
    <script type="module" src="${escapeHtml(invitePageRoutes.script)}"></script>
  </head>
  <body>
    <main>
      <h1>Join a workspace on Zeke</h1>
      <p id="status" role="status" aria-live="polite"></p>
      <noscript><p>This page needs JavaScript to read the invite.</p></noscript>

      <section id="invite" hidden>
        <p class="identity">
          You are invited to join <strong id="workspace-name"></strong> as
          <span id="role-phrase"></span>.
        </p>
        <button id="open-app" type="button">Open in the Zeke app</button>
        <h2>The app did not open?</h2>
        <p class="muted">Paste this code into "Join with a code" in the app.</p>
        <label for="code">Invite code</label>
        <input id="code" type="text" readonly spellcheck="false" autocomplete="off" />
      </section>
    </main>
  </body>
</html>
`;

/** The page on a server without a database: no script, and no invite. */
const unavailablePage = `<!doctype html>
<html lang="en">
  <head>
    ${pageHead}
  </head>
  <body>
    <main>
      <h1>Join a workspace on Zeke</h1>
      <p role="status">Invites are not available on this server.</p>
    </main>
  </body>
</html>
`;

/**
 * The response for `GET` on one of {@link invitePageRoutes}, or `undefined`
 * for any other path. `invitesAvailable` is whether this server has a
 * database.
 */
export const invitePageResponse = (pathname: string, invitesAvailable: boolean) => {
  switch (pathname) {
    case invitePageRoutes.page:
      return pageFileResponse(
        invitesAvailable ? availablePage : unavailablePage,
        "text/html; charset=utf-8",
      );
    case invitePageRoutes.script:
      return pageFileResponse(inviteScript, "text/javascript; charset=utf-8");
    default:
      return undefined;
  }
};
