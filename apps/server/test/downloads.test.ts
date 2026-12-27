import { assert, describe, it } from "@effect/vitest";
import {
  macBucketKeyOf,
  macChips,
  macFeedMaxBytes,
  macReleaseFiles,
  macReleaseNotesFile,
  macReleaseNotesMaxBytes,
  macUpdateFeedFile,
} from "@zeke/shared";
import { Context, Effect, Option } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import { AndroidAssetLinks } from "../src/androidAssetLinks.ts";
import { AppleAppSiteAssociation } from "../src/appleAppSiteAssociation.ts";
import { Auth } from "../src/Auth.ts";
import { Channels } from "../src/Channels.ts";
import { Conversations } from "../src/Conversations.ts";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";
import { DocRooms } from "../src/DocRooms.ts";
import { DocMedia } from "../src/DocMedia.ts";
import { Docs } from "../src/Docs.ts";
import { Spaces } from "../src/Spaces.ts";
import { Downloads, DownloadsUnavailable } from "../src/Downloads.ts";
import { requestedRangeOf, spanOf } from "../src/downloads/byteRanges.ts";
import { versionOfFeed } from "../src/downloads/feedVersion.ts";
import { conditionsOutcomeOf } from "../src/downloads/preconditions.ts";
import { handleRequest } from "../src/handleRequest.ts";
import { Invites } from "../src/Invites.ts";
import { Members } from "../src/Members.ts";
import { CustomEmoji } from "../src/CustomEmoji.ts";
import { FileStore } from "../src/FileStore.ts";
import { MessageFiles } from "../src/MessageFiles.ts";
import { Messages } from "../src/Messages.ts";
import { Inbox } from "../src/Inbox.ts";
import { Search } from "../src/Search.ts";
import { NotificationSettings } from "../src/NotificationSettings.ts";
import { Push } from "../src/Push.ts";
import { Pins } from "../src/Pins.ts";
import { MessageDrafts } from "../src/MessageDrafts.ts";
import { SavedItems } from "../src/SavedItems.ts";
import { PushDevices } from "../src/PushDevices.ts";
import { Rooms } from "../src/Rooms.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { Slack } from "../src/Slack.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { Workspaces } from "../src/Workspaces.ts";

const version = "1.2.3";
const diskImage = macReleaseFiles.diskImage(version, "arm64");
const updateArchive = macReleaseFiles.updateArchive(version, "x64");
const feedCopy = macReleaseFiles.feedCopy(version);
const withdrawnMarker = macReleaseFiles.withdrawnMarker(version);
const markerText = "Withdrawn.\n";
const feedText = `version: ${version}\nfiles:\n  - url: ${updateArchive}\n    version: 9.9.9\n`;
const diskImageBytes = new TextEncoder().encode("0123456789");

/** One stored file of the fake store. */
interface FakeFile {
  readonly bytes: Uint8Array;
  readonly etag: string;
}

const fakeFile = (text: string | Uint8Array, etag: string): FakeFile => ({
  bytes: typeof text === "string" ? new TextEncoder().encode(text) : text,
  etag,
});

const streamOf = (bytes: Uint8Array) => new Blob([bytes.slice()]).stream();

/**
 * An in-memory `Downloads` that keeps the keys it was asked for, and which
 * it read. `afterStat` runs after each metadata read, with the store, to
 * change a file before its body is read.
 */
const makeFakeDownloads = (
  initialFiles: Readonly<Record<string, FakeFile>>,
  afterStat: (files: Record<string, FakeFile>) => void = () => {},
) => {
  const files = { ...initialFiles };
  const keysAsked: Array<string> = [];
  const bodiesRead: Array<string> = [];
  const fileAt = (key: string) => {
    keysAsked.push(key);
    return Option.fromNullishOr(files[key]);
  };
  const downloads = Downloads.of(
    Option.some({
      stat: (key) =>
        Effect.sync(() => {
          const stored = Option.map(fileAt(key), ({ bytes, etag }) => ({
            etag,
            size: bytes.length,
          }));
          afterStat(files);
          return stored;
        }),
      read: (key, { etag: expectedEtag, span }) =>
        Effect.sync(() => {
          bodiesRead.push(key);
          const unchanged = Option.filter(fileAt(key), ({ etag }) => etag === expectedEtag);
          return Option.map(unchanged, ({ bytes, etag }) => ({
            etag,
            size: bytes.length,
            body: streamOf(
              span === undefined ? bytes : bytes.subarray(span.offset, span.offset + span.length),
            ),
          }));
        }),
      readText: (key, maxBytes) =>
        Option.match(fileAt(key), {
          onNone: () => Effect.succeedNone,
          onSome: ({ bytes }) =>
            bytes.length > maxBytes
              ? Effect.fail(new DownloadsUnavailable())
              : Effect.succeedSome(new TextDecoder().decode(bytes)),
        }),
    }),
  );
  return { downloads, keysAsked, bodiesRead };
};

const storedFiles = {
  [macBucketKeyOf(macUpdateFeedFile)]: fakeFile(feedText, '"feed"'),
  [macBucketKeyOf(diskImage)]: fakeFile(diskImageBytes, '"dmg"'),
  [macBucketKeyOf(updateArchive)]: fakeFile("zip bytes", '"zip"'),
  [macBucketKeyOf(feedCopy)]: fakeFile(feedText, '"copy"'),
  [macBucketKeyOf(withdrawnMarker)]: fakeFile(markerText, '"marker"'),
};

