import {
  downloadPagePath,
  type MacChip,
  macChips,
  macDownloadsPath,
  macReleaseFiles,
} from "@zeke/shared";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { escapeHtml, pageFileResponse, pageStylePath } from "../pages.ts";

/**
 * The page a person downloads the Mac app from, and its script. Its
 * stylesheet and security headers are the ones the server's pages share
 * (`pages.ts`). The only value in the HTML that is not written here is the
 * version, which `versionOfFeed` has already held to a plain `X.Y.Z`
 * release version, and which is escaped all the same.
 */
export const downloadPageRoutes = {
  page: downloadPagePath,
  script: `${downloadPagePath}/script.js`,
} as const;

/** How each chip is named on the page. */
const chipNames: Record<MacChip, string> = {
  arm64: "Mac with Apple silicon",
  x64: "Mac with an Intel processor",
};

/**
 * The chip a browser's `architecture` client hint names. Only Chromium
 * browsers give the hint; the user agent string cannot tell, since every
 * Mac browser says "Intel" in it.
 */
const chipOfArchitecture: Record<string, MacChip> = { arm: "arm64", x86: "x64" };

const linkIdOf = (chip: MacChip) => `download-${chip}`;
const suggestedIdOf = (chip: MacChip) => `suggested-${chip}`;

const pageHead = `<meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Download Zeke for Mac</title>
    <link rel="stylesheet" href="${escapeHtml(pageStylePath)}" />`;

const downloadLink = (version: string, chip: MacChip) => {
  const href = `${macDownloadsPath}/${macReleaseFiles.diskImage(version, chip)}`;
  const note = `<span id="${suggestedIdOf(chip)}" class="suggested-note" hidden>(this Mac)</span>`;
  return `<a class="download" id="${linkIdOf(chip)}" href="${escapeHtml(href)}">${escapeHtml(chipNames[chip])} ${note}</a>`;
};

/** The page when the feed names a version: one disk image per chip. */
const availablePage = (version: string) => `<!doctype html>
<html lang="en">
  <head>
    ${pageHead}
    <script type="module" src="${escapeHtml(downloadPageRoutes.script)}"></script>
  </head>
  <body>
    <main>
      <h1>Download Zeke for Mac</h1>
      <p class="muted">Version ${escapeHtml(version)}</p>
      <nav aria-label="Downloads">
        ${macChips.map((chip) => downloadLink(version, chip)).join("\n        ")}
      </nav>
      <p class="muted">
        Not sure which Mac you have? Open the Apple menu, then About This Mac.
        "Chip: Apple M…" is Apple silicon; "Processor: Intel" is Intel.
      </p>
    </main>
  </body>
</html>
`;

/** The page with one sentence and no script, for when there is nothing to offer. */
const notePage = (sentence: string) => `<!doctype html>
<html lang="en">
  <head>
    ${pageHead}
  </head>
  <body>
    <main>
      <h1>Download Zeke for Mac</h1>
      <p role="status">${escapeHtml(sentence)}</p>
    </main>
  </body>
</html>
`;

const htmlType = "text/html; charset=utf-8";

/**
 * The page for `version`, or the "nothing to download" page when there is
 * none to offer: no feed, a feed that names no version, or a version
 * withdrawn.
 */
export const downloadPageResponse = (version: string | undefined) =>
  pageFileResponse(
    version === undefined
      ? notePage("No download is available right now.")
      : availablePage(version),
    htmlType,
  );

/** The page when the feed could not be read: 503, so nothing takes it for the real page. */
export const downloadsDownPageResponse = () =>
  HttpServerResponse.setStatus(
    pageFileResponse(notePage("Downloads are not available right now. Try again later."), htmlType),
    503,
  );

/**
 * The browser half of the page, served as its own file so the page's
 * Content-Security-Policy can forbid inline script. Plain JavaScript in a
 * string, with no build step, like the other pages' scripts. Where the
 * browser names its architecture, it marks that chip's link as this Mac's;
 * anywhere else both links stay as they are.
 */
const downloadScript = `"use strict";
(() => {
  const config = ${JSON.stringify({
    chipOfArchitecture,
    linkIds: Object.fromEntries(macChips.map((chip) => [chip, linkIdOf(chip)])),
    suggestedIds: Object.fromEntries(macChips.map((chip) => [chip, suggestedIdOf(chip)])),
  })};

  const hints = navigator.userAgentData;
  if (!hints || typeof hints.getHighEntropyValues !== "function") {
    return;
  }
  hints
    .getHighEntropyValues(["architecture"])
    .then(({ architecture }) => {
      if (!Object.hasOwn(config.chipOfArchitecture, architecture)) {
        return;
      }
      const chip = config.chipOfArchitecture[architecture];
      document.getElementById(config.linkIds[chip]).classList.add("suggested");
      document.getElementById(config.suggestedIds[chip]).hidden = false;
    })
    .catch(() => {});
})();
`;

/** The response for `GET` {@link downloadPageRoutes}.script. */
export const downloadScriptResponse = () =>
  pageFileResponse(downloadScript, "text/javascript; charset=utf-8");
