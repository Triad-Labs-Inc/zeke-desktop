import {
  macFeedMaxBytes,
  macUpdateArchiveMaxBytes,
  macUpdateFeedUrl,
} from "@zeke/shared/desktopDownloads";
import plist from "plist";
import { describe, expect, it } from "vitest";
import { appId } from "../src/main/appIdentity.ts";
import {
  executableEntry,
  expandsWithinLimits,
  hasAnnouncedSize,
  holdsOnlyTheApp,
  isAcceptable,
  isAnnouncedApp,
  isAnnouncedArchive,
  isArchiveToHandOver,
  isFeedRequest,
  isNewerVersion,
  isSameArchive,
  machOChip,
  maxArchiveEntries,
  maxExpandedSize,
  readAnnouncement,
  readArchiveListing,
  responseLimit,
  startableChips,
  updatesItself,
  withdrawalOf,
} from "../src/main/updates/updateRules.ts";
import { archiveSize, archiveOf, machOHeaders, newerRelease, releaseOf } from "./updatesFakes.ts";

describe("isNewerVersion", () => {
  it("accepts only a strictly newer version", () => {
    expect(isNewerVersion("0.2.0", "0.1.0")).toBe(true);
    expect(isNewerVersion("0.1.1", "0.1.0")).toBe(true);
    expect(isNewerVersion("1.0.0", "0.9.9")).toBe(true);
    expect(isNewerVersion("0.10.0", "0.9.0")).toBe(true);
    expect(isNewerVersion("0.1.0", "0.1.0")).toBe(false);
    expect(isNewerVersion("0.0.9", "0.1.0")).toBe(false);
  });

  // Releases are plain X.Y.Z, and Squirrel.Mac's downgrade check refuses any other form.
  it("refuses a prerelease, offered or running", () => {
    expect(isNewerVersion("0.2.0-beta.1", "0.1.0")).toBe(false);
    expect(isNewerVersion("0.2.0", "0.2.0-beta.1")).toBe(false);
  });

  it("refuses anything that is not a version written in full", () => {
    for (const candidate of [
      "",
      "9",
      "1.2",
      "v9.9.9",
      "=9.9.9",
      " 9.9.9",
      "9.9.9+build",
      "09.9.9",
      "latest",
    ]) {
      expect(isNewerVersion(candidate, "0.1.0")).toBe(false);
    }
    expect(isNewerVersion("9.9.9", "not a version")).toBe(false);
  });
});

describe("isFeedRequest", () => {
  it("lets electron-updater fetch the feed, an update archive and a withdrawal marker", () => {
    expect(isFeedRequest(`${macUpdateFeedUrl}/latest-mac.yml?noCache=1jf0s2`)).toBe(true);
    expect(isFeedRequest(`${macUpdateFeedUrl}/Zeke-0.2.0-arm64-mac.zip`)).toBe(true);
    expect(isFeedRequest(`${macUpdateFeedUrl}/Zeke-0.2.0-withdrawn`)).toBe(true);
  });

  // A redirect is a new request, and meets the same refusal.
  it("cancels anything else", () => {
    const allowed = [
      "https://evil.example/download/mac/Zeke-0.2.0-arm64-mac.zip",
      "http://work.zeke.so/download/mac/Zeke-0.2.0-arm64-mac.zip",
      "https://work.zeke.so/download/Zeke-0.2.0-arm64-mac.zip",
      "https://work.zeke.so/download/mac/older/Zeke.zip",
      "https://work.zeke.so/download/mac/older/Zeke-0.2.0-arm64-mac.zip",
      "https://work.zeke.so/download/mac/",
      "https://work.zeke.so/download/mac/Zeke-0.2.0-arm64.dmg",
      "https://work.zeke.so/download/mac/Zeke-0.2.0-mac.yml",
      // The app fetches the release notes itself, never through electron-updater.
      "https://work.zeke.so/download/mac/release-notes.json",
      "https://work.zeke.so/download/mac/Zeke-0.2.0%2Darm64-mac.zip",
      "https://work.zeke.so/download/mac/zeke-0.2.0-arm64-mac.zip",
      "https://work.zeke.so/download/mac/Zeke-0.2.0-arm64-mac.zip#part",
      "https://work.zeke.so/api/me",
      "http://127.0.0.1:52000/update.zip",
      "file:///Applications/Zeke.app",
      "Zeke-0.2.0-arm64-mac.zip",
      "",
    ].filter((url) => isFeedRequest(url));
    expect(allowed).toEqual([]);
  });
});