/** A store that fails every read. */
const failingDownloads = Downloads.of(
  Option.some({
    stat: () => Effect.fail(new DownloadsUnavailable()),
    read: () => Effect.fail(new DownloadsUnavailable()),
    readText: () => Effect.fail(new DownloadsUnavailable()),
  }),
);

/** The Worker's handler with `downloads` and no database. */
const fetchWith = (downloads: Downloads["Service"], path: string, init?: RequestInit) =>
  Effect.promise(() =>
    HttpEffect.toWebHandler(
      handleRequest
        .pipe(
          Effect.provideService(Docs, Docs.unavailable),
          Effect.provideService(Spaces, Spaces.unavailable),
          Effect.provideService(DocMedia, DocMedia.unavailable),
          Effect.provideService(DocRooms, DocRooms.none),
          Effect.provideService(AndroidAssetLinks, AndroidAssetLinks.none),
        )
        .pipe(
          Effect.provideService(DatabaseHealth, DatabaseHealth.none),
          Effect.provideService(Auth, Auth.unavailable),
          Effect.provideService(Workspaces, Workspaces.unavailable),
          Effect.provideService(Members, Members.unavailable),
          Effect.provideService(Invites, Invites.unavailable),
          Effect.provideService(Channels, Channels.unavailable),
          Effect.provideService(Conversations, Conversations.unavailable),
          Effect.provideService(Messages, Messages.unavailable),
          Effect.provideService(MessageFiles, MessageFiles.unavailable),
          Effect.provideService(FileStore, FileStore.unavailable),
          Effect.provideService(CustomEmoji, CustomEmoji.unavailable),
          // One provide for the account's services: a pipe takes at most 20 steps.
          Effect.provide(
            Context.make(NotificationSettings, NotificationSettings.unavailable).pipe(
              Context.add(PushDevices, PushDevices.unavailable),
              Context.add(Push, Push.none),
              Context.add(Pins, Pins.unavailable),
              Context.add(SavedItems, SavedItems.unavailable),
              Context.add(MessageDrafts, MessageDrafts.unavailable),
            ),
          ),
          Effect.provideService(Inbox, Inbox.unavailable),
          Effect.provideService(Search, Search.unavailable),
          Effect.provideService(RoutingNotes, RoutingNotes.unavailable),
          Effect.provideService(Rooms, Rooms.unavailable),
          Effect.provideService(Downloads, downloads),
          Effect.provideService(AppleAppSiteAssociation, AppleAppSiteAssociation.none),
          Effect.provideService(Slack, Slack.unavailable),
          Effect.provideService(LinkPreviews, LinkPreviews.none),
        ),
    )(new Request(`https://server.example${path}`, init)),
  );

/** Fetches from a fake store holding {@link storedFiles}. */
const fetchStored = (path: string, init?: RequestInit) =>
  fetchWith(makeFakeDownloads(storedFiles).downloads, path, init);

const textOf = (response: Response) => Effect.promise(() => response.text());

const macPath = (name: string) => `/download/mac/${name}`;

/** The `cache-control` values of the Mac files: neither lets a proxy transform the body. */
const keptForEver = "public, max-age=31536000, immutable, no-transform";
const neverKept = "no-store, no-transform";

describe("versionOfFeed", () => {
  it("reads the top-level version, quoted or not", () => {
    assert.strictEqual(versionOfFeed(feedText), version);
    assert.strictEqual(versionOfFeed("version: '1.0.2'\n"), "1.0.2");
    assert.strictEqual(versionOfFeed('path: x\nversion: "3.0.0"\n'), "3.0.0");
  });

  it("finds nothing in a feed without a strict version on its own line", () => {
    for (const text of [
      "",
      "files:\n  version: 1.0.0\n",
      "version: 1.0\n",
      "version: 1.0.0-beta.1\n",
      "version: 01.0.0\n",
      "version: <script>alert(1)</script>\n",
      "version: 1.0.0 <b>\n",
      "version: '1.0.0\"\n",
    ]) {
      assert.isUndefined(versionOfFeed(text), text);
    }
  });
});

/** The span a `Range` header gives in a file of `size` bytes. */
const spanFor = (range: string, size: number) => {
  const requested = requestedRangeOf({ range });
  return requested === undefined ? "whole" : (spanOf(requested, size) ?? "unsatisfiable");
};

describe("conditionsOutcomeOf", () => {
  const etag = '"dmg"';
  const outcome = (headers: Record<string, string>) => conditionsOutcomeOf(headers, etag);

  it("sends the file when no condition is given or every condition passes", () => {
    assert.strictEqual(outcome({}), "send");
    assert.strictEqual(outcome({ "if-match": '"dmg"' }), "send");
    assert.strictEqual(outcome({ "if-match": '"a", "dmg"' }), "send");
    assert.strictEqual(outcome({ "if-match": "*" }), "send");
    assert.strictEqual(outcome({ "if-none-match": '"other"' }), "send");
  });

  it("answers 412 when If-Match names no strong match, whatever If-None-Match says", () => {
    assert.strictEqual(outcome({ "if-match": '"other"' }), 412);
    assert.strictEqual(outcome({ "if-match": 'W/"dmg"' }), 412);
    assert.strictEqual(outcome({ "if-match": '"other"', "if-none-match": '"dmg"' }), 412);
  });

  it("answers 304 when If-None-Match names the file weakly, after If-Match passed", () => {
    assert.strictEqual(outcome({ "if-none-match": '"dmg"' }), 304);
    assert.strictEqual(outcome({ "if-none-match": 'W/"dmg"' }), 304);
    assert.strictEqual(outcome({ "if-none-match": '"a", W/"dmg"' }), 304);
    assert.strictEqual(outcome({ "if-none-match": "*" }), 304);
    assert.strictEqual(outcome({ "if-match": '"dmg"', "if-none-match": '"dmg"' }), 304);
  });

  it("ignores the date conditions, which it does not evaluate", () => {
    const longAgo = "Thu, 01 Jan 1970 00:00:00 GMT";
    const future = "Fri, 01 Jan 2100 00:00:00 GMT";
    assert.strictEqual(outcome({ "if-unmodified-since": longAgo }), "send");
    assert.strictEqual(outcome({ "if-modified-since": future }), "send");
  });
});

