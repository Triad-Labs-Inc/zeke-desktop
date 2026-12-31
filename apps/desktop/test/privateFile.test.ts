import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writePrivateFile } from "../src/main/privateFile.ts";

// A known temporary name, so a test can put a file there first.
vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:crypto")>()),
  randomUUID: () => "known-name",
}));

let folder = "";

beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "zeke-private-file-"));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

describe("writePrivateFile", () => {
  it.skipIf(process.platform === "win32")(
    "writes a file only this user can read, whatever lies at the old temporary path",
    async () => {
      const target = path.join(folder, "accounts.json");
      const elsewhere = path.join(folder, "elsewhere.txt");
      await writeFile(elsewhere, "untouched", { mode: 0o644 });
      // What an older version's fixed temporary name could meet: a link to
      // another file, which a plain write would follow.
      await symlink(elsewhere, `${target}.tmp`);

      await writePrivateFile(target, "secret contents");

      expect(await readFile(target, "utf8")).toBe("secret contents");
      expect((await stat(target)).mode & 0o777).toBe(0o600);
      expect(await readFile(elsewhere, "utf8")).toBe("untouched");
    },
  );

  it.skipIf(process.platform === "win32")(
    "creates a missing folder, readable by this user only",
    async () => {
      const target = path.join(folder, "servers", "0123456789abcdef", "accounts.json");

      await writePrivateFile(target, "contents");

      expect(await readFile(target, "utf8")).toBe("contents");
      expect((await stat(path.dirname(target))).mode & 0o777).toBe(0o700);
    },
  );

  it("writes the same when the file must have reached the disk", async () => {
    const target = path.join(folder, "connections", "one.json");

    await writePrivateFile(target, "first", { isDurable: true });
    await writePrivateFile(target, "second", { isDurable: true });

    expect(await readFile(target, "utf8")).toBe("second");
    expect(await readdir(path.dirname(target))).toEqual(["one.json"]);
  });

  it("leaves no temporary file behind when the write fails", async () => {
    // A folder at the target makes the rename fail.
    const target = path.join(folder, "accounts.json");
    await mkdir(target);

    await expect(writePrivateFile(target, "contents")).rejects.toThrow(
      /EISDIR|EEXIST|ENOTEMPTY|EPERM/,
    );
    expect(await readdir(folder)).toEqual(["accounts.json"]);
  });

  it("never removes a file that was already at the temporary path", async () => {
    const target = path.join(folder, "accounts.json");
    const someoneElses = `${target}.known-name.tmp`;
    await writeFile(someoneElses, "not ours");

    await expect(writePrivateFile(target, "contents")).rejects.toThrow(/EEXIST/);
    expect(await readFile(someoneElses, "utf8")).toBe("not ours");
  });
});