describe("readAnnouncement", () => {
  it("reads the version and every file the feed names", () => {
    expect(
      readAnnouncement({
        version: "0.2.0",
        files: [
          { url: "Zeke-0.2.0-arm64-mac.zip", sha512: "x", size: 1 },
          { url: "Zeke-0.2.0-x64-mac.zip", sha512: "y" },
        ],
        path: "Zeke-0.2.0-arm64-mac.zip",
        sha512: "z",
        releaseDate: "2026-11-29",
      }),
    ).toEqual({
      version: "0.2.0",
      files: [
        { url: "Zeke-0.2.0-arm64-mac.zip", sha512: "x", size: 1 },
        { url: "Zeke-0.2.0-x64-mac.zip", sha512: "y", size: undefined },
        { url: "Zeke-0.2.0-arm64-mac.zip", sha512: "z", size: undefined },
      ],
    });
  });

  it("refuses another shape", () => {
    for (const info of [null, "0.2.0", { version: 2 }, { version: "0.2.0", files: [{ url: 7 }] }]) {
      expect(readAnnouncement(info)).toBeUndefined();
    }
  });

  // electron-updater sends the size as a Content-Length, where anything else throws.
  it("refuses a size that is not a byte count", () => {
    for (const size of [-1, 1.5, "12", null, Number.NaN, Infinity, 2 ** 60]) {
      const info = { version: "0.2.0", files: [{ url: "Zeke-0.2.0-arm64-mac.zip", size }] };
      expect(readAnnouncement(info)).toBeUndefined();
    }
  });
});

describe("hasAnnouncedSize", () => {
  it("accepts the file electron-updater chose at the size the feed gives it", () => {
    expect(hasAnnouncedSize(newerRelease, "Zeke-0.2.0-arm64-mac.zip", 116_681_288)).toBe(true);
    expect(hasAnnouncedSize(newerRelease, "Zeke-0.2.0-x64-mac.zip", 124_027_174)).toBe(true);
  });

  it("refuses another size, or a file the feed never named", () => {
    expect(hasAnnouncedSize(newerRelease, "Zeke-0.2.0-arm64-mac.zip", 124_027_174)).toBe(false);
    expect(hasAnnouncedSize(newerRelease, "Zeke-0.3.0-arm64-mac.zip", 116_681_288)).toBe(false);
  });

  it("finds the file only by the very name the feed gives it", () => {
    const announcement = {
      version: "0.2.0",
      files: [{ url: "./Zeke-0.2.0-arm64-mac.zip", sha512: "x", size: 5 }],
    };
    expect(hasAnnouncedSize(announcement, "Zeke-0.2.0-arm64-mac.zip", 5)).toBe(false);
  });

  it("refuses a file named without a size, or named twice", () => {
    const noSize = {
      ...newerRelease,
      files: newerRelease.files.map((file) => ({ ...file, size: undefined })),
    };
    expect(hasAnnouncedSize(noSize, "Zeke-0.2.0-arm64-mac.zip", archiveSize)).toBe(false);
    const twice = { ...newerRelease, files: [...newerRelease.files, newerRelease.files[0]!] };
    expect(hasAnnouncedSize(twice, "Zeke-0.2.0-arm64-mac.zip", archiveSize)).toBe(false);
  });
});

