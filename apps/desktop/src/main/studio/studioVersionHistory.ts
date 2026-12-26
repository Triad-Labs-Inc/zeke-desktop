import type { StudioLibraryFile, StudioLibraryFileVersion, StudioScope } from "@zeke/shared";
import { Data, Effect } from "effect";
import { rm } from "node:fs/promises";
import path from "node:path";
import { sha256FileNoFollowAsync, studioMaxFileBytes } from "../../studio/fsHelpers.ts";
import type {
  StudioAnswer,
  StudioPatch,
  StudioRestoreLibraryFileVersionResult,
} from "../../studioIpc.ts";
import type { DocRunWrite, StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { stageVerifiedBytesAsync } from "./studioDocumentValidation.ts";
import {
  promoteFileVersionToLibrary,
  pruneExcessVersions,
  safeAssertContainedEffect,
  safeLstatEffect,
  safeVersionExtensionFor,
  type StudioLibraryFileLock,
  studioMaxLibraryVersions,
  StudioPromotionError,
} from "./studioLibraryPromotion.ts";
import {
  isCheckpointEligible,
  recordCheckpointFromFile,
  readCheckpointBytes,
} from "./studioLibraryCheckpoints.ts";
import { hasVerifiedCommittedCopyOnDiskAsync } from "./studioLibraryPublish.ts";
import {
  formatStudioStoreError,
  runStoreAnswer,
  type StudioProjection,
} from "./studioProjection.ts";

/**
 * Serialized version history listing and verified non-destructive restore for
 * scope-owned Studio library files (`library/<fileId>/`).
 *
 * Security & durability invariants:
 * - Every restore is serialized under the shared per-`(scope, fileId)` lock.
 * - Target historical snapshot is verified strictly inside
 *   `library/<fileId>/versions/` (`rejectSymlinks: true`) and re-hashed via
 *   `sha256FileNoFollowAsync` against `targetVersion.sha256` BEFORE touching
 *   `current/` or SQLite. Tampered, symlinked, or missing snapshots fail
 *   cleanly with zero host path disclosure and zero mutations.
 * - Unsaved external edits sitting in `current/` are promoted as a committed
 *   version BEFORE restoring the target version so user edits are never lost.
 * - Restoring records a new latest version `v(N+1)` pointing to a verified
 *   snapshot copy, atomically updates `current/` AFTER SQLite commits,
 *   re-indexes FTS5, and prunes excess versions retaining `v1` + newest 19.
 */

class RestoreFailure extends Data.TaggedError("RestoreFailure")<{
  readonly error: "invalid_request" | "not_found" | "invalid_state" | "storage_error";
  readonly message: string;
}> {}

const maxConcurrentSaveRetries = 3;

export interface StudioVersionHistoryDeps {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly fileLock: StudioLibraryFileLock;
  readonly projection?: StudioProjection;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
  readonly onRestored?: (scope: StudioScope, fileId: string) => void;
  readonly onVersionCommitted?: (
    scope: StudioScope,
    file: StudioLibraryFile,
    version: StudioLibraryFileVersion,
  ) => void;
}

export interface RestoreLibraryFileVersionOptions {
  readonly maxVersions?: number;
  readonly onCommitted?: () => void;
  readonly beforeCommit?: () => Effect.Effect<void, StudioPromotionError>;
  readonly beforePublishCurrent?: () => Effect.Effect<void, StudioPromotionError>;
  /** Of a private doc: what the restored version means for the runs that changed it. */
  readonly docRun?: DocRunWrite;
}

const isSafeLibraryRelativePath = (relativePath: string, requiredPrefix: string): boolean => {
  if (
    !relativePath.startsWith(requiredPrefix) ||
    relativePath.length <= requiredPrefix.length ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.startsWith("/") ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    return false;
  }
  const segments = relativePath.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
};

const emitLibraryUpserted = (
  projection: StudioProjection | undefined,
  scope: StudioScope,
  file: StudioLibraryFile,
): Effect.Effect<void> => {
  if (projection === undefined) {
    return Effect.void;
  }
  const patches: ReadonlyArray<StudioPatch> = [{ kind: "library_file_upserted", file }];
  return Effect.gen(function* () {
    yield* projection.emitScopePatches(scope, patches);
    if (file.sourceChatId !== null) {
      yield* projection.emitChatPatchesOrInvalidate(scope, file.sourceChatId, patches);
    }
  });
};

const mapRestoreError = (
  scope: StudioScope,
  error: RestoreFailure | StudioPromotionError | StudioStoreError,
  onStoreError?: (scope: StudioScope, error: StudioStoreError) => void,
): StudioAnswer<never> => {
  if (error instanceof RestoreFailure) {
    return { ok: false as const, error: error.error, message: error.message };
  }
  if (error instanceof StudioPromotionError) {
    return {
      ok: false as const,
      error: "storage_error" as const,
      message: error.message,
    };
  }
  onStoreError?.(scope, error);
  const formatted = formatStudioStoreError(error);
  return { ok: false as const, error: formatted.error, message: formatted.message };
};

export const listLibraryFileVersions = (
  deps: Pick<StudioVersionHistoryDeps, "store" | "onStoreError">,
  scope: StudioScope,
  fileId: string,
): Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibraryFileVersion>>> =>
  runStoreAnswer(
    Effect.gen(function* () {
      const file = yield* deps.store.getLibraryFile(scope, fileId);
      if (file === undefined || file.deletedAt !== null) {
        return null;
      }
      return yield* deps.store.listLibraryFileVersions(scope, fileId);
    }),
    (err) => deps.onStoreError?.(scope, err),
  ).pipe(
    Effect.map((answer) => {
      if (!answer.ok) {
        return answer;
      }
      if (answer.data === null) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "Studio file was not found.",
        };
      }
      return { ok: true as const, data: answer.data };
    }),
  );

