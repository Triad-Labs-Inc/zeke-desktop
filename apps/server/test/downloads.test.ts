import { assert, describe, it } from "@effect/vitest";
import { macChips, macReleaseFiles, macUpdateFeedFile } from "@zeke/shared";
import { Effect, Option } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import { Auth } from "../src/Auth.ts";
import { Channels } from "../src/Channels.ts";
import { Conversations } from "../src/Conversations.ts";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";
import { Downloads, DownloadsUnavailable, type StoredFileRead } from "../src/Downloads.ts";
import { requestedRangeOf, spanOf } from "../src/downloads/byteRanges.ts";
import {
  bucketKeyOf,
  downloadFileKindOf,
  versionedNamePrefix,
  versionOfFeed,
} from "../src/downloads/downloadFiles.ts";
import { handleRequest } from "../src/handleRequest.ts";
import { Invites } from "../src/Invites.ts";
import { Members } from "../src/Members.ts";
import { Messages } from "../src/Messages.ts";
import { Rooms } from "../src/Rooms.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { Workspaces } from "../src/Workspaces.ts";

const version = "1.2.3";
const diskImage = macReleaseFiles.diskImage(version, "arm64");
const updateArchive = macReleaseFiles.updateArchive(version, "x64");
const feedCopy = macReleaseFiles.feedCopy(version);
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
 * An in-memory `Downloads` that keeps the keys it was asked for. Its
 * conditions are the two that matter here: `If-None-Match` and `If-Match`
 * against the one entity tag.
 */
const makeFakeDownloads = (files: Readonly<Record<string, FakeFile>>) => {
  const keysRead: Array<string> = [];
  const fileAt = (key: string) => {
    keysRead.push(key);
    return Option.fromNullishOr(files[key]);
  };
  const downloads = Downloads.of({
    available: true,
    sizeOf: (key) => Effect.succeed(Option.map(fileAt(key), (file) => file.bytes.length)),
    read: (key, { conditions, span }) =>
      Effect.sync((): StoredFileRead => {
        const file = fileAt(key);
        if (Option.isNone(file)) {
          return { outcome: "missing" };
        }
        const { bytes, etag } = file.value;
        const ifNoneMatch = conditions.get("if-none-match");
        const ifMatch = conditions.get("if-match");
        if (
          (ifNoneMatch !== null && ifNoneMatch === etag) ||
          (ifMatch !== null && ifMatch !== etag)
        ) {
          return { outcome: "preconditionFailed", etag };
        }
        const body =
          span === undefined ? bytes : bytes.subarray(span.offset, span.offset + span.length);
        return { outcome: "found", etag, size: bytes.length, body: streamOf(body) };
      }),
    readText: (key) =>
      Effect.succeed(Option.map(fileAt(key), (file) => new TextDecoder().decode(file.bytes))),
  });
  return { downloads, keysRead };
};

const storedFiles = {
  [bucketKeyOf(macUpdateFeedFile)]: fakeFile(feedText, '"feed"'),
  [bucketKeyOf(diskImage)]: fakeFile(diskImageBytes, '"dmg"'),
  [bucketKeyOf(updateArchive)]: fakeFile("zip bytes", '"zip"'),
  [bucketKeyOf(feedCopy)]: fakeFile(feedText, '"copy"'),
};

/** A store that fails every read. */
const failingDownloads = Downloads.of({
  available: true,
  sizeOf: () => Effect.fail(new DownloadsUnavailable()),
  read: () => Effect.fail(new DownloadsUnavailable()),
  readText: () => Effect.fail(new DownloadsUnavailable()),
});

/** The Worker's handler with `downloads` and no database. */
const fetchWith = (downloads: Downloads["Service"], path: string, init?: RequestInit) =>
  Effect.promise(() =>
    HttpEffect.toWebHandler(
      handleRequest.pipe(
        Effect.provideService(DatabaseHealth, DatabaseHealth.none),
        Effect.provideService(Auth, Auth.unavailable),
        Effect.provideService(Workspaces, Workspaces.unavailable),
        Effect.provideService(Members, Members.unavailable),
        Effect.provideService(Invites, Invites.unavailable),
        Effect.provideService(Channels, Channels.unavailable),
        Effect.provideService(Conversations, Conversations.unavailable),
        Effect.provideService(Messages, Messages.unavailable),
        Effect.provideService(RoutingNotes, RoutingNotes.unavailable),
        Effect.provideService(Rooms, Rooms.unavailable),
        Effect.provideService(Downloads, downloads),
      ),
    )(new Request(`https://server.example${path}`, init)),
  );

/** Fetches from a fake store holding {@link storedFiles}. */
const fetchStored = (path: string, init?: RequestInit) =>
  fetchWith(makeFakeDownloads(storedFiles).downloads, path, init);

const textOf = (response: Response) => Effect.promise(() => response.text());

const macPath = (name: string) => `/download/mac/${name}`;