/** Response headers declaring `length`. */
const withLength = (length: string) => ({ "Content-Length": [length] });

/** A `GET` answered 200 for `url`, with `headers`. */
const answerTo = (url: string, headers: Record<string, ReadonlyArray<string>>) => ({
  url,
  method: "GET",
  statusCode: 200,
  headers,
});

describe("responseLimit", () => {
  const archiveUrl = `${macUpdateFeedUrl}/Zeke-0.2.0-arm64-mac.zip`;
  const feedUrl = `${macUpdateFeedUrl}/latest-mac.yml?noCache=1`;
  const markerUrl = `${macUpdateFeedUrl}/Zeke-0.2.0-withdrawn`;

  describe("while an archive downloads", () => {
    it("receives an archive declaring a length within its announced size, up to that size", () => {
      for (const headers of [
        withLength("116681288"),
        { "content-length": ["1000"] },
        { ...withLength("1000"), "Content-Encoding": ["identity"] },
      ]) {
        expect(responseLimit(answerTo(archiveUrl, headers), newerRelease)).toBe(archiveSize);
      }
      expect(
        responseLimit(
          answerTo(`${macUpdateFeedUrl}/Zeke-0.2.0-x64-mac.zip`, withLength("1000")),
          newerRelease,
        ),
      ).toBe(124_027_174);
    });

    it("refuses an archive with no length, a longer one, one not a byte count, or encoded", () => {
      for (const headers of [
        {},
        withLength("116681289"),
        withLength("124027174"),
        withLength("-1"),
        withLength("1e9"),
        withLength(""),
        { "Content-Length": ["1000", "1000"] },
        { "Content-Length": ["1000"], "content-length": ["1000"] },
        { ...withLength("1000"), "Content-Encoding": ["gzip"] },
      ]) {
        expect(responseLimit(answerTo(archiveUrl, headers), newerRelease)).toBeUndefined();
      }
    });

    it("refuses an archive the announcement names twice, or without a size", () => {
      const twice = { ...newerRelease, files: [...newerRelease.files, newerRelease.files[0]!] };
      expect(responseLimit(answerTo(archiveUrl, withLength("1000")), twice)).toBeUndefined();
      const noSize = {
        ...newerRelease,
        files: newerRelease.files.map((file) => ({ ...file, size: undefined })),
      };
      expect(responseLimit(answerTo(archiveUrl, withLength("1000")), noSize)).toBeUndefined();
    });

    // Nothing else of the session runs during a download, so anything else is a stray.
    it("refuses every response for a file the announcement does not name", () => {
      for (const url of [
        feedUrl,
        markerUrl,
        `${macUpdateFeedUrl}/Zeke-0.3.0-arm64-mac.zip`,
        `${macUpdateFeedUrl}/zeke-0.2.0-arm64-mac.zip`,
        "https://evil.example/download/mac/Zeke-0.2.0-arm64-mac.zip",
        "not a url",
      ]) {
        expect(responseLimit(answerTo(url, withLength("10")), newerRelease)).toBeUndefined();
      }
    });

    // electron-updater would fetch the name trimmed, and nothing would match it.
    it("refuses the response for a file whose announced name the address normalised", () => {
      const untrimmed = {
        ...newerRelease,
        files: [{ url: "Zeke-0.2.0-arm64-mac.zip ", sha512: "x", size: archiveSize }],
      };
      expect(
        responseLimit(answerTo(archiveUrl, withLength("5000000000")), untrimmed),
      ).toBeUndefined();
    });
  });

  describe("while no archive downloads", () => {
    it("receives the feed, or its 404, declaring a length within the catalogue's ceiling", () => {
      for (const length of ["496", String(macFeedMaxBytes)]) {
        expect(responseLimit(answerTo(feedUrl, withLength(length)), undefined)).toBe(
          macFeedMaxBytes,
        );
      }
      expect(
        responseLimit({ ...answerTo(feedUrl, withLength("9")), statusCode: 404 }, undefined),
      ).toBe(macFeedMaxBytes);
    });

    it("refuses a feed with no length, a longer one, or encoded", () => {
      for (const headers of [
        {},
        withLength(String(macFeedMaxBytes + 1)),
        { ...withLength("100"), "content-encoding": ["br"] },
      ]) {
        expect(responseLimit(answerTo(feedUrl, headers), undefined)).toBeUndefined();
      }
      expect(
        responseLimit({ ...answerTo(feedUrl, {}), statusCode: 404 }, undefined),
      ).toBeUndefined();
    });

    // The server answers a marker's HEAD as a whole GET without the body.
    it("receives a marker's HEAD, or a bodiless answer, whatever length it declares", () => {
      for (const response of [
        { ...answerTo(markerUrl, {}), method: "HEAD", statusCode: 404 },
        { ...answerTo(markerUrl, withLength("9")), method: "HEAD", statusCode: 404 },
        { ...answerTo(markerUrl, withLength("1000000")), method: "HEAD" },
        { ...answerTo(feedUrl, {}), statusCode: 304 },
      ]) {
        expect(responseLimit(response, undefined)).toBe(macFeedMaxBytes);
      }
    });

    it("refuses a marker's GET over the ceiling, and every archive", () => {
      expect(
        responseLimit(answerTo(markerUrl, withLength(String(macFeedMaxBytes + 1))), undefined),
      ).toBeUndefined();
      for (const response of [
        answerTo(archiveUrl, withLength("1000")),
        { ...answerTo(archiveUrl, {}), method: "HEAD" },
      ]) {
        expect(responseLimit(response, undefined)).toBeUndefined();
      }
    });
  });
});