/** The verified bytes a restore puts back, staged where promotion can read them. */
interface RestoreTarget {
  readonly sourceAbs: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly dev: number;
  readonly ino: number;
  /** `true` for an immutable `versions/` snapshot that outlives the restore. */
  readonly durable: boolean;
  /** Removes a staged copy once the restore is over. */
  readonly release: Effect.Effect<void>;
}

interface RestoreSourceOptions extends RestoreLibraryFileVersionOptions {
  /** The name the library shows once the restored bytes are in. */
  readonly nextDisplayName?: () => string | undefined;
  /** The note on the checkpoint saved from what `current/` held before restoring. */
  readonly beforeRestoreSummary?: string;
  /** The note on the checkpoint the restored bytes become. */
  readonly restoredSummary?: string;
}

export const restoreLibraryFileVersion = (
  deps: StudioVersionHistoryDeps,
  scope: StudioScope,
  fileId: string,
  versionNumber: number,
  options?: RestoreLibraryFileVersionOptions,
): Effect.Effect<StudioAnswer<StudioRestoreLibraryFileVersionResult>> => {
  if (!Number.isSafeInteger(versionNumber) || versionNumber < 1) {
    return Effect.succeed({
      ok: false as const,
      error: "invalid_request" as const,
      message: "Invalid file version number.",
    });
  }
  const { store, directories } = deps;
  return restoreLibraryFileFromSource(
    deps,
    scope,
    fileId,
    () =>
      Effect.gen(function* () {
        const targetVersion = yield* store.getLibraryFileVersion(scope, fileId, versionNumber);
        if (targetVersion === undefined) {
          return yield* Effect.fail(
            new RestoreFailure({ error: "not_found", message: "That file version was not found." }),
          );
        }

        const versionsPrefix = `library/${fileId}/versions/`;
        const scopeDir = directories.scopeDir(scope);
        const libraryRootDir = directories.libraryRootDir(scope);
        const corruptSnapshotMessage =
          "Could not restore this version because its saved snapshot is missing or damaged.";
        const libPaths = yield* Effect.try({
          try: () => directories.libraryFilePaths(scope, fileId),
          catch: () =>
            new RestoreFailure({
              error: "invalid_request",
              message: "Invalid Studio file identifier.",
            }),
        });

        // 1. Verify target snapshot containment, regular-file type, and SHA-256 BEFORE any mutation.
        if (!isSafeLibraryRelativePath(targetVersion.snapshotPath, versionsPrefix)) {
          return yield* Effect.fail(
            new RestoreFailure({ error: "storage_error", message: corruptSnapshotMessage }),
          );
        }
        const candidateSnapshotAbs = path.join(scopeDir, ...targetVersion.snapshotPath.split("/"));
        yield* safeAssertContainedEffect(libraryRootDir, candidateSnapshotAbs, {
          rejectSymlinks: true,
        }).pipe(
          Effect.mapError(
            () => new RestoreFailure({ error: "storage_error", message: corruptSnapshotMessage }),
          ),
        );
        const snapshotAbs = yield* safeAssertContainedEffect(
          libPaths.versionsDir,
          candidateSnapshotAbs,
          { rejectSymlinks: true },
        ).pipe(
          Effect.mapError(
            () => new RestoreFailure({ error: "storage_error", message: corruptSnapshotMessage }),
          ),
        );

        const snapStat = yield* safeLstatEffect(snapshotAbs, corruptSnapshotMessage).pipe(
          Effect.mapError(
            () => new RestoreFailure({ error: "storage_error", message: corruptSnapshotMessage }),
          ),
        );
        if (snapStat === undefined || snapStat.isSymbolicLink() || !snapStat.isFile()) {
          return yield* Effect.fail(
            new RestoreFailure({ error: "storage_error", message: corruptSnapshotMessage }),
          );
        }

        const snapHashed = yield* Effect.tryPromise({
          try: () =>
            sha256FileNoFollowAsync(snapshotAbs, studioMaxFileBytes, {
              containmentRoot: directories.studioRoot,
            }),
          catch: () =>
            new RestoreFailure({ error: "storage_error", message: corruptSnapshotMessage }),
        });
        if (snapHashed.sha256 !== targetVersion.sha256) {
          return yield* Effect.fail(
            new RestoreFailure({ error: "storage_error", message: corruptSnapshotMessage }),
          );
        }
        return {
          sourceAbs: snapshotAbs,
          sha256: snapHashed.sha256,
          sizeBytes: snapHashed.sizeBytes,
          dev: snapHashed.dev,
          ino: snapHashed.ino,
          durable: true,
          release: Effect.void,
        } satisfies RestoreTarget;
      }),
    options,
  );
};

