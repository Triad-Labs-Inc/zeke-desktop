import { downloadPagePath, type PublishedRelease } from "@zeke/shared/Server";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { escapeHtml, pageDocument, pageFileResponse, pageLogo } from "../pages.ts";

/**
 * The release notes on the server's pages: the "New in …" block of the
 * download page and the page of every release, `/download/release-notes`.
 * The notes come from `release-notes.json` in the releases bucket, which
 * is not trusted: the routes decode it with the shared strict Schema
 * (`PublishedReleaseNotes`), and every word of it is escaped here. The
 * page has no script, so it follows the system's appearance, and its
 * stylesheet, markup and security headers are the ones the server's pages
 * share (`pages.ts`).
 */

/** The page of every release. */
export const releaseNotesPagePath = `${downloadPagePath}/release-notes`;

let cachedDayFormat: Intl.DateTimeFormat | undefined;

const dayFormat = () => {
  cachedDayFormat ??= new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  return cachedDayFormat;
};

/** "29 Nov 2026", for a release's day, `YYYY-MM-DD`. */
const formatDay = (day: string) => dayFormat().format(new Date(`${day}T00:00:00Z`));

const listOf = (items: ReadonlyArray<string>) =>
  `<ul class="release-list">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;

/**
 * The download page's block about `release`, the version it offers: its
 * headline, and a link to every release's notes.
 */
export const whatsNewBlock = (
  release: PublishedRelease,
) => `<section class="whats-new" aria-labelledby="whats-new-title">
        <h2 id="whats-new-title">New in ${escapeHtml(release.version)}</h2>
        <p class="muted">${escapeHtml(release.headline)}</p>
        <a class="text-link" href="${escapeHtml(releaseNotesPagePath)}">All release notes</a>
      </section>`;

/** One release on the page: its version and day, its headline, its changes and its fixes. */
const releaseEntry = (release: PublishedRelease) => {
  const day =
    release.date === null
      ? ""
      : ` <time class="muted small" datetime="${escapeHtml(release.date)}">${escapeHtml(formatDay(release.date))}</time>`;
  const fixed =
    release.fixed.length === 0
      ? ""
      : `
          <h3 class="release-fixed">Fixed</h3>
          ${listOf(release.fixed)}`;
  return `<li>
        <article class="release">
          <div class="release-header"><h2>Zeke ${escapeHtml(release.version)}</h2>${day}</div>
          <p class="release-headline">${escapeHtml(release.headline)}</p>
          ${listOf(release.changes)}${fixed}
        </article>
      </li>`;
};

const title = "Zeke release notes";

const header = `${pageLogo("small")}
      <div class="intro">
        <h1>Release notes</h1>
        <p><a class="text-link" href="${escapeHtml(downloadPagePath)}">Download Zeke for Mac</a></p>
      </div>`;

const htmlType = "text/html; charset=utf-8";

/**
 * The page of `releases`, newest first, or a sentence when there are
 * none to show (no notes, or no version offered).
 */
export const releaseNotesPageResponse = (releases: ReadonlyArray<PublishedRelease>) =>
  pageFileResponse(
    pageDocument({
      title,
      column: "wide",
      content:
        releases.length === 0
          ? `${header}
      <p role="status">No release notes are available right now.</p>`
          : `${header}
      <ol class="releases" aria-label="Releases">
      ${releases.map(releaseEntry).join("\n      ")}
      </ol>`,
    }),
    htmlType,
  );

/** The page when the feed could not be read: 503, so nothing takes it for the real page. */
export const releaseNotesDownPageResponse = () =>
  HttpServerResponse.setStatus(
    pageFileResponse(
      pageDocument({
        title,
        column: "wide",
        content: `${header}
      <p role="status">Release notes are not available right now. Try again later.</p>`,
      }),
      htmlType,
    ),
    503,
  );
