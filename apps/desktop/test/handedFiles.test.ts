import { maxFileSize, maxFilesPerMessage } from "@zeke/shared/messageFileRules";
import { describe, expect, it, vi } from "vitest";
import { handedEmojiImageOf, handedFilesOf } from "../src/preload/handedFiles.ts";

/** A `File` whose bytes are counted when read, and whose size can be faked past the limit. */
const fileOf = (name: string, reads: { count: number }, size?: number) => {
  const file = new File(["data"], name);
  if (size !== undefined) Object.defineProperty(file, "size", { value: size });
  vi.spyOn(file, "arrayBuffer").mockImplementation(() => {
    reads.count += 1;
    return Promise.resolve(new ArrayBuffer(4));
  });
  return file;
};

describe("the files a drop or paste hands over", () => {
  it("reads at most the cap of files with no path, however many have one before them", async () => {
    const reads = { count: 0 };
    const onDisk = Array.from({ length: maxFilesPerMessage }, (_, index) =>
      fileOf(`disk-${index}`, reads),
    );
    const pasted = Array.from({ length: maxFilesPerMessage + 2 }, (_, index) =>
      fileOf(`pasted-${index}`, reads),
    );
    const huge = fileOf("huge.bin", reads, maxFileSize + 1);
    const handed = await handedFilesOf([...onDisk, huge, ...pasted], (file) =>
      file.name.startsWith("disk-") ? `/files/${file.name}` : "",
    );
    expect(handed.slice(0, maxFilesPerMessage)).toEqual(
      onDisk.map((file) => ({ path: `/files/${file.name}` })),
    );
    // Too large to send: never read, and it takes no place in the cap.
    expect(handed[maxFilesPerMessage]).toEqual({
      name: "huge.bin",
      size: maxFileSize + 1,
      bytes: null,
    });
    const afterHuge = handed.slice(maxFilesPerMessage + 1);
    expect(afterHuge.filter((one) => "bytes" in one)).toHaveLength(maxFilesPerMessage);
    expect(afterHuge.slice(maxFilesPerMessage)).toEqual([{ pastCap: true }, { pastCap: true }]);
    expect(reads.count).toBe(maxFilesPerMessage);
  });
});

describe("a custom emoji's image the window hands over", () => {
  it("is its path when it has one, else its bytes, never read past the emoji's limit", async () => {
    const reads = { count: 0 };
    expect(await handedEmojiImageOf(fileOf("a.png", reads), () => "/tmp/a.png")).toEqual({
      path: "/tmp/a.png",
    });
    expect(reads.count).toBe(0);
    const pasted = await handedEmojiImageOf(fileOf("b.png", reads), () => "");
    expect(pasted).toMatchObject({ size: 4 });
    expect(reads.count).toBe(1);
    expect(await handedEmojiImageOf(fileOf("c.png", reads, 300_000), () => "")).toEqual({
      size: 300_000,
      bytes: null,
    });
    expect(reads.count).toBe(1);
  });
});
