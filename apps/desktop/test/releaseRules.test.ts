import {
  macFileOf,
  macUpdateArchiveMaxBytes,
  macUpdateFeedUrl,
} from "@zeke/shared/desktopDownloads";
import { describe, expect, it } from "vitest";
import {
  binaryUploads,
  builtApps,
  checkArchiveForApps,
  checkHigherThanBucket,
  checkHigherThanPublished,
  checkReleaseVersion,
  feedCopyKeyOf,
  feedText,
  feedUpload,
  type FileDigest,
  outgoingFeedCopyUpload,
  publishedFeedFrom,
  publishedFeedOf,
  readFeed,
  releaseBinaries,
  uploadLines,
  versionOfTag,
} from "../scripts/release-rules.ts";
import { archiveOf, machOHeaders } from "./updatesFakes.ts";
import { arm64Zip, bucketOf, feedOf, markerKeyOf, refusal, x64Zip } from "./releaseFixtures.ts";

/** A feed as electron-builder writes it for version 1.2.0: zips, DMGs, and the old single-file fields. */
const builderFeedText = `version: 1.2.0
files:
  - url: Zeke-1.2.0-x64-mac.zip
    sha512: eDY0
    size: 200
  - url: Zeke-1.2.0-arm64-mac.zip
    sha512: YXJtNjQ=
    size: 100
  - url: Zeke-1.2.0-x64.dmg
    sha512: ZG1n
    size: 300
    blockMapSize: 12
  - url: Zeke-1.2.0-arm64.dmg
    sha512: ZG1nMg==
    size: 400
path: Zeke-1.2.0-x64-mac.zip
sha512: eDY0
releaseDate: '2026-11-29T00:31:39.467Z'
`;

/** What measuring each zip in the build folder `dist` gives. */
const measuredZips = new Map<string, FileDigest>([
  [`dist/${arm64Zip.url}`, { sha512: arm64Zip.sha512, size: arm64Zip.size }],
  [`dist/${x64Zip.url}`, { sha512: x64Zip.sha512, size: x64Zip.size }],
]);

/** Measures a file as `measured` says, failing for any file it does not hold. */
const measureFrom =
  (measured: ReadonlyMap<string, FileDigest>) =>
  (file: string): FileDigest => {
    const digest = measured.get(file);
    if (digest === undefined) throw new Error(`Unexpected file ${file}.`);
    return digest;
  };

const measureZips = measureFrom(measuredZips);

describe("versionOfTag", () => {
  it("releases the version a tag names when it is package.json's", () => {
    expect(versionOfTag("v1.2.0", "1.2.0")).toBe("1.2.0");
  });

  it("refuses a tag that is not v and package.json's version", () => {
    expect(refusal(() => versionOfTag("v1.2.1", "1.2.0"))).toContain("v1.2.0");
    expect(refusal(() => versionOfTag("1.2.0", "1.2.0"))).toContain("does not match");
    expect(refusal(() => versionOfTag("v1.2.0-hotfix", "1.2.0"))).toContain("does not match");
  });

  it("refuses a version with a pre-release or build suffix, or that is not X.Y.Z", () => {
    for (const version of ["1.2.0-beta.1", "1.2.0+build", "1.2", "01.2.0", "v1.2.0", "1.2.0 "]) {
      expect(refusal(() => versionOfTag(`v${version}`, version))).toContain("plain X.Y.Z");
    }
  });
});

describe("checkHigherThanPublished", () => {
  it("accepts any version when nothing is published", () => {
    expect(() => checkHigherThanPublished("0.1.0", undefined)).not.toThrow();
  });

  it("accepts only a strictly higher version", () => {
    expect(() => checkHigherThanPublished("1.10.0", "1.9.3")).not.toThrow();
    expect(refusal(() => checkHigherThanPublished("1.2.0", "1.2.0"))).toContain("not higher");
    expect(refusal(() => checkHigherThanPublished("1.1.9", "1.2.0"))).toContain("not higher");
  });
});

/** What the server answered for the feed. */
const answer = (status: number, text = "") => ({ status, text });

