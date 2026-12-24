import { Effect } from "effect";
import { readdirSync, realpathSync, rmSync } from "node:fs";
import { mkdtemp, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  chmodDirNoFollow,
  copyFileSafeAsync,
  lstatIfExists,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import {
  assertContainedPath,
  canonicalizePathWithMissingTail,
  isWithinDirectoryCaseInsensitive,
} from "../../studio/pathContainment.ts";

/**
 * Stages a disposable, per-run byte copy of a codebase/worktree thread's
 * attached files in an owner-only temporary directory outside both
 * `protectedRoots` (`studioRoot`) and the user's Git checkout (`workDir`).
 *
 * This lets every harness — including unsandboxed `full_access` runs — inspect
 * or process staged attachments via shell tools without ever carving out a
 * protected Studio folder or dirtying the attached repository.
 */

const runInputsDirPrefix = "zeke-studio-inputs-";
const defaultMaxRunInputFiles = 256;
const maxRunInputDepth = 4;
const maxCarryOverScanEntries = 2_048;
const defaultMaxRunInputTotalBytes = 512 * 1024 * 1024;

interface StagedInputEntry {
  readonly srcPath: string;
  readonly relPath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

const pathsOverlapCaseInsensitive = (a: string, b: string): boolean => {
  const canonicalA = canonicalizePathWithMissingTail(a);
  const canonicalB = canonicalizePathWithMissingTail(b);
  if (canonicalA === null || canonicalB === null) {
    return true;
  }
  return (
    isWithinDirectoryCaseInsensitive(canonicalA, canonicalB) ||
    isWithinDirectoryCaseInsensitive(canonicalB, canonicalA)
  );
};

const normalizeRelPath = (relPath: string): string => relPath.replace(/\\/g, "/");

const resolveRequiredInputEntries = (
  canonicalManagedWorkDir: string,
  requiredRelPaths: ReadonlyArray<string>,
): ReadonlyArray<StagedInputEntry> => {
  const entries: Array<StagedInputEntry> = [];
  const seen = new Set<string>();
  for (const rawRel of requiredRelPaths) {
    const trimmed = rawRel.trim();
    if (trimmed.length === 0 || trimmed.includes("\0") || path.isAbsolute(trimmed)) {
      continue;
    }
    const fullPath = path.resolve(canonicalManagedWorkDir, trimmed);
    const verified = assertContainedPath(canonicalManagedWorkDir, fullPath, {
      rejectSymlinks: true,
    });
    const relPath = path.relative(canonicalManagedWorkDir, verified);
    const key = normalizeRelPath(relPath);
    if (key.length === 0 || key.startsWith("..") || seen.has(key)) {
      continue;
    }
    const stat = lstatIfExists(verified);
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    seen.add(key);
    entries.push({
      srcPath: verified,
      relPath,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  }
  return entries;
};

const collectCarryOverFiles = async (
  rootDir: string,
  relDir: string,
  depth: number,
  excludeKeys: ReadonlySet<string>,
  results: Array<StagedInputEntry>,
  signal: AbortSignal,
): Promise<void> => {
  if (signal.aborted || results.length >= maxCarryOverScanEntries) {
    return;
  }
  const currentDir = relDir.length === 0 ? rootDir : path.join(rootDir, relDir);
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (signal.aborted || results.length >= maxCarryOverScanEntries) {
      return;
    }
    if (entry.isSymbolicLink() || entry.name.startsWith(".tmp-")) {
      continue;
    }
    const relPath = relDir.length === 0 ? entry.name : path.join(relDir, entry.name);
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isFile()) {
      const key = normalizeRelPath(relPath);
      if (excludeKeys.has(key)) {
        continue;
      }
      const stat = lstatIfExists(fullPath);
      if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
        continue;
      }
      results.push({
        srcPath: fullPath,
        relPath,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    } else if (entry.isDirectory() && depth < maxRunInputDepth) {
      try {
        assertContainedPath(rootDir, fullPath, { rejectSymlinks: true });
      } catch {
        continue;
      }
      await collectCarryOverFiles(rootDir, relPath, depth + 1, excludeKeys, results, signal);
    }
  }
};

const restoreWritableDirsNoFollow = (dirPath: string, depth = 0): void => {
  if (depth > 32) {
    return;
  }
  const stat = lstatIfExists(dirPath);
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    return;
  }
  try {
    chmodDirNoFollow(dirPath, 0o700);
  } catch {
    return;
  }
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isSymbolicLink() && entry.isDirectory()) {
      restoreWritableDirsNoFollow(path.join(dirPath, entry.name), depth + 1);
    }
  }
};

