import { describe, expect, it } from "vitest";
import {
  formatStorageSize,
  storagePoolContactLink,
  storagePoolFullSentence,
  storagePoolLimit,
} from "../src/storagePool.ts";

describe("a workspace's file storage pool", () => {
  it.each([
    [0, 50_000_000_000],
    [1, 50_000_000_000],
    [2, 100_000_000_000],
    [8, 400_000_000_000],
  ])("is 50 GB for each of %i members, at least 50 GB", (members, limit) => {
    expect(storagePoolLimit(members)).toBe(limit);
  });

  it.each([
    [512_000_000, "512 MB"],
    [1_000_000_000, "1 GB"],
    [38_249_000_000, "38.2 GB"],
    [99_960_000_000, "100 GB"],
    [400_000_000_000, "400 GB"],
    [999_960_000_000, "1 TB"],
    [2_550_000_000_000, "2.6 TB"],
  ])("reads %i bytes as %s", (bytes, words) => {
    expect(formatStorageSize(bytes)).toBe(words);
  });

  it("says who to ask, and mails the one address", () => {
    expect(storagePoolFullSentence("Fernhill")).toBe(
      "Fernhill has used its file storage. Delete old files or ask an admin to contact Zeke.",
    );
    expect(storagePoolContactLink).toBe("mailto:founders@triadlabs.ai");
  });
});
