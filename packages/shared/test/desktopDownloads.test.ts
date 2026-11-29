import { assert, describe, it } from "@effect/vitest";
import {
  isReleaseVersion,
  macBucketKeyOf,
  macChips,
  macFileOf,
  macReleaseFiles,
  macUpdateFeedFile,
  macUpdateFeedUrl,
  macVersionFiles,
  macVersionOfFile,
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
});

describe("macVersionFiles", () => {
  it("lists both DMGs, both update archives and the feed's copy, under the locked prefix", () => {
    assert.deepStrictEqual(macVersionFiles("1.2.0"), [
      { name: "Zeke-1.2.0-arm64.dmg", kind: "diskImage" },
      { name: "Zeke-1.2.0-x64.dmg", kind: "diskImage" },
      { name: "Zeke-1.2.0-arm64-mac.zip", kind: "updateArchive" },
      { name: "Zeke-1.2.0-x64-mac.zip", kind: "updateArchive" },
      { name: "Zeke-1.2.0-mac.yml", kind: "feedCopy" },
    ]);
    for (const { name } of macVersionFiles("1.2.0")) {
      assert.isTrue(name.startsWith(releaseFileNamePrefix), name);
    }
    assert.isFalse(macUpdateFeedFile.startsWith(releaseFileNamePrefix));
  });
});

describe("macFileOf", () => {
  it("knows the feed and every file of a release version", () => {
    assert.deepStrictEqual(macFileOf(macUpdateFeedFile), { name: macUpdateFeedFile, kind: "feed" });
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
      "../latest-mac.yml",
      "..%2Flatest-mac.yml",
      "Zeke-%2E%2E-arm64.dmg",
      "Zeke-1.2.3/../x-arm64.dmg",
      "Zeke-1.2.3\\..\\x-arm64.dmg",
      "Zeke-1.2.3 -arm64.dmg",
      // A withdrawal's marker (release-rules.ts), which only the release scripts read.
      "Zeke-1.2.3-withdrawn",
    ]) {
      assert.isUndefined(macFileOf(name), name);
    }
  });
});

describe("macVersionOfFile", () => {
  it("reads the version of every file of a release version, and of no other name", () => {
    for (const file of macVersionFiles("10.20.30")) {
      assert.strictEqual(macVersionOfFile(file.name), "10.20.30");
    }
    for (const name of [macUpdateFeedFile, "Zeke-1.2.3-arm64.dmg.part", "Zeke-1.2-arm64.dmg"]) {
      assert.isUndefined(macVersionOfFile(name), name);
    }
  });
});

describe("macBucketKeyOf", () => {
  it("puts every Mac file under mac/", () => {
    assert.strictEqual(macBucketKeyOf("Zeke-1.2.3-mac.yml"), "mac/Zeke-1.2.3-mac.yml");
  });
});
