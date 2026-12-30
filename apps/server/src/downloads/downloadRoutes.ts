import {
  decodePublishedReleaseNotes,
  macBucketKeyOf,
  macDownloadsPath,
  macFeedMaxBytes,
  type MacFile,
  macFileKinds,
  macFileOf,
  macReleaseFiles,
  macReleaseNotesFile,
  macReleaseNotesMaxBytes,
  macUpdateFeedFile,
  type PublishedRelease,
} from "@zeke/shared/Server";
import { compareReleaseVersions } from "@zeke/shared/releaseNotes";
import { Effect, Option } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Downloads, DownloadsUnavailable, type ReleaseFiles } from "../Downloads.ts";
import { contentRangeOf, requestedRangeOf, spanOf, unsatisfiedRangeOf } from "./byteRanges.ts";
import {
  downloadPageResponse,
  downloadPageRoutes,
  downloadScriptResponse,
  downloadsDownPageResponse,
} from "./downloadPage.ts";
import { versionOfFeed } from "./feedVersion.ts";
import { conditionsOutcomeOf } from "./preconditions.ts";
import {
  releaseNotesDownPageResponse,
  releaseNotesPagePath,
  releaseNotesPageResponse,
} from "./releaseNotesPage.ts";

/**
 * The desktop app's downloads, public and without sign-in:
 *
 * - `GET /`: a temporary redirect to the download page.
 * - `GET /download`: the page, offering the disk image of the version the
 *   feed names, one per chip, unless that version has a withdrawal marker
 *   (`downloadPage.ts`), with that version's headline when the release
 *   notes hold it.
 * - `GET /download/release-notes`: every release's notes up to that same
 *   version (`releaseNotesPage.ts`). The notes are `release-notes.json`,
 *   decoded with the shared strict Schema; notes that are missing, too
 *   large or do not decode are no notes, and the pages read as without
 *   them. Their content is never logged.
 * - `GET /download/mac/<name>`: a published file, the update feed
 *   `latest-mac.yml` and the release notes `release-notes.json` included,
 *   for the names `macFileOf` in `@zeke/shared` accepts; no other name
 *   reaches the store.
 *   An installed app asks here for its updates (`macUpdateFeedUrl` in
 *   `@zeke/shared`), and for a version's withdrawal marker before it
 *   installs it (`macReleaseFiles.withdrawnMarker`): a missing file's 404
 *   is never cached, so a later withdrawal is seen at once. A feed, copy
 *   or marker larger than its kind's `maxBytes` is a 503: electron-updater
 *   reads the whole feed into memory before anything checks it.
 *
 * `HEAD` answers as a whole `GET` without the body; any other method, any
 * other name, and every path on a server without downloads is the plain
 * 404 of any unknown path. Nothing here reads cookies, `Authorization` or
 * any header but the range and conditional ones, and nothing about a
 * request is logged.
 */

const macFilePrefix = `${macDownloadsPath}/`;

/** Whether the request is for the root redirect, a download page, its script or a Mac file. */
export const isDownloadsPath = (pathname: string) =>
  pathname === "/" ||
  pathname === downloadPageRoutes.page ||
  pathname === downloadPageRoutes.script ||
  pathname === releaseNotesPagePath ||
  pathname.startsWith(macFilePrefix);

const notFound = () => HttpServerResponse.text("Not found", { status: 404 });

/**
 * The `cache-control` of every answer about a Mac file, kept for ever or
 * never. Each says `no-transform`, so Cloudflare neither compresses it nor
 * drops its `content-length`: the installed app's updater cancels an answer
 * that arrives compressed or without a declared length (`responseLimit` in
 * the desktop app's `updateRules.ts`), so a compressed feed would stop
 * every update.
 */
const macCacheControl = (keep: "for-ever" | "never") =>
  keep === "for-ever"
    ? "public, max-age=31536000, immutable, no-transform"
    : "no-store, no-transform";

const notStored = { "cache-control": macCacheControl("never") };