/** Best-effort removal of a disposable per-run inputs directory created by `stageDisposableRunInputs`. */
export const cleanupDisposableRunInputs = (dirPath: string): void => {
  if (!path.basename(dirPath).startsWith(runInputsDirPrefix)) {
    return;
  }
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    try {
      restoreWritableDirsNoFollow(dirPath);
      rmSync(dirPath, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
};

export type StageDisposableRunInputsResult =
  | { readonly ok: true; readonly dir: string | null }
  | { readonly ok: false; readonly message: string };

export interface StageDisposableRunInputsArgs {
  readonly managedWorkDir: string;
  readonly studioRoot: string;
  readonly protectedRoots: ReadonlyArray<string>;
  readonly workDir: string;
  /** Exact relative paths staged in `managedWorkDir` for this run's attachments. */
  readonly requiredRelPaths?: ReadonlyArray<string>;
  /** Called atomically inside an uninterruptible region when staging succeeds with a temp dir. */
  readonly onClaim?: (dir: string) => void;
  /** Override per-run file limit (defaults to 256). */
  readonly maxFiles?: number;
  /** Override per-run byte limit (defaults to 512 MiB). */
  readonly maxTotalBytes?: number;
  /** Test seam invoked before each file copy. */
  readonly onBeforeFileCopy?: (relPath: string, signal: AbortSignal) => Promise<void>;
}

const runStageDisposableRunInputs = async (
  args: StageDisposableRunInputsArgs,
  signal: AbortSignal,
): Promise<StageDisposableRunInputsResult> => {
  const maxFiles = Math.max(1, args.maxFiles ?? defaultMaxRunInputFiles);
  const maxTotalBytes = Math.max(1, args.maxTotalBytes ?? defaultMaxRunInputTotalBytes);
  let tempDir: string | null = null;
  try {
    if (signal.aborted) {
      return { ok: true, dir: null };
    }
    const workStat = lstatIfExists(args.managedWorkDir);
    if (workStat === undefined) {
      return { ok: true, dir: null };
    }
    if (workStat.isSymbolicLink() || !workStat.isDirectory()) {
      return {
        ok: false,
        message: "Could not verify attached files folder before starting this task.",
      };
    }

    const canonicalManagedWorkDir = assertContainedPath(args.studioRoot, args.managedWorkDir, {
      rejectSymlinks: true,
    });

    // Required inputs for THIS run are always staged first and strictly bounded;
    // older working files from prior turns carry over best-effort (newest first)
    // within the remaining budget so old files never block future runs.
    const requiredFiles = resolveRequiredInputEntries(
      canonicalManagedWorkDir,
      args.requiredRelPaths ?? [],
    );
    if (requiredFiles.length > maxFiles) {
      return {
        ok: false,
        message:
          "Too many files are attached to this message. Remove some attachments and try again.",
      };
    }
    const requiredTotalBytes = requiredFiles.reduce((sum, file) => sum + file.sizeBytes, 0);
    if (
      requiredFiles.some((file) => file.sizeBytes > studioMaxFileBytes) ||
      requiredTotalBytes > maxTotalBytes
    ) {
      return {
        ok: false,
        message:
          "Attached files on this message exceed the per-task staging size limit. Remove some attachments and try again.",
      };
    }

    const requiredKeys = new Set(requiredFiles.map((file) => normalizeRelPath(file.relPath)));
    const carryOverCandidates: Array<StagedInputEntry> = [];
    await collectCarryOverFiles(
      canonicalManagedWorkDir,
      "",
      0,
      requiredKeys,
      carryOverCandidates,
      signal,
    );
    if (signal.aborted) {
      return { ok: true, dir: null };
    }

    carryOverCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const eligibleCarryOver: Array<StagedInputEntry> = [];
    let plannedCount = requiredFiles.length;
    let plannedBytes = requiredTotalBytes;
    for (const file of carryOverCandidates) {
      if (plannedCount >= maxFiles) {
        break;
      }
      if (file.sizeBytes > studioMaxFileBytes || plannedBytes + file.sizeBytes > maxTotalBytes) {
        continue;
      }
      eligibleCarryOver.push(file);
      plannedCount += 1;
      plannedBytes += file.sizeBytes;
    }

    if (requiredFiles.length === 0 && eligibleCarryOver.length === 0) {
      return { ok: true, dir: null };
    }

    const rawTempDir = await mkdtemp(path.join(os.tmpdir(), runInputsDirPrefix));
    tempDir = realpathSync.native(rawTempDir);
    if (signal.aborted) {
      cleanupDisposableRunInputs(tempDir);
      tempDir = null;
      return { ok: true, dir: null };
    }
    chmodDirNoFollow(tempDir, 0o700);
    const disallowedRoots = [args.studioRoot, ...args.protectedRoots, args.workDir];
    for (const root of disallowedRoots) {
      if (root.trim().length > 0 && pathsOverlapCaseInsensitive(tempDir, root)) {
        cleanupDisposableRunInputs(tempDir);
        tempDir = null;
        return {
          ok: false,
          message: "Could not create an isolated temporary folder for attached files.",
        };
      }
    }

    let totalBytes = 0;
    let copiedCount = 0;

    for (const file of requiredFiles) {
      if (signal.aborted) {
        cleanupDisposableRunInputs(tempDir);
        tempDir = null;
        return { ok: true, dir: null };
      }
      await args.onBeforeFileCopy?.(file.relPath, signal);
      if (signal.aborted) {
        cleanupDisposableRunInputs(tempDir);
        tempDir = null;
        return { ok: true, dir: null };
      }
      const remainingBytes = maxTotalBytes - totalBytes;
      if (remainingBytes <= 0) {
        cleanupDisposableRunInputs(tempDir);
        tempDir = null;
        return {
          ok: false,
          message:
            "Attached files on this message exceed the per-task staging size limit. Remove some attachments and try again.",
        };
      }
      const dstPath = path.join(tempDir, file.relPath);
      const copied = await copyFileSafeAsync(file.srcPath, dstPath, {
        mode: 0o400,
        maxBytes: Math.min(studioMaxFileBytes, remainingBytes),
        sourceContainmentRoot: canonicalManagedWorkDir,
        destinationContainmentRoot: tempDir,
        signal,
      });
      totalBytes += copied.sizeBytes;
      copiedCount += 1;
    }

    for (const file of eligibleCarryOver) {
      if (signal.aborted) {
        cleanupDisposableRunInputs(tempDir);
        tempDir = null;
        return { ok: true, dir: null };
      }
      if (copiedCount >= maxFiles) {
        break;
      }
      const remainingBytes = maxTotalBytes - totalBytes;
      if (remainingBytes <= 0) {
        break;
      }
      await args.onBeforeFileCopy?.(file.relPath, signal);
      if (signal.aborted) {
        cleanupDisposableRunInputs(tempDir);
        tempDir = null;
        return { ok: true, dir: null };
      }
      const dstPath = path.join(tempDir, file.relPath);
      try {
        const copied = await copyFileSafeAsync(file.srcPath, dstPath, {
          mode: 0o400,
          maxBytes: Math.min(studioMaxFileBytes, remainingBytes),
          sourceContainmentRoot: canonicalManagedWorkDir,
          destinationContainmentRoot: tempDir,
          signal,
        });
        totalBytes += copied.sizeBytes;
        copiedCount += 1;
      } catch {
        if (signal.aborted) {
          cleanupDisposableRunInputs(tempDir);
          tempDir = null;
          return { ok: true, dir: null };
        }
        // Best-effort carry-over: skip stale, removed, or oversized old files without blocking the run.
      }
    }

    if (signal.aborted || copiedCount === 0) {
      cleanupDisposableRunInputs(tempDir);
      tempDir = null;
      return { ok: true, dir: null };
    }

    return { ok: true, dir: tempDir };
  } catch {
    if (tempDir !== null) {
      cleanupDisposableRunInputs(tempDir);
    }
    if (signal.aborted) {
      return { ok: true, dir: null };
    }
    return {
      ok: false,
      message: "Could not prepare attached files for this task. Retry when ready.",
    };
  }
};

/**
 * Copies attached files from `managedWorkDir` (`chats/<chatId>/work`) into a
 * fresh `0700` temp folder outside `protectedRoots` and `workDir`.
 *
 * Interruption-safe: aborting the fiber aborts any in-flight file copy, awaits
 * handle closure, and deletes the temporary directory before interruption settles;
 * on success, `onClaim` runs inside the uninterruptible mask so directory ownership
 * can never be lost between staging and registration.
 */
export const stageDisposableRunInputs = (
  args: StageDisposableRunInputsArgs,
): Effect.Effect<StageDisposableRunInputsResult> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const abortController = new AbortController();
      const stagingPromise = runStageDisposableRunInputs(args, abortController.signal);
      const result = yield* restore(Effect.promise(() => stagingPromise)).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            abortController.abort();
            const settled = await stagingPromise.catch(() => null);
            if (settled !== null && settled.ok && settled.dir !== null) {
              cleanupDisposableRunInputs(settled.dir);
            }
          }),
        ),
      );
      if (result.ok && result.dir !== null) {
        args.onClaim?.(result.dir);
      }
      return result;
    }),
  );