describe("publishedFeedFrom", () => {
  it("reads a feed that answered 200", () => {
    expect(publishedFeedFrom(answer(200, builderFeedText), undefined)?.version).toBe("1.2.0");
  });

  it("takes a missing feed for nothing published only where the download page exists", () => {
    expect(publishedFeedFrom(answer(404), 200)).toBeUndefined();
    expect(refusal(() => publishedFeedFrom(answer(404), 404))).toContain(
      "production's download routes are not deployed",
    );
    expect(refusal(() => publishedFeedFrom(answer(404), 503))).toContain("answered 503");
  });

  it("refuses any other answer for the feed", () => {
    expect(refusal(() => publishedFeedFrom(answer(503), undefined))).toContain("answered 503");
    expect(refusal(() => publishedFeedFrom(answer(200, "just text"), undefined))).toContain(
      "not an update feed",
    );
  });
});

describe("checkHigherThanBucket", () => {
  it("accepts any version when the bucket holds no version's file", () => {
    expect(() => checkHigherThanBucket("0.1.0", bucketOf())).not.toThrow();
  });

  it("accepts only a version higher than every version with a file", () => {
    const bucket = bucketOf(
      "mac/Zeke-1.1.0-arm64.dmg",
      "mac/Zeke-1.2.0-x64-mac.zip",
      "mac/Zeke-1.1.0-mac.yml",
    );
    expect(() => checkHigherThanBucket("1.2.1", bucket)).not.toThrow();
    expect(refusal(() => checkHigherThanBucket("1.2.0", bucket))).toContain(
      "not higher than 1.2.0",
    );
  });

  // 1.2.0 was withdrawn and the feed names 1.1.0 again: a fix numbered
  // 1.1.1 would never reach the Macs that installed 1.2.0.
  it("refuses a fix below a withdrawn version, its marker counted", () => {
    const bucket = bucketOf(
      "mac/Zeke-1.1.0-arm64-mac.zip",
      "mac/Zeke-1.2.0-arm64-mac.zip",
      markerKeyOf("1.2.0"),
    );
    expect(refusal(() => checkHigherThanBucket("1.1.1", bucket))).toContain(
      "not higher than 1.2.0",
    );
    expect(() => checkHigherThanBucket("1.2.1", bucket)).not.toThrow();
    expect(refusal(() => checkHigherThanBucket("1.2.0", bucketOf(markerKeyOf("1.2.0"))))).toContain(
      "not higher than 1.2.0",
    );
  });

  it("ignores a key that names no file of the catalogue and no marker", () => {
    const bucket = bucketOf(
      "mac/Zeke-9.0.0-arm64.dmg.part",
      "mac/Zeke-9.0-arm64.dmg",
      "Zeke-9.0.0-arm64.dmg",
      "mac/Zeke-9.0-withdrawn",
      "mac/Zeke-9.0.0-withdrawn.bak",
    );
    expect(() => checkHigherThanBucket("1.0.0", bucket)).not.toThrow();
    expect(bucket.withdrawn.size).toBe(0);
  });

  // semver cannot order a part past its largest safe integer: such a key
  // under the lock would make every later release's comparison throw.
  it("ignores a key whose version has a part too long to order", () => {
    const bucket = bucketOf(
      "mac/Zeke-99999999999999999999.0.0-arm64.dmg",
      "mac/Zeke-1.0000000000.0-arm64.dmg",
      "mac/Zeke-1.0.1234567890-withdrawn",
    );
    expect(bucket.held.size).toBe(0);
    expect(() => checkHigherThanBucket("1.0.0", bucket)).not.toThrow();
  });

  // The most a bucket writer can do: block releases until the lock is
  // lifted by a deploy (docs/operations/releases.md).
  it("counts a key with the largest version accepted as held", () => {
    const bucket = bucketOf("mac/Zeke-999999999.0.0-arm64.dmg");
    expect(refusal(() => checkHigherThanBucket("2.0.0", bucket))).toContain(
      "not higher than 999999999.0.0",
    );
  });
});

