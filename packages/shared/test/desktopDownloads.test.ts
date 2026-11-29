import { assert, describe, it } from "@effect/vitest";
import {
  isReleaseVersion,
  macBucketKeyOf,
  macChips,
  macFeedMaxBytes,
  macFileKinds,
  macFileOf,
  macFileUrlOf,
  macReleaseFiles,
  macReleaseNotesFile,
  macReleaseNotesMaxBytes,
  macUpdateArchiveMaxBytes,
  macUpdateFeedFile,
  macUpdateFeedUrl,
  macVersionFileOf,
  macVersionFiles,
  releaseFileNamePrefix,
} from "../src/index.ts";

describe("macUpdateFeedUrl", () => {
  it("is the address every installed app asks for updates, which must never change", () => {
    assert.strictEqual(macUpdateFeedUrl, "https://work.zeke.so/download/mac");
    assert.strictEqual(macUpdateFeedFile, "latest-mac.yml");
  });
});

describe("macReleaseFiles", () => {
  it("names each chip's update archive so electron-updater picks the right one", () => {
    assert.deepStrictEqual([...macChips], ["arm64", "x64"]);
    assert.include(macReleaseFiles.updateArchive("1.2.3", "arm64"), "arm64");
    assert.notInclude(macReleaseFiles.updateArchive("1.2.3", "x64"), "arm64");
  });

  it("puts the version and the chip in every name", () => {
    assert.strictEqual(macReleaseFiles.diskImage("1.2.3", "arm64"), "Zeke-1.2.3-arm64.dmg");
    assert.strictEqual(macReleaseFiles.updateArchive("1.2.3", "x64"), "Zeke-1.2.3-x64-mac.zip");
    assert.strictEqual(macReleaseFiles.feedCopy("1.2.3"), "Zeke-1.2.3-mac.yml");
  });

  // Installed apps ask for this exact address before installing a version.
  it("names the withdrawal marker where every installed app asks for it, which must never change", () => {
    assert.strictEqual(macReleaseFiles.withdrawnMarker("1.2.3"), "Zeke-1.2.3-withdrawn");
    assert.strictEqual(
      macFileUrlOf(macReleaseFiles.withdrawnMarker("1.2.3")),
      "https://work.zeke.so/download/mac/Zeke-1.2.3-withdrawn",
    );
    assert.strictEqual(
      macBucketKeyOf(macReleaseFiles.withdrawnMarker("1.2.3")),
      "mac/Zeke-1.2.3-withdrawn",
    );
  });
});

describe("isReleaseVersion", () => {
  it("accepts plain X.Y.Z only", () => {
    for (const version of ["0.0.1", "1.2.3", "10.20.30"]) {
      assert.isTrue(isReleaseVersion(version), version);
    }
    for (const version of [
      "",
      "1.2",
      "01.2.3",
      "1.2.3-beta.1",
      "1.2.3+build",
      "v1.2.3",
      "1.2.3 ",
    ]) {
      assert.isFalse(isReleaseVersion(version), version);
    }
  });

  it("accepts parts of up to nine digits, so that semver orders every version", () => {
    assert.isTrue(isReleaseVersion("999999999.999999999.999999999"));
    for (const version of ["1000000000.0.0", "1.0.1234567890", "99999999999999999999.0.0"]) {
      assert.isFalse(isReleaseVersion(version), version);
    }
    assert.isUndefined(macFileOf("Zeke-99999999999999999999.0.0-arm64.dmg"));
  });
});

