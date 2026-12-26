import {
  type StudioLibraryFile,
  type StudioLibraryFileOrigin,
  type StudioLibraryFileVersion,
  type StudioScope,
} from "@zeke/shared";
import { Effect, Semaphore } from "effect";
import { chmodSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  copyFileExclusiveAsync,
  type ExpectedFileIdentity,
  lstatIfExists,
  sha256FileNoFollowAsync,
  stageVerifiedCopyToDirAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import { assertContainedPath, StudioPathContainmentError } from "../../studio/pathContainment.ts";
import type {
  BoardRunRows,
  BoardRunWrite,
  DocRunWrite,
  StudioStoreError,
  StudioStoreService,
} from "./store/StudioStore.ts";
import { StudioNotFoundError } from "./store/studioStoreErrors.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  cleanupUncommittedDir,
  hasVerifiedCommittedCopyOnDiskAsync,
  listPreservedBackupsInCurrentDir,
  publishCurrentGuardedAsync,
  repairCurrentFromCommittedSnapshot,
  type RepairCurrentResult,
  safeAssertContainedEffect,
  safeLstatEffect,
  safeVersionExtensionFor,
  StudioPromotionError,
  unlinkFileBestEffortAsync,
} from "./studioLibraryPublish.ts";
import { scopeKeyOf } from "./studioProjection.ts";
import {
  readStagedManifest,
  recordStagedManifestEntries,
  recordStagedManifestEntry,
  serializeBoundedStagedManifest,
  type StagedAttachmentEntry,
} from "./studioStagedManifest.ts";
import { extractIndexableTextAsync, isRichOffThreadIndexableFile } from "./studioTextExtract.ts";
import {
  backfillCheckpointsFromVersions,
  recordCheckpointFromFile,
} from "./studioLibraryCheckpoints.ts";

export {
  cleanupUncommittedDir,
  listPreservedBackupsInCurrentDir,
  readStagedManifest,
  recordStagedManifestEntries,
  recordStagedManifestEntry,
  repairCurrentFromCommittedSnapshot,
  type RepairCurrentResult,
  safeAssertContainedEffect,
  safeLstatEffect,
  safeVersionExtensionFor,
  serializeBoundedStagedManifest,
  type StagedAttachmentEntry,
  StudioPromotionError,
  unlinkFileBestEffortAsync,
};

/**
 * Shared atomic library promotion, per-key Effect locks, safe containment/stat
 * wrappers, and durable per-chat staged-attachment manifest helpers.
 *
 * Centralizes version allocation, verified copy staging, atomic SQLite
 * file+version commit, FTS5 indexing, and version pruning across attachment
 * import, post-run/pre-delete capture, and legacy directory migration.
 */

/**
 * Uncompressed copies kept in `library/<fileId>/versions/`: the latest
 * committed one only (`current/` is republished and verified from it).
 * Earlier states live on as compressed checkpoints (`studioLibraryCheckpoints.ts`).
 */
export const studioMaxLibraryVersions = 1;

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

export const extractIndexableTextEffect = (
  absPath: string,
  relativePath: string,
  mimeType: string,
  containmentRoot?: string,
): Effect.Effect<string> =>
  Effect.tryPromise({
    try: () => extractIndexableTextAsync(absPath, relativePath, mimeType, containmentRoot),
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => ""));

/**
 * Selects version IDs to prune when total versions exceed `maxVersions`.
 * `versionsDesc` is newest-first with the file's `latest_version_id` row
 * first (`listLibraryFileVersions`). Always preserves that latest row and any
 * row newer than it (a concurrent external save archived while a restore was
 * publishing, not yet superseded by a later save).
 */
