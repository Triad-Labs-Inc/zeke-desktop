import {
  docFormatVersion,
  renderPublicDocHtmlFromBlocks,
  renderPublicDocHtmlFromUpdate,
} from "@zeke/doc-format";
import { isValidDocPublicLinkToken, publicDocStylePath } from "@zeke/shared/docRules";
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { DocRooms } from "./DocRooms.ts";
import { Docs } from "./Docs.ts";
import { escapeHtml } from "./pages.ts";
import { publicDocStyles } from "./publicDocStyles.ts";

/**
 * A doc's public page: `GET /p/<token>` shows the doc's latest text, read
 * only, to anyone with the address, signed in or not, and `GET
 * /p/style.css` is its stylesheet. Matched before anything asks `Auth`: it
 * never reads a cookie or a session.
 *
 * The token is the only capability (`docPublicLinks.ts` in `@zeke/db`).
 * The page shows the doc's title, its text without comments
 * (`renderPublicDocHtml` in `@zeke/doc-format`) and when it was last
 * updated; never its owner, its workspace, who has it, its comments, or
 * any id. A token of no link (never one, turned off, the doc deleted or
 * made Private) answers the same plain 404, so nobody learns which.
 *
 * The text is the doc room's editing copy, read without changing it, so
 * the page is always the latest. Only a doc whose room confirms it holds no
 * copy yet shows its readable copy from Postgres instead: that copy lags
 * and can keep text the owner deleted, so a room that cannot be reached, or
 * a copy that cannot be read, answers 503 rather than falling back to it.
 */

/** Where the public page's paths start. */
const publicPrefix = "/p/";

/**
 * Whether `pathname` is under `/p/`. Every such path is answered here: the
 * stylesheet, a doc's page, or (for any other path, deeper ones included,
 * which are never a valid token) the one 404.
 */
export const isPublicDocPath = (pathname: string) => pathname.startsWith(publicPrefix);

const robotsHeaders = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
};

/**
 * Sent with the page and its stylesheet. The policy allows this origin's
 * stylesheet and fonts only: no script at all, no image, no other site,
 * no framing.
 */
const securityHeaders = {
  ...robotsHeaders,
  "content-security-policy":
    "default-src 'none'; style-src 'self'; font-src 'self'; base-uri 'none'; " +
    "form-action 'none'; frame-ancestors 'none'",
};

/** The one answer for every address that shows no doc. */
const notFound = () =>
  HttpServerResponse.text("Not found", { status: 404, headers: robotsHeaders });

const unavailable = () =>
  HttpServerResponse.text("This page is unavailable right now. Try again in a moment.", {
    status: 503,
    headers: robotsHeaders,
  });

/** The only address a reader may write to about the page. */
const reportHref = "mailto:founders@triadlabs.ai?subject=Report%20public%20page";

const newerFormatMessage = "This document uses a newer format and cannot be shown here.";

/** A 15px eye, drawn with attributes only (the policy forbids inline styles). */
const eyeIcon = `<svg class="strip-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M2.5 12c2.2-4.3 5.5-6.5 9.5-6.5s7.3 2.2 9.5 6.5c-2.2 4.3-5.5 6.5-9.5 6.5S4.7 16.3 2.5 12Z" /><circle cx="12" cy="12" r="3" /></svg>`;

const dayFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

/** When the doc was last updated, as the strip says it: relative within a day, else its date. */
const updatedLabel = (updatedAt: Date, now: Date): string => {
  const seconds = Math.max(0, Math.floor((now.getTime() - updatedAt.getTime()) / 1000));
  if (seconds < 60) {
    return "just now";
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)} min ago`;
  }
  if (seconds < 86_400) {
    const hours = Math.floor(seconds / 3600);
    return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  }
  return dayFormat.format(updatedAt);
};

/** The whole page around `bodyHtml`, which is safe HTML already. */
const publicDocDocument = (input: {
  readonly title: string;
  readonly updated: string;
  readonly bodyHtml: string;
}) => {
  const title = escapeHtml(input.title === "" ? "Untitled" : input.title);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <meta name="robots" content="noindex, nofollow" />
    <meta name="referrer" content="no-referrer" />
    <title>${title}</title>
    <link rel="stylesheet" href="${escapeHtml(publicDocStylePath)}" />
  </head>
  <body>
    <header class="strip">
      <p class="strip-status">${eyeIcon}<span>Read only · Updated ${escapeHtml(input.updated)}</span></p>
      <a class="strip-report" href="${escapeHtml(reportHref)}">Report this page</a>
    </header>
    <main class="doc">
      <h1 class="doc-title">${title}</h1>
      <article class="doc-body">${input.bodyHtml}</article>
    </main>
  </body>
</html>
`;
};