describe("macVersionFiles", () => {
  it("lists both DMGs, both update archives, the feed's copy and the marker, under the locked prefix", () => {
    assert.deepStrictEqual(macVersionFiles("1.2.0"), [
      { name: "Zeke-1.2.0-arm64.dmg", kind: "diskImage" },
      { name: "Zeke-1.2.0-x64.dmg", kind: "diskImage" },
      { name: "Zeke-1.2.0-arm64-mac.zip", kind: "updateArchive" },
      { name: "Zeke-1.2.0-x64-mac.zip", kind: "updateArchive" },
      { name: "Zeke-1.2.0-mac.yml", kind: "feedCopy" },
      { name: "Zeke-1.2.0-withdrawn", kind: "withdrawnMarker" },
    ]);
    for (const { name } of macVersionFiles("1.2.0")) {
      assert.isTrue(name.startsWith(releaseFileNamePrefix), name);
    }
    assert.isFalse(macUpdateFeedFile.startsWith(releaseFileNamePrefix));
  });

  // A release uploads only what it built; the copy and the marker are
  // written by later runs, and every file of a version is permanent.
  it("says which files the release of the version uploads", () => {
    const built = macVersionFiles("1.2.0")
      .filter((file) => macFileKinds[file.kind].built)
      .map((file) => file.kind);
    assert.deepStrictEqual(built, ["diskImage", "diskImage", "updateArchive", "updateArchive"]);
    for (const { kind } of macVersionFiles("1.2.0")) {
      assert.isTrue(macFileKinds[kind].immutable, kind);
    }
    assert.deepStrictEqual(macFileKinds.withdrawnMarker, {
      contentType: "text/plain; charset=utf-8",
      attachment: false,
      immutable: true,
      built: false,
      maxBytes: macFeedMaxBytes,
    });
  });

  it("bounds the feed, its copies and the markers, and leaves the built kinds to the app", () => {
    assert.strictEqual(macFeedMaxBytes, 64 * 1024);
    assert.strictEqual(macFileKinds.feed.maxBytes, macFeedMaxBytes);
    assert.strictEqual(macFileKinds.feedCopy.maxBytes, macFeedMaxBytes);
    assert.isUndefined(macFileKinds.diskImage.maxBytes);
    assert.isUndefined(macFileKinds.updateArchive.maxBytes);
  });

  it("serves the release notes as JSON that each release replaces, up to 256 KiB", () => {
    assert.deepStrictEqual(macFileKinds.releaseNotes, {
      contentType: "application/json; charset=utf-8",
      attachment: false,
      immutable: false,
      built: false,
      maxBytes: macReleaseNotesMaxBytes,
    });
    assert.strictEqual(macReleaseNotesMaxBytes, 256 * 1024);
    // Outside the bucket's lock, like the feed.
    assert.isFalse(macReleaseNotesFile.startsWith(releaseFileNamePrefix));
  });

  it("caps the archive a feed may announce at 1 GiB", () => {
    assert.strictEqual(macUpdateArchiveMaxBytes, 1024 ** 3);
  });
});

describe("macFileOf", () => {
  it("knows the feed and every file of a release version", () => {
    assert.deepStrictEqual(macFileOf(macUpdateFeedFile), { name: macUpdateFeedFile, kind: "feed" });
    assert.deepStrictEqual(macFileOf("release-notes.json"), {
      name: "release-notes.json",
      kind: "releaseNotes",
    });
    for (const version of ["1.2.3", "0.0.1", "10.20.30"]) {
      for (const file of macVersionFiles(version)) {
        assert.deepStrictEqual(macFileOf(file.name), file);
      }
    }
  });

  it("knows no other name", () => {
    for (const name of [
      "",
      "Zeke-.dmg",
      "Zeke--arm64.dmg",
      "Zeke-1.2-arm64.dmg",
      "Zeke-01.2.3-arm64.dmg",
      "Zeke-1.0.0-beta.1-arm64.dmg",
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
      "release-notes.json.bak",
      "Release-notes.json",
      "release-notes.yml",
      "../latest-mac.yml",
      "..%2Flatest-mac.yml",
      "Zeke-%2E%2E-arm64.dmg",
      "Zeke-1.2.3/../x-arm64.dmg",
      "Zeke-1.2.3\\..\\x-arm64.dmg",
      "Zeke-1.2.3 -arm64.dmg",
      "Zeke-1.2-withdrawn",
      "Zeke-1.2.3-beta.1-withdrawn",
      "Zeke-01.2.3-withdrawn",
      "Zeke-1.2.3-withdrawn.bak",
      "Zeke-1.2.3-Withdrawn",
      "Zeke-1.2.3-arm64-withdrawn",
    ]) {
      assert.isUndefined(macFileOf(name), name);
    }
  });
});

describe("macVersionFileOf", () => {
  it("reads the version of every file of a release version, and of no other name", () => {
    for (const file of macVersionFiles("10.20.30")) {
      assert.deepStrictEqual(macVersionFileOf(file.name), { version: "10.20.30", file });
    }
    for (const name of [macUpdateFeedFile, "Zeke-1.2.3-arm64.dmg.part", "Zeke-1.2-arm64.dmg"]) {
      assert.isUndefined(macVersionFileOf(name), name);
    }
  });
});

describe("macBucketKeyOf", () => {
  it("puts every Mac file under mac/", () => {
    assert.strictEqual(macBucketKeyOf("Zeke-1.2.3-mac.yml"), "mac/Zeke-1.2.3-mac.yml");
  });
});