export const selectPrunableVersionIds = (
  versionsDesc: ReadonlyArray<StudioLibraryFileVersion>,
  maxVersions: number = studioMaxLibraryVersions,
): ReadonlyArray<string> => {
  if (versionsDesc.length <= maxVersions) {
    return [];
  }
  const latest = versionsDesc[0];
  if (latest === undefined) {
    return [];
  }
  const protectedIds = new Set<string>([latest.versionId]);
  for (const v of versionsDesc) {
    if (v.versionNumber > latest.versionNumber) {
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
    // History saved before checkpoints existed becomes checkpoints before its copies go.
    const file = yield* store.getLibraryFile(scope, fileId, { includeDeleted: true });
    if (file !== undefined) {
      yield* backfillCheckpointsFromVersions({
        store,
        directories,
        scope,
        file,
        versions: versionsDesc,
      });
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

/** What a checkpoint says about the save that made it, when its caller names none. */
const defaultCheckpointSummary = (args: {
  readonly isNewFile: boolean;
  readonly origin: StudioLibraryFileOrigin;
  readonly runId: string | null;
}): string => {
  if (args.isNewFile) {
    return args.origin === "generated" ? "Created" : "Added";
  }
  return args.runId !== null ? "Changed by the agent" : "Saved";
};

const ensureImmutableSnapshotAsync = async (
  srcAbsPath: string,
  dstAbsPath: string,
  expectedSha256: string,
  preferCoW = true,
  sourceOptions?: {
    readonly sourceContainmentRoot?: string;
    readonly destinationContainmentRoot?: string;
    readonly expectedIdentity?: ExpectedFileIdentity;
  },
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
    const existingHash = await sha256FileNoFollowAsync(
      dstAbsPath,
      studioMaxFileBytes,
      sourceOptions?.destinationContainmentRoot !== undefined
        ? { containmentRoot: sourceOptions.destinationContainmentRoot }
        : undefined,
    );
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
    ...(sourceOptions?.sourceContainmentRoot !== undefined
      ? { sourceContainmentRoot: sourceOptions.sourceContainmentRoot }
      : {}),
    ...(sourceOptions?.destinationContainmentRoot !== undefined
      ? { destinationContainmentRoot: sourceOptions.destinationContainmentRoot }
      : {}),
    ...(sourceOptions?.expectedIdentity !== undefined
      ? { expectedIdentity: sourceOptions.expectedIdentity }
      : {}),
  });
  return { createdNew: true, sizeBytes: copied.sizeBytes, sha256: copied.sha256 };
};

/** The name a library file's `current/` copy has on disk, which its shown name may differ from. */
const storedNameOf = (file: Pick<StudioLibraryFile, "storagePath" | "displayName">): string => {
  const stored = path.posix.basename(file.storagePath);
  return stored.length > 0 ? stored : file.displayName;
};

export interface PromoteFileVersionArgs {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly fileId: string;
  readonly sourceAbsPath: string;
  /** Optional containment root enforced before & after opening `sourceAbsPath`. */
  readonly sourceContainmentRoot?: string;
  /** Optional `(dev, ino)` identity enforced when opening `sourceAbsPath`. */
  readonly sourceExpectedIdentity?: ExpectedFileIdentity;
  readonly expectedSha256: string;
  readonly expectedSizeBytes: number;
  readonly displayName: string;
  /**
   * A new name to show for a file that already exists, committed with this
   * version (a Studio document whose title changed). Its file on disk keeps
   * its name: only what the library shows changes.
   */
  readonly nextDisplayName?: string;
  readonly relativePath: string;
  readonly origin: StudioLibraryFileOrigin;
  readonly mimeType: string;
  readonly sourceChatId: string | null;
  readonly sourceChatTitle?: string | null;
  /** The project of a new file, in place of its thread's; a file that exists stays where it is. */
  readonly projectId?: string | null;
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
   * When `true` and the file already has a committed `latest_version_id`, archives
   * the snapshot into version history ONLY in a single SQLite transaction without
   * changing `library_files.latest_version_id`, `size_bytes`, `updated_at`, FTS5,
   * or live `current/`.
   */
  readonly preserveExistingLatest?: boolean;
  /**
   * When `false`, streams from the `O_NOFOLLOW | O_NONBLOCK` source descriptor into
   * `versions/` instead of invoking `copyFile(COPYFILE_FICLONE_FORCE)` on an untrusted
   * source path (prevents FIFO blocking while still CoW-cloning from protected snapshots).
   */
  readonly preferCoWFromSource?: boolean;
  readonly pruneMaxVersions?: number;
  /**
   * The short human note on the silent checkpoint this save records
   * (`Edited in Slides`, `Before restore`); a plain default when left out.
   */
  readonly checkpointSummary?: string;
  /** The checkpoint takes the place of the newest one, if this run left that under the same summary. */
  readonly onePointPerRun?: boolean;
  /**
   * Optional optimistic live-file guard: when set, verifies live `current/`
   * still hashes to `expectedLiveSha256` before committing. If live `current/`
   * diverged (e.g., an external edit saved right before commit), preserves any
   * unrecorded bytes in history and fails with `StudioPromotionError({ code: "version_conflict" })`
   * instead of overwriting the external edit.
   */
  readonly expectedLiveSha256?: string;
  /** Of a whiteboard: the agent runs' rows, saved in the version's own transaction. */
  readonly boardRuns?: ReadonlyArray<BoardRunWrite>;
  /** Of another app's save that takes the place of a version just committed: the rows that changed. */
  readonly boardRunsBack?: BoardRunRows;
  /** Of a private doc: what this version means for the runs that changed it (`studioDocRunOps.ts`). */
  readonly docRun?: DocRunWrite;
  /** When true, refuse saving into a soft-deleted file so concurrent deletes stay deleted. */
  readonly rejectDeleted?: boolean;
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
    const existingFileInitial = yield* store.getLibraryFile(scope, fileId, {
      includeDeleted: true,
    });
    if (
      args.rejectDeleted === true &&
      existingFileInitial !== undefined &&
      existingFileInitial.deletedAt !== null
    ) {
      return yield* Effect.fail(new StudioNotFoundError({ entity: "library_file", id: fileId }));
    }
    let existingFile = existingFileInitial;
    let existingVersions =
      existingFile !== undefined ? yield* store.listLibraryFileVersions(scope, fileId) : [];
    let latestVersion = existingVersions[0];

    const isNewFile = existingFile === undefined;
    // An existing file keeps the name its `current/` copy already has on disk,
    // even after the name the library shows changed.
    const safeName = sanitizeAttachmentName(
      existingFile === undefined ? args.displayName : storedNameOf(existingFile),
    );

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
      // Never skip when `current/` holds an unsaved external edit AND the committed
      // snapshot for `args.expectedSha256` is missing/corrupted on disk — fall through
      // so the incoming bytes are durably preserved in a fresh immutable snapshot.
      const protectedCopyVerified =
        !verified.hasUnsavedExternalEdit ||
        (yield* Effect.promise(() =>
          hasVerifiedCommittedCopyOnDiskAsync({
            studioRoot: directories.studioRoot,
            scopeDir: directories.scopeDir(scope),
            versions: existingVersions,
            expectedSha256: args.expectedSha256,
          }),
        ));
      if (protectedCopyVerified) {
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
      // Snapshot for `args.expectedSha256` is missing/corrupted on disk while live `current/`
      // holds an unsaved external edit: preserve the incoming bytes in history ONLY
      // (`publishCurrent: false`) and then preserve the live external edit on top so deleting
      // a chat NEVER reverts an active external edit in `current/`.
      const { fileLock: _ignoredLock, pruneMaxVersions: _ignoredPrune, ...unlockedArgs } = args;
      const archivedIncoming = yield* promoteFileVersionToLibrary({
        ...unlockedArgs,
        skipIfLatestMatches: false,
        publishCurrent: false,
        preserveExistingLatest: true,
      });
      if (verified.liveHash !== undefined) {
        const preservedLive = yield* promoteFileVersionToLibrary({
          store,
          directories,
          scope,
          fileId,
          sourceAbsPath: verified.currentAbs,
          sourceContainmentRoot: directories.studioRoot,
          sourceExpectedIdentity: { dev: verified.liveHash.dev, ino: verified.liveHash.ino },
          expectedSha256: verified.liveHash.sha256,
          expectedSizeBytes: verified.liveHash.sizeBytes,
          displayName: archivedIncoming.file.displayName,
          relativePath: archivedIncoming.file.relativePath,
          origin: archivedIncoming.file.origin,
          mimeType: archivedIncoming.file.mimeType,
          sourceChatId: archivedIncoming.file.sourceChatId,
          runId: null,
          skipIfLatestMatches: false,
          publishCurrent: false,
          ...(args.pruneMaxVersions !== undefined
            ? { pruneMaxVersions: args.pruneMaxVersions }
            : {}),
        });
        return preservedLive;
      }
      if (args.pruneMaxVersions !== undefined) {
        const pruned = yield* pruneExcessVersions(
          store,
          directories,
          scope,
          fileId,
          args.pruneMaxVersions,
        );
        return { ...archivedIncoming, prunedVersionCount: pruned };
      }
      return archivedIncoming;
    }

    const preserveExistingLatest = args.preserveExistingLatest === true;
    const shouldPublishCurrent = !preserveExistingLatest && args.publishCurrent !== false;
    const preferCoWFromSource = args.preferCoWFromSource ?? true;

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

    const archiveDivergedLiveFile = (
      sourceAbs: string,
      liveHash: {
        readonly dev: number;
        readonly ino: number;
        readonly sha256: string;
        readonly sizeBytes: number;
      },
      archiveOnly: boolean,
      boardRunsBack?: BoardRunRows,
    ) =>
      promoteFileVersionToLibrary({
        store,
        directories,
        scope,
        fileId,
        sourceAbsPath: sourceAbs,
        sourceContainmentRoot: directories.studioRoot,
        sourceExpectedIdentity: { dev: liveHash.dev, ino: liveHash.ino },
        expectedSha256: liveHash.sha256,
        expectedSizeBytes: liveHash.sizeBytes,
        displayName: existingFile?.displayName ?? safeName,
        relativePath: existingFile?.relativePath ?? args.relativePath,
        origin: existingFile?.origin ?? args.origin,
        mimeType: existingFile?.mimeType ?? args.mimeType,
        sourceChatId: existingFile?.sourceChatId ?? args.sourceChatId,
        runId: null,
        skipIfLatestMatches: false,
        publishCurrent: false,
        checkpointSummary: "Edited in another app",
        ...(boardRunsBack !== undefined ? { boardRunsBack } : {}),
        ...(archiveOnly ? { preserveExistingLatest: true } : {}),
      });

    const archiveDivergedLiveOrWarn = (
      sourceAbs: string,
      liveHash: {
        readonly dev: number;
        readonly ino: number;
        readonly sha256: string;
        readonly sizeBytes: number;
      } | null,
      contextLabel: string,
      boardRunsBack: BoardRunRows | undefined,
    ) =>
      liveHash === null
        ? Effect.logWarning(`Studio promotion could not hash diverged live file (${contextLabel}).`)
        : archiveDivergedLiveFile(sourceAbs, liveHash, false, boardRunsBack).pipe(
            Effect.asVoid,
            Effect.catch((err) =>
              Effect.logWarning(
                `Studio promotion could not archive diverged live file (${contextLabel}): ${err.message}`,
              ),
            ),
          );

    // Invariant: before ANY ordinary promotion replaces an existing live `current/` file,
    // preserve any unrecorded external edit sitting in `current/` as a committed version
    // so ordinary capture/promotion can never overwrite user edits made outside Zeke.
    if (
      shouldPublishCurrent &&
      existingFile !== undefined &&
      existingFile.deletedAt === null &&
      args.preserveReplacedCurrent === undefined
    ) {
      const liveStat = yield* safeLstatEffect(
        currentAbs,
        "Could not inspect live Studio library file.",
      );
      if (liveStat !== undefined) {
        if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
          return yield* Effect.fail(
            new StudioPromotionError({
              code: "containment",
              message: "Live Studio library file is not a regular file.",
            }),
          );
        }
        const liveHash = yield* Effect.tryPromise({
          try: () =>
            sha256FileNoFollowAsync(currentAbs, studioMaxFileBytes, {
              containmentRoot: directories.studioRoot,
            }),
          catch: () =>
            new StudioPromotionError({
              code: "io_error",
              message: "Could not verify live Studio library file before updating.",
            }),
        });
        const isKnownCommitted =
          liveHash.sha256 === args.expectedSha256 ||
          existingVersions.some((v) => v.sha256 === liveHash.sha256);
        const liveDivergedFromExpected =
          args.expectedLiveSha256 !== undefined && liveHash.sha256 !== args.expectedLiveSha256;
        if (
          !isKnownCommitted ||
          (liveDivergedFromExpected && liveHash.sha256 !== latestVersion?.sha256)
        ) {
          const preserved = yield* archiveDivergedLiveFile(currentAbs, liveHash, false);
          existingFile = preserved.file;
          existingVersions = [preserved.version, ...existingVersions];
          latestVersion = preserved.version;
        }
        if (liveDivergedFromExpected) {
          return yield* Effect.fail(
            new StudioPromotionError({
              code: "version_conflict",
              message: "Live Studio library file changed externally before commit.",
            }),
          );
        }
      }
    }

    const maxExistingVersionNumber = existingVersions.reduce(
      (max, v) => Math.max(max, v.versionNumber),
      0,
    );
    const versionNumber = maxExistingVersionNumber + 1;
    const ext = safeVersionExtensionFor(args.relativePath);
    // Transaction-unique snapshot name ensures a pre-commit crash can never collide
    // with or permanently block subsequent version promotions.
    const snapshotName = `v${versionNumber}-${randomUUID().slice(0, 8)}${ext}`;
    const storageRelPath = `library/${fileId}/current/${safeName}`;
    const snapshotRelPath = `library/${fileId}/versions/${snapshotName}`;
    const shouldWriteOriginal = args.writeLibraryOriginal === true && isNewFile;
    const originalRelPath =
      args.originalPathOverride !== undefined
        ? args.originalPathOverride
        : shouldWriteOriginal
          ? `library/${fileId}/original/${safeName}`
          : (existingFile?.originalPath ?? null);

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
    let replacedBackupAbs: string | null = null;
    let backupSafeToUnlink = false;
    let preservedConcurrentBackup = false;
    let createdSnapshot = false;
    let createdOriginal = false;
    let committed = false;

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
            {
              destinationContainmentRoot: directories.studioRoot,
              ...(args.sourceContainmentRoot !== undefined
                ? { sourceContainmentRoot: args.sourceContainmentRoot }
                : {}),
              ...(args.sourceExpectedIdentity !== undefined
                ? { expectedIdentity: args.sourceExpectedIdentity }
                : {}),
            },
          );
          createdSnapshot = snapRes.createdNew;
          if (originalAbs !== null) {
            const origRes = await ensureImmutableSnapshotAsync(
              snapshotAbs,
              originalAbs,
              args.expectedSha256,
              true,
              {
                sourceContainmentRoot: directories.studioRoot,
                destinationContainmentRoot: directories.studioRoot,
              },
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
            sourceContainmentRoot: directories.studioRoot,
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

      // Re-verify live `current/` after async staging and immediately before SQLite commit
      // so an external edit saved during staging aborts with `version_conflict` before
      // any stale patch row is committed.
      if (shouldPublishCurrent && args.expectedLiveSha256 !== undefined) {
        const preCommitStat = yield* safeLstatEffect(
          currentAbs,
          "Could not verify live Studio library file before commit.",
        );
        if (preCommitStat !== undefined) {
          if (preCommitStat.isSymbolicLink() || !preCommitStat.isFile()) {
            return yield* Effect.fail(
              new StudioPromotionError({
                code: "containment",
                message: "Live Studio library file is not a regular file.",
              }),
            );
          }
          const preCommitHash = yield* Effect.tryPromise({
            try: () =>
              sha256FileNoFollowAsync(currentAbs, studioMaxFileBytes, {
                containmentRoot: directories.studioRoot,
              }),
            catch: () =>
              new StudioPromotionError({
                code: "io_error",
                message: "Could not verify live Studio library file before commit.",
              }),
          });
          if (preCommitHash.sha256 !== args.expectedLiveSha256) {
            if (preCommitHash.sha256 !== latestVersion?.sha256) {
              yield* archiveDivergedLiveFile(currentAbs, preCommitHash, false);
            }
            return yield* Effect.fail(
              new StudioPromotionError({
                code: "version_conflict",
                message: "Live Studio library file changed externally during staging.",
              }),
            );
          }
        }
      }

      const dbCommitted = yield* store.commitLibraryFileWithVersion(scope, {
        file: {
          fileId,
          sourceChatId: existingFile === undefined ? args.sourceChatId : existingFile.sourceChatId,
          ...(args.sourceChatTitle !== undefined && existingFile === undefined
            ? { sourceChatTitle: args.sourceChatTitle }
            : {}),
          ...(args.projectId !== undefined && existingFile === undefined
            ? { projectId: args.projectId }
            : {}),
          origin: existingFile === undefined ? args.origin : existingFile.origin,
          relativePath: existingFile === undefined ? args.relativePath : existingFile.relativePath,
          storagePath: storageRelPath,
          originalPath: originalRelPath,
          displayName: args.nextDisplayName ?? existingFile?.displayName ?? safeName,
          mimeType: existingFile === undefined ? args.mimeType : existingFile.mimeType,
          sizeBytes: staged.sizeBytes,
          ...(args.rejectDeleted === true ? { rejectDeleted: true } : {}),
        },
        version: {
          versionNumber,
          runId: args.runId ?? null,
          snapshotPath: snapshotRelPath,
          sha256: staged.sha256,
          sizeBytes: staged.sizeBytes,
          pinned: versionNumber === 1,
        },
        ...(preserveExistingLatest ? { preserveExistingLatest: true } : {}),
        ...(args.boardRuns !== undefined ? { boardRuns: args.boardRuns } : {}),
        ...(args.boardRunsBack !== undefined ? { boardRunsBack: args.boardRunsBack } : {}),
        ...(args.docRun !== undefined ? { docRun: args.docRun } : {}),
      });
      committed = true;
      args.onCommitted?.();
      if (args.beforePublishCurrent !== undefined) {
        yield* args.beforePublishCurrent();
      }

      // Publish staged `current/` via universal non-clobbering swap only after SQLite committed.
      let finalFile = dbCommitted.file;
      let finalVersion = dbCommitted.version;
      const tmpToPublish = stagedCurrentTmp;
      if (tmpToPublish !== null) {
        const guarded = yield* Effect.tryPromise({
          try: () =>
            publishCurrentGuardedAsync({
              studioRoot: directories.studioRoot,
              currentDir: libDirs.currentDir,
              currentAbs,
              tmpToPublish,
              stagedSha256: staged.sha256,
              safeExt: safeVersionExtensionFor(safeName),
            }),
          catch: (error) =>
            new StudioPromotionError({
              code: error instanceof StudioPathContainmentError ? "containment" : "io_error",
              message: "Could not publish Studio library file.",
            }),
        });
        if (guarded.stagedConsumed) {
          stagedCurrentTmp = null;
        }
        replacedBackupAbs = guarded.replacedBackupAbs;

        if (args.preserveReplacedCurrent !== undefined) {
          if (guarded.outcome === "concurrent_create") {
            if (replacedBackupAbs !== null) {
              const backupAbs = replacedBackupAbs;
              let retainedByCallback = false;
              const retainBackup: Effect.Effect<void> = Effect.promise(() => {
                retainedByCallback = true;
                return guarded.retainBackupDurably(backupAbs);
              });
              yield* args.preserveReplacedCurrent(backupAbs, retainBackup, false);
              if (!retainedByCallback) {
                backupSafeToUnlink = true;
              }
            }
            return yield* Effect.fail(
              new StudioPromotionError({
                code: "concurrent_change",
                message: "External atomic save detected while publishing Studio file.",
              }),
            );
          }

          if (replacedBackupAbs !== null) {
            const backupAbs = replacedBackupAbs;
            let retainedByCallback = false;
            const restoreBackup: Effect.Effect<void> = Effect.promise(() => {
              retainedByCallback = true;
              return guarded.restoreBackupToCurrent(backupAbs);
            });
            yield* args.preserveReplacedCurrent(backupAbs, restoreBackup, true);
            if (!retainedByCallback) {
              backupSafeToUnlink = true;
            }
          }
        } else {
          // Default non-clobbering preservation for ordinary capture/promotion:
          // fail closed (keep `.preserve-prev-*` on interruption/defect/error) and only
          // unlink once proven already committed or durably promoted to SQLite.
          if (replacedBackupAbs !== null) {
            const backupAbs = replacedBackupAbs;
            const backupHash = yield* Effect.tryPromise({
              try: () =>
                sha256FileNoFollowAsync(backupAbs, studioMaxFileBytes, {
                  containmentRoot: directories.studioRoot,
                }),
              catch: () => undefined,
            }).pipe(Effect.orElseSucceed(() => null));

            // Optimistic live-file guard: if an external save landed between SQLite commit
            // and `publishCurrentGuardedAsync`, restore the external edit as live `current/`,
            // promote it as the new SQLite latest, and fail with `version_conflict`.
            if (
              args.expectedLiveSha256 !== undefined &&
              guarded.outcome === "published" &&
              (backupHash === null || backupHash.sha256 !== args.expectedLiveSha256)
            ) {
              yield* archiveDivergedLiveOrWarn(
                backupAbs,
                backupHash,
                "publish_conflict",
                dbCommitted.boardRunsBefore,
              );
              yield* Effect.promise(() => guarded.restoreBackupToCurrent(backupAbs));
              return yield* Effect.fail(
                new StudioPromotionError({
                  code: "version_conflict",
                  message: "Live Studio library file changed externally before publication.",
                }),
              );
            }

            if (backupHash !== null) {
              // Verify actual protected snapshot bytes on disk — never unlink the last
              // surviving copy solely because a SQLite row recorded a matching hash.
              const hasProtectedCopyOnDisk = yield* Effect.promise(() =>
                hasVerifiedCommittedCopyOnDiskAsync({
                  studioRoot: directories.studioRoot,
                  scopeDir: directories.scopeDir(scope),
                  versions: existingVersions,
                  expectedSha256: backupHash.sha256,
                  ...(backupHash.sha256 === staged.sha256
                    ? { extraCandidateAbs: snapshotAbs }
                    : {}),
                }),
              );
              if (hasProtectedCopyOnDisk) {
                backupSafeToUnlink = true;
              } else {
                const preservedConcurrent = yield* archiveDivergedLiveFile(
                  backupAbs,
                  backupHash,
                  guarded.outcome === "published",
                ).pipe(Effect.catch(() => Effect.succeed(null)));
                if (preservedConcurrent !== null) {
                  backupSafeToUnlink = true;
                  preservedConcurrentBackup = true;
                }
              }
            }
          }
          if (guarded.outcome === "concurrent_create") {
            if (args.expectedLiveSha256 !== undefined) {
              const concurrentLiveHash = yield* Effect.tryPromise({
                try: () =>
                  sha256FileNoFollowAsync(currentAbs, studioMaxFileBytes, {
                    containmentRoot: directories.studioRoot,
                  }),
                catch: () => undefined,
              }).pipe(Effect.orElseSucceed(() => null));
              yield* archiveDivergedLiveOrWarn(
                currentAbs,
                concurrentLiveHash,
                "concurrent_create_conflict",
                dbCommitted.boardRunsBefore,
              );
              return yield* Effect.fail(
                new StudioPromotionError({
                  code: "version_conflict",
                  message: "External atomic save detected while publishing Studio file.",
                }),
              );
            }
            return yield* Effect.fail(
              new StudioPromotionError({
                code: "concurrent_change",
                message: "External atomic save detected while publishing Studio file.",
              }),
            );
          }
        }
      }

      // Every committed state is checkpointed (compressed, deduplicated) before older
      // uncompressed copies are pruned below; a checkpoint never fails the save.
      yield* backfillCheckpointsFromVersions({
        store,
        directories,
        scope,
        file: finalFile,
        versions: existingVersions,
      });
      yield* recordCheckpointFromFile({
        store,
        directories,
        scope,
        file: finalFile,
        absPath: snapshotAbs,
        sizeBytes: staged.sizeBytes,
        expectedSha256: staged.sha256,
        summary:
          args.checkpointSummary ??
          defaultCheckpointSummary({
            isNewFile,
            origin: finalFile.origin,
            runId: args.runId ?? null,
          }),
        runId: args.runId ?? null,
        ...(args.onePointPerRun === true ? { onePerRun: true } : {}),
      });

      const indexSourceAbs = shouldPublishCurrent ? currentAbs : snapshotAbs;
      // Rich binary formats (e.g. PDF) are extracted strictly off-thread by
      // `StudioLibraryIndexer` (leaving FTS5 unindexed until the worker finishes).
      // History-only archival (`preserveExistingLatest`) leaves `latest_version_id`
      // and FTS5 untouched.
      if (
        !preserveExistingLatest &&
        !isRichOffThreadIndexableFile(finalFile.relativePath, finalFile.mimeType)
      ) {
        const indexText = yield* extractIndexableTextEffect(
          indexSourceAbs,
          finalFile.relativePath,
          finalFile.mimeType,
          directories.studioRoot,
        );
        yield* store
          .indexLibraryFileContent(scope, {
            fileId,
            displayName: finalFile.displayName,
            relativePath: finalFile.relativePath,
            content: indexText,
            expectedVersionId: finalVersion.versionId,
          })
          .pipe(Effect.orElseSucceed(() => undefined));
      }

      const prunedVersionCount =
        args.pruneMaxVersions !== undefined &&
        (existingVersions.length + 1 > args.pruneMaxVersions ||
          args.preserveReplacedCurrent !== undefined ||
          preservedConcurrentBackup)
          ? // The file is saved: old copies left behind must not say that it was not.
            yield* pruneExcessVersions(
              store,
              directories,
              scope,
              fileId,
              args.pruneMaxVersions,
            ).pipe(Effect.orElseSucceed(() => 0))
          : 0;

      return {
        file: finalFile,
        version: finalVersion,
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
          if (replacedBackupAbs !== null && backupSafeToUnlink) {
            await unlinkFileBestEffortAsync(replacedBackupAbs);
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
