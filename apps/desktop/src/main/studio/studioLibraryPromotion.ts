import {
  type StudioLibraryFile,
  type StudioLibraryFileOrigin,
  type StudioLibraryFileVersion,
  type StudioScope,
} from "@zeke/shared";
import { Data, Effect, Semaphore } from "effect";
import { chmodSync, lstatSync, readdirSync, rmSync, type Stats } from "node:fs";
import { chmod, constants as fsConstants, copyFile, link, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  copyFileExclusiveAsync,
  copyFileSafeAsync,
  lstatIfExists,
  sha256FileNoFollowAsync,
  stageVerifiedCopyToDirAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import {
  assertContainedPath,
  type ContainedPathOptions,
  StudioPathContainmentError,
} from "../../studio/pathContainment.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";
import { scopeKeyOf } from "./studioProjection.ts";
import {
  readStagedManifest,
  recordStagedManifestEntries,
  recordStagedManifestEntry,
  serializeBoundedStagedManifest,
  type StagedAttachmentEntry,
} from "./studioStagedManifest.ts";
import { extractIndexableTextAsync, isRichOffThreadIndexableFile } from "./studioTextExtract.ts";

export {
  readStagedManifest,
  recordStagedManifestEntries,
  recordStagedManifestEntry,
  serializeBoundedStagedManifest,
  type StagedAttachmentEntry,
};

/**
 * Shared atomic library promotion, per-key Effect locks, safe containment/stat
 * wrappers, and durable per-chat staged-attachment manifest helpers.
 *
 * Centralizes version allocation, verified copy staging, atomic SQLite
 * file+version commit, FTS5 indexing, and version pruning across attachment
 * import, post-run/pre-delete capture, and legacy directory migration.
 */

export const studioMaxLibraryVersions = 20;

export class StudioPromotionError extends Data.TaggedError("StudioPromotionError")<{
  readonly code: "containment" | "io_error" | "concurrent_change";
  readonly message: string;
}> {}

export const safeVersionExtensionFor = (filePath: string): string => {
  const ext = path.extname(filePath).toLowerCase();
  return /^\.[a-z0-9]{1,16}$/.test(ext) ? ext : "";
};

/** Per-key Effect semaphore serializer with automatic idle map cleanup. */
export const makeKeyedEffectLock = () => {
  const locks = new Map<string, { readonly sem: Semaphore.Semaphore; pending: number }>();
  return <A, E>(key: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      let entry = locks.get(key);
      if (entry === undefined) {
        entry = { sem: Semaphore.makeUnsafe(1), pending: 0 };
        locks.set(key, entry);
      }
      entry.pending += 1;
      const locked = entry;
      return locked.sem
        .withPermits(1)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              locked.pending -= 1;
              if (locked.pending === 0 && locks.get(key) === locked) {
                locks.delete(key);
              }
            }),
          ),
        );
    });
};

export type StudioLibraryFileLock = <A, E>(
  scope: StudioScope,
  fileId: string,
  effect: Effect.Effect<A, E>,
) => Effect.Effect<A, E>;

