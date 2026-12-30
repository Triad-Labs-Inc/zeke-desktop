import type { StudioLibraryFile, StudioLibraryFileVersion, StudioScope } from "@zeke/shared";
import { Data, Effect } from "effect";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  constants as fsConstants,
  lstatSync,
  readdirSync,
  rmSync,
  type Stats,
} from "node:fs";
import { copyFile, link, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  lstatIfExists,
  sha256FileNoFollowAsync,
  stageVerifiedCopyToDirAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import {
  assertContainedPath,
  type ContainedPathOptions,
  type ContainmentRoot,
  StudioPathContainmentError,
} from "../../studio/pathContainment.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";
import { extractIndexableTextAsync, isRichOffThreadIndexableFile } from "./studioTextExtract.ts";

export class StudioPromotionError extends Data.TaggedError("StudioPromotionError")<{
  readonly code: "containment" | "io_error" | "concurrent_change" | "version_conflict";
  readonly message: string;
}> {}

export const safeVersionExtensionFor = (filePath: string): string => {
  const ext = path.extname(filePath).toLowerCase();
  return /^\.[a-z0-9]{1,16}$/.test(ext) ? ext : "";
};

export const safeLstatEffect = (
  targetPath: string,
  fallbackMessage = "Could not inspect Studio file path.",
): Effect.Effect<Stats | undefined, StudioPromotionError> =>
  Effect.try({
    try: () => lstatIfExists(targetPath),
    catch: () =>
      new StudioPromotionError({
        code: "io_error",
        message: fallbackMessage,
      }),
  });

export const safeAssertContainedEffect = (
  rootDir: ContainmentRoot,
  candidatePath: string,
  options?: ContainedPathOptions,
): Effect.Effect<string, StudioPromotionError> =>
  Effect.try({
    try: () => assertContainedPath(rootDir, candidatePath, options),
    catch: (error) =>
      new StudioPromotionError({
        code: error instanceof StudioPathContainmentError ? "containment" : "io_error",
        message:
          error instanceof StudioPathContainmentError
            ? error.message
            : "Studio path failed containment verification.",
      }),
  });

/**
 * Guarded, non-clobbering live `current/` publication helpers and crash-safe
 * `.preserve-*` backup reconciliation for Studio library files.
 *
 * Security & durability invariants:
 * - Moved-aside live files use `.preserve-prev-*` / `.preserve-discard-*`
 *   (NEVER `.tmp-*` / `.stage-*`) so startup temp sweeps can NEVER destroy an
 *   interrupted restore/capture backup before its bytes are reconciled into
 *   SQLite version history.
 * - Live replacement always moves the existing `current/` aside first and
 *   publishes via `link()` (or `COPYFILE_EXCL` fallback) so a concurrent atomic
 *   save by an external editor is never overwritten.
 */

export const preserveBackupPrefix = ".preserve-prev-";
export const preserveDiscardPrefix = ".preserve-discard-";

const hardLinkUnsupportedCodes = new Set(["EPERM", "EOPNOTSUPP", "ENOTSUP", "ENOSYS"]);

export const errnoCodeOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

export const unlinkFileBestEffortAsync = async (filePath: string): Promise<void> => {
  try {
    // On POSIX, unlinking depends only on parent directory permissions, not the file mode;
    // avoid symlink-following `chmod(path)` which could mutate an external target on swap.
    await rm(filePath, { force: true });
  } catch {
    // Best-effort cleanup of staged/reconciled artifact.
  }
};

export const publishExclusiveNoOverwrite = async (
  srcPath: string,
  dstPath: string,
): Promise<"ok" | "exists"> => {
  try {
    await link(srcPath, dstPath);
    return "ok";
  } catch (err) {
    const code = errnoCodeOf(err);
    if (code === "EEXIST") {
      return "exists";
    }
    if (code !== undefined && hardLinkUnsupportedCodes.has(code)) {
      try {
        await copyFile(srcPath, dstPath, fsConstants.COPYFILE_EXCL);
        return "ok";
      } catch (copyErr) {
        if (errnoCodeOf(copyErr) === "EEXIST") {
          return "exists";
        }
        throw copyErr;
      }
    }
    throw err;
  }
};

export const isPreservedBackupFileName = (name: string): boolean =>
  name.startsWith(preserveBackupPrefix) || name.startsWith(preserveDiscardPrefix);

/**
 * Lists verified regular `.preserve-prev-*` / `.preserve-discard-*` files
 * strictly contained inside both `studioRoot` and `currentDir`.
 */
export const listPreservedBackupsInCurrentDir = (
  studioRoot: ContainmentRoot,
  currentDir: string,
): ReadonlyArray<string> => {
  let verifiedDir: string;
  try {
    verifiedDir = assertContainedPath(studioRoot, currentDir, { rejectSymlinks: true });
  } catch {
    return [];
  }
  const dirStat = lstatIfExists(verifiedDir);
  if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [];
  }
  let entries: ReadonlyArray<string>;
  try {
    entries = readdirSync(verifiedDir).toSorted();
  } catch {
    return [];
  }
  const backups: Array<string> = [];
  for (const name of entries) {
    if (!isPreservedBackupFileName(name)) {
      continue;
    }
    try {
      const candidate = assertContainedPath(verifiedDir, name, { rejectSymlinks: true });
      assertContainedPath(studioRoot, candidate, { rejectSymlinks: true });
      const stat = lstatIfExists(candidate);
      if (stat !== undefined && !stat.isSymbolicLink() && stat.isFile()) {
        backups.push(candidate);
      }
    } catch {
      // Ignore symlinks or vanishing files.
    }
  }
  return backups;
};