describe("requestedRangeOf and spanOf", () => {
  it("reads one range in each form and keeps it inside the file", () => {
    assert.deepStrictEqual(spanFor("bytes=2-5", 10), { offset: 2, length: 4 });
    assert.deepStrictEqual(spanFor("bytes=7-", 10), { offset: 7, length: 3 });
    assert.deepStrictEqual(spanFor("bytes=-3", 10), { offset: 7, length: 3 });
    assert.deepStrictEqual(spanFor("bytes=-30", 10), { offset: 0, length: 10 });
    assert.deepStrictEqual(spanFor("bytes=8-99", 10), { offset: 8, length: 2 });
    assert.deepStrictEqual(spanFor("Bytes=1-1", 10), { offset: 1, length: 1 });
    assert.deepStrictEqual(spanFor("bytes=0-99999999999999999999", 10), { offset: 0, length: 10 });
  });

  it("sends the whole file for several ranges or a range it cannot read", () => {
    for (const range of ["bytes=0-1,4-5", "bytes=5-2", "bytes=-", "bytes=", "items=0-1", "0-1"]) {
      assert.strictEqual(spanFor(range, 10), "whole", range);
    }
    assert.isUndefined(requestedRangeOf({ range: "bytes=0-1", "if-range": '"dmg"' }));
    assert.isUndefined(requestedRangeOf({}));
  });

  it("finds no byte in a range past the end or of no length", () => {
    assert.strictEqual(spanFor("bytes=10-", 10), "unsatisfiable");
    assert.strictEqual(spanFor("bytes=-0", 10), "unsatisfiable");
    assert.strictEqual(spanFor("bytes=0-", 0), "unsatisfiable");
  });
});