/** Per-`(scope, fileId)` serializer preventing concurrent cross-chat version collisions. */
export const makeLibraryFileLock = (): StudioLibraryFileLock => {
  const keyedLock = makeKeyedEffectLock();
  return (scope, fileId, effect) => keyedLock(`${scopeKeyOf(scope)}:${fileId}`, effect);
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
  rootDir: string,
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

export const extractIndexableTextEffect = (
  absPath: string,
  relativePath: string,
  mimeType: string,
): Effect.Effect<string> =>
  Effect.tryPromise({
    try: () => extractIndexableTextAsync(absPath, relativePath, mimeType),
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => ""));

/**
 * Selects version IDs to prune when total versions exceed `maxVersions`.
 * `versionsDesc` is sorted newest-first (`version_number DESC`).
 * Always preserves: latest (`versionsDesc[0]`), `v1`, and any `pinned` version.
 */
export const selectPrunableVersionIds = (
  versionsDesc: ReadonlyArray<StudioLibraryFileVersion>,
  maxVersions: number = studioMaxLibraryVersions,
): ReadonlyArray<string> => {
  if (versionsDesc.length <= maxVersions) {
    return [];
  }
  const protectedIds = new Set<string>();
  const latest = versionsDesc[0];
  if (latest !== undefined) {
    protectedIds.add(latest.versionId);
  }
  for (const v of versionsDesc) {
    if (v.versionNumber === 1 || v.pinned) {
      protectedIds.add(v.versionId);
    }
  }
  const remainingSlots = Math.max(0, maxVersions - protectedIds.size);
  const nonProtected = versionsDesc.filter((v) => !protectedIds.has(v.versionId));
  return nonProtected.slice(remainingSlots).map((v) => v.versionId);
};

export const pruneExcessVersions = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  fileId: string,
  maxVersions: number,
): Effect.Effect<number, StudioStoreError> =>
  Effect.gen(function* () {
    const versionsDesc = yield* store.listLibraryFileVersions(scope, fileId);
    const prunableIds = selectPrunableVersionIds(versionsDesc, maxVersions);
    if (prunableIds.length === 0) {
      return 0;
    }
    const deletedRows = yield* store.deleteLibraryFileVersions(scope, fileId, prunableIds);
    const versionsDir = directories.libraryFilePaths(scope, fileId).versionsDir;
    const scopeDir = directories.scopeDir(scope);
    for (const row of deletedRows) {
      try {
        const candidate = path.isAbsolute(row.snapshotPath)
          ? row.snapshotPath
          : path.join(scopeDir, ...row.snapshotPath.split("/"));
        const verified = assertContainedPath(versionsDir, candidate, { rejectSymlinks: true });
        try {
          chmodSync(verified, 0o600);
        } catch {
          // Best-effort for read-only snapshots.
        }
        rmSync(verified, { force: true });
      } catch {
        // Snapshot already missing or failed containment; DB row is pruned.
      }
    }
    return deletedRows.length;
  });

const ensureImmutableSnapshotAsync = async (
  srcAbsPath: string,
  dstAbsPath: string,
  expectedSha256: string,
  preferCoW = true,
): Promise<{
  readonly createdNew: boolean;
  readonly sizeBytes: number;
  readonly sha256: string;
}> => {
  const existing = lstatIfExists(dstAbsPath);
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new StudioPathContainmentError({
        reason: "symlink_rejected",
        message: "Existing library snapshot path is not a regular file.",
      });
    }
    const existingHash = await sha256FileNoFollowAsync(dstAbsPath, studioMaxFileBytes);
    if (existingHash.sha256 === expectedSha256) {
      return {
        createdNew: false,
        sizeBytes: existingHash.sizeBytes,
        sha256: existingHash.sha256,
      };
    }
    throw new Error("Library version snapshot already exists with different content.");
  }
  const copied = await copyFileExclusiveAsync(srcAbsPath, dstAbsPath, {
    mode: 0o400,
    maxBytes: studioMaxFileBytes,
    expectedSha256,
    verifyReadBack: true,
    preferCoW,
  });
  return { createdNew: true, sizeBytes: copied.sizeBytes, sha256: copied.sha256 };
};

const unlinkFileBestEffortAsync = async (filePath: string): Promise<void> => {
  try {
    await chmod(filePath, 0o600).catch(() => undefined);
    await rm(filePath, { force: true });
  } catch {
    // Best-effort rollback of uncommitted staged artifact.
  }
};

const errnoCodeOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

const hardLinkUnsupportedCodes = new Set(["EPERM", "EOPNOTSUPP", "ENOTSUP", "ENOSYS"]);