export interface GuardedPublishResult {
  readonly outcome: "published" | "concurrent_create";
  readonly replacedBackupAbs: string | null;
  readonly stagedConsumed: boolean;
  readonly retainBackupDurably: (backupAbs: string) => Promise<void>;
  readonly restoreBackupToCurrent: (backupAbs: string) => Promise<void>;
}

/**
 * Executes a non-clobbering two-step live publication into `currentAbs`:
 * 1. Moves any existing regular `currentAbs` aside into `.preserve-prev-<uuid>`
 *    (outside `.tmp-*` so crashes never lose its bytes).
 * 2. Publishes `tmpToPublish` via `link()` / `COPYFILE_EXCL` so a concurrent
 *    atomic save at `currentAbs` returns `"concurrent_create"` instead of being
 *    overwritten.
 */
export const publishCurrentGuardedAsync = async (args: {
  readonly studioRoot: string;
  readonly currentDir: string;
  readonly currentAbs: string;
  readonly tmpToPublish: string;
  readonly stagedSha256: string;
  readonly safeExt: string;
}): Promise<GuardedPublishResult> => {
  const { studioRoot, currentDir, currentAbs, tmpToPublish, stagedSha256, safeExt } = args;
  assertContainedPath(studioRoot, currentDir, { rejectSymlinks: true });
  assertContainedPath(studioRoot, currentAbs, { allowNonExistent: true, rejectSymlinks: true });

  const retainBackupDurably = async (backupAbs: string): Promise<void> => {
    try {
      const durableRecovery = assertContainedPath(
        currentDir,
        `recovered-${randomUUID()}${safeExt}`,
        { allowNonExistent: true, rejectSymlinks: true },
      );
      await rename(backupAbs, durableRecovery);
    } catch {
      // Remains safely in `.preserve-*` for startup reconciliation.
    }
  };

  const restoreMovedBackupNonClobbering = async (backupToRestore: string): Promise<void> => {
    try {
      const res = await publishExclusiveNoOverwrite(backupToRestore, currentAbs);
      if (res === "ok") {
        await unlinkFileBestEffortAsync(backupToRestore);
        return;
      }
    } catch {
      // Fall through to durable retention.
    }
    await retainBackupDurably(backupToRestore);
  };

  const restoreBackupToCurrent = async (backupAbs: string): Promise<void> => {
    try {
      const liveNow = await sha256FileNoFollowAsync(currentAbs, studioMaxFileBytes, {
        containmentRoot: studioRoot,
      });
      if (liveNow.sha256 !== stagedSha256) {
        await retainBackupDurably(backupAbs);
        return;
      }
      const discardPath = assertContainedPath(
        currentDir,
        `${preserveDiscardPrefix}${randomUUID()}`,
        { allowNonExistent: true, rejectSymlinks: true },
      );
      await rename(currentAbs, discardPath);
      try {
        const movedHash = await sha256FileNoFollowAsync(discardPath, studioMaxFileBytes, {
          containmentRoot: studioRoot,
        });
        if (movedHash.sha256 === stagedSha256) {
          await unlinkFileBestEffortAsync(discardPath);
        } else {
          await retainBackupDurably(discardPath);
        }
      } catch {
        await retainBackupDurably(discardPath);
      }
      await restoreMovedBackupNonClobbering(backupAbs);
    } catch {
      await retainBackupDurably(backupAbs);
    }
  };

  let replacedBackupAbs: string | null = null;
  const prevStat = lstatIfExists(currentAbs);
  if (prevStat !== undefined) {
    if (prevStat.isSymbolicLink() || !prevStat.isFile()) {
      throw new StudioPathContainmentError({
        reason: "symlink_rejected",
        message: "Live library file is not a regular file.",
      });
    }
    const backupPath = assertContainedPath(currentDir, `${preserveBackupPrefix}${randomUUID()}`, {
      allowNonExistent: true,
      rejectSymlinks: true,
    });
    try {
      await rename(currentAbs, backupPath);
      replacedBackupAbs = backupPath;
    } catch (moveErr) {
      if (errnoCodeOf(moveErr) === "ENOENT") {
        return {
          outcome: "concurrent_create",
          replacedBackupAbs: null,
          stagedConsumed: false,
          retainBackupDurably,
          restoreBackupToCurrent,
        };
      }
      throw moveErr;
    }
  }

  try {
    const res = await publishExclusiveNoOverwrite(tmpToPublish, currentAbs);
    if (res === "exists") {
      return {
        outcome: "concurrent_create",
        replacedBackupAbs,
        stagedConsumed: false,
        retainBackupDurably,
        restoreBackupToCurrent,
      };
    }
    await unlinkFileBestEffortAsync(tmpToPublish);
    return {
      outcome: "published",
      replacedBackupAbs,
      stagedConsumed: true,
      retainBackupDurably,
      restoreBackupToCurrent,
    };
  } catch (publishErr) {
    if (replacedBackupAbs !== null) {
      await restoreMovedBackupNonClobbering(replacedBackupAbs);
    }
    throw publishErr;
  }
};