describe("bucketVersionsOf", () => {
  // A marker is a file of the catalogue, which the server serves to
  // installed apps; its version counts as held and as withdrawn.
  it("reads a marker as a held and withdrawn version, and any other file as held only", () => {
    expect(macFileOf("Zeke-1.2.0-withdrawn")?.kind).toBe("withdrawnMarker");
    const bucket = bucketOf(markerKeyOf("1.2.0"), "mac/Zeke-1.3.0-arm64.dmg");
    expect([...bucket.held].toSorted()).toEqual(["1.2.0", "1.3.0"]);
    expect([...bucket.withdrawn]).toEqual(["1.2.0"]);
  });
});

describe("releaseBinaries and builtApps", () => {
  it("names both DMGs and both update archives, where the build wrote them", () => {
    expect(releaseBinaries("1.2.0", "dist").map(({ kind, file }) => [kind, file])).toEqual([
      ["diskImage", "dist/Zeke-1.2.0-arm64.dmg"],
      ["diskImage", "dist/Zeke-1.2.0-x64.dmg"],
      ["updateArchive", "dist/Zeke-1.2.0-arm64-mac.zip"],
      ["updateArchive", "dist/Zeke-1.2.0-x64-mac.zip"],
    ]);
  });

  it("names the app of each chip where electron-builder writes it", () => {
    expect(builtApps("dist")).toEqual([
      { chip: "arm64", file: "dist/mac-arm64/Zeke.app" },
      { chip: "x64", file: "dist/mac/Zeke.app" },
    ]);
  });
});

describe("readFeed", () => {
  it("reads electron-builder's feed", () => {
    const feed = readFeed(builderFeedText, "the feed");
    expect(feed.version).toBe("1.2.0");
    expect(feed.files).toHaveLength(4);
    expect(feed.releaseDate).toBe("2026-11-29T00:31:39.467Z");
  });

  it("refuses text that is not a feed", () => {
    expect(refusal(() => readFeed("version: [", "the feed"))).toContain("not valid YAML");
    expect(refusal(() => readFeed("just text", "the feed"))).toContain("not an update feed");
    expect(refusal(() => readFeed("version: 1.2.0\nreleaseDate: x\n", "the feed"))).toContain(
      "lacks",
    );
  });

  // The download page reads only a release version (`versionOfFeed` on
  // the server), so a feed it would not show is refused here too.
  it("refuses a feed whose version is not a plain release version", () => {
    for (const version of ["latest", "1.2.0-beta.1", "1.2.0+build", "01.2.0"]) {
      const text = builderFeedText.replace("version: 1.2.0", `version: ${version}`);
      expect(refusal(() => readFeed(text, "the feed"))).toContain("not a plain X.Y.Z");
    }
  });

  // A field such as stagingPercentage changes what installed apps do, so
  // it must never be dropped silently.
  it("refuses a feed with a field it does not know", () => {
    const text = `${builderFeedText}stagingPercentage: 10\n`;
    expect(refusal(() => readFeed(text, "the feed"))).toContain("stagingPercentage");
  });
});

