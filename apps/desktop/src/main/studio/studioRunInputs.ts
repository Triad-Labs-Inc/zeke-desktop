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
const maxRunInputFiles = 256;
const maxRunInputDepth = 4;
const maxRunInputTotalBytes = 512 * 1024 * 1024;

interface StagedInputEntry {
  readonly srcPath: string;
  readonly relPath: string;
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

const collectRegularFiles = async (
  rootDir: string,
  relDir: string,
  depth: number,
  results: Array<StagedInputEntry>,
): Promise<boolean> => {
  const currentDir = relDir.length === 0 ? rootDir : path.join(rootDir, relDir);
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name.startsWith(".tmp-")) {
      continue;
    }
    const relPath = relDir.length === 0 ? entry.name : path.join(relDir, entry.name);
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isFile()) {
      if (results.length >= maxRunInputFiles) {
        return false;
      }
      results.push({ srcPath: fullPath, relPath });
    } else if (entry.isDirectory() && depth < maxRunInputDepth) {
      assertContainedPath(rootDir, fullPath, { rejectSymlinks: true });
      const withinLimit = await collectRegularFiles(rootDir, relPath, depth + 1, results);
      if (!withinLimit) {
        return false;
      }
    }
  }
  return true;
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

/**
 * Copies regular files currently staged in `managedWorkDir` (`chats/<chatId>/work`)
 * into a fresh `0700` temp folder outside `protectedRoots` and `workDir`.
 * Returns `{ ok: true, dir: null }` when no attached files exist in `managedWorkDir`.
 */
export const stageDisposableRunInputs = (args: {
  readonly managedWorkDir: string;
  readonly studioRoot: string;
  readonly protectedRoots: ReadonlyArray<string>;
  readonly workDir: string;
}): Effect.Effect<StageDisposableRunInputsResult> =>
  Effect.tryPromise({
    try: async (): Promise<StageDisposableRunInputsResult> => {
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

      const files: Array<StagedInputEntry> = [];
      const withinFileLimit = await collectRegularFiles(canonicalManagedWorkDir, "", 0, files);
      if (!withinFileLimit) {
        return {
          ok: false,
          message: "Too many attached files are staged in this conversation to prepare this task.",
        };
      }
      if (files.length === 0) {
        return { ok: true, dir: null };
      }

      const rawTempDir = await mkdtemp(path.join(os.tmpdir(), runInputsDirPrefix));
      const tempDir = realpathSync.native(rawTempDir);
      try {
        chmodDirNoFollow(tempDir, 0o700);
        const disallowedRoots = [args.studioRoot, ...args.protectedRoots, args.workDir];
        for (const root of disallowedRoots) {
          if (root.trim().length > 0 && pathsOverlapCaseInsensitive(tempDir, root)) {
            cleanupDisposableRunInputs(tempDir);
            return {
              ok: false,
              message: "Could not create an isolated temporary folder for attached files.",
            };
          }
        }

        let totalBytes = 0;
        for (const file of files) {
          const remainingBytes = maxRunInputTotalBytes - totalBytes;
          if (remainingBytes <= 0) {
            cleanupDisposableRunInputs(tempDir);
            return {
              ok: false,
              message: "Attached files exceed the per-task staging size limit.",
            };
          }
          const dstPath = path.join(tempDir, file.relPath);
          const copied = await copyFileSafeAsync(file.srcPath, dstPath, {
            mode: 0o400,
            maxBytes: Math.min(studioMaxFileBytes, remainingBytes),
            sourceContainmentRoot: canonicalManagedWorkDir,
            destinationContainmentRoot: tempDir,
          });
          totalBytes += copied.sizeBytes;
        }
        return { ok: true, dir: tempDir };
      } catch (error) {
        cleanupDisposableRunInputs(tempDir);
        throw error;
      }
    },
    catch: () => ({
      ok: false as const,
      message: "Could not prepare attached files for this task. Retry when ready.",
    }),
  }).pipe(Effect.catch((result) => Effect.succeed(result)));