/** An accepted name with no file yet: it may be published later, so no cache may keep the 404. */
const missingFile = () => HttpServerResponse.text("Not found", { status: 404, headers: notStored });

/** A file of a version never changes (see `macFileKinds`); the feed must not be kept. */
const cacheControlOf = (file: MacFile) =>
  macCacheControl(macFileKinds[file.kind].immutable ? "for-ever" : "never");

/** A request's headers, as Effect reads them: lower-case names. */
type RequestHeaders = Readonly<Record<string, string | undefined>>;

/** A download request, as the routes read it. */
interface DownloadRequest {
  readonly method: string;
  readonly headers: RequestHeaders;
}

/**
 * How many times a request reads the file's metadata before it gives up
 * with 503: the feed can be replaced between the metadata read and the
 * body read, and a second release that soon is not expected.
 */
const snapshotAttempts = 2;

/**
 * One attempt of `sendMacFile`: the answer, or `None` when the file changed
 * between its metadata read and its body read.
 */
const answerFromSnapshot = Effect.fnUntraced(function* (
  files: ReleaseFiles,
  file: MacFile,
  request: DownloadRequest,
) {
  const key = macBucketKeyOf(file.name);
  const kind = macFileKinds[file.kind];
  const stored = yield* files.stat(key);
  if (Option.isNone(stored)) {
    return Option.some(missingFile());
  }
  if (kind.maxBytes !== undefined && stored.value.size > kind.maxBytes) {
    // The bucket holds the wrong content: a 503, never a cut body.
    yield* Effect.logWarning("A releases bucket file is larger than allowed.");
    return yield* new DownloadsUnavailable();
  }
  const outcome = conditionsOutcomeOf(request.headers, stored.value.etag);
  if (outcome !== "send") {
    return Option.some(
      HttpServerResponse.empty({
        status: outcome,
        headers: {
          etag: stored.value.etag,
          "cache-control": outcome === 304 ? cacheControlOf(file) : macCacheControl("never"),
        },
      }),
    );
  }
  const range =
    request.method === "GET" && kind.immutable ? requestedRangeOf(request.headers) : undefined;
  const span = range === undefined ? undefined : spanOf(range, stored.value.size);
  if (range !== undefined && span === undefined) {
    return Option.some(
      HttpServerResponse.empty({
        status: 416,
        headers: { ...notStored, "content-range": unsatisfiedRangeOf(stored.value.size) },
      }),
    );
  }
  const { etag, size } = stored.value;
  const headers = {
    "content-type": kind.contentType,
    "content-length": String(span === undefined ? size : span.length),
    "cache-control": cacheControlOf(file),
    "accept-ranges": kind.immutable ? "bytes" : "none",
    etag,
    "x-content-type-options": "nosniff",
    ...(kind.attachment ? { "content-disposition": `attachment; filename="${file.name}"` } : {}),
    ...(span === undefined ? {} : { "content-range": contentRangeOf(span, size) }),
  };
  if (request.method === "HEAD") {
    return Option.some(HttpServerResponse.empty({ status: 200, headers }));
  }
  const read = yield* files.read(key, { etag, span });
  return Option.map(read, ({ body }) =>
    HttpServerResponse.raw(body, { status: span === undefined ? 200 : 206, headers }),
  );
});

/**
 * `GET` or `HEAD /download/mac/<name>`, for a name `macFileOf` accepted.
 * The store's metadata decides the answer: 404, then the conditions
 * (`preconditions.ts`), then a range; the body is read only when it is
 * sent, and only while the file is still the one its metadata described
 * (`ReleaseFiles.read`), so the conditions were judged on, and the headers
 * describe, the bytes sent. When the file changed in between (the feed,
 * replaced by a release), it starts over from the metadata, once. `HEAD`
 * answers as a whole `GET` would, whatever range it names. Only a file of
 * a version is served in ranges.
 */