/** The calm body of a doc in a format newer than this server reads. */
const newerFormat = `<p class="doc-notice">${escapeHtml(newerFormatMessage)}</p>`;

/** The page of a doc, with the {@link securityHeaders}. */
const page = (title: string, updated: string, bodyHtml: string) =>
  HttpServerResponse.text(publicDocDocument({ title, updated, bodyHtml }), {
    contentType: "text/html; charset=utf-8",
    headers: securityHeaders,
  });

/** The body from the doc room's copy, or `undefined` when it cannot be read here. */
const renderFromUpdate = (update: Uint8Array) =>
  Effect.try({
    try: () => renderPublicDocHtmlFromUpdate(update),
    catch: (cause) => ({ unreadable: String(cause) }),
  }).pipe(
    Effect.catch(({ unreadable }) =>
      Effect.logWarning("A public doc page could not read its room's copy.", unreadable).pipe(
        Effect.as(undefined),
      ),
    ),
  );

/** `GET /p/<token>`. */
const publicDocPage = (token: string) =>
  Effect.gen(function* () {
    if (!isValidDocPublicLinkToken(token)) {
      return notFound();
    }
    const docs = yield* Docs;
    const publicDoc = yield* docs.readPublic(token);
    if (publicDoc === null) {
      return notFound();
    }
    const now = new Date();
    if (publicDoc.formatVersion > docFormatVersion) {
      return page(publicDoc.title, updatedLabel(publicDoc.editedAt, now), newerFormat);
    }
    const snapshot = yield* (yield* DocRooms).readSnapshot(publicDoc.docId).pipe(
      Effect.map((value) => ({ reached: true as const, value })),
      Effect.catch((cause) =>
        Effect.logWarning("A public doc page could not reach its room.", cause).pipe(
          Effect.as({ reached: false as const }),
        ),
      ),
    );
    if (!snapshot.reached) {
      return unavailable();
    }
    if (snapshot.value !== null) {
      const room = snapshot.value;
      if (room.docId !== publicDoc.docId) {
        yield* Effect.logWarning("A public doc page's room answered for another doc.");
        return unavailable();
      }
      if (room.formatVersion > docFormatVersion) {
        return page(publicDoc.title, updatedLabel(new Date(room.updatedAt), now), newerFormat);
      }
      const bodyHtml = yield* renderFromUpdate(room.update);
      if (bodyHtml === undefined) {
        return unavailable();
      }
      return page(publicDoc.title, updatedLabel(new Date(room.updatedAt), now), bodyHtml);
    }
    const blocks = yield* docs.readPublicBlocks(token);
    return page(
      publicDoc.title,
      updatedLabel(publicDoc.editedAt, now),
      renderPublicDocHtmlFromBlocks(blocks),
    );
  }).pipe(Effect.catchTag("WorkspacesUnavailable", () => Effect.succeed(unavailable())));

/**
 * The answer for `GET` on a path under {@link publicPrefix}: the
 * stylesheet, a doc's page, or the one 404.
 */
export const handlePublicDocRequest = (pathname: string) => {
  if (pathname === publicDocStylePath) {
    return Effect.succeed(
      HttpServerResponse.text(publicDocStyles, {
        contentType: "text/css; charset=utf-8",
        headers: securityHeaders,
      }),
    );
  }
  const token = pathname.slice(publicPrefix.length);
  return publicDocPage(token);
};
