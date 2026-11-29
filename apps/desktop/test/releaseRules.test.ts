import {
  macBucketKeyOf,
  macFileOf,
  macReleaseFiles,
  macUpdateArchiveMaxBytes,
  macUpdateFeedUrl,
} from "@zeke/shared/desktopDownloads";
import { describe, expect, it } from "vitest";
import {
  binaryUploads,
  bucketVersionsOf,
  builtApps,
  checkHigherThanBucket,
  checkHigherThanPublished,
  checkReleaseVersion,
  checkServedAsListed,
  checkServedFraming,
  checkWithdrawal,
  feedCopyKeyOf,
  feedText,
  feedUpload,
  type FileDigest,
  lastResponseHeadersOf,
  leaptOverMarkers,
  markedLiveNotice,
  markerOfOneVersion,
  outgoingFeedCopyUpload,
  publishedFeedFrom,
  publishedFeedOf,
  readFeed,
  ReleaseRefused,
  releaseBinaries,
  uploadLines,
  type Upload,
  versionOfTag,
  withdrawalMarkers,
} from "../scripts/release-rules.ts";

const arm64Zip = { url: "Zeke-1.2.0-arm64-mac.zip", sha512: "YXJtNjQ=", size: 100 };
const x64Zip = { url: "Zeke-1.2.0-x64-mac.zip", sha512: "eDY0", size: 200 };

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

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof ReleaseRefused) return error.message;
    throw error;
  }
  throw new Error("Expected a refusal.");
};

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

/** What the bucket's listing of `keys` says, as a release and a withdrawal read it. */
const bucketOf = (...keys: ReadonlyArray<string>) => bucketVersionsOf(keys);

/** The bucket's key of version `version`'s withdrawal marker. */
const markerKeyOf = (version: string) => macBucketKeyOf(macReleaseFiles.withdrawnMarker(version));

