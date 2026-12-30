import {
  downloadPagePath,
  type MacChip,
  macChips,
  macDownloadsPath,
  macReleaseFiles,
  type PublishedRelease,
} from "@zeke/shared/Server";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { escapeHtml, pageDocument, pageFileResponse, pageLogo } from "../pages.ts";
import { whatsNewBlock } from "./releaseNotesPage.ts";

/**
 * The page a person downloads the Mac app from, and its script. Its
 * stylesheet, theme script, surrounding markup and security headers are the
 * ones the server's pages share (`pages.ts`). The values in the HTML that
 * are not written here are the version, which `versionOfFeed` has already
 * held to a plain `X.Y.Z` release version, and that version's release
 * notes, which the Schema held to plain text (`releaseNotesPage.ts`); both
 * are escaped all the same.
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

const title = "Download Zeke for Mac";

const downloadLink = (version: string, chip: MacChip) => {
  const href = `${macDownloadsPath}/${macReleaseFiles.diskImage(version, chip)}`;
  const note = `<span id="${suggestedIdOf(chip)}" class="suggested-note" hidden>This Mac</span>`;
  return `<a class="download" id="${linkIdOf(chip)}" href="${escapeHtml(href)}"><span>${escapeHtml(chipNames[chip])}</span> ${note}</a>`;
};

/**
 * The page when the feed names a version: one disk image per chip, and
 * the version's headline when its notes are known.
 */
const availablePage = (version: string, release: PublishedRelease | undefined) =>
  pageDocument({
    title,
    scriptPath: downloadPageRoutes.script,
    column: "wide",
    content: `${pageLogo("large")}
      <div class="intro">
        <h1>Download Zeke for Mac</h1>
        <p class="version">Version ${escapeHtml(version)}</p>
      </div>
      <nav class="downloads" aria-label="Downloads">
        ${macChips.map((chip) => downloadLink(version, chip)).join("\n        ")}
      </nav>
      <p class="muted small">
        Not sure which Mac you have? Open the Apple menu, then About This Mac.
        "Chip: Apple M…" is Apple silicon; "Processor: Intel" is Intel.
      </p>${release === undefined ? "" : `\n      ${whatsNewBlock(release)}`}`,
  });

/** The page with one sentence and no script, for when there is nothing to offer. */
const notePage = (sentence: string) =>
  pageDocument({
    title,
    column: "wide",
    content: `${pageLogo("large")}
      <div class="intro">
        <h1>Download Zeke for Mac</h1>
        <p role="status">${escapeHtml(sentence)}</p>
      </div>`,
  });

const htmlType = "text/html; charset=utf-8";

/**
 * The page for `version`, with `release`, its notes, when they are known;
 * or the "nothing to download" page when there is none to offer: no feed,
 * a feed that names no version, or a version withdrawn.
 */
export const downloadPageResponse = (version: string | undefined, release?: PublishedRelease) =>
  pageFileResponse(
    version === undefined
      ? notePage("No download is available right now.")
      : availablePage(version, release),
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
 * browser names its architecture, it marks that chip's link as this Mac's
 * (filled, with "This Mac" beside its name); anywhere else both links stay
 * as they are.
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