describe("isSameArchive", () => {
  const fileName = "Zeke-0.2.0-arm64-mac.zip";

  it("confirms the same version naming the same file, hash and size", () => {
    expect(isSameArchive(newerRelease, releaseOf("0.2.0"), fileName)).toBe(true);
  });

  it("refuses another version, other bytes under the same name, or the file gone", () => {
    const withArm64 = (change: object) => ({
      ...newerRelease,
      files: newerRelease.files.map((file) =>
        file.url === fileName ? { ...file, ...change } : file,
      ),
    });
    expect(isSameArchive(newerRelease, releaseOf("0.3.0"), fileName)).toBe(false);
    expect(isSameArchive(newerRelease, withArm64({ sha512: "other" }), fileName)).toBe(false);
    expect(isSameArchive(newerRelease, withArm64({ size: 1 }), fileName)).toBe(false);
    expect(isSameArchive(newerRelease, withArm64({ url: "Other.zip" }), fileName)).toBe(false);
  });

  it("refuses a file named twice, or without a hash", () => {
    const twice = { ...newerRelease, files: [...newerRelease.files, newerRelease.files[0]!] };
    expect(isSameArchive(newerRelease, twice, fileName)).toBe(false);
    const noHash = {
      ...newerRelease,
      files: newerRelease.files.map((file) => ({ ...file, sha512: undefined })),
    };
    expect(isSameArchive(noHash, noHash, fileName)).toBe(false);
  });
});

describe("isAnnouncedArchive", () => {
  const app = { appName: "Zeke", appId, startableChips: ["arm64"] as const };
  const archive = {
    fileName: "Zeke-0.2.0-arm64-mac.zip",
    size: archiveSize,
    contents: archiveOf("0.2.0"),
  };

  it("accepts the announced app, at its size, for a chip this run starts", () => {
    expect(isAnnouncedArchive(newerRelease, archive, app)).toBe(true);
  });

  it("refuses when any one part fails", () => {
    for (const [changed, run] of [
      [{ ...archive, size: 1 }, app],
      [{ ...archive, fileName: "Other.zip" }, app],
      [{ ...archive, contents: archiveOf("0.2.0", ["Zeke.app/../evil"]) }, app],
      [{ ...archive, contents: archiveOf("0.1.0") }, app],
      [{ ...archive, contents: archiveOf("0.2.0", [], machOHeaders.x64) }, app],
      [
        {
          ...archive,
          contents: {
            ...archive.contents,
            entries: [
              ...archive.contents.entries,
              { name: "Zeke.app/Contents/Resources/huge", size: maxExpandedSize },
            ],
          },
        },
        app,
      ],
      [archive, { ...app, appId: "com.example.other" }],
      [archive, { ...app, startableChips: ["x64"] as const }],
    ] as const) {
      expect(isAnnouncedArchive(newerRelease, changed, run)).toBe(false);
    }
  });
});

