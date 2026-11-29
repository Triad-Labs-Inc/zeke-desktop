import {
  macBucketKeyOf,
  macDownloadsPath,
  type MacFile,
  macFileKinds,
  macFileOf,
  macUpdateFeedFile,
} from "@zeke/shared";
import { Effect, Option } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Downloads, type ReleaseFiles } from "../Downloads.ts";
import { contentRangeOf, requestedRangeOf, spanOf, unsatisfiedRangeOf } from "./byteRanges.ts";
import {
  downloadPageResponse,
  downloadPageRoutes,
  downloadScriptResponse,
  downloadsDownPageResponse,
} from "./downloadPage.ts";
import { versionOfFeed } from "./feedVersion.ts";
import { conditionsOutcomeOf } from "./preconditions.ts";

/**
 * The desktop app's downloads, public and without sign-in:
 *
 * - `GET /download`: the page, offering the disk image of the version the
 *   feed names, one per chip (`downloadPage.ts`).
 * - `GET /download/mac/<name>`: a published file, the update feed
 *   `latest-mac.yml` included, for the names `macFileOf` in `@zeke/shared`
 *   accepts; no other name reaches the store.
 *   An installed app asks here for its updates (`macUpdateFeedUrl` in
 *   `@zeke/shared`).
 *
 * `HEAD` answers as a whole `GET` without the body; any other method, any
 * other name, and every path on a server without downloads is the plain
 * 404 of any unknown path. Nothing here reads cookies, `Authorization` or
 * any header but the range and conditional ones, and nothing about a
 * request is logged.
 */

const macFilePrefix = `${macDownloadsPath}/`;

/** Whether a request path is the download page, its script or a Mac file. */
export const isDownloadsPath = (pathname: string) =>
  pathname === downloadPageRoutes.page ||
  pathname === downloadPageRoutes.script ||
  pathname.startsWith(macFilePrefix);

const notFound = () => HttpServerResponse.text("Not found", { status: 404 });

const notStored = { "cache-control": "no-store" };

/** An accepted name with no file yet: it may be published later, so no cache may keep the 404. */
const missingFile = () => HttpServerResponse.text("Not found", { status: 404, headers: notStored });

/** A file of a version never changes (see `macFileKinds`); the feed must not be kept. */
const cacheControlOf = (file: MacFile) =>
  macFileKinds[file.kind].immutable ? "public, max-age=31536000, immutable" : "no-store";

/** A request's headers, as Effect reads them: lower-case names. */
type RequestHeaders = Readonly<Record<string, string | undefined>>;

/**
 * `GET` or `HEAD /download/mac/<name>`, for a name `macFileOf` accepted.
 * The store's metadata decides the answer: 404, then the conditions
 * (`preconditions.ts`), then a range; the body is read only when it is
 * sent. `HEAD` answers as a whole `GET` would, whatever range it names.
 * Only a file of a version is served in ranges: it cannot change between
 * the metadata read and the range read.
 */
const sendMacFile = Effect.fnUntraced(function* (
  files: ReleaseFiles,
  file: MacFile,
  request: { readonly method: string; readonly headers: RequestHeaders },
) {
  const key = macBucketKeyOf(file.name);
  const kind = macFileKinds[file.kind];
  const stored = yield* files.stat(key);
  if (Option.isNone(stored)) {
    return missingFile();
  }
  const outcome = conditionsOutcomeOf(request.headers, stored.value.etag);
  if (outcome !== "send") {
    return HttpServerResponse.empty({
      status: outcome,
      headers: {
        etag: stored.value.etag,
        "cache-control": outcome === 304 ? cacheControlOf(file) : "no-store",
      },
    });
  }
  const range =
    request.method === "GET" && kind.immutable ? requestedRangeOf(request.headers) : undefined;
  const span = range === undefined ? undefined : spanOf(range, stored.value.size);
  if (range !== undefined && span === undefined) {
    return HttpServerResponse.empty({
      status: 416,
      headers: { ...notStored, "content-range": unsatisfiedRangeOf(stored.value.size) },
    });
  }
  const headersOf = (etag: string, size: number) => ({
    "content-type": kind.contentType,
    "content-length": String(span === undefined ? size : span.length),
    "cache-control": cacheControlOf(file),
    "accept-ranges": kind.immutable ? "bytes" : "none",
    etag,
    "x-content-type-options": "nosniff",
    ...(kind.attachment ? { "content-disposition": `attachment; filename="${file.name}"` } : {}),
    ...(span === undefined ? {} : { "content-range": contentRangeOf(span, size) }),
  });
  if (request.method === "HEAD") {
    return HttpServerResponse.empty({
      status: 200,
      headers: headersOf(stored.value.etag, stored.value.size),
    });
  }
  const read = yield* files.read(key, span);
  if (Option.isNone(read)) {
    return missingFile();
  }
  // The feed may have been replaced since the metadata read: the headers
  // describe the bytes actually sent.
  return HttpServerResponse.raw(read.value.body, {
    status: span === undefined ? 200 : 206,
    headers: headersOf(read.value.etag, read.value.size),
  });
});

/** `GET /download`: the page for the version the feed names. */
const downloadPage = Effect.fnUntraced(
  function* (files: ReleaseFiles) {
    const feed = yield* files.readText(macBucketKeyOf(macUpdateFeedFile));
    return downloadPageResponse(Option.getOrUndefined(Option.map(feed, versionOfFeed)));
  },
  Effect.catchTag("DownloadsUnavailable", () => Effect.succeed(downloadsDownPageResponse())),
);

/** Answers a request whose path {@link isDownloadsPath} accepted. */
export const handleDownloadsRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const files = yield* Downloads;
  if (Option.isNone(files) || (request.method !== "GET" && request.method !== "HEAD")) {
    return notFound();
  }
  const { pathname } = new URL(request.originalUrl);
  if (pathname === downloadPageRoutes.page) {
    return yield* downloadPage(files.value);
  }
  if (pathname === downloadPageRoutes.script) {
    return downloadScriptResponse();
  }
  const file = macFileOf(pathname.slice(macFilePrefix.length));
  if (file === undefined) {
    return notFound();
  }
  return yield* sendMacFile(files.value, file, request).pipe(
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
