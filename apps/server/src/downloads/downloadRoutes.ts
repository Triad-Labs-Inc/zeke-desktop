import { macDownloadsPath, macUpdateFeedFile } from "@zeke/shared";
import { Effect, Option } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { type ByteSpan, Downloads } from "../Downloads.ts";
import {
  contentRangeOf,
  type RequestedRange,
  requestedRangeOf,
  spanOf,
  unsatisfiedRangeOf,
} from "./byteRanges.ts";
import {
  bucketKeyOf,
  type DownloadFileKind,
  downloadFileKindOf,
  versionOfFeed,
} from "./downloadFiles.ts";
import {
  downloadPageResponse,
  downloadPageRoutes,
  downloadScriptResponse,
  downloadsDownPageResponse,
} from "./downloadPage.ts";

/**
 * The desktop app's downloads, public and without sign-in:
 *
 * - `GET /download`: the page, offering the disk image of the version the
 *   feed names, one per chip (`downloadPage.ts`).
 * - `GET /download/mac/<name>`: a published file, the update feed
 *   `latest-mac.yml` included, for the names `downloadFileKindOf` accepts.
 *   An installed app asks here for its updates (`macUpdateFeedUrl` in
 *   `@zeke/shared`).
 *
 * `HEAD` answers as `GET` without the body; any other method, any other
 * name, and every path on a server without downloads is the plain 404 of
 * any unknown path. Nothing here reads cookies, `Authorization` or any
 * header but the range and conditional ones, and nothing about a request
 * is logged.
 */

const macFilePrefix = `${macDownloadsPath}/`;

/** Whether a request path is the download page, its script or a Mac file. */
export const isDownloadsPath = (pathname: string) =>
  pathname === downloadPageRoutes.page ||
  pathname === downloadPageRoutes.script ||
  pathname.startsWith(macFilePrefix);

const notFound = () => HttpServerResponse.text("Not found", { status: 404 });

const notStored = { "cache-control": "no-store" };

/** A versioned file never changes (see `DownloadFileKind.immutable`). */
const cacheControlOf = (kind: DownloadFileKind) =>
  kind.immutable ? "public, max-age=31536000, immutable" : "no-store";

/** A request's headers, as Effect reads them: lower-case names. */
type RequestHeaders = Readonly<Record<string, string | undefined>>;

const conditionalHeaderNames = [
  "if-match",
  "if-none-match",
  "if-modified-since",
  "if-unmodified-since",
] as const;

/** Only the request's conditional headers go to the store, never its credentials. */
const conditionsOf = (headers: RequestHeaders) => {
  const conditions = new Headers();
  for (const name of conditionalHeaderNames) {
    const value = headers[name];
    if (value !== undefined) {
      conditions.set(name, value);
    }
  }
  return conditions;
};

/**
 * The status when the request's conditions ruled the body out. The store
 * does not say which condition failed. `If-Match` and `If-Unmodified-Since`
 * are evaluated first (RFC 9110, section 13.2.2) and fail with 412; the
 * others fail a `GET` with 304. A request carrying both kinds, which no
 * browser or updater sends, gets 412 even when only the second kind failed.
 */
const preconditionStatusOf = (headers: RequestHeaders) =>
  headers["if-match"] !== undefined || headers["if-unmodified-since"] !== undefined ? 412 : 304;

interface MacFile {
  readonly name: string;
  readonly key: string;
  readonly kind: DownloadFileKind;
}

/** Answers `file`, or the `span` of it, from the store. */
const sendFile = Effect.fnUntraced(function* (
  file: MacFile,
  headers: RequestHeaders,
  span: ByteSpan | undefined,
) {
  const read = yield* (yield* Downloads).read(file.key, {
    conditions: conditionsOf(headers),
    span,
  });
  if (read.outcome === "missing") {
    return notFound();
  }
  if (read.outcome === "preconditionFailed") {
    return HttpServerResponse.empty({
      status: preconditionStatusOf(headers),
      headers: { etag: read.etag, "cache-control": cacheControlOf(file.kind) },
    });
  }
  return HttpServerResponse.raw(read.body, {
    status: span === undefined ? 200 : 206,
    headers: {
      "content-type": file.kind.contentType,
      "content-length": String(span === undefined ? read.size : span.length),
      "cache-control": cacheControlOf(file.kind),
      "accept-ranges": file.kind.immutable ? "bytes" : "none",
      etag: read.etag,
      "x-content-type-options": "nosniff",
      ...(file.kind.attachment
        ? { "content-disposition": `attachment; filename="${file.name}"` }
        : {}),
      ...(span === undefined ? {} : { "content-range": contentRangeOf(span, read.size) }),
    },
  });
});

/** Answers the single range a request asked for: 206, or 416 when it covers no byte. */
const sendRange = Effect.fnUntraced(function* (
  file: MacFile,
  headers: RequestHeaders,
  range: RequestedRange,
) {
  const size = yield* (yield* Downloads).sizeOf(file.key);
  if (Option.isNone(size)) {
    return notFound();
  }
  const span = spanOf(range, size.value);
  if (span === undefined) {
    return HttpServerResponse.empty({
      status: 416,
      headers: { ...notStored, "content-range": unsatisfiedRangeOf(size.value) },
    });
  }
  return yield* sendFile(file, headers, span);
});

/**
 * `GET /download/mac/<name>`. A name `downloadFileKindOf` does not accept
 * never reaches the store. Only a versioned file is served in ranges: it
 * cannot change between the size read and the range read.
 */
const sendMacFile = (name: string, headers: RequestHeaders) => {
  const kind = downloadFileKindOf(name);
  if (kind === undefined) {
    return Effect.succeed(notFound());
  }
  const file: MacFile = { name, key: bucketKeyOf(name), kind };
  const range = kind.immutable ? requestedRangeOf(headers) : undefined;
  return range === undefined ? sendFile(file, headers, undefined) : sendRange(file, headers, range);
};

/** `GET /download`: the page for the version the feed names. */
const downloadPage = Effect.gen(function* () {
  const feed = yield* (yield* Downloads).readText(bucketKeyOf(macUpdateFeedFile));
  return downloadPageResponse(Option.getOrUndefined(Option.map(feed, versionOfFeed)));
}).pipe(Effect.catchTag("DownloadsUnavailable", () => Effect.succeed(downloadsDownPageResponse())));

/** Answers a request whose path {@link isDownloadsPath} accepted. */
export const handleDownloadsRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const downloads = yield* Downloads;
  if (!downloads.available || (request.method !== "GET" && request.method !== "HEAD")) {
    return notFound();
  }
  const { pathname } = new URL(request.originalUrl);
  if (pathname === downloadPageRoutes.page) {
    return yield* downloadPage;
  }
  if (pathname === downloadPageRoutes.script) {
    return downloadScriptResponse();
  }
  return yield* sendMacFile(pathname.slice(macFilePrefix.length), request.headers).pipe(
    Effect.catchTag("DownloadsUnavailable", () =>
      Effect.succeed(
        HttpServerResponse.text("Downloads are not available right now.", {
          status: 503,
          headers: notStored,
        }),
      ),
    ),
  );
});