export const hasVerifiedCommittedCopyOnDiskAsync = async (args: {
  readonly studioRoot: ContainmentRoot;
  readonly scopeDir: string;
  readonly versions: ReadonlyArray<StudioLibraryFileVersion>;
  readonly expectedSha256: string;
  readonly extraCandidateAbs?: string;
}): Promise<boolean> => {
  const candidates: Array<string> = [];
  if (args.extraCandidateAbs !== undefined) {
    candidates.push(args.extraCandidateAbs);
  }
  for (const version of args.versions) {
    if (version.sha256 !== args.expectedSha256) {
      continue;
    }
    const candidate = path.isAbsolute(version.snapshotPath)
      ? version.snapshotPath
      : path.join(args.scopeDir, ...version.snapshotPath.split("/"));
    candidates.push(candidate);
  }
  for (const candidate of candidates) {
    try {
      const verified = assertContainedPath(args.studioRoot, candidate, { rejectSymlinks: true });
      const hashed = await sha256FileNoFollowAsync(verified, studioMaxFileBytes, {
        containmentRoot: args.studioRoot,
      });
      if (hashed.sha256 === args.expectedSha256) {
        return true;
      }
    } catch {
      // Missing, corrupted, or out-of-root candidate; keep checking remaining copies.
    }
  }
  return false;
};

