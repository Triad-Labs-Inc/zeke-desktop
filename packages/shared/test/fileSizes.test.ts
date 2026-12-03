import { describe, expect, it } from "vitest";
import { formatFileSize, maxFileSizeWords } from "../src/fileSizes.ts";
import { maxFileSize } from "../src/messageFileRules.ts";

describe("a file's size for people", () => {
  it.each([
    [1, "1 byte"],
    [512, "512 bytes"],
    [999, "999 bytes"],
    [1000, "1 KB"],
    [1024, "1 KB"],
    [1500, "1.5 KB"],
    [12_000, "12 KB"],
    [999_499, "999 KB"],
    [999_600, "1 MB"],
    [2_400_077, "2.4 MB"],
    [9_990_000, "10 MB"],
    [312_000_000, "312 MB"],
    [104_000_000, "104 MB"],
    // The limit, 1 GiB, is slightly above 1 decimal GB.
    [maxFileSize, "1.1 GB"],
    [1_000_000_000, "1 GB"],
    [1_200_000_000, "1.2 GB"],
  ])("writes %d bytes as %s, in steps of 1,000 as Finder does", (bytes, words) => {
    expect(formatFileSize(bytes)).toBe(words);
  });

  it("words the limit as designed, 1 GB, though it is 1 GiB", () => {
    expect(maxFileSize).toBe(1024 * 1024 * 1024);
    expect(maxFileSizeWords).toBe("1 GB");
  });
});