describe("publishedFeedOf", () => {
  const builderFeed = readFeed(builderFeedText, "the feed");

  it("keeps the version, the release date and the two zips alone", () => {
    expect(publishedFeedOf(builderFeed, "1.2.0", "dist", measureZips)).toEqual({
      version: "1.2.0",
      files: [arm64Zip, x64Zip],
      releaseDate: "2026-11-29T00:31:39.467Z",
    });
  });

  it("refuses a feed of another version", () => {
    expect(refusal(() => publishedFeedOf(builderFeed, "1.3.0", "dist", measureZips))).toContain(
      "names version 1.2.0, not 1.3.0",
    );
  });

  it("refuses a feed listing a name that is not the version's", () => {
    const feed = readFeed(builderFeedText.replace("Zeke-1.2.0-x64.dmg", "Zeke.dmg"), "the feed");
    expect(refusal(() => publishedFeedOf(feed, "1.2.0", "dist", measureZips))).toContain(
      "Zeke.dmg",
    );
  });

  it("refuses a feed that lacks a zip", () => {
    const feed = {
      ...builderFeed,
      files: builderFeed.files.filter((file) => file.url !== x64Zip.url),
    };
    expect(refusal(() => publishedFeedOf(feed, "1.2.0", "dist", measureZips))).toContain(
      `does not list ${x64Zip.url}`,
    );
  });

  it("refuses a zip whose hash or size on disk differs from the feed", () => {
    for (const changed of [
      { sha512: "b3RoZXI=", size: arm64Zip.size },
      { sha512: arm64Zip.sha512, size: arm64Zip.size + 1 },
    ]) {
      const measured = new Map(measuredZips).set(`dist/${arm64Zip.url}`, changed);
      expect(
        refusal(() => publishedFeedOf(builderFeed, "1.2.0", "dist", measureFrom(measured))),
      ).toContain(`${arm64Zip.url} on disk is not the file`);
    }
  });

  // An installed app refuses a feed that announces a larger archive.
  it("refuses a zip larger than an installed app accepts", () => {
    const oversized = { sha512: arm64Zip.sha512, size: macUpdateArchiveMaxBytes + 1 };
    const feed = readFeed(
      builderFeedText.replace("size: 100", `size: ${oversized.size}`),
      "the feed",
    );
    const measured = new Map(measuredZips).set(`dist/${arm64Zip.url}`, oversized);
    expect(refusal(() => publishedFeedOf(feed, "1.2.0", "dist", measureFrom(measured)))).toContain(
      "every installed app would refuse this release",
    );
    const atCeiling = { ...oversized, size: macUpdateArchiveMaxBytes };
    expect(
      publishedFeedOf(
        readFeed(builderFeedText.replace("size: 100", `size: ${atCeiling.size}`), "the feed"),
        "1.2.0",
        "dist",
        measureFrom(new Map(measuredZips).set(`dist/${arm64Zip.url}`, atCeiling)),
      ).files[0]?.size,
    ).toBe(macUpdateArchiveMaxBytes);
  });
});

describe("feedText", () => {
  const text = feedText(
    publishedFeedOf(readFeed(builderFeedText, "the feed"), "1.2.0", "dist", measureZips),
  );

  it("reads back as the same feed", () => {
    expect(readFeed(text, "the published feed")).toEqual({
      version: "1.2.0",
      files: [arm64Zip, x64Zip],
      releaseDate: "2026-11-29T00:31:39.467Z",
    });
  });

  // The download page reads the version from this one line
  // (`versionOfFeed` in apps/server/src/downloads/feedVersion.ts), and
  // electron-updater's YAML 1.1 parser would read an unquoted date as a Date.
  it("writes the version on a top-level line and quotes the release date", () => {
    expect(text).toMatch(/^version: 1\.2\.0$/m);
    expect(text).toContain('releaseDate: "2026-11-29T00:31:39.467Z"');
    expect(text).not.toMatch(/^path:/m);
  });
});

describe("binaryUploads, outgoingFeedCopyUpload and feedUpload", () => {
  const uploads = [
    ...binaryUploads("1.2.0", "dist"),
    outgoingFeedCopyUpload(feedOf("1.1.0"), "live.yml"),
  ];

  it("uploads the version's binaries, and the live feed as its own version's copy", () => {
    expect(uploads.map(({ key, file, contentType }) => [key, file, contentType])).toEqual([
      ["mac/Zeke-1.2.0-arm64.dmg", "dist/Zeke-1.2.0-arm64.dmg", "application/x-apple-diskimage"],
      ["mac/Zeke-1.2.0-x64.dmg", "dist/Zeke-1.2.0-x64.dmg", "application/x-apple-diskimage"],
      ["mac/Zeke-1.2.0-arm64-mac.zip", "dist/Zeke-1.2.0-arm64-mac.zip", "application/zip"],
      ["mac/Zeke-1.2.0-x64-mac.zip", "dist/Zeke-1.2.0-x64-mac.zip", "application/zip"],
      ["mac/Zeke-1.1.0-mac.yml", "live.yml", "text/yaml; charset=utf-8"],
    ]);
  });

  // The copy is named after the version the live feed names, so a live
  // feed that lists another version's files would be saved as a copy no
  // withdrawal could trust.
  it("refuses to save a live feed whose files are not its version's own", () => {
    const live = feedOf("1.1.0");
    const mixed = { ...live, files: feedOf("1.0.0").files };
    expect(refusal(() => outgoingFeedCopyUpload(mixed, "live.yml"))).toContain(
      "is not the feed of version 1.1.0",
    );
  });

  it("refuses to put in place as the feed a file that is not exactly that version's feed", () => {
    expect(refusal(() => feedUpload("1.2.0", feedOf("1.1.0"), "published.yml"))).toContain(
      "is not the feed of version 1.2.0",
    );
  });

  it("reads each file back from the public download address", () => {
    expect(uploads.map(({ publicUrl }) => publicUrl)).toEqual(
      uploads.map(({ key }) => `${macUpdateFeedUrl}/${key.replace(/^mac\//, "")}`),
    );
  });

  it("prints one line of four tab-separated fields per upload", () => {
    expect(uploadLines(uploads).split("\n")).toHaveLength(uploads.length);
    expect(uploadLines([feedUpload("1.2.0", feedOf("1.2.0"), "published.yml")])).toBe(
      `mac/latest-mac.yml\tpublished.yml\ttext/yaml; charset=utf-8\t${macUpdateFeedUrl}/latest-mac.yml`,
    );
  });
});