describe("GET /download/mac/<name>", () => {
  it.effect("serves a disk image whole, as an attachment that caches may keep for ever", () =>
    Effect.gen(function* () {
      const response = yield* fetchStored(macPath(diskImage));
      assert.strictEqual(response.status, 200);
      assert.strictEqual(yield* textOf(response), "0123456789");
      assert.strictEqual(response.headers.get("content-type"), "application/x-apple-diskimage");
      assert.strictEqual(response.headers.get("content-length"), "10");
      assert.strictEqual(response.headers.get("etag"), '"dmg"');
      assert.strictEqual(response.headers.get("accept-ranges"), "bytes");
      assert.strictEqual(response.headers.get("cache-control"), keptForEver);
      assert.strictEqual(
        response.headers.get("content-disposition"),
        `attachment; filename="${diskImage}"`,
      );
      assert.strictEqual(response.headers.get("x-content-type-options"), "nosniff");
      assert.isNull(response.headers.get("content-range"));
    }),
  );

  it.effect("serves each kind with its own type, and the feed for no cache to keep", () =>
    Effect.gen(function* () {
      const archive = yield* fetchStored(macPath(updateArchive));
      assert.strictEqual(archive.headers.get("content-type"), "application/zip");
      assert.match(archive.headers.get("content-disposition") ?? "", /^attachment;/);

      const copy = yield* fetchStored(macPath(feedCopy));
      assert.strictEqual(copy.headers.get("content-type"), "text/yaml; charset=utf-8");
      assert.match(copy.headers.get("cache-control") ?? "", /immutable/);
      assert.isNull(copy.headers.get("content-disposition"));

      const feed = yield* fetchStored(macPath(macUpdateFeedFile));
      assert.strictEqual(feed.status, 200);
      assert.strictEqual(yield* textOf(feed), feedText);
      assert.strictEqual(feed.headers.get("content-type"), "text/yaml; charset=utf-8");
      assert.strictEqual(feed.headers.get("cache-control"), neverKept);
      assert.strictEqual(feed.headers.get("accept-ranges"), "none");
      assert.isNull(feed.headers.get("content-disposition"));
    }),
  );

  // Installed apps ask for it before installing a version, and refuse one
  // whose marker answers 200 (macReleaseFiles.withdrawnMarker).
  it.effect("serves a withdrawal marker as plain text that caches may keep for ever", () =>
    Effect.gen(function* () {
      for (const method of ["GET", "HEAD"]) {
        const response = yield* fetchStored(macPath(withdrawnMarker), { method });
        assert.strictEqual(response.status, 200, method);
        assert.strictEqual(yield* textOf(response), method === "GET" ? markerText : "");
        assert.strictEqual(response.headers.get("content-type"), "text/plain; charset=utf-8");
        assert.strictEqual(response.headers.get("cache-control"), keptForEver);
        assert.isNull(response.headers.get("content-disposition"));
      }
    }),
  );

  // A cached 404 would hide a later withdrawal from installed apps.
  it.effect("answers 404 for a version without a marker, for no cache to keep", () =>
    Effect.gen(function* () {
      for (const method of ["GET", "HEAD"]) {
        const response = yield* fetchStored(macPath(macReleaseFiles.withdrawnMarker("1.2.4")), {
          method,
        });
        assert.strictEqual(response.status, 404, method);
        assert.strictEqual(response.headers.get("cache-control"), neverKept, method);
      }
    }),
  );

  it.effect("answers HEAD as a whole GET, whatever range it names, without reading the body", () =>
    Effect.gen(function* () {
      const { downloads, bodiesRead } = makeFakeDownloads(storedFiles);
      for (const headers of [{}, { range: "bytes=2-5" }, { range: "bytes=10-" }]) {
        const response = yield* fetchWith(downloads, macPath(diskImage), {
          method: "HEAD",
          headers,
        });
        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.headers.get("content-length"), "10");
        assert.strictEqual(response.headers.get("accept-ranges"), "bytes");
        assert.strictEqual(response.headers.get("etag"), '"dmg"');
        assert.isNull(response.headers.get("content-range"));
        assert.strictEqual(yield* textOf(response), "");
      }
      assert.deepStrictEqual(bodiesRead, []);
    }),
  );

  it.effect("answers a single range with 206 and its content-range, a suffix included", () =>
    Effect.gen(function* () {
      const middle = yield* fetchStored(macPath(diskImage), { headers: { range: "bytes=2-5" } });
      assert.strictEqual(middle.status, 206);
      assert.strictEqual(yield* textOf(middle), "2345");
      assert.strictEqual(middle.headers.get("content-range"), "bytes 2-5/10");
      assert.strictEqual(middle.headers.get("content-length"), "4");

      const suffix = yield* fetchStored(macPath(diskImage), { headers: { range: "bytes=-3" } });
      assert.strictEqual(suffix.status, 206);
      assert.strictEqual(yield* textOf(suffix), "789");
      assert.strictEqual(suffix.headers.get("content-range"), "bytes 7-9/10");

      const rest = yield* fetchStored(macPath(diskImage), { headers: { range: "bytes=6-" } });
      assert.strictEqual(yield* textOf(rest), "6789");
      assert.strictEqual(rest.headers.get("content-range"), "bytes 6-9/10");
    }),
  );

  it.effect("answers a range past the end with 416 and the size", () =>
    Effect.gen(function* () {
      const response = yield* fetchStored(macPath(diskImage), { headers: { range: "bytes=10-" } });
      assert.strictEqual(response.status, 416);
      assert.strictEqual(response.headers.get("content-range"), "bytes */10");
      assert.strictEqual(response.headers.get("cache-control"), neverKept);
    }),
  );

  it.effect("answers several ranges, or a range with If-Range, with the whole file", () =>
    Effect.gen(function* () {
      for (const headers of [
        { range: "bytes=0-1,4-5" },
        { range: "bytes=0-1", "if-range": '"dmg"' },
      ]) {
        const response = yield* fetchStored(macPath(diskImage), { headers });
        assert.strictEqual(response.status, 200);
        assert.strictEqual(yield* textOf(response), "0123456789");
      }
    }),
  );

  it.effect("serves the feed whole whatever range is asked for", () =>
    Effect.gen(function* () {
      const response = yield* fetchStored(macPath(macUpdateFeedFile), {
        headers: { range: "bytes=0-3" },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(yield* textOf(response), feedText);
    }),
  );

  it.effect("answers 304 when If-None-Match names the file, and 412 when If-Match does not", () =>
    Effect.gen(function* () {
      const notModified = yield* fetchStored(macPath(diskImage), {
        headers: { "if-none-match": '"dmg"' },
      });
      assert.strictEqual(notModified.status, 304);
      assert.strictEqual(notModified.headers.get("etag"), '"dmg"');
      assert.match(notModified.headers.get("cache-control") ?? "", /immutable/);
      assert.strictEqual(yield* textOf(notModified), "");

      const failed = yield* fetchStored(macPath(diskImage), { headers: { "if-match": '"other"' } });
      assert.strictEqual(failed.status, 412);
      assert.strictEqual(failed.headers.get("cache-control"), neverKept);

      const feed = yield* fetchStored(macPath(macUpdateFeedFile), {
        headers: { "if-none-match": '"feed"' },
      });
      assert.strictEqual(feed.status, 304);
      assert.strictEqual(feed.headers.get("cache-control"), neverKept);
    }),
  );

  it.effect("evaluates the conditions before the range, and reads no body for them", () =>
    Effect.gen(function* () {
      const { downloads, bodiesRead } = makeFakeDownloads(storedFiles);
      const passedThenMatched = yield* fetchWith(downloads, macPath(diskImage), {
        headers: { "if-match": '"dmg"', "if-none-match": '"dmg"' },
      });
      assert.strictEqual(passedThenMatched.status, 304);
      const unsatisfiable = yield* fetchWith(downloads, macPath(diskImage), {
        headers: { "if-none-match": '"dmg"', range: "bytes=10-" },
      });
      assert.strictEqual(unsatisfiable.status, 304);
      const failedWithRange = yield* fetchWith(downloads, macPath(diskImage), {
        headers: { "if-match": '"other"', range: "bytes=0-1" },
      });
      assert.strictEqual(failedWithRange.status, 412);
      assert.deepStrictEqual(bodiesRead, []);

      const ranged = yield* fetchWith(downloads, macPath(diskImage), {
        headers: { "if-match": '"dmg"', range: "bytes=0-1" },
      });
      assert.strictEqual(ranged.status, 206);
      assert.strictEqual(yield* textOf(ranged), "01");
    }),
  );

  it.effect("answers 404 for an accepted name with no file, for no cache to keep", () =>
    Effect.gen(function* () {
      const missing = macReleaseFiles.diskImage("9.9.9", "x64");
      for (const [path, init] of [
        [macPath(missing), {}],
        [macPath(missing), { headers: { range: "bytes=0-1" } }],
        [macPath(missing), { method: "HEAD" }],
      ] as const) {
        const response = yield* fetchStored(path, init);
        assert.strictEqual(response.status, 404);
        assert.strictEqual(response.headers.get("cache-control"), neverKept);
      }
      const noFeed = yield* fetchWith(makeFakeDownloads({}).downloads, macPath(macUpdateFeedFile));
      assert.strictEqual(noFeed.status, 404);
      assert.strictEqual(noFeed.headers.get("cache-control"), neverKept);
    }),
  );

  it.effect("answers any other name or path with 404 without asking the store", () =>
    Effect.gen(function* () {
      const { downloads, keysAsked } = makeFakeDownloads(storedFiles);
      for (const path of [
        "/download/mac/",
        "/download/mac/latest.yml",
        "/download/mac/Zeke-1.0.0-beta.1-arm64.dmg",
        "/download/mac/x/latest-mac.yml",
        "/download/mac/..%2Flatest-mac.yml",
        `/download/mac/${diskImage}%2F`,
        `/download/mac/${diskImage}/`,
        "/download/mac/%2e%2e/latest-mac.yml",
        "/download/mac/Zeke-1.2-withdrawn",
        "/download/mac/Zeke-1.2.3-beta.1-withdrawn",
        "/download/mac/Zeke-01.2.3-withdrawn",
        `/download/mac/${withdrawnMarker}.bak`,
        `/download/mac/${withdrawnMarker}/`,
      ]) {
        const response = yield* fetchWith(downloads, path);
        assert.strictEqual(response.status, 404, path);
      }
      assert.deepStrictEqual(keysAsked, []);
    }),
  );

  it.effect("answers any method but GET and HEAD with 404", () =>
    Effect.gen(function* () {
      for (const method of ["POST", "PUT", "DELETE"]) {
        const response = yield* fetchStored(macPath(diskImage), { method });
        assert.strictEqual(response.status, 404, method);
      }
    }),
  );

  it.effect("serves the feed that replaced the one whose metadata was read, judged afresh", () =>
    Effect.gen(function* () {
      const feedKey = macBucketKeyOf(macUpdateFeedFile);
      const newFeedText = "version: 1.2.4\n";
      /** A store whose feed a release replaces right after the first metadata read. */
      const replacedOnce = () => {
        let replaced = false;
        return makeFakeDownloads(storedFiles, (files) => {
          if (!replaced) {
            replaced = true;
            files[feedKey] = fakeFile(newFeedText, '"new feed"');
          }
        }).downloads;
      };

      const fresh = yield* fetchWith(replacedOnce(), macPath(macUpdateFeedFile));
      assert.strictEqual(fresh.status, 200);
      assert.strictEqual(yield* textOf(fresh), newFeedText);
      assert.strictEqual(fresh.headers.get("etag"), '"new feed"');
      assert.strictEqual(fresh.headers.get("content-length"), String(newFeedText.length));

      // An app that already has the new feed: its condition is judged on
      // the new feed, not on the old one whose metadata was read first.
      const notModified = yield* fetchWith(replacedOnce(), macPath(macUpdateFeedFile), {
        headers: { "if-none-match": '"new feed"' },
      });
      assert.strictEqual(notModified.status, 304);
      assert.strictEqual(notModified.headers.get("etag"), '"new feed"');
    }),
  );

  it.effect("answers 503 when the file changes again after starting over", () =>
    Effect.gen(function* () {
      const feedKey = macBucketKeyOf(macUpdateFeedFile);
      let releases = 0;
      const { downloads } = makeFakeDownloads(storedFiles, (files) => {
        releases += 1;
        files[feedKey] = fakeFile(`version: 2.0.${releases}\n`, `"feed ${releases}"`);
      });
      const response = yield* fetchWith(downloads, macPath(macUpdateFeedFile));
      assert.strictEqual(response.status, 503);
      assert.strictEqual(response.headers.get("cache-control"), neverKept);
      assert.strictEqual(releases, 2);
    }),
  );

  // electron-updater reads the whole feed into memory before checking it.
  it.effect("answers 503 for a feed, copy or marker over the ceiling, reading no body", () =>
    Effect.gen(function* () {
      const oversized = "x".repeat(macFeedMaxBytes + 1);
      const atCeiling = "x".repeat(macFeedMaxBytes);
      for (const name of [macUpdateFeedFile, feedCopy, withdrawnMarker]) {
        const { downloads, bodiesRead } = makeFakeDownloads({
          ...storedFiles,
          [macBucketKeyOf(name)]: fakeFile(oversized, '"big"'),
        });
        for (const init of [{}, { method: "HEAD" }, { headers: { "if-none-match": '"big"' } }]) {
          const response = yield* fetchWith(downloads, macPath(name), init);
          assert.strictEqual(response.status, 503, name);
          assert.strictEqual(response.headers.get("cache-control"), neverKept, name);
        }
        assert.deepStrictEqual(bodiesRead, [], name);

        const fits = yield* fetchWith(
          makeFakeDownloads({ [macBucketKeyOf(name)]: fakeFile(atCeiling, '"fits"') }).downloads,
          macPath(name),
        );
        assert.strictEqual(fits.status, 200, name);
        assert.strictEqual((yield* textOf(fits)).length, macFeedMaxBytes, name);
      }
      // The built kinds have no ceiling here: the app checks their size.
      const largeImage = yield* fetchWith(
        makeFakeDownloads({ [macBucketKeyOf(diskImage)]: fakeFile(oversized, '"dmg"') }).downloads,
        macPath(diskImage),
      );
      assert.strictEqual(largeImage.status, 200);
    }),
  );

  it.effect("answers 503 when the store fails", () =>
    Effect.gen(function* () {
      const response = yield* fetchWith(failingDownloads, macPath(diskImage));
      assert.strictEqual(response.status, 503);
      assert.strictEqual(response.headers.get("cache-control"), neverKept);
    }),
  );

  // The installed app cancels an answer that is compressed or declares no
  // length (responseLimit in the desktop updater); `no-transform` keeps
  // Cloudflare from compressing it or dropping its length.
  it.effect("forbids transforming every answer, and declares the length of every body", () =>
    Effect.gen(function* () {
      const names = [macUpdateFeedFile, feedCopy, withdrawnMarker, updateArchive, diskImage];
      const requests: ReadonlyArray<readonly [string, Effect.Effect<Response>]> = [
        ...names.flatMap((name) => [
          [name, fetchStored(macPath(name))] as const,
          [name, fetchStored(macPath(name), { method: "HEAD" })] as const,
          [name, fetchStored(macPath(name), { headers: { "if-none-match": "*" } })] as const,
          [name, fetchStored(macPath(name), { headers: { "if-match": '"other"' } })] as const,
        ]),
        [diskImage, fetchStored(macPath(diskImage), { headers: { range: "bytes=2-5" } })],
        [diskImage, fetchStored(macPath(diskImage), { headers: { range: "bytes=10-" } })],
        ["missing marker", fetchStored(macPath(macReleaseFiles.withdrawnMarker("1.2.4")))],
        ["failing store", fetchWith(failingDownloads, macPath(macUpdateFeedFile))],
      ];
      const statuses = new Set<number>();
      for (const [name, request] of requests) {
        const response = yield* request;
        const label = `${name} ${response.status}`;
        statuses.add(response.status);
        assert.include(response.headers.get("cache-control") ?? "", "no-transform", label);
        assert.isNull(response.headers.get("content-encoding"), label);
        const body = yield* Effect.promise(() => response.arrayBuffer());
        if (body.byteLength > 0) {
          assert.strictEqual(
            response.headers.get("content-length"),
            String(body.byteLength),
            label,
          );
        }
      }
      assert.deepStrictEqual(
        [...statuses].toSorted((a, b) => a - b),
        [200, 206, 304, 404, 412, 416, 503],
      );
    }),
  );
});

describe("the download page", () => {
  it.effect("redirects GET and HEAD at the root to /download without reading the store", () =>
    Effect.gen(function* () {
      const { downloads, keysAsked } = makeFakeDownloads(storedFiles);
      for (const method of ["GET", "HEAD"]) {
        const response = yield* fetchWith(downloads, "/", { method });
        assert.strictEqual(response.status, 302, method);
        assert.strictEqual(response.headers.get("location"), "/download");
      }
      assert.deepStrictEqual(keysAsked, []);
    }),
  );

  it.effect("does not redirect POST at the root", () =>
    Effect.gen(function* () {
      const response = yield* fetchStored("/", { method: "POST" });
      assert.strictEqual(response.status, 404);
    }),
  );

  it.effect("offers the disk image of each chip for the version the feed names", () =>
    Effect.gen(function* () {
      const { [macBucketKeyOf(withdrawnMarker)]: _marker, ...unmarked } = storedFiles;
      const response = yield* fetchWith(makeFakeDownloads(unmarked).downloads, "/download");
      assert.strictEqual(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
      assert.include(response.headers.get("content-security-policy") ?? "", "script-src 'self'");
      assert.strictEqual(response.headers.get("cache-control"), "no-store");
      const html = yield* textOf(response);
      assert.include(html, `Version ${version}`);
      for (const chip of macChips) {
        assert.include(html, `href="${macPath(macReleaseFiles.diskImage(version, chip))}"`);
      }
      assert.include(html, "Apple silicon");
      assert.include(html, "Intel");
      assert.include(html, '<script type="module" src="/download/script.js"></script>');
      // The theme script and the page's own, both files.
      assert.include(html, '<script src="/sign-in/theme.js"></script>');
      assert.strictEqual(html.split("<script").length - 1, 2);
      assert.include(html, 'id="theme-picker"');
      assert.notInclude(html, "style=");
      // Both rows start plain; the script marks this Mac's where the browser says.
      assert.include(html, ">This Mac</span>");
      assert.notInclude(html, "download suggested");
      assert.include(
        html,
        "Not sure which Mac you have? Open the Apple menu, then About This Mac.",
      );
    }),
  );

  it.effect("serves its script with the pages' headers", () =>
    Effect.gen(function* () {
      const response = yield* fetchStored("/download/script.js");
      assert.strictEqual(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /^text\/javascript/);
      assert.include(yield* textOf(response), "getHighEntropyValues");
    }),
  );

  it.effect("asks for the marker of the version the feed names", () =>
    Effect.gen(function* () {
      const { downloads, keysAsked } = makeFakeDownloads({
        [macBucketKeyOf(macUpdateFeedFile)]: fakeFile(feedText, '"feed"'),
      });
      const response = yield* fetchWith(downloads, "/download");
      assert.strictEqual(response.status, 200);
      assert.include(yield* textOf(response), `Version ${version}`);
      assert.deepStrictEqual(keysAsked, [
        macBucketKeyOf(macUpdateFeedFile),
        macBucketKeyOf(withdrawnMarker),
        macBucketKeyOf(macReleaseNotesFile),
      ]);
    }),
  );

  it.effect("says no download is available when there is no feed or it names no version", () =>
    Effect.gen(function* () {
      for (const files of [
        {},
        { [macBucketKeyOf(macUpdateFeedFile)]: fakeFile("version: <b>1.0.0</b>\n", '"x"') },
        // A withdrawal stopped after its markers, or a version marked while live.
        storedFiles,
      ]) {
        const response = yield* fetchWith(makeFakeDownloads(files).downloads, "/download");
        assert.strictEqual(response.status, 200);
        const html = yield* textOf(response);
        assert.include(html, "No download is available right now.");
        assert.notInclude(html, ".dmg");
        assert.notInclude(html, "<script");
        assert.notInclude(html, "theme-picker");
        assert.notInclude(html, "<b>");
      }
    }),
  );

  it.effect("answers 503 with the page when the feed or the marker cannot be read", () =>
    Effect.gen(function* () {
      const response = yield* fetchWith(failingDownloads, "/download");
      assert.strictEqual(response.status, 503);
      assert.include(yield* textOf(response), "Downloads are not available right now.");

      const markerUnreadable = Downloads.of(
        Option.some({
          stat: () => Effect.fail(new DownloadsUnavailable()),
          read: () => Effect.fail(new DownloadsUnavailable()),
          readText: () => Effect.succeedSome(feedText),
        }),
      );
      const noMarker = yield* fetchWith(markerUnreadable, "/download");
      assert.strictEqual(noMarker.status, 503);
      assert.notInclude(yield* textOf(noMarker), ".dmg");
    }),
  );

  it.effect("answers 503 with the page, reading nothing, when the feed is over the ceiling", () =>
    Effect.gen(function* () {
      const huge = `version: ${version}\n${"#".repeat(macFeedMaxBytes)}\n`;
      const response = yield* fetchWith(
        makeFakeDownloads({ [macBucketKeyOf(macUpdateFeedFile)]: fakeFile(huge, '"huge"') })
          .downloads,
        "/download",
      );
      assert.strictEqual(response.status, 503);
      assert.notInclude(yield* textOf(response), ".dmg");
    }),
  );
});

describe("a server without downloads (Downloads.none)", () => {
  it.effect("answers the root, page, script and every file with the plain 404", () =>
    Effect.gen(function* () {
      for (const path of [
        "/",
        "/download",
        "/download/script.js",
        "/download/release-notes",
        macPath(macUpdateFeedFile),
        macPath(macReleaseNotesFile),
      ]) {
        const response = yield* fetchWith(Downloads.none, path);
        assert.strictEqual(response.status, 404, path);
        assert.strictEqual(yield* textOf(response), "Not found");
      }
    }),
  );
});

/** A release of the published notes. */
const noteOf = (releaseVersion: string, changes: Partial<Record<string, unknown>> = {}) => ({
  version: releaseVersion,
  date: "2026-11-29",
  headline: `What ${releaseVersion} brings`,
  changes: [`A change in ${releaseVersion}`],
  fixed: [],
  ...changes,
});

/** The published notes holding `releases`, newest first. */
const notesFile = (...releases: ReadonlyArray<unknown>) =>
  fakeFile(JSON.stringify({ version: 1, releases }), '"notes"');

/** The stored files without the marker, so the feed's version is offered, and with `notes`. */
const offeredWith = (notes: FakeFile | undefined) => {
  const { [macBucketKeyOf(withdrawnMarker)]: _marker, ...unmarked } = storedFiles;
  return notes === undefined
    ? unmarked
    : { ...unmarked, [macBucketKeyOf(macReleaseNotesFile)]: notes };
};

const storedNotes = notesFile(
  noteOf("1.3.0", { headline: "Not live yet" }),
  noteOf(version, { fixed: ["A fix in 1.2.3"] }),
  noteOf("1.2.2", { date: null }),
);

describe("GET /download/mac/release-notes.json", () => {
  it.effect("serves the release notes as JSON for no cache to keep, unchanged", () =>
    Effect.gen(function* () {
      const response = yield* fetchWith(
        makeFakeDownloads(offeredWith(storedNotes)).downloads,
        macPath(macReleaseNotesFile),
      );
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers.get("content-type"), "application/json; charset=utf-8");
      assert.strictEqual(response.headers.get("cache-control"), neverKept);
      assert.strictEqual(response.headers.get("accept-ranges"), "none");
      assert.isNull(response.headers.get("content-disposition"));
      assert.strictEqual(yield* textOf(response), new TextDecoder().decode(storedNotes.bytes));
    }),
  );

  it.effect("answers 404 while none is published, and 503 for one over the ceiling", () =>
    Effect.gen(function* () {
      const missing = yield* fetchWith(
        makeFakeDownloads(offeredWith(undefined)).downloads,
        macPath(macReleaseNotesFile),
      );
      assert.strictEqual(missing.status, 404);
      assert.strictEqual(missing.headers.get("cache-control"), neverKept);

      const { downloads, bodiesRead } = makeFakeDownloads(
        offeredWith(fakeFile("x".repeat(macReleaseNotesMaxBytes + 1), '"big"')),
      );
      const oversized = yield* fetchWith(downloads, macPath(macReleaseNotesFile));
      assert.strictEqual(oversized.status, 503);
      assert.deepStrictEqual(bodiesRead, []);
    }),
  );
});

describe("the release notes on the download page", () => {
  it.effect("says what is new in the version offered, with a link to every release's notes", () =>
    Effect.gen(function* () {
      const response = yield* fetchWith(
        makeFakeDownloads(offeredWith(storedNotes)).downloads,
        "/download",
      );
      assert.strictEqual(response.status, 200);
      const html = yield* textOf(response);
      assert.include(html, `New in ${version}`);
      assert.include(html, `What ${version} brings`);
      assert.match(html, /<a [^>]*href="\/download\/release-notes"[^>]*>All release notes<\/a>/);
      assert.notInclude(html, "Not live yet");
      assert.notInclude(html, "style=");
    }),
  );

  it.effect(
    "is exactly as without notes when they are missing, unreadable or lack the version",
    () =>
      Effect.gen(function* () {
        const plain = yield* textOf(
          yield* fetchWith(makeFakeDownloads(offeredWith(undefined)).downloads, "/download"),
        );
        for (const notes of [
          fakeFile("{not json", '"bad"'),
          fakeFile("x".repeat(macReleaseNotesMaxBytes + 1), '"big"'),
          notesFile(noteOf(version, { headline: "<script>alert(1)</script>" })),
          notesFile(noteOf("1.2.2")),
          fakeFile(JSON.stringify({ version: 2, releases: [noteOf(version)] }), '"v2"'),
        ]) {
          const response = yield* fetchWith(
            makeFakeDownloads(offeredWith(notes)).downloads,
            "/download",
          );
          assert.strictEqual(response.status, 200);
          assert.strictEqual(yield* textOf(response), plain);
        }
      }),
  );

  it.effect("escapes the notes' text", () =>
    Effect.gen(function* () {
      const notes = notesFile(noteOf(version, { headline: `Tom & Jerry's "quotes"` }));
      const html = yield* textOf(
        yield* fetchWith(makeFakeDownloads(offeredWith(notes)).downloads, "/download"),
      );
      assert.include(html, "Tom &amp; Jerry&#39;s &quot;quotes&quot;");
    }),
  );
});

describe("GET /download/release-notes", () => {
  it.effect(
    "lists every release up to the version offered, newest first, with its day and fixes",
    () =>
      Effect.gen(function* () {
        const response = yield* fetchWith(
          makeFakeDownloads(offeredWith(storedNotes)).downloads,
          "/download/release-notes",
        );
        assert.strictEqual(response.status, 200);
        assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
        assert.strictEqual(response.headers.get("cache-control"), "no-store");
        assert.include(response.headers.get("content-security-policy") ?? "", "default-src 'none'");
        const html = yield* textOf(response);
        assert.include(html, "<h1>Release notes</h1>");
        assert.notInclude(html, "Zeke 1.3.0");
        assert.notInclude(html, "Not live yet");
        assert.isBelow(html.indexOf(`Zeke ${version}`), html.indexOf("Zeke 1.2.2"));
        assert.match(html, /<time [^>]*datetime="2026-11-29"[^>]*>29 Nov 2026<\/time>/);
        assert.include(html, `A change in ${version}`);
        assert.match(html, /<h3[^>]*>Fixed<\/h3>/);
        assert.include(html, "A fix in 1.2.3");
        // No script, inline style or picker: it follows the system.
        assert.notInclude(html, "<script");
        assert.notInclude(html, "style=");
      }),
  );

  it.effect("says there are none without notes, or without a version offered", () =>
    Effect.gen(function* () {
      for (const files of [
        offeredWith(undefined),
        offeredWith(notesFile(noteOf(version, { headline: "<script>alert(1)</script>" }))),
        // The feed's version is withdrawn.
        { ...storedFiles, [macBucketKeyOf(macReleaseNotesFile)]: storedNotes },
      ]) {
        const response = yield* fetchWith(
          makeFakeDownloads(files).downloads,
          "/download/release-notes",
        );
        assert.strictEqual(response.status, 200);
        const html = yield* textOf(response);
        assert.include(html, "No release notes are available right now.");
        assert.notInclude(html, "<script>alert");
        assert.notInclude(html, "<article");
      }
    }),
  );

  it.effect("answers 503 when the feed cannot be read", () =>
    Effect.gen(function* () {
      const response = yield* fetchWith(failingDownloads, "/download/release-notes");
      assert.strictEqual(response.status, 503);
      assert.include(yield* textOf(response), "Release notes are not available right now.");
    }),
  );
});
