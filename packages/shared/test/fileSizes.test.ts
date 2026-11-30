import { describe, expect, it } from "vitest";
import { formatFileSize } from "../src/fileSizes.ts";
import { maxFileSize } from "../src/messageFileRules.ts";

describe("a file's size for people", () => {
  it.each([
    [1, "1 byte"],
    [512, "512 bytes"],
    [1024, "1 KB"],
    [1536, "1.5 KB"],
    [12 * 1024, "12 KB"],
    [3.4 * 1024 * 1024, "3.4 MB"],
    [9.99 * 1024 * 1024, "10 MB"],
    [312 * 1024 * 1024, "312 MB"],
    [maxFileSize, "100 MB"],
    [1.2 * 1024 * 1024 * 1024, "1.2 GB"],
  ])("writes %d bytes as %s", (bytes, words) => {
    expect(formatFileSize(bytes)).toBe(words);
  });
});
