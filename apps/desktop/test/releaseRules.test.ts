import { macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { describe, expect, it } from "vitest";
import {
  checkHigherThanPublished,
  checkReleaseVersion,
  feedCopyKeyOf,
  feedText,
  feedUpload,
  type FileDigest,
  publishedFeedOf,
  publishedVersionFrom,
  readFeed,
  ReleaseRefused,
  releaseBinaries,
  uploadLines,
  versionOfTag,
  versionUploads,
  withdrawalUpload,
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

const measuredZips = new Map<string, FileDigest>([
  [arm64Zip.url, { sha512: arm64Zip.sha512, size: arm64Zip.size }],
  [x64Zip.url, { sha512: x64Zip.sha512, size: x64Zip.size }],
]);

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

  it("counts a published pre-release as lower than its release", () => {
    expect(() => checkHigherThanPublished("1.2.0", "1.2.0-beta.1")).not.toThrow();
  });
});

/** What the server answered for the feed. */
const answer = (status: number, text = "") => ({ status, text });

describe("publishedVersionFrom", () => {
  it("reads the version of a feed that answered 200", () => {
    expect(publishedVersionFrom(answer(200, builderFeedText), undefined)).toBe("1.2.0");
  });

  it("takes a missing feed for nothing published only where the download page exists", () => {
    expect(publishedVersionFrom(answer(404), 200)).toBeUndefined();
    expect(refusal(() => publishedVersionFrom(answer(404), 404))).toContain(
      "production's download routes are not deployed",
    );
    expect(refusal(() => publishedVersionFrom(answer(404), 503))).toContain("answered 503");
  });

  it("refuses any other answer for the feed", () => {
    expect(refusal(() => publishedVersionFrom(answer(503), undefined))).toContain("answered 503");
    expect(refusal(() => publishedVersionFrom(answer(200, "just text"), undefined))).toContain(
      "not an update feed",
    );
  });
});

