import { desktopLinkScheme, desktopSlackLink, slackOAuthCallbackPath } from "@zeke/shared";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { escapeHtml, pageDocument, pageFileResponse, pageLogo } from "../pages.ts";
import type { SlackCallbackOutcome } from "./slackTypes.ts";

/**
 * The page Slack sends the browser back to (the app's redirect URL), in
 * the style of the invite page: its stylesheet, theme script and security
 * headers are the ones the server's pages share (`pages.ts`), so no inline
 * script, no other site, no framing, no referrer and no cache. The
 * address carries Slack's code and state, which `no-referrer` keeps out of
 * other sites' logs.
 *
 * The page never finishes the connection: it shows the one-time finish
 * code, written into the page as escaped text, and its script opens the
 * app at `<scheme>://slack#code=<code>&attempt=<id>` (the attempt's build
 * chose the scheme, one of the two in `desktopLinkScheme`). The app
 * finishes with its own session; pasting the code in Settings › Slack is
 * the fallback. The code finishes only for the person who started, so a
 * page reached through someone else's link connects nothing of theirs;
 * the page also names the Zeke workspace the code connects (escaped), so
 * a person sent here by someone else can tell it is not theirs.
 */

/** The page's script: its own file, so the policy can forbid inline script. */
export const slackCallbackScriptPath = `${slackOAuthCallbackPath}/script.js`;

const title = "Connect Slack to Zeke";

/**
 * The browser half: opens the app with the link the page carries, and
 * offers the button again. Plain JavaScript in a string, with no imports,
 * like the invite page's script. It reads the link from the button, never
 * from the address.
 */
const callbackScript = `"use strict";
(() => {
  const open = document.getElementById("open-app");
  const code = document.getElementById("code");
  if (code !== null) {
    code.addEventListener("focus", () => code.select());
  }
  if (open === null) {
    return;
  }
  const link = open.getAttribute("data-link");
  if (link === null) {
    return;
  }
  open.addEventListener("click", () => window.location.assign(link));
  window.location.assign(link);
})();
`;

/** What the page says for an outcome that is not ready. */
const sentences: Record<Exclude<SlackCallbackOutcome["kind"], "ready">, string> = {
  expired: "This link has expired or was already used. Start connecting Slack again in Zeke.",
  refused: "Slack was not connected. Return to Zeke and try again.",
  unavailable: "Slack or Zeke could not be reached. Return to Zeke and try again in a moment.",
  "not-set-up": "Slack is not set up on this server.",
};

const statusOf = (kind: SlackCallbackOutcome["kind"]) => {
  switch (kind) {
    case "ready":
      return 200;
    case "unavailable":
      return 503;
    case "not-set-up":
      return 404;
    default:
      return 400;
  }
};

/** What a ready code connects, in words, with the workspace's name escaped. */
const connectsWhat = (outcome: Extract<SlackCallbackOutcome, { readonly kind: "ready" }>) => {
  const workspace = `<strong>${escapeHtml(outcome.workspaceName)}</strong>`;
  return outcome.purpose === "own"
    ? `<p>This connects your own Slack account to your Zeke account in the workspace ${workspace}. If you did not start this, close this page. Never share this code.</p>`
    : `<p>This connects the Zeke workspace ${workspace} to Slack. If that is not a workspace of yours, close this page.</p>`;
};

/** The page for an outcome of `Slack.completeCallback`. */
export const slackCallbackPage = (outcome: SlackCallbackOutcome) => {
  const body =
    outcome.kind === "ready"
      ? pageDocument({
          title,
          scriptPath: slackCallbackScriptPath,
          content: `${pageLogo("small")}
      <div class="intro">
        <h1>Connecting Slack</h1>
        <p role="status">Return to Zeke to finish connecting Slack.</p>
      </div>

      <section class="group">
        ${connectsWhat(outcome)}
        <button id="open-app" type="button" data-link="${escapeHtml(
          desktopSlackLink(
            desktopLinkScheme[outcome.desktopBuild],
            outcome.finishCode,
            outcome.attemptId,
          ),
        )}">Open Zeke</button>
        <div class="fallback">
          <h2>Zeke did not open?</h2>
          <p class="muted">Paste this code in Zeke, in Settings › Slack. It works once, for ten minutes. Never share this code.</p>
          <div class="field">
            <label for="code">Code</label>
            <input id="code" type="text" readonly spellcheck="false" autocomplete="off" value="${escapeHtml(outcome.finishCode)}" />
          </div>
        </div>
      </section>`,
        })
      : pageDocument({
          title,
          content: `${pageLogo("small")}
      <div class="intro">
        <h1>Connecting Slack</h1>
        <p role="status">${escapeHtml(sentences[outcome.kind])}</p>
      </div>`,
        });
  return HttpServerResponse.setStatus(
    pageFileResponse(body, "text/html; charset=utf-8"),
    statusOf(outcome.kind),
  );
};

/** The response for `GET` {@link slackCallbackScriptPath}. */
export const slackCallbackScriptResponse = () =>
  pageFileResponse(callbackScript, "text/javascript; charset=utf-8");
