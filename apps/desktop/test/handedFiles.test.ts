import { maxFilesPerMessage, pastedFileMaxSize } from "@zeke/shared/messageFileRules";
import { describe, expect, it, vi } from "vitest";
import { handedFilesOf } from "../src/preload/handedFiles.ts";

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
    const huge = fileOf("huge.bin", reads, pastedFileMaxSize + 1);
    const handed = await handedFilesOf([...onDisk, huge, ...pasted], (file) =>
      file.name.startsWith("disk-") ? `/files/${file.name}` : "",
    );
    expect(handed.slice(0, maxFilesPerMessage)).toEqual(
      onDisk.map((file) => ({ path: `/files/${file.name}` })),
    );
    // Too large to hold in memory: never read, and it takes no place in the cap.
    expect(handed[maxFilesPerMessage]).toEqual({
      name: "huge.bin",
      size: pastedFileMaxSize + 1,
      bytes: null,
    });
    const afterHuge = handed.slice(maxFilesPerMessage + 1);
    expect(afterHuge.filter((one) => "bytes" in one)).toHaveLength(maxFilesPerMessage);
    expect(afterHuge.slice(maxFilesPerMessage)).toEqual([{ pastCap: true }, { pastCap: true }]);
    expect(reads.count).toBe(maxFilesPerMessage);
  });
});

describe("a limit of the caller's", () => {
  it("reads no pasted file past it, handing only its size", async () => {
    const reads = { count: 0 };
    const [small, large] = await handedFilesOf(
      [fileOf("small.png", reads), fileOf("large.png", reads, 300_000)],
      () => "",
      256 * 1024,
    );
    expect(small).toMatchObject({ name: "small.png", size: 4 });
    expect(large).toEqual({ name: "large.png", size: 300_000, bytes: null });
    expect(reads.count).toBe(1);
  });
});