describe("isArchiveToHandOver", () => {
  const app = { appName: "Zeke", appId, startableChips: ["arm64"] as const };
  const archive = {
    fileName: "Zeke-0.2.0-arm64-mac.zip",
    size: archiveSize,
    contents: archiveOf("0.2.0"),
    sha512: "arm64-0.2.0",
  };

  it("accepts the archive confirmed, still with its announced SHA-512 and contents", () => {
    expect(isArchiveToHandOver(newerRelease, archive, app)).toBe(true);
  });

  it("refuses other bytes, another size, other contents, or an archive named twice", () => {
    expect(isArchiveToHandOver(newerRelease, { ...archive, sha512: "x64-0.2.0" }, app)).toBe(false);
    expect(isArchiveToHandOver(newerRelease, { ...archive, size: 1 }, app)).toBe(false);
    expect(
      isArchiveToHandOver(newerRelease, { ...archive, contents: archiveOf("0.1.5") }, app),
    ).toBe(false);
    const twice = { ...newerRelease, files: [...newerRelease.files, newerRelease.files[0]!] };
    expect(isArchiveToHandOver(twice, archive, app)).toBe(false);
    const noHash = {
      ...newerRelease,
      files: newerRelease.files.map((file) => ({ ...file, sha512: undefined })),
    };
    expect(isArchiveToHandOver(noHash, archive, app)).toBe(false);
  });
});

/** The newer release, its x64 archive announced at `size`. */
const withX64Size = (size: number | undefined) => ({
  ...newerRelease,
  files: newerRelease.files.map((file) => (file.url.includes("x64") ? { ...file, size } : file)),
});

describe("isAcceptable", () => {
  const announcement = newerRelease;

  it("accepts a newer version whose every file is one of its update archives", () => {
    expect(isAcceptable(announcement, "0.1.0")).toBe(true);
  });

  it("refuses an older or equal version, a foreign file, or no file", () => {
    expect(isAcceptable(announcement, "0.2.0")).toBe(false);
    expect(isAcceptable(announcement, "0.3.0")).toBe(false);
    expect(
      isAcceptable(
        {
          ...announcement,
          files: [
            ...announcement.files,
            { url: "https://evil.example/x.zip", sha512: undefined, size: undefined },
          ],
        },
        "0.1.0",
      ),
    ).toBe(false);
    expect(isAcceptable({ ...announcement, files: [] }, "0.1.0")).toBe(false);
  });

  it("refuses a file without a size, or larger than any archive the app takes", () => {
    expect(isAcceptable(withX64Size(macUpdateArchiveMaxBytes), "0.1.0")).toBe(true);
    expect(isAcceptable(withX64Size(macUpdateArchiveMaxBytes + 1), "0.1.0")).toBe(false);
    expect(isAcceptable(withX64Size(undefined), "0.1.0")).toBe(false);
  });

  // electron-updater fetches a name as a URL resolves it, so a name in any
  // other form would download under a name no size rule matches.
  it("refuses a file named in any form but the catalogue's name of its archive", () => {
    const accepted = [
      "Zeke-0.2.0-arm64-mac.zip ",
      " Zeke-0.2.0-arm64-mac.zip",
      "Zeke-0.2.0-arm64-mac.zip\t",
      "Zeke-0.2.0-arm64-mac.zip\n",
      "./Zeke-0.2.0-arm64-mac.zip",
      "../mac/Zeke-0.2.0-arm64-mac.zip",
      `${macUpdateFeedUrl}/Zeke-0.2.0-arm64-mac.zip`,
      "Zeke-0.2.0-arm64%2Dmac.zip",
      "Zeke%2D0.2.0-arm64-mac.zip",
      "Zeke-0.2.0-arm64-mac.zip%20",
      "zeke-0.2.0-arm64-mac.zip",
      "Zeke-0.2.0-ARM64-mac.zip",
      "Zeke-0.2.0-arm64-mac.ZIP",
      "Zeke-0.2.0-arm64-mac.zip?download=1",
      "Zeke-0.2.0-arm64-mac.zip#part",
      // Another version's archive, another kind of file, or no catalogue name at all.
      "Zeke-0.3.0-arm64-mac.zip",
      "Zeke-0.2.0-arm64.dmg",
      "Zeke-0.2.0-mac.yml",
      "Zeke-0.2.0-withdrawn",
      "latest-mac.yml",
      "Zeke-App.zip",
      "",
    ].filter((name) =>
      isAcceptable(
        {
          ...announcement,
          files: announcement.files.map((file) =>
            file.url.includes("arm64") ? { ...file, url: name } : file,
          ),
        },
        "0.1.0",
      ),
    );
    expect(accepted).toEqual([]);
  });
});

