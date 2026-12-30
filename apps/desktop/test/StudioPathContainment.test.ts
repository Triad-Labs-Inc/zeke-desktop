import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateStudioFileWritePolicy,
  isReadOnlyRootWritePath,
} from "../src/studio/fileWritePolicy.ts";
import {
  copyFileSafeAsync,
  copyFileUniqueAsync,
  openFileNoFollow,
  resolveContainedImportFile,
  StudioFileTooLargeError,
} from "../src/studio/fsHelpers.ts";
import { validateGoogleAuthUrl } from "../src/studio/googleAuthUrl.ts";
import {
  assertContainedPath,
  canonicalizePathWithMissingTail,
  isPathWithinRoot,
  isWithinDirectory,
  isWithinDirectoryCaseInsensitive,
  StudioPathContainmentError,
  verifyContainmentRoot,
} from "../src/studio/pathContainment.ts";

const tempDirs: Array<string> = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-studio-contain-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const createManagedScopeLayout = () => {
  const root = makeTempDir();
  const scopeDir = path.join(root, "scope-a");
  const workDir = path.join(scopeDir, "chats", "chat-1", "work");
  const importsDir = path.join(scopeDir, "imports");
  const libraryDir = path.join(scopeDir, "library");
  const storeDir = path.join(root, "sqlite-store");
  const outsideDir = path.join(root, "outside");

  mkdirSync(workDir, { recursive: true });
  mkdirSync(path.join(importsDir, "imp-1"), { recursive: true });
  mkdirSync(path.join(libraryDir, "file-1", "current"), { recursive: true });
  mkdirSync(storeDir, { recursive: true });
  mkdirSync(path.join(outsideDir, "deep"), { recursive: true });

  writeFileSync(path.join(workDir, "existing.md"), "# Existing");
  writeFileSync(path.join(importsDir, "imp-1", "data.csv"), "a,b\n1,2\n");
  writeFileSync(path.join(libraryDir, "file-1", "current", "doc.md"), "# Library");
  writeFileSync(path.join(storeDir, "scope.sqlite"), "sqlite");
  writeFileSync(path.join(outsideDir, "secret.txt"), "secret");

  return {
    root,
    scopeDir,
    workDir,
    importsDir,
    libraryDir,
    storeDir,
    outsideDir,
    readOnlyRoots: [importsDir, libraryDir, storeDir] as const,
  };
};

