import { assert, describe, it } from "@effect/vitest";
import { macChips, macReleaseFiles, macUpdateFeedFile, macUpdateFeedUrl } from "../src/index.ts";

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