describe("readArchiveListing", () => {
  // The shape of `unzip -Z -s -T` on macOS, as it lists a built archive.
  const listing = [
    "Archive:  /caches/zeke-updater/pending/Zeke-0.2.0-arm64-mac.zip",
    "Zip file size: 116690728 bytes, number of entries: 4",
    "drwxr-xr-x  6.3 unx        0 bx stor 20261129.080620 Zeke.app/",
    "-rw-r--r--  6.3 unx     1604 bx defN 20261129.080626 Zeke.app/Contents/Info.plist",
    "-rwxr-xr-x  6.3 unx 206261616 bx defN 20261129.080626 Zeke.app/Contents/Frameworks/Electron Framework",
    "-rw-r--r--  6.3 unx        1 tx stor 20261129.080626 Zeke.app/  two spaces^J",
    "4 files, 206263221 bytes uncompressed, 85073628 bytes compressed:  58.8%",
    "",
  ].join("\n");

  it("reads every entry's name, spaces and all, and its declared size", () => {
    expect(readArchiveListing(listing)).toEqual([
      { name: "Zeke.app/", size: 0 },
      { name: "Zeke.app/Contents/Info.plist", size: 1604 },
      { name: "Zeke.app/Contents/Frameworks/Electron Framework", size: 206261616 },
      { name: "Zeke.app/  two spaces^J", size: 1 },
    ]);
  });

  it("refuses a listing whose entry lines are not as many as its header states", () => {
    expect(readArchiveListing(listing.replace("entries: 4", "entries: 5"))).toBeUndefined();
    expect(readArchiveListing(listing.replace(" 1604 bx defN ", " 1604 bx "))).toBeUndefined();
    expect(readArchiveListing(listing.replace(/^Zip file size.*$/m, ""))).toBeUndefined();
    expect(readArchiveListing("")).toBeUndefined();
  });
});

/** An archive entry declaring `size`. */
const entryOfSize = (size: number) => ({ name: "Zeke.app/x", size });

describe("expandsWithinLimits", () => {
  it("accepts up to the most entries and bytes", () => {
    expect(
      expandsWithinLimits(Array.from({ length: maxArchiveEntries }, () => entryOfSize(0))),
    ).toBe(true);
    expect(expandsWithinLimits([entryOfSize(maxExpandedSize - 1), entryOfSize(1)])).toBe(true);
  });

  it("refuses one entry more, or one byte more", () => {
    expect(
      expandsWithinLimits(Array.from({ length: maxArchiveEntries + 1 }, () => entryOfSize(0))),
    ).toBe(false);
    expect(expandsWithinLimits([entryOfSize(maxExpandedSize), entryOfSize(1)])).toBe(false);
  });
});