const sendMacFile = Effect.fnUntraced(function* (
  files: ReleaseFiles,
  file: MacFile,
  request: DownloadRequest,
) {
  for (let attempt = 0; attempt < snapshotAttempts; attempt++) {
    const answer = yield* answerFromSnapshot(files, file, request);
    if (Option.isSome(answer)) {
      return answer.value;
    }
  }
  return yield* new DownloadsUnavailable();
});

/**
 * The version the downloads offer: the one the feed names, unless that
 * version has a withdrawal marker (a withdrawal that stopped after writing
 * its markers, or a version marked while the feed still names it), which
 * is never offered.
 */
const offeredVersion = Effect.fnUntraced(function* (files: ReleaseFiles) {
  const feed = yield* files.readText(macBucketKeyOf(macUpdateFeedFile), macFeedMaxBytes);
  const version = Option.getOrUndefined(Option.map(feed, versionOfFeed));
  if (version === undefined) {
    return undefined;
  }
  const marker = yield* files.stat(macBucketKeyOf(macReleaseFiles.withdrawnMarker(version)));
  return Option.isSome(marker) ? undefined : version;
});

/**
 * The releases of the published notes up to `version`, newest first; none
 * when the notes are missing, cannot be read (too large, the store
 * failing) or do not decode. Only fixed sentences are logged.
 */
const releasesUpTo = (files: ReleaseFiles, version: string) =>
  files.readText(macBucketKeyOf(macReleaseNotesFile), macReleaseNotesMaxBytes).pipe(
    Effect.flatMap((text) => {
      if (Option.isNone(text)) {
        return Effect.succeed<ReadonlyArray<PublishedRelease>>([]);
      }
      const notes = decodePublishedReleaseNotes(text.value);
      return Option.isNone(notes)
        ? Effect.logWarning("The release notes in the releases bucket do not decode.").pipe(
            Effect.as<ReadonlyArray<PublishedRelease>>([]),
          )
        : Effect.succeed(
            notes.value.releases.filter(
              (release) => compareReleaseVersions(release.version, version) <= 0,
            ),
          );
    }),
    Effect.catchTag("DownloadsUnavailable", () =>
      Effect.logWarning("The release notes in the releases bucket could not be read.").pipe(
        Effect.as<ReadonlyArray<PublishedRelease>>([]),
      ),
    ),
  );

/**
 * `GET /download`: the page for the version offered, with its headline
 * when the release notes hold it; the page without notes otherwise.
 */
const downloadPage = Effect.fnUntraced(
  function* (files: ReleaseFiles) {
    const version = yield* offeredVersion(files);
    if (version === undefined) {
      return downloadPageResponse(undefined);
    }
    const releases = yield* releasesUpTo(files, version);
    return downloadPageResponse(
      version,
      releases.find((release) => release.version === version),
    );
  },
  Effect.catchTag("DownloadsUnavailable", () => Effect.succeed(downloadsDownPageResponse())),
);

/** `GET /download/release-notes`: every release's notes up to the version offered. */
const releaseNotesPage = Effect.fnUntraced(
  function* (files: ReleaseFiles) {
    const version = yield* offeredVersion(files);
    return releaseNotesPageResponse(
      version === undefined ? [] : yield* releasesUpTo(files, version),
    );
  },
  Effect.catchTag("DownloadsUnavailable", () => Effect.succeed(releaseNotesDownPageResponse())),
);

/** Answers a request whose path {@link isDownloadsPath} accepted. */
export const handleDownloadsRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const files = yield* Downloads;
  if (Option.isNone(files) || (request.method !== "GET" && request.method !== "HEAD")) {
    return notFound();
  }
  const { pathname } = new URL(request.originalUrl);
  if (pathname === "/") {
    return HttpServerResponse.redirect(downloadPageRoutes.page, { status: 302 });
  }
  if (pathname === downloadPageRoutes.page) {
    return yield* downloadPage(files.value);
  }
  if (pathname === downloadPageRoutes.script) {
    return downloadScriptResponse();
  }
  if (pathname === releaseNotesPagePath) {
    return yield* releaseNotesPage(files.value);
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