/** The keys of marker uploads, each checked to come from the marker file `marker.txt`. */
const keysOf = (uploads: ReadonlyArray<Upload>) =>
  uploads.map(({ key, file, contentType }) => {
    expect([file, contentType]).toEqual(["marker.txt", "text/plain; charset=utf-8"]);
    return key;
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

/** A published feed of `version`. */
const feedOf = (version: string) =>
  readFeed(
    feedText({
      version,
      files: [
        { ...arm64Zip, url: `Zeke-${version}-arm64-mac.zip` },
        { ...x64Zip, url: `Zeke-${version}-x64-mac.zip` },
      ],
      releaseDate: "2026-11-29T00:00:00.000Z",
    }),
    "a feed",
  );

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

describe("checkWithdrawal", () => {
  const bucket = bucketOf("mac/Zeke-1.1.0-mac.yml", "mac/Zeke-1.2.0-arm64-mac.zip");

  it("accepts going back to an earlier version's copy", () => {
    expect(() => checkWithdrawal("1.1.0", feedOf("1.1.0"), feedOf("1.2.0"), bucket)).not.toThrow();
  });

  it("refuses a copy that is not exactly that version's feed", () => {
    expect(
      refusal(() => checkWithdrawal("1.1.0", feedOf("1.0.0"), feedOf("1.2.0"), bucket)),
    ).toContain("is not the feed of version 1.1.0");
    const copy = feedOf("1.1.0");
    const withDiskImage = {
      ...copy,
      files: [...copy.files, { url: "Zeke-1.1.0-x64.dmg", sha512: "eA==", size: 1 }],
    } as const;
    expect(
      refusal(() => checkWithdrawal("1.1.0", withDiskImage, feedOf("1.2.0"), bucket)),
    ).toContain("is not the feed of version 1.1.0");
  });

  it("refuses a version that is not lower than the published one", () => {
    expect(
      refusal(() => checkWithdrawal("1.2.0", feedOf("1.2.0"), feedOf("1.2.0"), bucket)),
    ).toContain("not lower");
    expect(
      refusal(() => checkWithdrawal("1.3.0", feedOf("1.3.0"), feedOf("1.2.0"), bucket)),
    ).toContain("not lower");
  });

  // 1.2.0 was live; a 1.3.0 run saved 1.2.0's copy and stopped before
  // replacing the feed; 1.2.0 was withdrawn to 1.1.0, then 1.4.0 released.
  // The copy is there, but 1.2.0 was explicitly withdrawn.
  it("refuses a version a withdrawal marked, though its copy exists", () => {
    const marked = bucketOf(
      "mac/Zeke-1.1.0-mac.yml",
      "mac/Zeke-1.2.0-mac.yml",
      markerKeyOf("1.2.0"),
      "mac/Zeke-1.3.0-arm64-mac.zip",
      "mac/Zeke-1.4.0-arm64-mac.zip",
    );
    expect(
      refusal(() => checkWithdrawal("1.2.0", feedOf("1.2.0"), feedOf("1.4.0"), marked)),
    ).toContain("was withdrawn, or skipped over by a withdrawal");
    expect(() => checkWithdrawal("1.1.0", feedOf("1.1.0"), feedOf("1.4.0"), marked)).not.toThrow();
  });
});

describe("withdrawalMarkers", () => {
  // 1.1.0, 1.2.0 and 1.3.0 were each live; going back from 1.3.0 to 1.1.0
  // skips over 1.2.0, whose copy 1.3.0's release saved.
  it("marks the live version and every version skipped over, never the target", () => {
    const bucket = bucketOf(
      "mac/Zeke-1.0.0-mac.yml",
      "mac/Zeke-1.1.0-mac.yml",
      "mac/Zeke-1.2.0-mac.yml",
      "mac/Zeke-1.2.0-arm64-mac.zip",
      "mac/Zeke-1.3.0-arm64-mac.zip",
      "mac/Zeke-1.3.0-x64.dmg",
    );
    expect(keysOf(withdrawalMarkers("1.1.0", feedOf("1.3.0"), bucket, "marker.txt"))).toEqual([
      "mac/Zeke-1.2.0-withdrawn",
      "mac/Zeke-1.3.0-withdrawn",
    ]);
  });

  it("leaves out versions above the live one and versions already marked", () => {
    const bucket = bucketOf(
      "mac/Zeke-1.2.0-arm64-mac.zip",
      markerKeyOf("1.2.0"),
      "mac/Zeke-1.3.0-arm64-mac.zip",
      "mac/Zeke-1.5.0-arm64.dmg",
    );
    expect(keysOf(withdrawalMarkers("1.1.0", feedOf("1.3.0"), bucket, "marker.txt"))).toEqual([
      "mac/Zeke-1.3.0-withdrawn",
    ]);
  });

  it("marks the live version even when the listing lacks its files", () => {
    expect(keysOf(withdrawalMarkers("1.1.0", feedOf("1.2.0"), bucketOf(), "marker.txt"))).toEqual([
      "mac/Zeke-1.2.0-withdrawn",
    ]);
  });

  it("reads each marker back where installed apps ask for it", () => {
    expect(
      withdrawalMarkers("1.1.0", feedOf("1.2.0"), bucketOf(), "marker.txt").map(
        ({ publicUrl }) => publicUrl,
      ),
    ).toEqual([`${macUpdateFeedUrl}/Zeke-1.2.0-withdrawn`]);
  });
});

describe("leaptOverMarkers", () => {
  // 1.2.0 is live; a 1.3.0 run uploaded its files and stopped before
  // replacing the feed; now 1.4.0 is released.
  it("marks a version between the live one and the release, which never went live", () => {
    const bucket = bucketOf(
      "mac/Zeke-1.1.0-mac.yml",
      "mac/Zeke-1.1.0-arm64-mac.zip",
      "mac/Zeke-1.2.0-arm64-mac.zip",
      "mac/Zeke-1.3.0-arm64-mac.zip",
      "mac/Zeke-1.3.0-x64.dmg",
    );
    expect(keysOf(leaptOverMarkers("1.4.0", feedOf("1.2.0"), bucket, "marker.txt"))).toEqual([
      "mac/Zeke-1.3.0-withdrawn",
    ]);
  });

  // 1.1.0 and 1.2.0 were live, then 1.2.0 was withdrawn back to 1.1.0,
  // which marked it. A release marks neither the live version nor an
  // earlier one: an earlier live version stays one a withdrawal can go
  // back to.
  it("never marks the live version, an earlier one, or one already marked", () => {
    const bucket = bucketOf(
      "mac/Zeke-1.0.0-arm64-mac.zip",
      "mac/Zeke-1.0.0-mac.yml",
      "mac/Zeke-1.1.0-arm64-mac.zip",
      "mac/Zeke-1.1.0-mac.yml",
      "mac/Zeke-1.2.0-arm64-mac.zip",
      markerKeyOf("1.2.0"),
    );
    expect(leaptOverMarkers("1.3.0", feedOf("1.1.0"), bucket, "marker.txt")).toEqual([]);
  });

  // The feed was removed to pause updates while 1.0.0 was live and 1.1.0
  // was a stopped run. Marking them would leave no version to go back to,
  // and no app on 1.2.0 or later is ever offered a lower one.
  it("marks nothing when no feed is published", () => {
    const bucket = bucketOf(
      "mac/Zeke-0.9.0-mac.yml",
      "mac/Zeke-1.0.0-x64-mac.zip",
      "mac/Zeke-1.1.0-arm64.dmg",
    );
    expect(leaptOverMarkers("1.2.0", undefined, bucket, "marker.txt")).toEqual([]);
  });

  it("never marks the version being released", () => {
    const bucket = bucketOf("mac/Zeke-1.3.0-arm64.dmg");
    expect(leaptOverMarkers("1.3.0", feedOf("1.2.0"), bucket, "marker.txt")).toEqual([]);
  });
});

describe("markerOfOneVersion", () => {
  // 1.2.0 is live; a 1.3.0 run uploaded its files and was cancelled on
  // purpose before replacing the feed.
  const bucket = bucketOf(
    "mac/Zeke-1.1.0-mac.yml",
    "mac/Zeke-1.2.0-arm64-mac.zip",
    "mac/Zeke-1.3.0-arm64-mac.zip",
    "mac/Zeke-1.3.0-x64.dmg",
  );

  it("marks one held version, and nothing else", () => {
    const uploads = markerOfOneVersion("1.3.0", bucket, "marker.txt");
    expect(keysOf(uploads)).toEqual(["mac/Zeke-1.3.0-withdrawn"]);
    expect(uploads.map(({ publicUrl }) => publicUrl)).toEqual([
      `${macUpdateFeedUrl}/Zeke-1.3.0-withdrawn`,
    ]);
    expect(keysOf(markerOfOneVersion("1.1.0", bucket, "marker.txt"))).toEqual([
      "mac/Zeke-1.1.0-withdrawn",
    ]);
  });

  // Someone with the upload token announced 1.3.0: the mark must not wait
  // for a feed they can rewrite again.
  it("marks the version the feed names as any other", () => {
    expect(keysOf(markerOfOneVersion("1.2.0", bucket, "marker.txt"))).toEqual([
      "mac/Zeke-1.2.0-withdrawn",
    ]);
  });

  it("refuses a version the bucket holds no file of, and one that is not plain", () => {
    expect(refusal(() => markerOfOneVersion("1.4.0", bucket, "marker.txt"))).toContain(
      "holds no file of version 1.4.0",
    );
    expect(refusal(() => markerOfOneVersion("1.3.0-beta", bucket, "marker.txt"))).toContain(
      "plain X.Y.Z",
    );
  });

  it("writes nothing for a version marked already", () => {
    const marked = bucketOf("mac/Zeke-1.3.0-arm64-mac.zip", markerKeyOf("1.3.0"));
    expect(markerOfOneVersion("1.3.0", marked, "marker.txt")).toEqual([]);
  });
});

describe("markedLiveNotice", () => {
  it("warns only when the feed names the marked version", () => {
    expect(markedLiveNotice("1.3.0", feedOf("1.3.0"))).toContain(
      "The public feed names version 1.3.0",
    );
    expect(markedLiveNotice("1.3.0", feedOf("1.2.0"))).toBeUndefined();
    expect(markedLiveNotice("1.3.0", undefined)).toBeUndefined();
  });
});

describe("checkServedAsListed", () => {
  const url = `${macUpdateFeedUrl}/${arm64Zip.url}`;

  it("accepts a file served with the SHA-512 and size the feed states", () => {
    expect(() =>
      checkServedAsListed(arm64Zip, { sha512: arm64Zip.sha512, size: arm64Zip.size }, url),
    ).not.toThrow();
  });

  // A copy of the feed whose archives are not served as it states must not
  // be put back: installed apps would reject or fail to download them.
  it("refuses a file served with another SHA-512 or size", () => {
    for (const served of [
      { sha512: "b3RoZXI=", size: arm64Zip.size },
      { sha512: arm64Zip.sha512, size: arm64Zip.size + 1 },
    ]) {
      expect(refusal(() => checkServedAsListed(arm64Zip, served, url))).toContain(
        `${url} does not serve the file the feed names`,
      );
    }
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

describe("lastResponseHeadersOf", () => {
  it("reads the last response's headers, names in lower case, every value kept", () => {
    const dumped =
      "HTTP/1.1 100 Continue\r\n\r\n" +
      "HTTP/1.1 200 OK\r\nContent-Length: 12\r\nVary: a\r\nvary: b\r\n\r\n";
    const headers = lastResponseHeadersOf(dumped);
    expect(headers.get("content-length")).toEqual(["12"]);
    expect(headers.get("vary")).toEqual(["a", "b"]);
    expect(headers.has("http/1.1 100 continue")).toBe(false);
  });
});

/** Response headers as `curl --dump-header` writes them for one HTTP/2 200. */
const headersOf = (...lines: ReadonlyArray<string>) =>
  lastResponseHeadersOf(["HTTP/2 200", ...lines, "", ""].join("\r\n"));

describe("checkServedFraming", () => {
  const feedUrl = `${macUpdateFeedUrl}/latest-mac.yml`;
  const archiveUrl = `${macUpdateFeedUrl}/${arm64Zip.url}`;

  it("accepts the feed and an archive served unencoded with their exact length", () => {
    for (const url of [feedUrl, archiveUrl]) {
      expect(() => checkServedFraming(url, headersOf("content-length: 100"), 100)).not.toThrow();
      expect(() =>
        checkServedFraming(
          url,
          headersOf("content-length: 100", "content-encoding: identity"),
          100,
        ),
      ).not.toThrow();
    }
  });

  // Every installed app cancels such an answer (rule 2) and would never update.
  it("refuses a compressed answer, a missing or wrong length, and a chunked one", () => {
    for (const url of [feedUrl, archiveUrl]) {
      expect(
        refusal(() =>
          checkServedFraming(url, headersOf("content-length: 80", "content-encoding: gzip"), 100),
        ),
      ).toContain("content-encoding gzip");
      expect(
        refusal(() => checkServedFraming(url, headersOf("transfer-encoding: chunked"), 100)),
      ).toContain("content-length missing");
      expect(
        refusal(() => checkServedFraming(url, headersOf("content-length: 99"), 100)),
      ).toContain("content-length 99, not its size, 100");
      expect(
        refusal(() =>
          checkServedFraming(url, headersOf("content-length: 100", "content-length: 100"), 100),
        ),
      ).toContain("every installed app cancels");
    }
  });

  it("leaves the other files alone", () => {
    for (const name of ["Zeke-1.2.0-arm64.dmg", "Zeke-1.2.0-mac.yml", "other.txt"]) {
      expect(() =>
        checkServedFraming(`${macUpdateFeedUrl}/${name}`, headersOf("content-encoding: gzip"), 100),
      ).not.toThrow();
    }
  });
});
