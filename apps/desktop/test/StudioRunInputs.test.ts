import { Effect, Fiber } from "effect";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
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

    let claimedDir: string | null = null;
    const staged = await Effect.runPromise(
      stageDisposableRunInputs({
        managedWorkDir,
        studioRoot,
        protectedRoots: [studioRoot],
        workDir,
        requiredRelPaths: ["brief.pdf"],
        onClaim: (dir) => {
          claimedDir = dir;
        },
      }),
    );

    expect(staged.ok).toBe(true);
    if (!staged.ok || staged.dir === null) {
      throw new Error("Expected disposable inputs directory");
    }
    tempDirs.push(staged.dir);
    expect(claimedDir).toBe(staged.dir);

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

  it("never lets accumulated old working files block future text-only or newly attached runs, while bounding current-turn attachments", async () => {
    const studioRoot = makeTempDir("zeke-run-inputs-budget-studio-");
    const workDir = makeTempDir("zeke-run-inputs-budget-checkout-");
    const managedWorkDir = path.join(studioRoot, "chats", "chat-budget", "work");
    mkdirSync(managedWorkDir, { recursive: true });

    // Simulate three 200-byte attachments accumulated across earlier turns (600 > 450 budget).
    const oldA = path.join(managedWorkDir, "old-a.bin");
    const oldB = path.join(managedWorkDir, "old-b.bin");
    const oldC = path.join(managedWorkDir, "old-c.bin");
    writeFileSync(oldA, "a".repeat(200));
    writeFileSync(oldB, "b".repeat(200));
    writeFileSync(oldC, "c".repeat(200));
    utimesSync(oldA, 1_000, 1_000);
    utimesSync(oldB, 2_000, 2_000);
    utimesSync(oldC, 3_000, 3_000);

    // 1. Text-only follow-up succeeds and stages the newest prior files that fit in the 450-byte budget.
    const textOnly = await Effect.runPromise(
      stageDisposableRunInputs({
        managedWorkDir,
        studioRoot,
        protectedRoots: [studioRoot],
        workDir,
        requiredRelPaths: [],
        maxTotalBytes: 450,
      }),
    );
    expect(textOnly.ok).toBe(true);
    if (!textOnly.ok || textOnly.dir === null) {
      throw new Error("Expected text-only follow-up to stage newest carry-over files");
    }
    tempDirs.push(textOnly.dir);
    expect(existsSync(path.join(textOnly.dir, "old-c.bin"))).toBe(true);
    expect(existsSync(path.join(textOnly.dir, "old-b.bin"))).toBe(true);
    expect(existsSync(path.join(textOnly.dir, "old-a.bin"))).toBe(false);

    // 2. New message attaching `fresh.txt` (100 bytes) always stages `fresh.txt` first plus newest carry-over that fits.
    const fresh = path.join(managedWorkDir, "fresh.txt");
    writeFileSync(fresh, "f".repeat(100));
    utimesSync(fresh, 500, 500); // Even with older mtime, required current-turn input takes priority.
    const withNewAttachment = await Effect.runPromise(
      stageDisposableRunInputs({
        managedWorkDir,
        studioRoot,
        protectedRoots: [studioRoot],
        workDir,
        requiredRelPaths: ["fresh.txt"],
        maxTotalBytes: 350,
      }),
    );
    expect(withNewAttachment.ok).toBe(true);
    if (!withNewAttachment.ok || withNewAttachment.dir === null) {
      throw new Error("Expected current-turn attachment to stage cleanly");
    }
    tempDirs.push(withNewAttachment.dir);
    expect(existsSync(path.join(withNewAttachment.dir, "fresh.txt"))).toBe(true);
    expect(existsSync(path.join(withNewAttachment.dir, "old-c.bin"))).toBe(true);
    expect(existsSync(path.join(withNewAttachment.dir, "old-b.bin"))).toBe(false);

    // 3. Exceeding the budget with THIS message's own required attachments fails cleanly with guidance.
    const oversizedTurn = await Effect.runPromise(
      stageDisposableRunInputs({
        managedWorkDir,
        studioRoot,
        protectedRoots: [studioRoot],
        workDir,
        requiredRelPaths: ["old-a.bin", "old-b.bin", "old-c.bin"],
        maxTotalBytes: 450,
      }),
    );
    expect(oversizedTurn.ok).toBe(false);
  });

  it("aborts in-flight staging and cleans up the temp directory when the fiber is interrupted", async () => {
    const studioRoot = makeTempDir("zeke-run-inputs-int-studio-");
    const workDir = makeTempDir("zeke-run-inputs-int-checkout-");
    const managedWorkDir = path.join(studioRoot, "chats", "chat-int", "work");
    mkdirSync(managedWorkDir, { recursive: true });
    writeFileSync(path.join(managedWorkDir, "first.txt"), "one", "utf8");
    writeFileSync(path.join(managedWorkDir, "second.txt"), "two", "utf8");

    const beforeDirs = new Set(
      readdirSync(os.tmpdir()).filter((name) => name.startsWith("zeke-studio-inputs-")),
    );

    let enteredSecondCopy!: () => void;
    const secondCopyStarted = new Promise<void>((resolve) => {
      enteredSecondCopy = resolve;
    });
    let claimed = false;

    const fiber = Effect.runFork(
      stageDisposableRunInputs({
        managedWorkDir,
        studioRoot,
        protectedRoots: [studioRoot],
        workDir,
        requiredRelPaths: ["first.txt", "second.txt"],
        onClaim: () => {
          claimed = true;
        },
        onBeforeFileCopy: async (relPath, signal) => {
          if (relPath === "second.txt") {
            enteredSecondCopy();
            await new Promise<void>((resolve) => {
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
          }
        },
      }),
    );

    await secondCopyStarted;
    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(claimed).toBe(false);
    const leaked = readdirSync(os.tmpdir()).filter(
      (name) => name.startsWith("zeke-studio-inputs-") && !beforeDirs.has(name),
    );
    expect(leaked).toEqual([]);
  });

  it("refuses to delete paths without the zeke-studio-inputs- prefix", () => {
    const unrelatedDir = makeTempDir("zeke-unrelated-");
    writeFileSync(path.join(unrelatedDir, "keep.txt"), "keep", "utf8");

    cleanupDisposableRunInputs(unrelatedDir);
    expect(existsSync(path.join(unrelatedDir, "keep.txt"))).toBe(true);
  });
});
