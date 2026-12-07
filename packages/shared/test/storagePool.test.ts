import { describe, expect, it } from "vitest";
import {
  formatStorageSize,
  isStoragePoolFull,
  isStoragePoolNearFull,
  storagePoolContactLink,
  storagePoolFullSentence,
  storagePoolLimit,
  storagePoolNoticeSentence,
  storageUsedOfLimit,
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

  it.each([
    [0, 50_000_000_000, false, false],
    [42_499_999_999, 50_000_000_000, false, false],
    [42_500_000_000, 50_000_000_000, true, false],
    [49_999_999_999, 50_000_000_000, true, false],
    [50_000_000_000, 50_000_000_000, false, true],
    [51_000_000_000, 50_000_000_000, false, true],
  ])("with %i of %i bytes used, is near full: %s, full: %s", (used, limit, near, full) => {
    expect(isStoragePoolNearFull(used, limit)).toBe(near);
    expect(isStoragePoolFull(used, limit)).toBe(full);
  });

  it("is never near full or full without a limit", () => {
    expect(isStoragePoolNearFull(10, 0)).toBe(false);
    expect(isStoragePoolFull(10, 0)).toBe(false);
    expect(storagePoolNoticeSentence(10, 0)).toBeNull();
  });

  it("says the unit once when both totals share it", () => {
    expect(storageUsedOfLimit(48_200_000_000, 50_000_000_000)).toBe("48.2 / 50 GB");
    expect(storageUsedOfLimit(980_000_000_000, 1_000_000_000_000)).toBe("980 GB / 1 TB");
  });

  it("warns owners and admins from 85%, and says when it is full", () => {
    expect(storagePoolNoticeSentence(40_000_000_000, 50_000_000_000)).toBeNull();
    expect(storagePoolNoticeSentence(48_200_000_000, 50_000_000_000)).toBe(
      "Workspace storage almost full (48.2 / 50 GB)",
    );
    expect(storagePoolNoticeSentence(50_000_000_000, 50_000_000_000)).toBe(
      "Workspace storage full (50 / 50 GB)",
    );
  });
});