describe("Shared Studio path containment & write policy", () => {
  it("defeats ../ traversal, symlink/../ VFS escape, internal symlinks, external aliases, and symlink loops", () => {
    const { workDir, outsideDir, readOnlyRoots } = createManagedScopeLayout();

    const decide = (targetPath: string, from = workDir) =>
      evaluateStudioFileWritePolicy({
        workDir: from,
        targetPath,
        mode: "allow_edits",
        readOnlyRoots,
        allowCreateInSupervised: true,
      });
    const asks = { decision: "prompt", reason: "outside_work_dir" };

    // Valid relative & absolute targets inside workDir (including `..`-prefixed filenames).
    for (const inside of ["draft.md", path.join(workDir, "draft.md"), "..notes.md"]) {
      expect(decide(inside).decision).toBe("allow");
    }
    // Canonicalized workDir still tolerates macOS /var -> /private/var OS ancestor alias.
    expect(decide(path.join(workDir, "draft.md"), realpathSync.native(workDir)).decision).toBe(
      "allow",
    );

    // Explicit symlinked parent ancestor of workDir is allowed, while one that is aliased from elsewhere asks.
    const parentAlias = path.join(makeTempDir(), "parent-alias");
    symlinkSync(path.dirname(workDir), parentAlias);
    const workViaParentAlias = path.join(parentAlias, "work");
    const allowParentAlias = evaluateStudioFileWritePolicy({
      workDir: workViaParentAlias,
      targetPath: path.join(workViaParentAlias, "draft.md"),
      mode: "allow_edits",
      readOnlyRoots,
      allowCreateInSupervised: true,
    });
    expect(allowParentAlias.decision).toBe("allow");

    const externalAlias = path.join(makeTempDir(), "external-alias");
    symlinkSync(workDir, externalAlias);
    const asksExternalAlias = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: path.join(externalAlias, "draft.md"),
      mode: "allow_edits",
      readOnlyRoots,
      allowCreateInSupervised: true,
    });
    expect(asksExternalAlias).toMatchObject({ decision: "prompt", reason: "outside_work_dir" });

    expect(decide("../escape.txt")).toMatchObject(asks);

    // POSIX VFS `symlink-dir/../escape` traversal: `link-out -> outside/deep`, then `link-out/../secret.txt`
    // resolves to `outside/secret.txt`, NOT `workDir/secret.txt`!
    symlinkSync(path.join(outsideDir, "deep"), path.join(workDir, "link-out"));
    expect(decide("link-out/../secret.txt")).toMatchObject({
      ...asks,
      canonicalTarget: path.join(realpathSync.native(outsideDir), "secret.txt"),
    });

    // A link inside workDir asks wherever it points, a dangling one included.
    symlinkSync(path.join(workDir, "existing.md"), path.join(workDir, "internal-link.md"));
    expect(decide("internal-link.md")).toMatchObject(asks);
    symlinkSync(path.join(outsideDir, "future.txt"), path.join(workDir, "dangling-out.txt"));
    expect(decide("dangling-out.txt")).toMatchObject(asks);

    // Symlink loop fails closed with symlink_loop_or_unreadable.
    symlinkSync(path.join(workDir, "loop-b"), path.join(workDir, "loop-a"));
    symlinkSync(path.join(workDir, "loop-a"), path.join(workDir, "loop-b"));
    const loopCheck = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: "loop-a",
      mode: "full_access",
      readOnlyRoots,
      allowCreateInSupervised: true,
    });
    expect(loopCheck).toEqual({ decision: "deny", reason: "symlink_loop_or_unreadable" });

    // Empty path, NUL bytes, and missing workDir fail closed even in full_access.
    expect(
      evaluateStudioFileWritePolicy({
        workDir,
        targetPath: "bad\0name.txt",
        mode: "full_access",
        readOnlyRoots,
        allowCreateInSupervised: true,
      }),
    ).toEqual({ decision: "deny", reason: "invalid_target_path" });
    expect(
      evaluateStudioFileWritePolicy({
        workDir: path.join(workDir, "nonexistent-root"),
        targetPath: "file.txt",
        mode: "full_access",
        readOnlyRoots,
        allowCreateInSupervised: true,
      }),
    ).toEqual({ decision: "deny", reason: "work_dir_unavailable" });
  });

  it("denies read-only roots (through dangling symlinks and APFS case variants too) even in full_access", () => {
    const { scopeDir, workDir, importsDir, libraryDir, storeDir, outsideDir, readOnlyRoots } =
      createManagedScopeLayout();

    // Dangling symlinks pointing into imports/, library/, and storeDir.
    symlinkSync(
      path.join(importsDir, "imp-new", "injected.csv"),
      path.join(workDir, "dangling-imports"),
    );
    symlinkSync(
      path.join(libraryDir, "file-new", "current", "tampered.md"),
      path.join(workDir, "dangling-library"),
    );
    symlinkSync(path.join(storeDir, "evil.sqlite"), path.join(workDir, "dangling-store"));

    // Lazy (not-yet-created) read-only root under the same tmpdir/macOS /var ancestor.
    const lazyReadOnly = path.join(scopeDir, "lazy-read-only-root");
    const extendedRoots = [...readOnlyRoots, lazyReadOnly];

    const readOnlyTargets = [
      path.join(importsDir, "imp-1", "data.csv"),
      path.join(libraryDir, "file-1", "current", "doc.md"),
      path.join(storeDir, "scope.sqlite"),
      path.join(lazyReadOnly, "nested", "file.txt"),
      "../../../imports/imp-1/new.csv",
      "../../../library/file-1/versions/v2.md",
      "dangling-imports",
      "dangling-library",
      "dangling-store",
    ];

    for (const targetPath of readOnlyTargets) {
      expect(isReadOnlyRootWritePath(workDir, targetPath, { readOnlyRoots: extendedRoots })).toBe(
        true,
      );
      const decision = evaluateStudioFileWritePolicy({
        workDir,
        targetPath,
        mode: "full_access",
        readOnlyRoots: extendedRoots,
        allowCreateInSupervised: true,
      });
      expect(decision.decision).toBe("deny");
    }

    // On case-insensitive platforms (macOS APFS / Windows NTFS), uppercase case variants are also denied.
    const caseVariants =
      process.platform === "darwin" || process.platform === "win32"
        ? ["../../../IMPORTS/imp-1/data.csv", "../../../LIBRARY/file-1/current/doc.md"]
        : [];
    for (const variant of caseVariants) {
      expect(isReadOnlyRootWritePath(workDir, variant, { readOnlyRoots })).toBe(true);
      const decision = evaluateStudioFileWritePolicy({
        workDir,
        targetPath: variant,
        mode: "full_access",
        readOnlyRoots,
        allowCreateInSupervised: true,
      });
      expect(decision.decision).toBe("deny");
    }

    // Any other path outside workDir is allowed in full_access and asked about below it.
    const outsideTarget = path.join(outsideDir, "allowed-in-full-access.txt");
    expect(isReadOnlyRootWritePath(workDir, outsideTarget, { readOnlyRoots })).toBe(false);
    expect(
      evaluateStudioFileWritePolicy({
        workDir,
        targetPath: outsideTarget,
        mode: "full_access",
        readOnlyRoots,
        allowCreateInSupervised: true,
      }).decision,
    ).toBe("allow");
    expect(
      evaluateStudioFileWritePolicy({
        workDir,
        targetPath: outsideTarget,
        mode: "allow_edits",
        readOnlyRoots,
        allowCreateInSupervised: true,
      }),
    ).toMatchObject({ decision: "prompt", reason: "outside_work_dir" });
  });

  it("enforces supervised overwrite prompts, new-file-only grants, and fallback to approval when enforcement is unavailable", () => {
    const { workDir, readOnlyRoots } = createManagedScopeLayout();

    // Existing file in supervised mode -> prompt with existing_file_requires_approval.
    const overwriteAttempt = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: "existing.md",
      mode: "supervised",
      readOnlyRoots,
      allowCreateInSupervised: true,
      canEnforceNewFileOnly: true,
    });
    expect(overwriteAttempt).toEqual({
      decision: "prompt",
      canonicalTarget: realpathSync.native(path.join(workDir, "existing.md")),
      reason: "existing_file_requires_approval",
    });

    // Existing file in allow_edits -> allowed.
    expect(
      evaluateStudioFileWritePolicy({
        workDir,
        targetPath: "existing.md",
        mode: "allow_edits",
        readOnlyRoots,
        allowCreateInSupervised: true,
      }).decision,
    ).toBe("allow");

    // Nonexistent target in supervised with allowCreateInSupervised + canEnforceNewFileOnly: true -> allow.
    const newFileGrant = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: "brand-new.md",
      mode: "supervised",
      readOnlyRoots,
      allowCreateInSupervised: true,
      canEnforceNewFileOnly: true,
    });
    expect(newFileGrant.decision).toBe("allow");

    // Nonexistent target with canEnforceNewFileOnly omitted MUST fail closed to approval!
    expect(
      evaluateStudioFileWritePolicy({
        workDir,
        targetPath: "brand-new-2.md",
        mode: "supervised",
        readOnlyRoots,
        allowCreateInSupervised: true,
      }),
    ).toEqual({
      decision: "prompt",
      canonicalTarget: path.join(realpathSync.native(workDir), "brand-new-2.md"),
      reason: "new_file_enforcement_unavailable",
    });

    // Nonexistent target when canEnforceNewFileOnly is false -> MUST fall back to approval!
    const fallbackToPrompt = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: "brand-new.md",
      mode: "supervised",
      readOnlyRoots,
      allowCreateInSupervised: true,
      canEnforceNewFileOnly: false,
    });
    expect(fallbackToPrompt).toEqual({
      decision: "prompt",
      canonicalTarget: path.join(realpathSync.native(workDir), "brand-new.md"),
      reason: "new_file_enforcement_unavailable",
    });

    // Nonexistent target when allowCreateInSupervised is false -> prompt with supervised_requires_approval.
    const noCreatePrompt = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: "brand-new.md",
      mode: "supervised",
      readOnlyRoots,
      allowCreateInSupervised: false,
    });
    expect(noCreatePrompt).toEqual({
      decision: "prompt",
      canonicalTarget: path.join(realpathSync.native(workDir), "brand-new.md"),
      reason: "supervised_requires_approval",
    });
  });

  it("enforces read containment across workDir/importsDir/libraryDir and blocks cross-account/cross-scope/symlink escapes", () => {
    const { root, workDir, importsDir, libraryDir, outsideDir } = createManagedScopeLayout();
    const otherScopeDir = path.join(root, "scope-b", "imports", "imp-other");
    mkdirSync(otherScopeDir, { recursive: true });
    const otherAccountSecret = path.join(otherScopeDir, "private.csv");
    writeFileSync(otherAccountSecret, "secret");

    expect(isPathWithinRoot(workDir, "existing.md")).toBe(true);
    expect(isPathWithinRoot(importsDir, "imp-1/data.csv")).toBe(true);
    expect(isPathWithinRoot(libraryDir, "file-1/current/doc.md")).toBe(true);

    // Cross-scope & cross-account reads blocked.
    expect(isPathWithinRoot(importsDir, otherAccountSecret)).toBe(false);
    expect(isPathWithinRoot(libraryDir, path.join(importsDir, "imp-1", "data.csv"))).toBe(false);
    expect(isPathWithinRoot(workDir, path.join(outsideDir, "secret.txt"))).toBe(false);

    // Symlink inside importsDir pointing to another account's file or dangling target blocked.
    symlinkSync(otherAccountSecret, path.join(importsDir, "imp-1", "cross-account-link.csv"));
    symlinkSync(
      path.join(outsideDir, "missing.txt"),
      path.join(importsDir, "imp-1", "dangling.csv"),
    );
    expect(isPathWithinRoot(importsDir, "imp-1/cross-account-link.csv")).toBe(false);
    expect(isPathWithinRoot(importsDir, "imp-1/dangling.csv")).toBe(false);

    // assertContainedPath enforces strict managed-path rules.
    expect(assertContainedPath(workDir, "existing.md")).toBe(
      realpathSync.native(path.join(workDir, "existing.md")),
    );
    expect(() => assertContainedPath(workDir, "../outside.txt")).toThrowError(
      StudioPathContainmentError,
    );
    expect(() => assertContainedPath(workDir, "missing.txt")).toThrowError(
      StudioPathContainmentError,
    );
    expect(assertContainedPath(workDir, "missing.txt", { allowNonExistent: true })).toBe(
      path.join(realpathSync.native(workDir), "missing.txt"),
    );
    const posixBackslashCheck =
      process.platform === "win32"
        ? true
        : (() => {
            try {
              assertContainedPath(workDir, "sub\\file.txt");
              return false;
            } catch (error) {
              return error instanceof StudioPathContainmentError;
            }
          })();
    expect(posixBackslashCheck).toBe(true);
  });

  it("splits containment case-sensitivity by security direction (exact ALLOW on POSIX, case-folded DENY on darwin/win32)", () => {
    expect(isWithinDirectory("/tmp/studio/work", "/tmp/studio/WORK/file.txt")).toBe(
      process.platform === "win32",
    );
    expect(
      isWithinDirectoryCaseInsensitive("/tmp/studio/imports", "/tmp/studio/IMPORTS/file.csv"),
    ).toBe(process.platform === "darwin" || process.platform === "win32");
  });

  it("canonicalizePathWithMissingTail preserves spaces and fails closed on dangling symlinks, ENOTDIR, and ELOOP", () => {
    const dir = makeTempDir();
    const canonicalDir = realpathSync.native(dir);

    // Preserves leading/trailing spaces in missing leaf segments.
    const spacedPath = path.join(dir, " leading-dir ", "trailing-file ");
    expect(canonicalizePathWithMissingTail(spacedPath)).toBe(
      path.join(canonicalDir, " leading-dir ", "trailing-file "),
    );

    // Empty, whitespace-only, and NUL-byte paths fail closed.
    expect(canonicalizePathWithMissingTail("")).toBeNull();
    expect(canonicalizePathWithMissingTail("   ")).toBeNull();
    expect(canonicalizePathWithMissingTail(path.join(dir, "bad\0path"))).toBeNull();

    // Dangling symlink at leaf and at ancestor both fail closed.
    const danglingLink = path.join(dir, "dangling-root");
    symlinkSync(path.join(dir, "does-not-exist"), danglingLink);
    expect(canonicalizePathWithMissingTail(danglingLink)).toBeNull();
    expect(
      canonicalizePathWithMissingTail(path.join(danglingLink, "child", "leaf.txt")),
    ).toBeNull();

    // ENOTDIR (`<regularFile>/child`) fails closed instead of walking up past the file.
    const regularFile = path.join(dir, "regular.txt");
    writeFileSync(regularFile, "not a dir");
    expect(canonicalizePathWithMissingTail(path.join(regularFile, "child"))).toBeNull();
    expect(canonicalizePathWithMissingTail(path.join(regularFile, "a", "b"))).toBeNull();

    // Non-missing errno (ELOOP from a symlink loop) fails closed instead of returning raw path.
    const loopA = path.join(dir, "canon-loop-a");
    const loopB = path.join(dir, "canon-loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    expect(canonicalizePathWithMissingTail(loopA)).toBeNull();
    expect(canonicalizePathWithMissingTail(path.join(loopA, "child"))).toBeNull();

    // Policy fails closed (`deny`) even in `full_access` when any read-only root is a dangling symlink.
    const { workDir, outsideDir } = createManagedScopeLayout();
    const decision = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: path.join(outsideDir, "anything.txt"),
      mode: "full_access",
      readOnlyRoots: [danglingLink],
      allowCreateInSupervised: true,
    });
    expect(decision.decision).toBe("deny");
  });

  it("copyFileSafeAsync and copyFileUniqueAsync stream from verified handles with 0600, suffix collisions (-2, -3), reject symlinks/identity swaps, and enforce maxBytes", async () => {
    const dir = makeTempDir();
    const src = path.join(dir, "source.txt");
    const dst = path.join(dir, "nested", "copied.txt");
    writeFileSync(src, "hello studio");

    const result = await copyFileSafeAsync(src, dst, { mode: 0o600, maxBytes: 1024 });
    expect(result.sizeBytes).toBe(12);
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(readFileSync(dst, "utf8")).toBe("hello studio");
    expect(process.platform === "win32" ? 0o600 : lstatSync(dst).mode & 0o777).toBe(0o600);

    // Exclusive publish via copyFileUniqueAsync suffixes collisions without overwriting.
    const uniqueDir = path.join(dir, "unique");
    const src2 = path.join(dir, "source-2.txt");
    const src3 = path.join(dir, "source-3.txt");
    writeFileSync(src2, "second payload");
    writeFileSync(src3, "third payload!");

    const u1 = await copyFileUniqueAsync(src, uniqueDir, "report.pdf", {
      mode: 0o600,
      maxBytes: 1024,
    });
    const u2 = await copyFileUniqueAsync(src2, uniqueDir, "report.pdf", {
      mode: 0o600,
      maxBytes: 1024,
    });
    const u3 = await copyFileUniqueAsync(src3, uniqueDir, "report.pdf", {
      mode: 0o600,
      maxBytes: 1024,
    });
    expect(u1.fileName).toBe("report.pdf");
    expect(u2.fileName).toBe("report-2.pdf");
    expect(u3.fileName).toBe("report-3.pdf");
    expect(u1.sizeBytes).toBe(12);
    expect(u2.sizeBytes).toBe(14);
    expect(u3.sizeBytes).toBe(14);
    expect(readFileSync(u1.dstPath, "utf8")).toBe("hello studio");
    expect(readFileSync(u2.dstPath, "utf8")).toBe("second payload");
    expect(readFileSync(u3.dstPath, "utf8")).toBe("third payload!");
    expect(process.platform === "win32" ? 0o600 : lstatSync(u2.dstPath).mode & 0o777).toBe(0o600);

    // Rejects mismatched (dev, ino) if source file was swapped after validation.
    const srcStat = lstatSync(src);
    const src2Stat = lstatSync(src2);
    await expect(
      copyFileUniqueAsync(src2, uniqueDir, "swapped.txt", {
        expectedIdentity: {
          dev: srcStat.dev,
          ino: srcStat.ino === src2Stat.ino ? -1 : srcStat.ino,
        },
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof StudioPathContainmentError && error.reason === "symlink_rejected",
    );
    expect(existsSync(path.join(uniqueDir, "swapped.txt"))).toBe(false);

    // Symlink source is rejected with StudioPathContainmentError(symlink_rejected) in both helpers.
    const symSrc = path.join(dir, "sym-source.txt");
    symlinkSync(src, symSrc);
    const symDst = path.join(dir, "sym-copied.txt");
    await expect(copyFileSafeAsync(symSrc, symDst)).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof StudioPathContainmentError && error.reason === "symlink_rejected",
    );
    expect(existsSync(symDst)).toBe(false);
    await expect(copyFileUniqueAsync(symSrc, uniqueDir, "sym.txt")).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof StudioPathContainmentError && error.reason === "symlink_rejected",
    );
    expect(existsSync(path.join(uniqueDir, "sym.txt"))).toBe(false);

    // maxBytes enforcement rejects oversized files without creating dst in both helpers.
    const overDst = path.join(dir, "over-copied.txt");
    await expect(copyFileSafeAsync(src, overDst, { maxBytes: 5 })).rejects.toBeInstanceOf(
      StudioFileTooLargeError,
    );
    expect(existsSync(overDst)).toBe(false);
    await expect(
      copyFileUniqueAsync(src, uniqueDir, "over.txt", { maxBytes: 5 }),
    ).rejects.toBeInstanceOf(StudioFileTooLargeError);
    expect(existsSync(path.join(uniqueDir, "over.txt"))).toBe(false);

    // resolveContainedImportFile rejects a symlinked importsRootDir.
    const realImports = path.join(dir, "real-imports");
    mkdirSync(path.join(realImports, "imp-1"), { recursive: true });
    writeFileSync(path.join(realImports, "imp-1", "a.txt"), "ok");
    const symImports = path.join(dir, "sym-imports");
    symlinkSync(realImports, symImports);
    expect(resolveContainedImportFile(realImports, "imports/imp-1/a.txt")).not.toBeNull();
    expect(resolveContainedImportFile(symImports, "imports/imp-1/a.txt")).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "openFileNoFollow rejects FIFOs without blocking on POSIX",
    () => {
      const dir = makeTempDir();
      const fifoPath = path.join(dir, "pipe.fifo");
      execFileSync("mkfifo", [fifoPath]);

      let caught: unknown;
      try {
        openFileNoFollow(fifoPath);
      } catch (error) {
        caught = error;
      }
      expect(caught instanceof StudioPathContainmentError ? caught.reason : null).toBe(
        "invalid_path",
      );
    },
  );

  it("strictly validates Google OAuth login URLs", () => {
    expect(
      validateGoogleAuthUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc"),
    ).toBe("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc");
    expect(validateGoogleAuthUrl("http://accounts.google.com/login")).toBeNull();
    expect(validateGoogleAuthUrl("https://accounts.google.com.evil.com/login")).toBeNull();
    expect(validateGoogleAuthUrl("https://accounts.google.com:8443/login")).toBeNull();
    expect(validateGoogleAuthUrl("https://user:pass@accounts.google.com/login")).toBeNull();
    expect(validateGoogleAuthUrl("javascript:alert(1)")).toBeNull();
  });
});

