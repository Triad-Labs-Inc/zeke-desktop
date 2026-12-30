import type { DocLinkPreviewPage } from "@zeke/db";
import {
  docFormatVersion,
  type PublicDocLinkPreview,
  type PublicDocMedia,
  renderPublicDocHtmlFromBlocks,
  renderPublicDocHtmlFromUpdate,
} from "@zeke/doc-format";
import { publicDocImagePath, publicDocLinkPreviewPicturePath } from "@zeke/shared/docUrls";
import {
  docMediaFormatVersion,
  isValidDocPublicLinkToken,
  publicDocStylePath,
} from "@zeke/shared/docRules";
import { linkPreviewPictures } from "@zeke/shared/linkPreviewPictures";
import { type LinkPreviewPicture, linkPreviewUrlOf } from "@zeke/shared/linkPreviewRules";
import { fileContentTypes } from "@zeke/shared/messageFileRules";
import { Effect, Option } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { DocMedia, pictureAddressOf } from "./DocMedia.ts";
import { DocRooms } from "./DocRooms.ts";
import { Docs } from "./Docs.ts";
import { docKindFormatOf } from "./docs/docKindFormats.ts";
import { LinkPreviews } from "./LinkPreviews.ts";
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
 * Its images are served under the page's own address
 * (`GET /p/<token>/images/<imageId>`, an image of that doc only), and its
 * link previews' cards are drawn from the doc's list of previews, their
 * pictures served from `GET /p/<token>/link-previews/<pageId>/<image|icon>`
 * out of the pictures' cache alone: an anonymous visitor never makes the
 * server fetch another site. The page's policy allows images from this
 * origin only, and still no inline style and no script.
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
 * stylesheet, a doc's page, its images and its previews' pictures, or (for
 * any other path) the one 404.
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
 * stylesheet, fonts and images only: no script at all, no inline style,
 * no other site, no framing.
 */
const securityHeaders = {
  ...robotsHeaders,
  "content-security-policy":
    "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; " +
    "form-action 'none'; frame-ancestors 'none'",
};

/**
 * Sent with an image or a picture: the {@link robotsHeaders}, a policy that
 * allows nothing should it be opened as a page, and this origin's pages only.
 */
const pictureHeaders = {
  ...robotsHeaders,
  "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
  "cross-origin-resource-policy": "same-origin",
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

let cachedDayFormat: Intl.DateTimeFormat | undefined;

const dayFormat = () => {
  cachedDayFormat ??= new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  return cachedDayFormat;
};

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
  return dayFormat().format(updatedAt);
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

/** A listed page as its card draws it, with the public page's own addresses of its pictures. */
const toPublicPreview = (
  token: string,
  url: string,
  listed: DocLinkPreviewPage,
): PublicDocLinkPreview | undefined => {
  if (listed.state !== "ready") {
    return undefined;
  }
  const pictureUrl = (picture: LinkPreviewPicture) =>
    pictureAddressOf(listed, picture) === null
      ? undefined
      : publicDocLinkPreviewPicturePath(token, listed.id, picture);
  const imageUrl = pictureUrl("image");
  const iconUrl = pictureUrl("icon");
  return {
    url,
    ...(listed.siteName === null ? {} : { siteName: listed.siteName }),
    ...(listed.title === null ? {} : { title: listed.title }),
    ...(listed.description === null ? {} : { description: listed.description }),
    ...(imageUrl === undefined ? {} : { imageUrl }),
    ...(iconUrl === undefined ? {} : { iconUrl }),
    ...(listed.imageWidth === null || listed.imageHeight === null
      ? {}
      : { imageWidth: listed.imageWidth, imageHeight: listed.imageHeight }),
  };
};

/**
 * What the page's media blocks draw: each image at the page's own address
 * (the image route checks it is the doc's), each preview from the doc's
 * list. A doc below `docMediaFormatVersion` holds no media, so its list is
 * not read; a list that cannot be read draws plain links.
 */
const mediaOf = (token: string, formatVersion: number) =>
  Effect.gen(function* () {
    const pages =
      formatVersion < docMediaFormatVersion
        ? []
        : yield* (yield* DocMedia)
            .publicLinkPreviewPages(token)
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("A public doc page could not read its link previews.").pipe(
                  Effect.as([]),
                ),
              ),
            );
    const byUrl = new Map(pages.map((listed) => [listed.url, listed]));
    const media: PublicDocMedia = {
      imageUrl: (imageId) => publicDocImagePath(token, imageId),
      linkPreviewOf: (url) => {
        const listed = byUrl.get(url) ?? byUrl.get(linkPreviewUrlOf(url) ?? "");
        return listed === undefined ? undefined : toPublicPreview(token, url, listed);
      },
    };
    return media;
  });