describe("downloadFileKindOf", () => {
  it("accepts the feed and every name the release gives a version", () => {
    for (const release of ["1.2.3", "0.0.1", "10.20.30", "1.0.0-beta.1", "2.0.0-rc-1"]) {
      const names = [
        ...macChips.map((chip) => macReleaseFiles.diskImage(release, chip)),
        ...macChips.map((chip) => macReleaseFiles.updateArchive(release, chip)),
        macReleaseFiles.feedCopy(release),
      ];
      for (const name of names) {
        assert.isDefined(downloadFileKindOf(name), name);
        assert.isTrue(name.startsWith(versionedNamePrefix), name);
      }
    }
    assert.isDefined(downloadFileKindOf(macUpdateFeedFile));
    assert.isFalse(macUpdateFeedFile.startsWith(versionedNamePrefix));
  });

  it("refuses every other name", () => {
    for (const name of [
      "",
      "Zeke-.dmg",
      "Zeke--arm64.dmg",
      "Zeke-1.2-arm64.dmg",
      "Zeke-01.2.3-arm64.dmg",
      "Zeke-1.2.3+build.1-arm64.dmg",
      "Zeke-1.2.3-ppc.dmg",
      "Zeke-1.2.3-arm64.DMG",
      "zeke-1.2.3-arm64.dmg",
      "Zeke-1.2.3-arm64.dmg.part",
      "Zeke-1.2.3-arm64.zip",
      "Zeke-1.2.3-arm64.yml",
      "Zeke-1.2.3-mac.zip",
      "latest-mac.yml.bak",
      "latest.yml",
      "../latest-mac.yml",
      "..%2Flatest-mac.yml",
      "Zeke-%2E%2E-arm64.dmg",
      "Zeke-1.2.3/../x-arm64.dmg",
      "Zeke-1.2.3\\..\\x-arm64.dmg",
      "Zeke-1.2.3 -arm64.dmg",
    ]) {
      assert.isUndefined(downloadFileKindOf(name), name);
    }
  });
});

describe("versionOfFeed", () => {
  it("reads the top-level version, quoted or not", () => {
    assert.strictEqual(versionOfFeed(feedText), version);
    assert.strictEqual(versionOfFeed("version: '1.0.0-beta.2'\n"), "1.0.0-beta.2");
    assert.strictEqual(versionOfFeed('path: x\nversion: "3.0.0"\n'), "3.0.0");
  });

  it("finds nothing in a feed without a strict version on its own line", () => {
    for (const text of [
      "",
      "files:\n  version: 1.0.0\n",
      "version: 1.0\n",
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
      assert.strictEqual(
        response.headers.get("cache-control"),
        "public, max-age=31536000, immutable",
      );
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
      assert.strictEqual(feed.headers.get("cache-control"), "no-store");
      assert.strictEqual(feed.headers.get("accept-ranges"), "none");
      assert.isNull(feed.headers.get("content-disposition"));
    }),
  );

  it.effect("answers HEAD with the headers of GET and no body", () =>
    Effect.gen(function* () {
      const response = yield* fetchStored(macPath(diskImage), { method: "HEAD" });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers.get("content-length"), "10");
      assert.strictEqual(response.headers.get("etag"), '"dmg"');
      assert.strictEqual(yield* textOf(response), "");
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
      assert.strictEqual(response.headers.get("cache-control"), "no-store");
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
    }),
  );

  it.effect("answers 404 for an accepted name with no file", () =>
    Effect.gen(function* () {
      const missing = macReleaseFiles.diskImage("9.9.9", "x64");
      const response = yield* fetchStored(macPath(missing));
      assert.strictEqual(response.status, 404);
      const ranged = yield* fetchStored(macPath(missing), { headers: { range: "bytes=0-1" } });
      assert.strictEqual(ranged.status, 404);
    }),
  );

  it.effect("answers any other name or path with 404 without asking the store", () =>
    Effect.gen(function* () {
      const { downloads, keysRead } = makeFakeDownloads(storedFiles);
      for (const path of [
        "/download/mac/",
        "/download/mac/latest.yml",
        "/download/mac/x/latest-mac.yml",
        "/download/mac/..%2Flatest-mac.yml",
        `/download/mac/${diskImage}%2F`,
        `/download/mac/${diskImage}/`,
        "/download/mac/%2e%2e/latest-mac.yml",
      ]) {
        const response = yield* fetchWith(downloads, path);
        assert.strictEqual(response.status, 404, path);
      }
      assert.deepStrictEqual(keysRead, []);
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

  it.effect("answers 503 when the store fails", () =>
    Effect.gen(function* () {
      const response = yield* fetchWith(failingDownloads, macPath(diskImage));
      assert.strictEqual(response.status, 503);
      assert.strictEqual(response.headers.get("cache-control"), "no-store");
    }),
  );
});

describe("GET /download", () => {
  it.effect("offers the disk image of each chip for the version the feed names", () =>
    Effect.gen(function* () {
      const response = yield* fetchStored("/download");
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
      assert.strictEqual(html.split("<script").length - 1, 1);
      assert.notInclude(html, "style=");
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

  it.effect("says no download is available when there is no feed or it names no version", () =>
    Effect.gen(function* () {
      for (const files of [
        {},
        { [bucketKeyOf(macUpdateFeedFile)]: fakeFile("version: <b>1.0.0</b>\n", '"x"') },
      ]) {
        const response = yield* fetchWith(makeFakeDownloads(files).downloads, "/download");
        assert.strictEqual(response.status, 200);
        const html = yield* textOf(response);
        assert.include(html, "No download is available yet.");
        assert.notInclude(html, "<script");
        assert.notInclude(html, "<b>");
      }
    }),
  );

  it.effect("answers 503 with the page when the feed cannot be read", () =>
    Effect.gen(function* () {
      const response = yield* fetchWith(failingDownloads, "/download");
      assert.strictEqual(response.status, 503);
      assert.include(yield* textOf(response), "Downloads are not available right now.");
    }),
  );
});

describe("a server without downloads (Downloads.unavailable)", () => {
  it.effect("answers the page, its script and every file with the plain 404", () =>
    Effect.gen(function* () {
      for (const path of ["/download", "/download/script.js", macPath(macUpdateFeedFile)]) {
        const response = yield* fetchWith(Downloads.unavailable, path);
        assert.strictEqual(response.status, 404, path);
        assert.strictEqual(yield* textOf(response), "Not found");
      }
    }),
  );
});