const layout = () => {
  const outer = realpathSync.native(makeTempDir());
  const root = path.join(outer, "root");
  const outside = path.join(outer, "outside");
  mkdirSync(path.join(root, "library", "file"), { recursive: true });
  mkdirSync(path.join(outside, "file"), { recursive: true });
  for (const dir of [path.join(root, "library", "file"), path.join(outside, "file")]) {
    writeFileSync(path.join(dir, "notes.md"), dir);
  }
  return { outer, root, outside, file: path.join(root, "library", "file", "notes.md") };
};

/** The path, or why it was refused. */
const check = (...args: Parameters<typeof assertContainedPath>): string => {
  try {
    return assertContainedPath(...args);
  } catch (error) {
    return error instanceof StudioPathContainmentError ? error.reason : String(error);
  }
};

describe("a containment root verified once for many files", () => {
  /** Swaps parts of the tree after the root was verified, as another process could. */
  const swaps: Record<string, (at: ReturnType<typeof layout>) => void> = {
    "nothing changed": () => {},
    "the file is a symlink": ({ file, outside }) => {
      rmSync(file);
      symlinkSync(path.join(outside, "file", "notes.md"), file);
    },
    "the file is a dangling symlink": ({ file, outside }) => {
      rmSync(file);
      symlinkSync(path.join(outside, "gone"), file);
    },
    "a folder is a symlink out of the root": ({ root, outside }) => {
      rmSync(path.join(root, "library"), { recursive: true });
      symlinkSync(outside, path.join(root, "library"));
    },
    "a folder is a symlink inside the root": ({ root }) => {
      renameSync(path.join(root, "library"), path.join(root, "moved"));
      symlinkSync(path.join(root, "moved"), path.join(root, "library"));
    },
    "a folder is a file": ({ root }) => {
      rmSync(path.join(root, "library"), { recursive: true });
      writeFileSync(path.join(root, "library"), "");
    },
    "the file is gone": ({ file }) => rmSync(file),
    "the root is another folder": ({ root, outer }) => {
      renameSync(root, path.join(outer, "old"));
      mkdirSync(root);
    },
    "the root is a symlink": ({ root, outside }) => {
      rmSync(root, { recursive: true });
      mkdirSync(path.join(outside, "library"));
      renameSync(path.join(outside, "file"), path.join(outside, "library", "file"));
      symlinkSync(outside, root);
    },
    "the root is gone": ({ root }) => rmSync(root, { recursive: true }),
  };

  for (const [name, swap] of Object.entries(swaps)) {
    it(`answers as the full check does when ${name}`, () => {
      const at = layout();
      const verified = verifyContainmentRoot(at.root);
      expect(verified).not.toBe(at.root);
      swap(at);
      for (const target of [
        at.file,
        path.join(at.root, "library"),
        path.join(at.root, "library", "missing.md"),
        path.join(at.outside, "file", "notes.md"),
        `${at.root}/library/../../outside/file/notes.md`,
        `${at.root}-twin/notes.md`,
        "library/file/notes.md",
        at.root,
      ]) {
        for (const options of [undefined, { rejectSymlinks: false }, { allowNonExistent: true }]) {
          expect(check(verified, target, options)).toBe(check(at.root, target, options));
        }
      }
    });
  }

  it("reads nothing from where the root's link leads once it was pointed elsewhere", () => {
    const { outer, root, outside, file } = layout();
    mkdirSync(path.join(outside, "library"));
    renameSync(path.join(outside, "file"), path.join(outside, "library", "file"));
    const alias = path.join(outer, "alias");
    symlinkSync(root, alias);
    const verified = verifyContainmentRoot(alias);
    rmSync(alias);
    symlinkSync(outside, alias);
    const viaAlias = path.join(alias, "library", "file", "notes.md");
    // The one place it differs from the full check: the folder it verified is still the root.
    expect(check(alias, file)).toBe("outside_root");
    expect(check(verified, file)).toBe(file);
    expect(check(verified, viaAlias)).toBe(file);
    expect(() => openFileNoFollow(viaAlias, { containmentRoot: verified })).toThrow(
      "File path or ancestor changed during open.",
    );
  });

  it("answers as the full check does when another folder took the root's place", () => {
    const { outer, root, outside, file } = layout();
    const alias = path.join(outer, "alias");
    symlinkSync(root, alias);
    const verified = verifyContainmentRoot(alias);
    rmSync(alias);
    symlinkSync(outside, alias);
    renameSync(root, path.join(outer, "old"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "not what was verified");
    expect(check(alias, file)).toBe("outside_root");
    expect(check(verified, file)).toBe("outside_root");
  });

  it("resolves a root that is reached through a symlink, and one that is missing, as before", () => {
    const { outer, root, file } = layout();
    const alias = path.join(outer, "alias");
    symlinkSync(root, alias);
    const viaAlias = path.join(alias, "library", "file", "notes.md");
    expect(assertContainedPath(verifyContainmentRoot(alias), viaAlias)).toBe(file);
    const missing = path.join(outer, "missing");
    expect(verifyContainmentRoot(missing)).toBe(missing);
  });
});
