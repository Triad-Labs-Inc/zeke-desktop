import type { StudioLibraryFile, StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  lstatIfExists,
  sha256FileNoFollowAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import { assertContainedPath } from "../../studio/pathContainment.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";

/**
 * Bounded working-directory file scanner and strict protected-copy verifier
 * for Studio chat capture and pre-delete drain.
 */

export const studioMaxScanFiles = 500;
const studioMaxScanDepth = 12;

const ignoredDirNames = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "__pycache__",
  ".venv",
  ".zeke-versions",
  ".DS_Store",
]);

const isIgnoredFileName = (name: string): boolean =>
  name === ".DS_Store" ||
  name.startsWith("~$") ||
  name.startsWith(".tmp-") ||
  name.startsWith(".stage-") ||
  name.endsWith(".tmp") ||
  name.endsWith(".part") ||
  name.endsWith(".crdownload");

export interface DiscoveredWorkFile {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly displayName: string;
  readonly sizeBytes: number;
  readonly dev: number;
  readonly ino: number;
}

export interface WalkWorkFilesResult {
  readonly workReal: string;
  readonly files: ReadonlyArray<DiscoveredWorkFile>;
  readonly truncated: boolean;
  readonly skippedRegularFiles: number;
  readonly retryableWalkErrors: number;
}

export const collectWorkFiles = (
  workDir: string,
  excludeRelativePaths?: ReadonlySet<string>,
  studioRoot?: string,
): WalkWorkFilesResult => {
  const rootStat = lstatIfExists(workDir);
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      workReal: workDir,
      files: [],
      truncated: false,
      skippedRegularFiles: 0,
      retryableWalkErrors: 0,
    };
  }
  let workReal: string;
  try {
    if (studioRoot !== undefined) {
      assertContainedPath(studioRoot, workDir, { rejectSymlinks: true });
    }
    workReal = realpathSync.native(workDir);
  } catch {
    return {
      workReal: workDir,
      files: [],
      truncated: false,
      skippedRegularFiles: 1,
      retryableWalkErrors: 1,
    };
  }

  const discovered: Array<DiscoveredWorkFile> = [];
  let truncated = false;
  let skippedRegularFiles = 0;
  let retryableWalkErrors = 0;

  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (truncated) {
      return;
    }
    if (depth > studioMaxScanDepth) {
      skippedRegularFiles += 1;
      return;
    }
    let names: Array<string>;
    try {
      names = readdirSync(dir).toSorted();
    } catch {
      skippedRegularFiles += 1;
      retryableWalkErrors += 1;
      return;
    }
    for (const name of names) {
      if (ignoredDirNames.has(name) || isIgnoredFileName(name)) {
        continue;
      }
      const fullPath = path.join(dir, name);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(fullPath);
      } catch {
        skippedRegularFiles += 1;
        retryableWalkErrors += 1;
        continue;
      }
      if (stat.isSymbolicLink()) {
        continue;
      }
      const rel = relPrefix.length > 0 ? `${relPrefix}/${name}` : name;
      if (stat.isDirectory()) {
        walk(fullPath, rel, depth + 1);
        if (truncated) {
          return;
        }
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }
      if (stat.size > studioMaxFileBytes) {
        skippedRegularFiles += 1;
        continue;
      }
      try {
        const verified = assertContainedPath(workReal, fullPath, { rejectSymlinks: true });
        if (studioRoot !== undefined) {
          assertContainedPath(studioRoot, verified, { rejectSymlinks: true });
        }
        const relFromWork = path.relative(workReal, verified).split(path.sep).join("/");
        if (relFromWork.length === 0 || relFromWork.length > 1024) {
          skippedRegularFiles += 1;
          continue;
        }
        if (excludeRelativePaths?.has(relFromWork) === true) {
          continue;
        }
        if (discovered.length >= studioMaxScanFiles) {
          truncated = true;
          return;
        }
        discovered.push({
          absolutePath: verified,
          relativePath: relFromWork,
          displayName: sanitizeAttachmentName(name),
          sizeBytes: stat.size,
          dev: stat.dev,
          ino: stat.ino,
        });
      } catch {
        skippedRegularFiles += 1;
      }
    }
  };

  walk(workReal, "", 0);
  return { workReal, files: discovered, truncated, skippedRegularFiles, retryableWalkErrors };
};

/**
 * Verifies during `strictVerify` pre-delete scans that an actual protected
 * copy of `file` matching `expectedSha256` currently exists on disk inside
 * `library/` or `imports/` (never trusting stale manifest provenance alone).
 */
export const verifyProtectedCopyExists = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  file: StudioLibraryFile,
  expectedSha256: string,
): Effect.Effect<boolean, StudioStoreError> =>
  Effect.gen(function* () {
    const versions = yield* store.listLibraryFileVersions(scope, file.fileId);
    const candidateRelPaths: Array<string> = [];
    for (const v of versions) {
      if (v.sha256 === expectedSha256) {
        candidateRelPaths.push(v.snapshotPath);
      }
    }
    candidateRelPaths.push(file.storagePath);
    if (file.originalPath !== null) {
      candidateRelPaths.push(file.originalPath);
    }

    const seen = new Set<string>();
    for (const relPath of candidateRelPaths) {
      if (seen.has(relPath)) {
        continue;
      }
      seen.add(relPath);
      const abs = yield* directories
        .validateAttachmentRelativePath(scope, relPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (abs === null) {
        continue;
      }
      const hashed = yield* Effect.tryPromise({
        try: () =>
          sha256FileNoFollowAsync(abs, studioMaxFileBytes, {
            containmentRoot: directories.studioRoot,
          }),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => null));
      if (hashed !== null && hashed.sha256 === expectedSha256) {
        return true;
      }
    }
    return false;
  });