export interface RestoreLibraryCheckpointOptions extends RestoreLibraryFileVersionOptions {
  /**
   * Refuses bytes that would not open again (a Studio document's validator).
   * A `displayName` it answers is what the library shows from the restore on
   * (a Studio document's title as the restored bytes hold it).
   */
  readonly validate?: (
    file: StudioLibraryFile,
    bytes: Buffer,
  ) => Effect.Effect<
    | { readonly ok: true; readonly displayName?: string }
    | { readonly ok: false; readonly message: string }
  >;
}

/**
 * Restores one of a file's silent checkpoints. The checkpoint is inflated
 * under a strict size cap, verified against its SHA-256, checked by
 * `validate` (a Studio document must still open), staged as a private file,
 * then put back through the same serialized, non-clobbering restore a
 * version uses. What `current/` held first is saved as a `Before restore`
 * checkpoint, so a restore can itself be undone.
 */
export const restoreLibraryCheckpoint = (
  deps: StudioVersionHistoryDeps,
  scope: StudioScope,
  fileId: string,
  checkpointId: string,
  options?: RestoreLibraryCheckpointOptions,
): Effect.Effect<StudioAnswer<StudioRestoreLibraryFileVersionResult>> => {
  const { store, directories } = deps;
  const damaged = "Could not restore this point because its saved copy is damaged.";
  let restoredDisplayName: string | undefined;
  const unstaged = "Could not prepare this file for restoring.";
  return restoreLibraryFileFromSource(
    deps,
    scope,
    fileId,
    (file) =>
      Effect.gen(function* () {
        const read = yield* readCheckpointBytes(store, scope, fileId, checkpointId);
        if (!read.ok) {
          return yield* Effect.fail(
            read.reason === "not_found"
              ? new RestoreFailure({
                  error: "not_found",
                  message: "That point in this file's history was not found.",
                })
              : new RestoreFailure({ error: "storage_error", message: damaged }),
          );
        }
        if (options?.validate !== undefined) {
          const checked = yield* options.validate(file, read.bytes);
          if (!checked.ok) {
            return yield* Effect.fail(
              new RestoreFailure({ error: "invalid_state", message: checked.message }),
            );
          }
          if (checked.displayName !== undefined && checked.displayName !== file.displayName) {
            restoredDisplayName = checked.displayName;
          }
        }
        const stagingDir = yield* directories
          .ensurePreviewsDir(scope)
          .pipe(
            Effect.mapError(
              () => new RestoreFailure({ error: "storage_error", message: unstaged }),
            ),
          );
        const staged = yield* Effect.tryPromise({
          try: () =>
            stageVerifiedBytesAsync({
              stagingDir,
              studioRoot: directories.studioRoot,
              bytes: read.bytes,
              tmpPrefix: ".checkpoint-restore-",
              tmpExtension: safeVersionExtensionFor(file.relativePath),
            }),
          catch: () => new RestoreFailure({ error: "storage_error", message: unstaged }),
        });
        const release = Effect.promise(() =>
          rm(staged.tmpAbs, { force: true }).catch(() => undefined),
        );
        const hashed = yield* Effect.tryPromise({
          try: () =>
            sha256FileNoFollowAsync(staged.tmpAbs, studioMaxFileBytes, {
              containmentRoot: directories.studioRoot,
            }),
          catch: () => new RestoreFailure({ error: "storage_error", message: damaged }),
        }).pipe(Effect.tapError(() => release));
        if (hashed.sha256 !== read.checkpoint.sha256) {
          yield* release;
          return yield* Effect.fail(
            new RestoreFailure({ error: "storage_error", message: damaged }),
          );
        }
        return {
          sourceAbs: staged.tmpAbs,
          sha256: hashed.sha256,
          sizeBytes: hashed.sizeBytes,
          dev: hashed.dev,
          ino: hashed.ino,
          durable: false,
          release,
        } satisfies RestoreTarget;
      }),
    {
      ...options,
      beforeRestoreSummary: "Before restore",
      restoredSummary: "Restored an earlier version",
      nextDisplayName: () => restoredDisplayName,
    },
  );
};