describe("feedCopyKeyOf", () => {
  it("is the version's copy under mac/", () => {
    expect(feedCopyKeyOf("1.1.0")).toBe("mac/Zeke-1.1.0-mac.yml");
  });

  it("refuses anything but a plain version", () => {
    expect(refusal(() => feedCopyKeyOf("../1.1.0"))).toContain("plain X.Y.Z");
    expect(() => checkReleaseVersion("10.0.1", "A version")).not.toThrow();
  });
});

/** The arm64 archive of 1.2.0 as the release reads it, holding `contents`. */
const archive = (contents = archiveOf("1.2.0")) => ({
  fileName: "Zeke-1.2.0-arm64-mac.zip",
  sha512: arm64Zip.sha512,
  size: arm64Zip.size,
  contents,
});

describe("checkArchiveForApps", () => {
  const feed = feedOf("1.2.0");
  it("accepts an archive the feed names, holding the app of that version for the chip", () => {
    expect(() => checkArchiveForApps("1.2.0", feed, archive(), "arm64")).not.toThrow();
    expect(() =>
      checkArchiveForApps(
        "1.2.0",
        feed,
        {
          ...archive(archiveOf("1.2.0", [], machOHeaders.x64)),
          fileName: "Zeke-1.2.0-x64-mac.zip",
          ...x64Zip,
        },
        "x64",
      ),
    ).not.toThrow();
  });

  // Each is what every installed app refuses just before installing.
  it("refuses what installed apps refuse: another chip, version, entry or digest", () => {
    for (const [refused, chip] of [
      [archive(), "x64"],
      [archive(archiveOf("1.1.0")), "arm64"],
      [archive(archiveOf("1.2.0", ["Zeke.app/Contents/info.plist"])), "arm64"],
      [archive(archiveOf("1.2.0", ["Zeke.app/Contents/a^Jb"])), "arm64"],
      [archive(archiveOf("1.2.0", ["Other.app/"])), "arm64"],
      [{ ...archive(), sha512: "b3RoZXI=" }, "arm64"],
      [{ ...archive(), size: arm64Zip.size + 1 }, "arm64"],
    ] as const) {
      expect(refusal(() => checkArchiveForApps("1.2.0", feed, refused, chip))).toContain(
        "would refuse Zeke-1.2.0",
      );
    }
  });

  it("refuses a feed installed apps would not download from, or of another version", () => {
    const oversized = {
      ...feed,
      files: feed.files.map((file) => ({ ...file, size: macUpdateArchiveMaxBytes + 1 })),
    };
    expect(refusal(() => checkArchiveForApps("1.2.0", oversized, archive(), "arm64"))).toContain(
      "Installed apps would refuse the feed",
    );
    expect(refusal(() => checkArchiveForApps("1.3.0", feed, archive(), "arm64"))).toContain(
      "is not the feed of version 1.3.0",
    );
  });
});