export interface RepairCurrentResult {
  readonly currentAbs: string;
  readonly snapshotAbs: string;
  readonly repaired: boolean;
  readonly hasUnsavedExternalEdit: boolean;
  readonly liveHash?: {
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly dev: number;
    readonly ino: number;
  };
}

/**
 * Verifies a library file's live `current/` bytes against its committed latest
 * version SHA-256 and restores `current/` from the committed snapshot ONLY when
 * `current/` is confirmed absent (`ENOENT`) or matches an older committed
 * version. Unreadable, oversized, or unknown live edits are NEVER overwritten.
 */
export const repairCurrentFromCommittedSnapshot = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly file: StudioLibraryFile;
  readonly latestVersion: StudioLibraryFileVersion;
  readonly committedVersions?: ReadonlyArray<StudioLibraryFileVersion>;
  readonly fallbackSourceAbsPath?: string;
  /** `directories.studioRoot`, verified once by a pass over many files. */
  readonly verifiedRoot?: ContainmentRoot;
}): Effect.Effect<RepairCurrentResult, StudioPromotionError> =>
  Effect.gen(function* () {
    const { store, directories, scope, file, latestVersion } = args;
    const studioRoot = args.verifiedRoot ?? directories.studioRoot;
    const snapAbs = yield* directories
      .validateAttachmentRelativePath(scope, latestVersion.snapshotPath)
      .pipe(Effect.orElseSucceed(() => null));

    const libPaths = yield* Effect.try({
      try: () => directories.libraryFilePaths(scope, file.fileId),
      catch: () =>
        new StudioPromotionError({
          code: "containment",
          message: "Invalid Studio library file identifier.",
        }),
    });
    const safeName = sanitizeAttachmentName(path.basename(file.storagePath) || file.displayName);
    // Check whether `current/` itself exists before calling `assertContainedPath(currentDir, ...)`:
    // if `current/` was deleted externally or after a crash, treat `liveStat` as missing so
    // `ensureLibraryFileDirectories` below recreates it and restores the committed snapshot.
    const currentDirStat = yield* safeLstatEffect(
      libPaths.currentDir,
      "Could not inspect live Studio library folder.",
    );
    let expectedCurrentAbs = path.join(libPaths.currentDir, safeName);
    let liveStat: Stats | undefined;
    if (currentDirStat !== undefined) {
      if (currentDirStat.isSymbolicLink() || !currentDirStat.isDirectory()) {
        return yield* Effect.fail(
          new StudioPromotionError({
            code: "containment",
            message: "Live Studio library folder is not a regular directory.",
          }),
        );
      }
      expectedCurrentAbs = yield* safeAssertContainedEffect(libPaths.currentDir, safeName, {
        allowNonExistent: true,
        rejectSymlinks: true,
      }).pipe(
        Effect.tap((candidate) =>
          safeAssertContainedEffect(studioRoot, candidate, {
            allowNonExistent: true,
            rejectSymlinks: true,
          }),
        ),
      );
      liveStat = yield* safeLstatEffect(
        expectedCurrentAbs,
        "Could not inspect live Studio library file.",
      );
    }

    let knownCommittedVersions: ReadonlyArray<StudioLibraryFileVersion> =
      args.committedVersions ?? [latestVersion];
    if (liveStat !== undefined) {
      if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
        return yield* Effect.fail(
          new StudioPromotionError({
            code: "containment",
            message: "Live Studio library file is not a regular file; preserving it untouched.",
          }),
        );
      }
      // Distinguish confirmed absence (`ENOENT`) from unreadable/oversized live edits:
      // NEVER overwrite an existing regular file we could not hash and verify.
      const liveHash = yield* Effect.tryPromise({
        try: () =>
          sha256FileNoFollowAsync(expectedCurrentAbs, studioMaxFileBytes, {
            containmentRoot: studioRoot,
          }),
        catch: () =>
          new StudioPromotionError({
            code: "io_error",
            message: "Could not verify live Studio library file; preserving it untouched.",
          }),
      });
      if (liveHash.sha256 === latestVersion.sha256) {
        return {
          currentAbs: expectedCurrentAbs,
          snapshotAbs: snapAbs ?? expectedCurrentAbs,
          repaired: false,
          hasUnsavedExternalEdit: false,
          liveHash: {
            sha256: liveHash.sha256,
            sizeBytes: liveHash.sizeBytes,
            dev: liveHash.dev,
            ino: liveHash.ino,
          },
        };
      }
      knownCommittedVersions =
        args.committedVersions ??
        (yield* store
          .listLibraryFileVersions(scope, file.fileId)
          .pipe(Effect.orElseSucceed(() => [latestVersion])));
      const matchesHistoricalCommitted = yield* Effect.promise(() =>
        hasVerifiedCommittedCopyOnDiskAsync({
          studioRoot,
          scopeDir: directories.scopeDir(scope),
          versions: knownCommittedVersions,
          expectedSha256: liveHash.sha256,
        }),
      );
      if (!matchesHistoricalCommitted) {
        return {
          currentAbs: expectedCurrentAbs,
          snapshotAbs: snapAbs ?? expectedCurrentAbs,
          repaired: false,
          hasUnsavedExternalEdit: true,
          liveHash: {
            sha256: liveHash.sha256,
            sizeBytes: liveHash.sizeBytes,
            dev: liveHash.dev,
            ino: liveHash.ino,
          },
        };
      }
    }

    const restoreSource = snapAbs ?? args.fallbackSourceAbsPath ?? null;
    if (restoreSource === null) {
      return yield* Effect.fail(
        new StudioPromotionError({
          code: "io_error",
          message: "Could not locate committed snapshot to repair Studio library file.",
        }),
      );
    }

    const libDirs = yield* directories.ensureLibraryFileDirectories(scope, file.fileId).pipe(
      Effect.mapError(
        (err) =>
          new StudioPromotionError({
            code: err.code === "containment" ? "containment" : "io_error",
            message: err.message,
          }),
      ),
    );
    const targetCurrentAbs = yield* safeAssertContainedEffect(libDirs.currentDir, safeName, {
      allowNonExistent: true,
      rejectSymlinks: true,
    });

    const repairPublish = yield* Effect.tryPromise({
      try: async () => {
        const usingCommittedSnapshot = snapAbs !== null && restoreSource === snapAbs;
        const staged = await stageVerifiedCopyToDirAsync(restoreSource, libDirs.currentDir, {
          mode: 0o600,
          maxBytes: studioMaxFileBytes,
          expectedSha256: latestVersion.sha256,
          verifyReadBack: true,
          preferCoW: usingCommittedSnapshot,
          sourceContainmentRoot: directories.studioRoot,
        });
        try {
          if (liveStat === undefined) {
            const exclusive = await publishExclusiveNoOverwrite(staged.tmpPath, targetCurrentAbs);
            await unlinkFileBestEffortAsync(staged.tmpPath);
            return exclusive === "ok"
              ? ({ status: "repaired" as const } as const)
              : ({ status: "concurrent_external" as const } as const);
          }
          const guarded = await publishCurrentGuardedAsync({
            studioRoot: directories.studioRoot,
            currentDir: libDirs.currentDir,
            currentAbs: targetCurrentAbs,
            tmpToPublish: staged.tmpPath,
            stagedSha256: latestVersion.sha256,
            safeExt: safeVersionExtensionFor(safeName),
          });
          if (!guarded.stagedConsumed) {
            await unlinkFileBestEffortAsync(staged.tmpPath);
          }
          if (guarded.replacedBackupAbs !== null) {
            try {
              const movedHash = await sha256FileNoFollowAsync(
                guarded.replacedBackupAbs,
                studioMaxFileBytes,
                { containmentRoot: directories.studioRoot },
              );
              const hasProtectedCopy = await hasVerifiedCommittedCopyOnDiskAsync({
                studioRoot: directories.studioRoot,
                scopeDir: directories.scopeDir(scope),
                versions: knownCommittedVersions,
                expectedSha256: movedHash.sha256,
              });
              if (hasProtectedCopy) {
                await unlinkFileBestEffortAsync(guarded.replacedBackupAbs);
              }
            } catch {
              // Unreadable backup stays safely in `.preserve-*`.
            }
          }
          return guarded.outcome === "published"
            ? ({ status: "repaired" as const } as const)
            : ({ status: "concurrent_external" as const } as const);
        } catch (error) {
          await unlinkFileBestEffortAsync(staged.tmpPath);
          throw error;
        }
      },
      catch: () =>
        new StudioPromotionError({
          code: "io_error",
          message: "Could not restore Studio library file from committed snapshot.",
        }),
    });

    if (repairPublish.status === "concurrent_external") {
      const concurrentHash = yield* Effect.tryPromise({
        try: () =>
          sha256FileNoFollowAsync(targetCurrentAbs, studioMaxFileBytes, {
            containmentRoot: directories.studioRoot,
          }),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => null));
      if (concurrentHash !== null && concurrentHash.sha256 !== latestVersion.sha256) {
        return {
          currentAbs: targetCurrentAbs,
          snapshotAbs: snapAbs ?? targetCurrentAbs,
          repaired: false,
          hasUnsavedExternalEdit: true,
          liveHash: {
            sha256: concurrentHash.sha256,
            sizeBytes: concurrentHash.sizeBytes,
            dev: concurrentHash.dev,
            ino: concurrentHash.ino,
          },
        };
      }
      return {
        currentAbs: targetCurrentAbs,
        snapshotAbs: snapAbs ?? targetCurrentAbs,
        repaired: false,
        hasUnsavedExternalEdit: false,
      };
    }

    if (!isRichOffThreadIndexableFile(file.relativePath, file.mimeType)) {
      const indexText = yield* Effect.tryPromise({
        try: () =>
          extractIndexableTextAsync(
            targetCurrentAbs,
            file.relativePath,
            file.mimeType,
            directories.studioRoot,
          ),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => ""));
      yield* store
        .indexLibraryFileContent(scope, {
          fileId: file.fileId,
          displayName: file.displayName,
          relativePath: file.relativePath,
          content: indexText,
          expectedVersionId: latestVersion.versionId,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
    }

    return {
      currentAbs: targetCurrentAbs,
      snapshotAbs: snapAbs ?? targetCurrentAbs,
      repaired: true,
      hasUnsavedExternalEdit: false,
    };
  });

const makeTreeOwnerWritableBestEffort = (dir: string, depth = 0): void => {
  if (depth > 8) {
    return;
  }
  let entries: ReadonlyArray<string>;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = path.join(dir, name);
    try {
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        chmodSync(full, 0o700);
        makeTreeOwnerWritableBestEffort(full, depth + 1);
      } else if (stat.isFile()) {
        chmodSync(full, 0o600);
      }
    } catch {
      // Best-effort permission relaxation before cleanup.
    }
  }
};

export const cleanupUncommittedDir = (rootDir: string, candidateDir: string): void => {
  try {
    const rootStat = lstatIfExists(rootDir);
    const dirStat = lstatIfExists(candidateDir);
    if (
      rootStat === undefined ||
      rootStat.isSymbolicLink() ||
      !rootStat.isDirectory() ||
      dirStat === undefined ||
      dirStat.isSymbolicLink() ||
      !dirStat.isDirectory()
    ) {
      return;
    }
    const verified = assertContainedPath(rootDir, candidateDir, { rejectSymlinks: true });
    makeTreeOwnerWritableBestEffort(verified);
    rmSync(verified, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of uncommitted staging directory.
  }
};