/** The body from the doc room's copy, or `undefined` when it cannot be read here. */
const renderFromUpdate = (update: Uint8Array, media: PublicDocMedia) =>
  Effect.try({
    try: () => renderPublicDocHtmlFromUpdate(update, media),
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
      // `isLivePublicLink` reads the same from Postgres; a room of a kind
      // with no public page is never rendered.
      if (!docKindFormatOf(room.kind).hasPublicPage) {
        return notFound();
      }
      if (room.formatVersion > docFormatVersion) {
        return page(publicDoc.title, updatedLabel(new Date(room.updatedAt), now), newerFormat);
      }
      const media = yield* mediaOf(token, Math.max(publicDoc.formatVersion, room.formatVersion));
      const bodyHtml = yield* renderFromUpdate(room.update, media);
      if (bodyHtml === undefined) {
        return unavailable();
      }
      return page(publicDoc.title, updatedLabel(new Date(room.updatedAt), now), bodyHtml);
    }
    const blocks = yield* docs.readPublicBlocks(token);
    const media = yield* mediaOf(token, publicDoc.formatVersion);
    return page(
      publicDoc.title,
      updatedLabel(publicDoc.editedAt, now),
      renderPublicDocHtmlFromBlocks(blocks, media),
    );
  }).pipe(Effect.catchTag("WorkspacesUnavailable", () => Effect.succeed(unavailable())));

/** `GET /p/<token>/images/<imageId>`: an image of the doc whose link `token` is. */
const publicDocImage = (token: string, imageId: string) =>
  Effect.gen(function* () {
    const found = yield* (yield* DocMedia).publicImage(token, imageId);
    if (found === null) {
      return notFound();
    }
    return HttpServerResponse.raw(found.body, {
      status: 200,
      headers: {
        ...pictureHeaders,
        "content-type": found.image.mimeType,
        "content-length": String(found.image.size),
      },
    });
  }).pipe(Effect.catchTag("WorkspacesUnavailable", () => Effect.succeed(unavailable())));

/**
 * `GET /p/<token>/link-previews/<pageId>/<image|icon>`: a picture of a page
 * the doc lists, from the pictures' cache only. A miss is the one 404:
 * the page never fetches another site for an anonymous visitor.
 */
const publicDocPreviewPicture = (token: string, pageId: string, picture: LinkPreviewPicture) =>
  Effect.gen(function* () {
    const listed = yield* (yield* DocMedia).publicLinkPreviewPage(token, pageId);
    const address = listed === null ? null : pictureAddressOf(listed, picture);
    if (listed === null || address === null) {
      return notFound();
    }
    const found = yield* (yield* LinkPreviews).cachedPictureAt(
      listed.workspaceId,
      picture,
      address,
    );
    if (Option.isNone(found)) {
      return notFound();
    }
    return HttpServerResponse.uint8Array(found.value.bytes, {
      status: 200,
      contentType: fileContentTypes[found.value.kind],
      headers: pictureHeaders,
    });
  }).pipe(Effect.catchTag("WorkspacesUnavailable", () => Effect.succeed(unavailable())));

/** A path segment as written, or `undefined` for one that is not valid percent-encoding. */
const segmentOf = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
};

/**
 * The answer for `GET` on a path under {@link publicPrefix}: the
 * stylesheet, a doc's page, one of its images or previews' pictures, or
 * the one 404.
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
  const [token = "", kind, id, part, ...more] = pathname
    .slice(publicPrefix.length)
    .split("/")
    .map((segment) => segmentOf(segment) ?? "");
  if (kind === undefined) {
    return publicDocPage(token);
  }
  if (!isValidDocPublicLinkToken(token) || id === undefined || more.length > 0) {
    return Effect.succeed(notFound());
  }
  if (kind === "images" && part === undefined) {
    return publicDocImage(token, id);
  }
  const picture = linkPreviewPictures.find((candidate) => candidate === part);
  if (kind === "link-previews" && picture !== undefined) {
    return publicDocPreviewPicture(token, id, picture);
  }
  return Effect.succeed(notFound());
};