const restoreLibraryFileFromSource = (
  deps: StudioVersionHistoryDeps,
  scope: StudioScope,
  fileId: string,
  resolveTarget: (
    file: StudioLibraryFile,
  ) => Effect.Effect<RestoreTarget, RestoreFailure | StudioStoreError>,
  options?: RestoreSourceOptions,
): Effect.Effect<StudioAnswer<StudioRestoreLibraryFileVersionResult>> => {
  const { store, directories, fileLock, projection, onStoreError, onRestored } = deps;
  const maxVersions = options?.maxVersions ?? studioMaxLibraryVersions;

  const restoreWithTarget = (file: StudioLibraryFile, target: RestoreTarget) =>
    Effect.gen(function* () {
      const currentPrefix = `library/${fileId}/current/`;
      const scopeDir = directories.scopeDir(scope);
      const libPaths = yield* Effect.try({
        try: () => directories.libraryFilePaths(scope, fileId),
        catch: () =>
          new RestoreFailure({
            error: "invalid_request",
            message: "Invalid Studio file identifier.",
          }),
      });

      // 2. Inspect live `current/` and preserve any unsaved external edit BEFORE restoring.
      if (!isSafeLibraryRelativePath(file.storagePath, currentPrefix)) {
        return yield* Effect.fail(
          new RestoreFailure({
            error: "storage_error",
            message: "Studio library file path failed safety verification.",
          }),
        );
      }
      const candidateCurrentAbs = path.join(scopeDir, ...file.storagePath.split("/"));

      const inspectLiveCurrent = (): Effect.Effect<
        {
          readonly liveCurrentAbs: string | null;
          readonly liveHash: {
            readonly sha256: string;
            readonly sizeBytes: number;
            readonly dev: number;
            readonly ino: number;
          } | null;
        },
        RestoreFailure | StudioPromotionError
      > =>
        Effect.gen(function* () {
          const currentDirStat = yield* safeLstatEffect(
            libPaths.currentDir,
            "Could not inspect current Studio library folder.",
          );
          if (currentDirStat === undefined) {
            return { liveCurrentAbs: null, liveHash: null };
          }
          if (currentDirStat.isSymbolicLink() || !currentDirStat.isDirectory()) {
            return yield* Effect.fail(
              new RestoreFailure({
                error: "storage_error",
                message:
                  "Could not restore because the live library folder is not a regular directory.",
              }),
            );
          }
          const liveCurrentAbs = yield* safeAssertContainedEffect(
            libPaths.currentDir,
            candidateCurrentAbs,
            { allowNonExistent: true, rejectSymlinks: true },
          ).pipe(
            Effect.mapError(
              () =>
                new RestoreFailure({
                  error: "storage_error",
                  message: "Studio library file path failed safety verification.",
                }),
            ),
          );
          const liveStat = yield* safeLstatEffect(
            liveCurrentAbs,
            "Could not inspect current Studio library file.",
          );
          if (liveStat === undefined) {
            return { liveCurrentAbs, liveHash: null };
          }
          if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
            return yield* Effect.fail(
              new RestoreFailure({
                error: "storage_error",
                message: "Could not restore because the live library file is not a regular file.",
              }),
            );
          }
          const hashed = yield* Effect.tryPromise({
            try: () =>
              sha256FileNoFollowAsync(liveCurrentAbs, studioMaxFileBytes, {
                containmentRoot: directories.studioRoot,
              }),
            catch: () =>
              new RestoreFailure({
                error: "storage_error",
                message: "Could not verify current Studio library file before restoring.",
              }),
          });
          return {
            liveCurrentAbs,
            liveHash: {
              sha256: hashed.sha256,
              sizeBytes: hashed.sizeBytes,
              dev: hashed.dev,
              ino: hashed.ino,
            },
          };
        });

      const assertNoConcurrentExternalSave = (
        observedLiveSha256: string | null,
      ): Effect.Effect<void, StudioPromotionError> =>
        Effect.gen(function* () {
          const currentDirStat = yield* safeLstatEffect(
            libPaths.currentDir,
            "Could not verify current Studio library folder.",
          );
          if (currentDirStat === undefined) {
            if (observedLiveSha256 !== null) {
              return yield* Effect.fail(
                new StudioPromotionError({
                  code: "concurrent_change",
                  message: "Live library folder changed during restore.",
                }),
              );
            }
            return undefined;
          }
          if (currentDirStat.isSymbolicLink() || !currentDirStat.isDirectory()) {
            return yield* Effect.fail(
              new StudioPromotionError({
                code: "containment",
                message: "Live library folder is not a regular directory.",
              }),
            );
          }
          const currentAbs = yield* safeAssertContainedEffect(
            libPaths.currentDir,
            candidateCurrentAbs,
            { allowNonExistent: true, rejectSymlinks: true },
          );
          const stat = yield* safeLstatEffect(currentAbs, "Could not inspect live Studio file.");
          if (stat === undefined) {
            if (observedLiveSha256 !== null) {
              return yield* Effect.fail(
                new StudioPromotionError({
                  code: "concurrent_change",
                  message: "Live library file vanished during restore.",
                }),
              );
            }
            return undefined;
          }
          if (stat.isSymbolicLink() || !stat.isFile()) {
            return yield* Effect.fail(
              new StudioPromotionError({
                code: "containment",
                message: "Live library file is not a regular file.",
              }),
            );
          }
          const hashedNow = yield* Effect.tryPromise({
            try: () =>
              sha256FileNoFollowAsync(currentAbs, studioMaxFileBytes, {
                containmentRoot: directories.studioRoot,
              }),
            catch: () =>
              new StudioPromotionError({
                code: "concurrent_change",
                message: "Live library file changed during restore.",
              }),
          });
          if (hashedNow.sha256 !== observedLiveSha256 && hashedNow.sha256 !== target.sha256) {
            return yield* Effect.fail(
              new StudioPromotionError({
                code: "concurrent_change",
                message: "External save detected before replacing live Studio file.",
              }),
            );
          }
          return undefined;
        });

      const initialFile = file;
      let currentFile = file;
      let preservedExternalEditVersion: StudioLibraryFileVersion | null = null;

      const runRetryLoop = Effect.gen(function* () {
        for (let attempt = 0; attempt <= maxConcurrentSaveRetries; attempt += 1) {
          if (attempt > 0) {
            const refreshedFile = yield* store.getLibraryFile(scope, fileId);
            if (refreshedFile === undefined || refreshedFile.deletedAt !== null) {
              return yield* Effect.fail(
                new RestoreFailure({ error: "not_found", message: "Studio file was not found." }),
              );
            }
            currentFile = refreshedFile;
          }
          const existingVersions = yield* store.listLibraryFileVersions(scope, fileId);
          const latestVersion = existingVersions[0];
          const { liveCurrentAbs, liveHash } = yield* inspectLiveCurrent();
          const observedLiveSha256 = liveHash?.sha256 ?? null;
          const liveMatchesTarget = observedLiveSha256 === target.sha256;

          if (liveCurrentAbs !== null && liveHash !== null) {
            // Never discard a live file that grew past the checkpoint size cap (e.g. > 2 MiB):
            // if its current bytes cannot be checkpointed before replacing `current/`, refuse cleanly.
            if (
              options?.beforeRestoreSummary !== undefined &&
              !liveMatchesTarget &&
              !isCheckpointEligible(currentFile, liveHash.sizeBytes)
            ) {
              return yield* Effect.fail(
                new RestoreFailure({
                  error: "invalid_state",
                  message:
                    "This file's current contents are too large to checkpoint before restoring. Save a copy first.",
                }),
              );
            }
            const liveMatchesLatestOnDisk =
              latestVersion !== undefined &&
              liveHash.sha256 === latestVersion.sha256 &&
              (yield* Effect.promise(() =>
                hasVerifiedCommittedCopyOnDiskAsync({
                  studioRoot: directories.studioRoot,
                  scopeDir,
                  versions: existingVersions,
                  expectedSha256: liveHash.sha256,
                }),
              ));
            if (!liveMatchesLatestOnDisk) {
              // Defer pruning until after the restored version commits so `target` can never be pruned first.
              // Skip publishing `current/` here because Step 4 atomically replaces it with the restored target.
              const preserved = yield* promoteFileVersionToLibrary({
                store,
                directories,
                scope,
                fileId,
                sourceAbsPath: liveCurrentAbs,
                sourceContainmentRoot: directories.studioRoot,
                sourceExpectedIdentity: { dev: liveHash.dev, ino: liveHash.ino },
                expectedSha256: liveHash.sha256,
                expectedSizeBytes: liveHash.sizeBytes,
                displayName: currentFile.displayName,
                relativePath: currentFile.relativePath,
                origin: currentFile.origin,
                mimeType: currentFile.mimeType,
                sourceChatId: currentFile.sourceChatId,
                runId: null,
                skipIfLatestMatches: false,
                publishCurrent: false,
                ...(options?.beforeRestoreSummary !== undefined
                  ? { checkpointSummary: options.beforeRestoreSummary }
                  : {}),
              });
              preservedExternalEditVersion = preserved.version;
              currentFile = preserved.file;
              deps.onVersionCommitted?.(scope, preserved.file, preserved.version);
              if (options?.beforeRestoreSummary !== undefined && !liveMatchesTarget) {
                const ensured = yield* recordCheckpointFromFile({
                  store,
                  directories,
                  scope,
                  file: currentFile,
                  absPath: liveCurrentAbs,
                  sizeBytes: liveHash.sizeBytes,
                  expectedSha256: liveHash.sha256,
                  summary: options.beforeRestoreSummary,
                  runId: null,
                });
                if (ensured === null) {
                  return yield* Effect.fail(
                    new RestoreFailure({
                      error: "storage_error",
                      message:
                        "Could not save this file's current contents before restoring. Your file was left as it is.",
                    }),
                  );
                }
              }
            } else if (options?.beforeRestoreSummary !== undefined && !liveMatchesTarget) {
              // What `current/` holds is the latest version already; checkpoint it too
              // (a no-op when the newest checkpoint holds it) so the restore can be undone.
              const ensured = yield* recordCheckpointFromFile({
                store,
                directories,
                scope,
                file: currentFile,
                absPath: liveCurrentAbs,
                sizeBytes: liveHash.sizeBytes,
                expectedSha256: liveHash.sha256,
                summary: options.beforeRestoreSummary,
                runId: null,
              });
              if (ensured === null) {
                return yield* Effect.fail(
                  new RestoreFailure({
                    error: "storage_error",
                    message:
                      "Could not save this file's current contents before restoring. Your file was left as it is.",
                  }),
                );
              }
            }
          }

          // 3. No-op only when live `current/` AND latest committed version already match `target`.
          if (
            preservedExternalEditVersion === null &&
            latestVersion !== undefined &&
            latestVersion.sha256 === target.sha256 &&
            liveMatchesTarget
          ) {
            onRestored?.(scope, fileId);
            if (
              currentFile.latestVersionId !== initialFile.latestVersionId ||
              currentFile.updatedAt !== initialFile.updatedAt
            ) {
              yield* pruneExcessVersions(store, directories, scope, fileId, maxVersions).pipe(
                Effect.orElseSucceed(() => 0),
              );
              yield* emitLibraryUpserted(projection, scope, currentFile);
            }
            return {
              file: currentFile,
              version: latestVersion,
              preservedExternalEditVersion: null,
            } satisfies StudioRestoreLibraryFileVersionResult;
          }

          // 4. Record the restore as a new version, checking for concurrent external saves right before
          //    committing, right before publishing `current/`, AND via a non-clobbering rename-aside +
          //    `link()` swap so neither in-place nor atomic external saves can be overwritten.
          const restoreAttempt = yield* promoteFileVersionToLibrary({
            store,
            directories,
            scope,
            fileId,
            sourceAbsPath: target.sourceAbs,
            sourceContainmentRoot: directories.studioRoot,
            sourceExpectedIdentity: { dev: target.dev, ino: target.ino },
            expectedSha256: target.sha256,
            expectedSizeBytes: target.sizeBytes,
            displayName: currentFile.displayName,
            relativePath: currentFile.relativePath,
            origin: currentFile.origin,
            mimeType: currentFile.mimeType,
            sourceChatId: currentFile.sourceChatId,
            runId: null,
            skipIfLatestMatches: false,
            pruneMaxVersions: maxVersions,
            ...(options?.restoredSummary !== undefined
              ? { checkpointSummary: options.restoredSummary }
              : {}),
            ...(options?.docRun !== undefined ? { docRun: options.docRun } : {}),
            ...(options?.nextDisplayName?.() !== undefined
              ? { nextDisplayName: options.nextDisplayName()! }
              : {}),
            beforeCommit: () =>
              Effect.gen(function* () {
                if (options?.beforeCommit !== undefined) {
                  yield* options.beforeCommit();
                }
                yield* assertNoConcurrentExternalSave(observedLiveSha256);
              }),
            ...(options?.onCommitted !== undefined ? { onCommitted: options.onCommitted } : {}),
            beforePublishCurrent: () =>
              Effect.gen(function* () {
                if (options?.beforePublishCurrent !== undefined) {
                  yield* options.beforePublishCurrent();
                }
                yield* assertNoConcurrentExternalSave(observedLiveSha256);
              }),
            preserveReplacedCurrent: (replacedBackupAbs, recoverBackup, publishedCurrent) => {
              const failAndRecover = (
                message: string,
              ): Effect.Effect<never, StudioPromotionError> =>
                recoverBackup.pipe(
                  Effect.andThen(
                    Effect.fail(new StudioPromotionError({ code: "io_error", message })),
                  ),
                );
              return Effect.gen(function* () {
                const backupHash = yield* Effect.tryPromise({
                  try: () =>
                    sha256FileNoFollowAsync(replacedBackupAbs, studioMaxFileBytes, {
                      containmentRoot: directories.studioRoot,
                    }),
                  catch: () =>
                    new StudioPromotionError({
                      code: "io_error",
                      message: "Could not verify replaced Studio file after restore.",
                    }),
                }).pipe(Effect.catch((err) => failAndRecover(err.message)));
                if (
                  backupHash.sha256 === observedLiveSha256 ||
                  backupHash.sha256 === target.sha256
                ) {
                  const currentVersions = yield* store
                    .listLibraryFileVersions(scope, fileId)
                    .pipe(Effect.orElseSucceed(() => existingVersions));
                  const verifiedCopyExists = yield* Effect.promise(() =>
                    hasVerifiedCommittedCopyOnDiskAsync({
                      studioRoot: directories.studioRoot,
                      scopeDir,
                      versions: currentVersions,
                      expectedSha256: backupHash.sha256,
                      ...(backupHash.sha256 === target.sha256 && target.durable
                        ? { extraCandidateAbs: target.sourceAbs }
                        : {}),
                    }),
                  );
                  if (verifiedCopyExists) {
                    return undefined;
                  }
                }
                // An external editor saved (in-place or atomic rename) between the final check and
                // swap: preserve the moved-aside file into version history atomically
                // (`preserveExistingLatest: true` when `publishedCurrent` is true so `target`
                // stays `latest_version_id` in SQLite without any two-step commit window).
                const captured = yield* promoteFileVersionToLibrary({
                  store,
                  directories,
                  scope,
                  fileId,
                  sourceAbsPath: replacedBackupAbs,
                  sourceContainmentRoot: directories.studioRoot,
                  sourceExpectedIdentity: { dev: backupHash.dev, ino: backupHash.ino },
                  expectedSha256: backupHash.sha256,
                  expectedSizeBytes: backupHash.sizeBytes,
                  displayName: currentFile.displayName,
                  relativePath: currentFile.relativePath,
                  origin: currentFile.origin,
                  mimeType: currentFile.mimeType,
                  sourceChatId: currentFile.sourceChatId,
                  runId: null,
                  skipIfLatestMatches: false,
                  publishCurrent: false,
                  preserveExistingLatest: publishedCurrent,
                }).pipe(
                  Effect.catch(() =>
                    failAndRecover("Could not preserve concurrent external save during restore."),
                  ),
                );
                preservedExternalEditVersion = captured.version;
                if (!publishedCurrent) {
                  deps.onVersionCommitted?.(scope, captured.file, captured.version);
                }
                return undefined;
              });
            },
          }).pipe(
            Effect.map((result) => ({ status: "ok" as const, result })),
            Effect.catchIf(
              (err): err is StudioPromotionError =>
                err instanceof StudioPromotionError && err.code === "concurrent_change",
              () => Effect.succeed({ status: "concurrent_change" as const }),
            ),
          );

          if (restoreAttempt.status === "concurrent_change") {
            if (attempt < maxConcurrentSaveRetries) {
              continue;
            }
            // Final safety net: preserve any remaining unsaved bytes without overwriting `current/`.
            const latestLive = yield* inspectLiveCurrent().pipe(Effect.orElseSucceed(() => null));
            if (latestLive?.liveCurrentAbs !== null && latestLive?.liveHash != null) {
              const latestAfter = (yield* store.listLibraryFileVersions(scope, fileId))[0];
              if (latestAfter === undefined || latestLive.liveHash.sha256 !== latestAfter.sha256) {
                const preservedFallback = yield* promoteFileVersionToLibrary({
                  store,
                  directories,
                  scope,
                  fileId,
                  sourceAbsPath: latestLive.liveCurrentAbs,
                  sourceContainmentRoot: directories.studioRoot,
                  sourceExpectedIdentity: {
                    dev: latestLive.liveHash.dev,
                    ino: latestLive.liveHash.ino,
                  },
                  expectedSha256: latestLive.liveHash.sha256,
                  expectedSizeBytes: latestLive.liveHash.sizeBytes,
                  displayName: currentFile.displayName,
                  relativePath: currentFile.relativePath,
                  origin: currentFile.origin,
                  mimeType: currentFile.mimeType,
                  sourceChatId: currentFile.sourceChatId,
                  runId: null,
                  skipIfLatestMatches: false,
                  publishCurrent: false,
                  pruneMaxVersions: maxVersions,
                }).pipe(Effect.orElseSucceed(() => null));
                if (preservedFallback !== null) {
                  deps.onVersionCommitted?.(
                    scope,
                    preservedFallback.file,
                    preservedFallback.version,
                  );
                }
              }
            }
            return yield* Effect.fail(
              new RestoreFailure({
                error: "invalid_state",
                message:
                  "This file is being updated by another app. Save and close it, then try restoring again.",
              }),
            );
          }

          const restored = restoreAttempt.result;
          const finalRestoredFile = restored.file;
          const finalRestoredVersion = restored.version;
          deps.onVersionCommitted?.(scope, finalRestoredFile, finalRestoredVersion);

          // Post-publish consistency check: if an external editor wrote or atomically replaced
          // `current/` right after `link()` succeeded, preserve those newer bytes without touching
          // `current/` so SQLite, FTS5, and the live file stay consistent, and fail with a clear
          // message rather than falsely reporting that `current/` holds the restored target.
          const postLive = yield* inspectLiveCurrent();
          if (postLive.liveCurrentAbs === null || postLive.liveHash === null) {
            return yield* Effect.fail(
              new RestoreFailure({
                error: "invalid_state",
                message:
                  "This file was modified by another app during restore. Try restoring again.",
              }),
            );
          }
          if (postLive.liveHash.sha256 !== target.sha256) {
            const preservedPost = yield* promoteFileVersionToLibrary({
              store,
              directories,
              scope,
              fileId,
              sourceAbsPath: postLive.liveCurrentAbs,
              sourceContainmentRoot: directories.studioRoot,
              sourceExpectedIdentity: { dev: postLive.liveHash.dev, ino: postLive.liveHash.ino },
              expectedSha256: postLive.liveHash.sha256,
              expectedSizeBytes: postLive.liveHash.sizeBytes,
              displayName: finalRestoredFile.displayName,
              relativePath: finalRestoredFile.relativePath,
              origin: finalRestoredFile.origin,
              mimeType: finalRestoredFile.mimeType,
              sourceChatId: finalRestoredFile.sourceChatId,
              runId: null,
              skipIfLatestMatches: false,
              publishCurrent: false,
              pruneMaxVersions: maxVersions,
            });
            deps.onVersionCommitted?.(scope, preservedPost.file, preservedPost.version);
            return yield* Effect.fail(
              new RestoreFailure({
                error: "invalid_state",
                message:
                  "This file was updated by another app during restore. Your latest edit was saved to version history — try restoring again.",
              }),
            );
          }

          onRestored?.(scope, fileId);
          yield* emitLibraryUpserted(projection, scope, finalRestoredFile);

          return {
            file: finalRestoredFile,
            version: finalRestoredVersion,
            preservedExternalEditVersion,
          } satisfies StudioRestoreLibraryFileVersionResult;
        }

        return yield* Effect.fail(
          new RestoreFailure({
            error: "invalid_state",
            message:
              "This file is being updated by another app. Save and close it, then try restoring again.",
          }),
        );
      }).pipe(
        // On any failure after SQLite advanced (Step 2 preservation or Step 4 pre-publish abort),
        // enforce the version retention cap (now that restore no longer needs to protect target)
        // and project the authoritative SQLite row so renderer caches never regress behind disk/DB.
        Effect.tapError(() =>
          Effect.gen(function* () {
            const latestFile = yield* store
              .getLibraryFile(scope, fileId)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (
              latestFile !== undefined &&
              latestFile.deletedAt === null &&
              (latestFile.latestVersionId !== initialFile.latestVersionId ||
                latestFile.updatedAt !== initialFile.updatedAt)
            ) {
              yield* pruneExcessVersions(store, directories, scope, fileId, maxVersions).pipe(
                Effect.orElseSucceed(() => 0),
              );
              yield* emitLibraryUpserted(projection, scope, latestFile);
            }
          }),
        ),
      );

      return yield* runRetryLoop;
    });

  const work = Effect.gen(function* () {
    const file = yield* store.getLibraryFile(scope, fileId);
    if (file === undefined || file.deletedAt !== null) {
      return yield* Effect.fail(
        new RestoreFailure({ error: "not_found", message: "Studio file was not found." }),
      );
    }
    const target = yield* resolveTarget(file);
    return yield* restoreWithTarget(file, target).pipe(Effect.ensuring(target.release));
  });

  return fileLock(scope, fileId, work).pipe(
    Effect.map((data): StudioAnswer<StudioRestoreLibraryFileVersionResult> => ({ ok: true, data })),
    Effect.catch((error) => Effect.succeed(mapRestoreError(scope, error, onStoreError))),
  );
};