describe("releaseBinaries", () => {
  it("names both DMGs and both update archives, where the build wrote them", () => {
    expect(releaseBinaries("1.2.0", "dist").map(({ kind, file }) => [kind, file])).toEqual([
      ["diskImage", "dist/Zeke-1.2.0-arm64.dmg"],
      ["diskImage", "dist/Zeke-1.2.0-x64.dmg"],
      ["updateArchive", "dist/Zeke-1.2.0-arm64-mac.zip"],
      ["updateArchive", "dist/Zeke-1.2.0-x64-mac.zip"],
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

  it("refuses a feed whose version is not a version", () => {
    const text = builderFeedText.replace("version: 1.2.0", "version: latest");
    expect(refusal(() => readFeed(text, "the feed"))).toContain("not a version");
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
    expect(publishedFeedOf(builderFeed, "1.2.0", measuredZips)).toEqual({
      version: "1.2.0",
      files: [arm64Zip, x64Zip],
      releaseDate: "2026-11-29T00:31:39.467Z",
    });
  });

  it("refuses a feed of another version", () => {
    expect(refusal(() => publishedFeedOf(builderFeed, "1.3.0", measuredZips))).toContain(
      "names version 1.2.0, not 1.3.0",
    );
  });

  it("refuses a feed listing a name that is not the version's", () => {
    const feed = readFeed(builderFeedText.replace("Zeke-1.2.0-x64.dmg", "Zeke.dmg"), "the feed");
    expect(refusal(() => publishedFeedOf(feed, "1.2.0", measuredZips))).toContain("Zeke.dmg");
  });

  it("refuses a feed that lacks a zip", () => {
    const feed = {
      ...builderFeed,
      files: builderFeed.files.filter((file) => file.url !== x64Zip.url),
    };
    expect(refusal(() => publishedFeedOf(feed, "1.2.0", measuredZips))).toContain(
      `does not list ${x64Zip.url}`,
    );
  });

  it("refuses a zip whose hash or size on disk differs from the feed", () => {
    for (const changed of [
      { sha512: "b3RoZXI=", size: arm64Zip.size },
      { sha512: arm64Zip.sha512, size: arm64Zip.size + 1 },
    ]) {
      const measured = new Map(measuredZips).set(arm64Zip.url, changed);
      expect(refusal(() => publishedFeedOf(builderFeed, "1.2.0", measured))).toContain(
        `${arm64Zip.url} on disk is not the file`,
      );
    }
  });
});

describe("feedText", () => {
  const text = feedText(
    publishedFeedOf(readFeed(builderFeedText, "the feed"), "1.2.0", measuredZips),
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

describe("versionUploads and feedUpload", () => {
  const uploads = versionUploads("1.2.0", "dist", "published.yml");

  it("uploads every file of the version, the published feed as its copy", () => {
    expect(uploads.map(({ key, file, contentType }) => [key, file, contentType])).toEqual([
      ["mac/Zeke-1.2.0-arm64.dmg", "dist/Zeke-1.2.0-arm64.dmg", "application/x-apple-diskimage"],
      ["mac/Zeke-1.2.0-x64.dmg", "dist/Zeke-1.2.0-x64.dmg", "application/x-apple-diskimage"],
      ["mac/Zeke-1.2.0-arm64-mac.zip", "dist/Zeke-1.2.0-arm64-mac.zip", "application/zip"],
      ["mac/Zeke-1.2.0-x64-mac.zip", "dist/Zeke-1.2.0-x64-mac.zip", "application/zip"],
      ["mac/Zeke-1.2.0-mac.yml", "published.yml", "text/yaml; charset=utf-8"],
    ]);
  });

  it("reads each file back from the public download address", () => {
    expect(uploads.map(({ publicUrl }) => publicUrl)).toEqual(
      uploads.map(({ key }) => `${macUpdateFeedUrl}/${key.replace(/^mac\//, "")}`),
    );
  });

  it("prints one line of four tab-separated fields per upload", () => {
    expect(uploadLines(uploads).split("\n")).toHaveLength(uploads.length);
    expect(uploadLines([feedUpload("published.yml")])).toBe(
      `mac/latest-mac.yml\tpublished.yml\ttext/yaml; charset=utf-8\t${macUpdateFeedUrl}/latest-mac.yml`,
    );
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

describe("withdrawalUpload", () => {
  it("puts an earlier version's copy back as the feed", () => {
    expect(withdrawalUpload("1.1.0", feedOf("1.1.0"), "copy.yml", feedOf("1.2.0"))).toEqual({
      key: "mac/latest-mac.yml",
      file: "copy.yml",
      contentType: "text/yaml; charset=utf-8",
      publicUrl: `${macUpdateFeedUrl}/latest-mac.yml`,
    });
  });

  it("refuses a copy that is not exactly that version's feed", () => {
    expect(
      refusal(() => withdrawalUpload("1.1.0", feedOf("1.0.0"), "copy.yml", feedOf("1.2.0"))),
    ).toContain("is not the feed of version 1.1.0");
    const copy = feedOf("1.1.0");
    const withDiskImage = {
      ...copy,
      files: [...copy.files, { url: "Zeke-1.1.0-x64.dmg", sha512: "eA==", size: 1 }],
    } as const;
    expect(
      refusal(() => withdrawalUpload("1.1.0", withDiskImage, "copy.yml", feedOf("1.2.0"))),
    ).toContain("is not the feed of version 1.1.0");
  });

  it("refuses a version that is not lower than the published one", () => {
    expect(
      refusal(() => withdrawalUpload("1.2.0", feedOf("1.2.0"), "copy.yml", feedOf("1.2.0"))),
    ).toContain("not lower");
    expect(
      refusal(() => withdrawalUpload("1.3.0", feedOf("1.3.0"), "copy.yml", feedOf("1.2.0"))),
    ).toContain("not lower");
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