export interface PromoteFileVersionArgs {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly fileId: string;
  readonly sourceAbsPath: string;
  readonly expectedSha256: string;
  readonly expectedSizeBytes: number;
  readonly displayName: string;
  readonly relativePath: string;
  readonly origin: StudioLibraryFileOrigin;
  readonly mimeType: string;
  readonly sourceChatId: string | null;
  readonly sourceChatTitle?: string | null;
  readonly originalPathOverride?: string | null;
  readonly writeLibraryOriginal?: boolean;
  readonly runId?: string | null;
  readonly skipIfLatestMatches?: boolean;
  /**
   * When `false`, commits the immutable `versions/` snapshot and SQLite version row
   * without staging or renaming over `current/` (used when `sourceAbsPath` is already
   * live `current/` so concurrent external saves and open editor handles are never clobbered).
   */
  readonly publishCurrent?: boolean;
  /**
   * When `false`, streams from the `O_NOFOLLOW | O_NONBLOCK` source descriptor into
   * `versions/` instead of invoking `copyFile(COPYFILE_FICLONE_FORCE)` on an untrusted
   * source path (prevents FIFO blocking while still CoW-cloning from protected snapshots).
   */
  readonly preferCoWFromSource?: boolean;
  readonly pruneMaxVersions?: number;
  readonly fileLock?: StudioLibraryFileLock;
  /** Invoked after staging verified files and immediately before SQLite commits. */
  readonly beforeCommit?: () => Effect.Effect<void, StudioPromotionError>;
  /** Invoked immediately after SQLite commits, before publishing `current/`. */
  readonly onCommitted?: () => void;
  /** Optional Effect hook executed immediately after SQLite commits and before publishing `current/` (for crash-recovery testing). */
  readonly beforePublishCurrent?: () => Effect.Effect<void, StudioPromotionError>;
  /**
   * When set, publishes `current/` via a non-clobbering two-step swap:
   * 1. Atomically moves any existing regular `current/` file aside to a backup
   *    path via `rename(currentAbs, backupPath)` (capturing both in-place writes
   *    and any atomic `rename()` completed by an external editor right before).
   * 2. Publishes the staged file via `link(tmpToPublish, currentAbs)`, which
   *    fails with `EEXIST` if an external editor atomically created/renamed a
   *    new file at `currentAbs` between steps 1 and 2 — never overwriting it.
   *
   * Invokes this callback with `publishedCurrent: true` after a successful swap
   * (or `publishedCurrent: false` if `EEXIST` aborted publish after moving an
   * existing file aside). Calling `recoverBackup` restores `current/` when
   * `publishedCurrent` is true, or retains the backup out of `.tmp-*` otherwise.
   */
  readonly preserveReplacedCurrent?: (
    replacedBackupAbs: string,
    recoverBackup: Effect.Effect<void>,
    publishedCurrent: boolean,
  ) => Effect.Effect<void, StudioPromotionError>;
}

export interface PromoteFileVersionResult {
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion;
  readonly currentAbs: string;
  readonly snapshotAbs: string;
  readonly originalAbs: string | null;
  readonly skipped: boolean;
  readonly prunedVersionCount: number;
}

export interface RepairCurrentResult {
  readonly currentAbs: string;
  readonly snapshotAbs: string;
  readonly repaired: boolean;
  readonly hasUnsavedExternalEdit: boolean;
  readonly liveHash?: { readonly sha256: string; readonly sizeBytes: number };
}

/**
 * Verifies a library file's live `current/` bytes against its committed latest
 * version SHA-256 and atomically restores `current/` from the committed snapshot
 * (or verified fallback source) ONLY when `current/` is missing/unreadable or
 * still holds bytes from an older committed version (a crash between SQLite
 * commit and `current/` publish). Unknown bytes are preserved as an unsaved
 * external edit and never overwritten.
 */