describe("holdsOnlyTheApp", () => {
  const app = [
    "Zeke.app/",
    "Zeke.app/Contents/",
    "Zeke.app/Contents/Info.plist",
    "Zeke.app/Contents/MacOS/Zeke",
    "Zeke.app/Contents/Resources/app.asar",
  ];

  it("accepts the app alone", () => {
    expect(holdsOnlyTheApp(app, "Zeke")).toBe(true);
  });

  it("refuses anything beside or above the app", () => {
    const accepted = [
      "Other.app/Contents/Info.plist",
      "Zeke.app.evil/x",
      "__MACOSX/Zeke.app/._Info.plist",
      "/Zeke.app/x",
      "Zeke.app/../evil",
      "Zeke.app/Contents/../../evil",
      "Zeke.app/./x",
      "Zeke.app//x",
      "README",
    ].filter((extra) => holdsOnlyTheApp([...app, extra], "Zeke"));
    expect(accepted).toEqual([]);
  });

  // Squirrel.Mac extracts with `ditto` onto a case-insensitive disk, where
  // these would land on one file: unzip's Info.plist might not be the one
  // installed.
  it("refuses two entries that land on the same file of a case-insensitive disk", () => {
    const accepted = [
      "Zeke.app/Contents/info.plist",
      "Zeke.app/Contents/INFO.PLIST",
      "Zeke.app/contents/Info.plist",
      "Zeke.app/CONTENTS/",
      "Zeke.app/Contents/MacOS/zeke",
      "Zeke.app/Contents",
    ].filter((extra) => holdsOnlyTheApp([...app, extra], "Zeke"));
    expect(accepted).toEqual([]);
    // A top-level folder spelt otherwise is outside the app.
    expect(holdsOnlyTheApp([...app, "zeke.app/Contents/Info.plist"], "Zeke")).toBe(false);
  });

  it("refuses two spellings of one name in different Unicode forms", () => {
    const composed = "Zeke.app/Contents/Resources/caf\u00e9.txt";
    const decomposed = "Zeke.app/Contents/Resources/cafe\u0301.txt";
    expect(holdsOnlyTheApp([...app, composed], "Zeke")).toBe(true);
    expect(holdsOnlyTheApp([...app, composed, decomposed], "Zeke")).toBe(false);
  });

  it("refuses a backslash or a control character in a name, raw or as unzip lists it", () => {
    const accepted = [
      "Zeke.app\\Contents\\Info.plist",
      // How `unzip -Z` lists a newline, a ^A, and a DEL or C1 control.
      "Zeke.app/Contents/x^Jy",
      "Zeke.app/Contents/a^Ab",
      "Zeke.app/Contents/del?x",
      "Zeke.app/Contents/Info.plist\u0000",
      "Zeke.app/Contents/Info.plist\r",
      "Zeke.app/Contents/x\u007f",
    ].filter((extra) => holdsOnlyTheApp([...app, extra], "Zeke"));
    expect(accepted).toEqual([]);
  });

  it("needs exactly one Info.plist for the app", () => {
    expect(
      holdsOnlyTheApp(
        app.filter((entry) => !entry.endsWith("Info.plist")),
        "Zeke",
      ),
    ).toBe(false);
    expect(holdsOnlyTheApp([...app, "Zeke.app/Contents/Info.plist"], "Zeke")).toBe(false);
    expect(holdsOnlyTheApp([], "Zeke")).toBe(false);
  });
});

/** An app's `Info.plist` with `fields`. */
const infoPlist = (fields: Record<string, string>) =>
  plist.build({ CFBundleName: "Zeke", ...fields });

