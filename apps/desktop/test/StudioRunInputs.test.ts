import { Effect } from "effect";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupDisposableRunInputs,
  stageDisposableRunInputs,
} from "../src/main/studio/studioRunInputs.ts";

const tempDirs: Array<string> = [];

const makeTempDir = (prefix: string): string => {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("studioRunInputs", () => {
  it("stages isolated byte copies outside studioRoot and workDir, skips symlinks, and cleans up safely", async () => {
    const studioRoot = makeTempDir("zeke-run-inputs-studio-");
    const workDir = makeTempDir("zeke-run-inputs-checkout-");
    const managedWorkDir = path.join(studioRoot, "chats", "chat-1", "work");
    const outsideSecret = path.join(makeTempDir("zeke-run-inputs-secret-"), "secret.txt");
    mkdirSync(managedWorkDir, { recursive: true });
    writeFileSync(outsideSecret, "TOP SECRET", "utf8");
    writeFileSync(path.join(managedWorkDir, "brief.pdf"), "%PDF-1.7", "utf8");
    writeFileSync(path.join(managedWorkDir, ".tmp-partial"), "ignore me", "utf8");
    symlinkSync(outsideSecret, path.join(managedWorkDir, "escaped.txt"));

    const staged = await Effect.runPromise(
      stageDisposableRunInputs({
        managedWorkDir,
        studioRoot,
        protectedRoots: [studioRoot],
        workDir,
      }),
    );

    expect(staged.ok).toBe(true);
    if (!staged.ok || staged.dir === null) {
      throw new Error("Expected disposable inputs directory");
    }
    tempDirs.push(staged.dir);

    expect(staged.dir.startsWith(studioRoot)).toBe(false);
    expect(staged.dir.startsWith(workDir)).toBe(false);
    expect(readFileSync(path.join(staged.dir, "brief.pdf"), "utf8")).toBe("%PDF-1.7");
    expect(lstatSync(path.join(staged.dir, "brief.pdf")).ino).not.toBe(
      lstatSync(path.join(managedWorkDir, "brief.pdf")).ino,
    );
    expect(existsSync(path.join(staged.dir, "escaped.txt"))).toBe(false);
    expect(existsSync(path.join(staged.dir, ".tmp-partial"))).toBe(false);

    // Even if an unsandboxed command drops a symlink and a read-only dir inside the disposable folder,
    // cleanup removes the folder without touching the symlink target.
    symlinkSync(outsideSecret, path.join(staged.dir, "link-to-secret"));
    const lockedSubdir = path.join(staged.dir, "locked");
    mkdirSync(lockedSubdir, { mode: 0o700 });
    writeFileSync(path.join(lockedSubdir, "nested.txt"), "nested", "utf8");
    if (process.platform !== "win32") {
      chmodSync(lockedSubdir, 0o500);
    }

    cleanupDisposableRunInputs(staged.dir);
    expect(existsSync(staged.dir)).toBe(false);
    expect(readFileSync(outsideSecret, "utf8")).toBe("TOP SECRET");
  });

  it("returns null without creating a temp dir when managedWorkDir has no regular files", async () => {
    const studioRoot = makeTempDir("zeke-run-inputs-empty-studio-");
    const workDir = makeTempDir("zeke-run-inputs-empty-checkout-");
    const managedWorkDir = path.join(studioRoot, "chats", "chat-empty", "work");
    mkdirSync(managedWorkDir, { recursive: true });

    const staged = await Effect.runPromise(
      stageDisposableRunInputs({
        managedWorkDir,
        studioRoot,
        protectedRoots: [studioRoot],
        workDir,
      }),
    );

    expect(staged).toEqual({ ok: true, dir: null });
  });

  it("refuses to delete paths without the zeke-studio-inputs- prefix", () => {
    const unrelatedDir = makeTempDir("zeke-unrelated-");
    writeFileSync(path.join(unrelatedDir, "keep.txt"), "keep", "utf8");

    cleanupDisposableRunInputs(unrelatedDir);
    expect(existsSync(path.join(unrelatedDir, "keep.txt"))).toBe(true);
  });
});