export const repairCurrentFromCommittedSnapshot = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly file: StudioLibraryFile;
  readonly latestVersion: StudioLibraryFileVersion;
  readonly committedVersions?: ReadonlyArray<StudioLibraryFileVersion>;
  readonly fallbackSourceAbsPath?: string;
}): Effect.Effect<RepairCurrentResult, StudioPromotionError> =>
  Effect.gen(function* () {
    const { store, directories, scope, file, latestVersion } = args;
    const liveAbs = yield* directories
      .validateAttachmentRelativePath(scope, file.storagePath)
      .pipe(Effect.orElseSucceed(() => null));

    const snapAbs = yield* directories
      .validateAttachmentRelativePath(scope, latestVersion.snapshotPath)
      .pipe(Effect.orElseSucceed(() => null));

    if (liveAbs !== null) {
      const liveHash = yield* Effect.tryPromise({
        try: () => sha256FileNoFollowAsync(liveAbs, studioMaxFileBytes),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => null));
      if (liveHash !== null) {
        if (liveHash.sha256 === latestVersion.sha256) {
          return {
            currentAbs: liveAbs,
            snapshotAbs: snapAbs ?? liveAbs,
            repaired: false,
            hasUnsavedExternalEdit: false,
            liveHash: { sha256: liveHash.sha256, sizeBytes: liveHash.sizeBytes },
          };
        }
        const versions =
          args.committedVersions ??
          (yield* store
            .listLibraryFileVersions(scope, file.fileId)
            .pipe(Effect.orElseSucceed(() => [latestVersion])));
        const matchesHistoricalCommitted = versions.some((v) => v.sha256 === liveHash.sha256);
        if (!matchesHistoricalCommitted) {
          return {
            currentAbs: liveAbs,
            snapshotAbs: snapAbs ?? liveAbs,
            repaired: false,
            hasUnsavedExternalEdit: true,
            liveHash: { sha256: liveHash.sha256, sizeBytes: liveHash.sizeBytes },
          };
        }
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
    const safeName = sanitizeAttachmentName(path.basename(file.storagePath) || file.displayName);
    const targetCurrentAbs = yield* safeAssertContainedEffect(libDirs.currentDir, safeName, {
      allowNonExistent: true,
      rejectSymlinks: true,
    });

    yield* Effect.tryPromise({
      try: () =>
        copyFileSafeAsync(restoreSource, targetCurrentAbs, {
          mode: 0o600,
          maxBytes: studioMaxFileBytes,
          expectedSha256: latestVersion.sha256,
          verifyReadBack: true,
          preferCoW: true,
        }),
      catch: () =>
        new StudioPromotionError({
          code: "io_error",
          message: "Could not restore Studio library file from committed snapshot.",
        }),
    });

    if (!isRichOffThreadIndexableFile(file.relativePath, file.mimeType)) {
      const indexText = yield* extractIndexableTextEffect(
        targetCurrentAbs,
        file.relativePath,
        file.mimeType,
      );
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

/**
 * Atomically promotes a verified file copy into `library/<fileId>/` and commits
 * both `library_files` and `library_file_versions` in a single SQLite
 * transaction under a per-`(scope, fileId)` lock.
 *
 * Live `current/` is never overwritten before SQLite commits; on DB failure all
 * uncommitted temporary files and newly created snapshots are rolled back.
 */
export const promoteFileVersionToLibrary = (
  args: PromoteFileVersionArgs,
): Effect.Effect<PromoteFileVersionResult, StudioStoreError | StudioPromotionError> => {
  const work = Effect.gen(function* () {
    const { store, directories, scope, fileId } = args;
    const existingFile = yield* store.getLibraryFile(scope, fileId, { includeDeleted: true });
    const existingVersions =
      existingFile !== undefined ? yield* store.listLibraryFileVersions(scope, fileId) : [];
    const latestVersion = existingVersions[0];

    const isNewFile = existingFile === undefined;
    const safeName = sanitizeAttachmentName(existingFile?.displayName ?? args.displayName);

    if (
      args.skipIfLatestMatches === true &&
      existingFile !== undefined &&
      existingFile.deletedAt === null &&
      latestVersion !== undefined &&
      latestVersion.sha256 === args.expectedSha256
    ) {
      const verified = yield* repairCurrentFromCommittedSnapshot({
        store,
        directories,
        scope,
        file: existingFile,
        latestVersion,
        committedVersions: existingVersions,
        fallbackSourceAbsPath: args.sourceAbsPath,
      });
      return {
        file: existingFile,
        version: latestVersion,
        currentAbs: verified.currentAbs,
        snapshotAbs: verified.snapshotAbs,
        originalAbs: null,
        skipped: !verified.repaired,
        prunedVersionCount: 0,
      };
    }

    const versionNumber = (latestVersion?.versionNumber ?? 0) + 1;
    const ext = safeVersionExtensionFor(args.relativePath);
    const snapshotName = `v${versionNumber}${ext}`;
    const storageRelPath = `library/${fileId}/current/${safeName}`;
    const snapshotRelPath = `library/${fileId}/versions/${snapshotName}`;
    const shouldWriteOriginal = args.writeLibraryOriginal === true && isNewFile;
    const originalRelPath =
      args.originalPathOverride !== undefined
        ? args.originalPathOverride
        : shouldWriteOriginal
          ? `library/${fileId}/original/${safeName}`
          : (existingFile?.originalPath ?? null);

    const libDirs = yield* directories.ensureLibraryFileDirectories(scope, fileId).pipe(
      Effect.mapError(
        (err) =>
          new StudioPromotionError({
            code: err.code === "containment" ? "containment" : "io_error",
            message: err.message,
          }),
      ),
    );

    const currentAbs = yield* safeAssertContainedEffect(libDirs.currentDir, safeName, {
      allowNonExistent: true,
      rejectSymlinks: true,
    });
    const snapshotAbs = yield* safeAssertContainedEffect(libDirs.versionsDir, snapshotName, {
      allowNonExistent: true,
      rejectSymlinks: true,
    });
    const originalAbs = shouldWriteOriginal
      ? yield* safeAssertContainedEffect(libDirs.originalDir, safeName, {
          allowNonExistent: true,
          rejectSymlinks: true,
        })
      : null;

    let stagedCurrentTmp: string | null = null;
    let replacedBackupTmp: string | null = null;
    let retainReplacedBackup = false;
    let createdSnapshot = false;
    let createdOriginal = false;
    let committed = false;

    const shouldPublishCurrent = args.publishCurrent !== false;
    const preferCoWFromSource = args.preferCoWFromSource ?? true;

    return yield* Effect.gen(function* () {
      const staged = yield* Effect.tryPromise({
        try: async () => {
          // Stage the immutable `versions/` snapshot first (optionally streaming from the
          // `O_NOFOLLOW | O_NONBLOCK` handle for untrusted sources), then CoW-clone from
          // the protected snapshot into `original/` and `current/`.
          const snapRes = await ensureImmutableSnapshotAsync(
            args.sourceAbsPath,
            snapshotAbs,
            args.expectedSha256,
            preferCoWFromSource,
          );
          createdSnapshot = snapRes.createdNew;
          if (originalAbs !== null) {
            const origRes = await ensureImmutableSnapshotAsync(
              snapshotAbs,
              originalAbs,
              args.expectedSha256,
              true,
            );
            createdOriginal = origRes.createdNew;
          }
          if (!shouldPublishCurrent) {
            return { sizeBytes: snapRes.sizeBytes, sha256: snapRes.sha256 };
          }
          const tmpCur = await stageVerifiedCopyToDirAsync(snapshotAbs, libDirs.currentDir, {
            mode: 0o600,
            maxBytes: studioMaxFileBytes,
            expectedSha256: args.expectedSha256,
            verifyReadBack: true,
            preferCoW: true,
          });
          stagedCurrentTmp = tmpCur.tmpPath;
          return { sizeBytes: tmpCur.sizeBytes, sha256: tmpCur.sha256 };
        },
        catch: (error) =>
          new StudioPromotionError({
            code: error instanceof StudioPathContainmentError ? "containment" : "io_error",
            message: "Could not stage verified Studio library copy.",
          }),
      });

      if (args.beforeCommit !== undefined) {
        yield* args.beforeCommit();
      }

      const dbCommitted = yield* store.commitLibraryFileWithVersion(scope, {
        file: {
          fileId,
          sourceChatId: existingFile === undefined ? args.sourceChatId : existingFile.sourceChatId,
          ...(args.sourceChatTitle !== undefined && existingFile === undefined
            ? { sourceChatTitle: args.sourceChatTitle }
            : {}),
          origin: existingFile === undefined ? args.origin : existingFile.origin,
          relativePath: existingFile === undefined ? args.relativePath : existingFile.relativePath,
          storagePath: storageRelPath,
          originalPath: originalRelPath,
          displayName: safeName,
          mimeType: existingFile === undefined ? args.mimeType : existingFile.mimeType,
          sizeBytes: staged.sizeBytes,
        },
        version: {
          versionNumber,
          runId: args.runId ?? null,
          snapshotPath: snapshotRelPath,
          sha256: staged.sha256,
          sizeBytes: staged.sizeBytes,
          pinned: versionNumber === 1,
        },
      });
      committed = true;
      args.onCommitted?.();
      if (args.beforePublishCurrent !== undefined) {
        yield* args.beforePublishCurrent();
      }

      // Publish staged `current/` atomically only after SQLite transaction succeeded.
      const tmpToPublish = stagedCurrentTmp;
      if (tmpToPublish !== null) {
        if (args.preserveReplacedCurrent !== undefined) {
          const retainBackupOutOfTmp = async (backupAbs: string): Promise<void> => {
            if (replacedBackupTmp === backupAbs) {
              retainReplacedBackup = true;
            }
            try {
              const durableRecovery = assertContainedPath(
                libDirs.currentDir,
                `recovered-${randomUUID()}${safeVersionExtensionFor(safeName)}`,
                { allowNonExistent: true, rejectSymlinks: true },
              );
              await rename(backupAbs, durableRecovery);
              if (replacedBackupTmp === backupAbs) {
                replacedBackupTmp = null;
              }
            } catch {
              // Retained at `backupAbs` because `retainReplacedBackup` stays true.
            }
          };

          const publishExclusiveNoOverwrite = async (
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

          const restoreMovedBackupNonClobbering = async (
            backupToRestore: string,
          ): Promise<void> => {
            try {
              const res = await publishExclusiveNoOverwrite(backupToRestore, currentAbs);
              if (res === "ok") {
                await unlinkFileBestEffortAsync(backupToRestore);
                if (replacedBackupTmp === backupToRestore) {
                  replacedBackupTmp = null;
                }
                return;
              }
            } catch {
              // Fall through to durable non-`.tmp-*` retention.
            }
            // Never clobber an intervening file at `currentAbs`; retain moved backup durably.
            await retainBackupOutOfTmp(backupToRestore);
          };

          const publishOutcome = yield* Effect.tryPromise({
            try: async (): Promise<"published" | "concurrent_create"> => {
              // Step 1: Atomically move any existing regular `current/` aside so both
              // in-place saves and any prior external atomic `rename()` are captured.
              const prevStat = lstatIfExists(currentAbs);
              if (prevStat !== undefined) {
                if (prevStat.isSymbolicLink() || !prevStat.isFile()) {
                  throw new StudioPathContainmentError({
                    reason: "symlink_rejected",
                    message: "Live library file is not a regular file.",
                  });
                }
                const backupPath = assertContainedPath(
                  libDirs.currentDir,
                  `.tmp-prev-${randomUUID()}`,
                  { allowNonExistent: true, rejectSymlinks: true },
                );
                try {
                  await rename(currentAbs, backupPath);
                  replacedBackupTmp = backupPath;
                } catch (moveErr) {
                  if (errnoCodeOf(moveErr) === "ENOENT") {
                    return "concurrent_create";
                  }
                  throw moveErr;
                }
              }

              // Step 2: Non-clobbering publish via `link()` (or `COPYFILE_EXCL` fallback)
              // so an external editor's concurrent atomic save (`EEXIST`) is NEVER overwritten.
              try {
                const res = await publishExclusiveNoOverwrite(tmpToPublish, currentAbs);
                if (res === "exists") {
                  return "concurrent_create";
                }
                await unlinkFileBestEffortAsync(tmpToPublish);
                stagedCurrentTmp = null;
                return "published";
              } catch (publishErr) {
                if (replacedBackupTmp !== null) {
                  await restoreMovedBackupNonClobbering(replacedBackupTmp);
                }
                throw publishErr;
              }
            },
            catch: (error) =>
              new StudioPromotionError({
                code: error instanceof StudioPathContainmentError ? "containment" : "io_error",
                message: "Could not publish Studio library file.",
              }),
          });

          if (publishOutcome === "concurrent_create") {
            if (replacedBackupTmp !== null) {
              const backupAbs = replacedBackupTmp;
              const retainBackup: Effect.Effect<void> = Effect.promise(() =>
                retainBackupOutOfTmp(backupAbs),
              );
              yield* args.preserveReplacedCurrent(backupAbs, retainBackup, false);
            }
            return yield* Effect.fail(
              new StudioPromotionError({
                code: "concurrent_change",
                message: "External atomic save detected while publishing Studio file.",
              }),
            );
          }

          if (replacedBackupTmp !== null) {
            const backupAbs = replacedBackupTmp;
            const restoreBackupToCurrent: Effect.Effect<void> = Effect.promise(async () => {
              // Never clobber `currentAbs` if an external editor wrote/replaced it after publish:
              // verify `currentAbs` still matches `staged.sha256`, move it aside, re-verify before
              // unlinking, then restore `backupAbs` via non-clobbering `link()` / `COPYFILE_EXCL`.
              try {
                const liveNow = await sha256FileNoFollowAsync(currentAbs, studioMaxFileBytes);
                if (liveNow.sha256 !== staged.sha256) {
                  await retainBackupOutOfTmp(backupAbs);
                  return;
                }
                const discardPath = assertContainedPath(
                  libDirs.currentDir,
                  `.tmp-discard-${randomUUID()}`,
                  { allowNonExistent: true, rejectSymlinks: true },
                );
                await rename(currentAbs, discardPath);
                try {
                  const movedHash = await sha256FileNoFollowAsync(discardPath, studioMaxFileBytes);
                  if (movedHash.sha256 === staged.sha256) {
                    await unlinkFileBestEffortAsync(discardPath);
                  } else {
                    await retainBackupOutOfTmp(discardPath);
                  }
                } catch {
                  await retainBackupOutOfTmp(discardPath);
                }
                await restoreMovedBackupNonClobbering(backupAbs);
              } catch {
                await retainBackupOutOfTmp(backupAbs);
              }
            });
            yield* args.preserveReplacedCurrent(backupAbs, restoreBackupToCurrent, true);
          }
        } else {
          yield* Effect.tryPromise({
            try: async () => {
              await rename(tmpToPublish, currentAbs);
              stagedCurrentTmp = null;
            },
            catch: () =>
              new StudioPromotionError({
                code: "io_error",
                message: "Could not publish Studio library file.",
              }),
          });
        }
      }

      const indexSourceAbs = shouldPublishCurrent ? currentAbs : snapshotAbs;
      // Rich binary formats (e.g. PDF) are extracted strictly off-thread by
      // `StudioLibraryIndexer` (leaving FTS5 unindexed until the worker finishes).
      if (!isRichOffThreadIndexableFile(dbCommitted.file.relativePath, dbCommitted.file.mimeType)) {
        const indexText = yield* extractIndexableTextEffect(
          indexSourceAbs,
          dbCommitted.file.relativePath,
          dbCommitted.file.mimeType,
        );
        yield* store
          .indexLibraryFileContent(scope, {
            fileId,
            displayName: dbCommitted.file.displayName,
            relativePath: dbCommitted.file.relativePath,
            content: indexText,
            expectedVersionId: dbCommitted.version.versionId,
          })
          .pipe(Effect.orElseSucceed(() => undefined));
      }

      const prunedVersionCount =
        args.pruneMaxVersions !== undefined &&
        (existingVersions.length + 1 > args.pruneMaxVersions ||
          args.preserveReplacedCurrent !== undefined)
          ? yield* pruneExcessVersions(store, directories, scope, fileId, args.pruneMaxVersions)
          : 0;

      return {
        file: dbCommitted.file,
        version: dbCommitted.version,
        currentAbs,
        snapshotAbs,
        originalAbs,
        skipped: false,
        prunedVersionCount,
      };
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          if (stagedCurrentTmp !== null) {
            await unlinkFileBestEffortAsync(stagedCurrentTmp);
          }
          if (replacedBackupTmp !== null && !retainReplacedBackup) {
            await unlinkFileBestEffortAsync(replacedBackupTmp);
          }
          if (!committed) {
            if (isNewFile) {
              cleanupUncommittedDir(directories.libraryRootDir(scope), libDirs.fileDir);
            } else {
              if (createdSnapshot) {
                await unlinkFileBestEffortAsync(snapshotAbs);
              }
              if (createdOriginal && originalAbs !== null) {
                await unlinkFileBestEffortAsync(originalAbs);
              }
            }
          }
        }),
      ),
    );
  });

  return args.fileLock !== undefined ? args.fileLock(args.scope, args.fileId, work) : work;
};