describe("isAnnouncedApp", () => {
  it("accepts the announced version of our app", () => {
    expect(
      isAnnouncedApp(
        infoPlist({ CFBundleIdentifier: appId, CFBundleShortVersionString: "0.2.0" }),
        "0.2.0",
        appId,
      ),
    ).toBe(true);
  });

  it("refuses another version, another app, or no plist at all", () => {
    expect(
      isAnnouncedApp(
        infoPlist({ CFBundleIdentifier: appId, CFBundleShortVersionString: "0.1.0" }),
        "0.2.0",
        appId,
      ),
    ).toBe(false);
    expect(
      isAnnouncedApp(
        infoPlist({ CFBundleIdentifier: "com.example.other", CFBundleShortVersionString: "0.2.0" }),
        "0.2.0",
        appId,
      ),
    ).toBe(false);
    expect(isAnnouncedApp(infoPlist({ CFBundleIdentifier: appId }), "0.2.0", appId)).toBe(false);
    expect(isAnnouncedApp("not a plist", "0.2.0", appId)).toBe(false);
  });
});

describe("executableEntry", () => {
  it("is the executable the app's Info.plist names", () => {
    expect(executableEntry(infoPlist({ CFBundleExecutable: "Zeke" }), "Zeke")).toBe(
      "Zeke.app/Contents/MacOS/Zeke",
    );
  });

  it("refuses a name that is not a plain file name, or none", () => {
    const accepted = ["../Zeke", "a/b", "*", "Zek?", "[Z]eke", "..", ".", "", "Ze ke"].filter(
      (name) => executableEntry(infoPlist({ CFBundleExecutable: name }), "Zeke") !== undefined,
    );
    expect(accepted).toEqual([]);
    expect(executableEntry(infoPlist({}), "Zeke")).toBeUndefined();
    expect(executableEntry("not a plist", "Zeke")).toBeUndefined();
  });
});

describe("machOChip", () => {
  it("reads the chip of a thin 64-bit executable", () => {
    expect(machOChip(machOHeaders.arm64)).toBe("arm64");
    expect(machOChip(machOHeaders.x64)).toBe("x64");
  });

  it("refuses a universal binary, a 32-bit one, another chip, or too few bytes", () => {
    const refused = [
      Uint8Array.of(0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02),
      Uint8Array.of(0xce, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x00),
      Uint8Array.of(0xcf, 0xfa, 0xed, 0xfe, 0x12, 0x00, 0x00, 0x01),
      machOHeaders.arm64.slice(0, 7),
      new Uint8Array(),
    ].map(machOChip);
    expect(refused).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});

describe("startableChips", () => {
  it("takes only the run's own chip, and either under Rosetta", () => {
    expect(startableChips("arm64", false)).toEqual(["arm64"]);
    expect(startableChips("x64", false)).toEqual(["x64"]);
    expect(startableChips("x64", true)).toEqual(["x64", "arm64"]);
    expect(startableChips("ia32", false)).toEqual([]);
  });
});

describe("updatesItself", () => {
  const release = { build: "installed", platform: "darwin", hasUpdateAddress: true } as const;

  it("is true for an installed release on macOS", () => {
    expect(updatesItself(release)).toBe(true);
  });

  it("is false for a local build, a development run or another system", () => {
    expect(updatesItself({ ...release, hasUpdateAddress: false })).toBe(false);
    expect(updatesItself({ ...release, build: "development" })).toBe(false);
    expect(updatesItself({ ...release, platform: "linux" })).toBe(false);
  });
});

describe("withdrawalOf", () => {
  it("reads 200 as withdrawn, 404 as not, and anything else as unknown", () => {
    expect(withdrawalOf(200)).toBe("withdrawn");
    expect(withdrawalOf(404)).toBe("not-withdrawn");
    for (const status of [0, 204, 301, 302, 304, 403, 410, 500, 503]) {
      expect(withdrawalOf(status)).toBe("unknown");
    }
  });
});
