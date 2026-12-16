import type { StudioLibraryFile, StudioLibraryFileVersion, StudioScope } from "@zeke/shared";
import { Data, Effect } from "effect";
import path from "node:path";
import { sha256FileNoFollowAsync, studioMaxFileBytes } from "../../studio/fsHelpers.ts";
import type {
  StudioAnswer,
  StudioPatch,
  StudioRestoreLibraryFileVersionResult,
} from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  promoteFileVersionToLibrary,
  safeAssertContainedEffect,
  safeLstatEffect,
  type StudioLibraryFileLock,
  studioMaxLibraryVersions,
  StudioPromotionError,
} from "./studioLibraryPromotion.ts";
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
  readonly error: "invalid_request" | "not_found" | "storage_error";
  readonly message: string;
}> {}

export interface StudioVersionHistoryDeps {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly fileLock: StudioLibraryFileLock;
  readonly projection?: StudioProjection;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
  readonly onRestored?: (scope: StudioScope, fileId: string) => void;
}

export interface RestoreLibraryFileVersionOptions {
  readonly maxVersions?: number;
  readonly onCommitted?: () => void;
  readonly beforePublishCurrent?: () => Effect.Effect<void, StudioPromotionError>;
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

  const { store, directories, fileLock, projection, onStoreError, onRestored } = deps;
  const maxVersions = options?.maxVersions ?? studioMaxLibraryVersions;

  const work = Effect.gen(function* () {
    const file = yield* store.getLibraryFile(scope, fileId);
    if (file === undefined || file.deletedAt !== null) {
      return yield* Effect.fail(
        new RestoreFailure({ error: "not_found", message: "Studio file was not found." }),
      );
    }

    const targetVersion = yield* store.getLibraryFileVersion(scope, fileId, versionNumber);
    if (targetVersion === undefined) {
      return yield* Effect.fail(
        new RestoreFailure({ error: "not_found", message: "That file version was not found." }),
      );
    }

    const versionsPrefix = `library/${fileId}/versions/`;
    const currentPrefix = `library/${fileId}/current/`;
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
      try: () => sha256FileNoFollowAsync(snapshotAbs, studioMaxFileBytes),
      catch: () => new RestoreFailure({ error: "storage_error", message: corruptSnapshotMessage }),
    });
    if (snapHashed.sha256 !== targetVersion.sha256) {
      return yield* Effect.fail(
        new RestoreFailure({ error: "storage_error", message: corruptSnapshotMessage }),
      );
    }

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
    const currentDirStat = yield* safeLstatEffect(
      libPaths.currentDir,
      "Could not inspect current Studio library folder.",
    );
    if (
      currentDirStat !== undefined &&
      (currentDirStat.isSymbolicLink() || !currentDirStat.isDirectory())
    ) {
      return yield* Effect.fail(
        new RestoreFailure({
          error: "storage_error",
          message: "Could not restore because the live library folder is not a regular directory.",
        }),
      );
    }

    const existingVersions = yield* store.listLibraryFileVersions(scope, fileId);
    const latestVersion = existingVersions[0];

    const liveCurrentAbs =
      currentDirStat === undefined
        ? null
        : yield* safeAssertContainedEffect(libPaths.currentDir, candidateCurrentAbs, {
            allowNonExistent: true,
            rejectSymlinks: true,
          }).pipe(
            Effect.mapError(
              () =>
                new RestoreFailure({
                  error: "storage_error",
                  message: "Studio library file path failed safety verification.",
                }),
            ),
          );

    const liveStat =
      liveCurrentAbs === null
        ? undefined
        : yield* safeLstatEffect(liveCurrentAbs, "Could not inspect current Studio library file.");
    if (liveStat !== undefined && (liveStat.isSymbolicLink() || !liveStat.isFile())) {
      return yield* Effect.fail(
        new RestoreFailure({
          error: "storage_error",
          message: "Could not restore because the live library file is not a regular file.",
        }),
      );
    }

    let preservedExternalEditVersion: StudioLibraryFileVersion | null = null;
    let preservedFile: StudioLibraryFile | null = null;
    let liveMatchesTarget = false;

    if (liveCurrentAbs !== null && liveStat !== undefined) {
      const liveHash = yield* Effect.tryPromise({
        try: () => sha256FileNoFollowAsync(liveCurrentAbs, studioMaxFileBytes),
        catch: () =>
          new RestoreFailure({
            error: "storage_error",
            message: "Could not verify current Studio library file before restoring.",
          }),
      });
      liveMatchesTarget = liveHash.sha256 === targetVersion.sha256;
      if (latestVersion === undefined || liveHash.sha256 !== latestVersion.sha256) {
        // Defer pruning until after the restored version commits so `targetVersion` can never be pruned first.
        // Skip publishing `current/` here because Step 4 atomically replaces it with the restored target.
        const preserved = yield* promoteFileVersionToLibrary({
          store,
          directories,
          scope,
          fileId,
          sourceAbsPath: liveCurrentAbs,
          expectedSha256: liveHash.sha256,
          expectedSizeBytes: liveHash.sizeBytes,
          displayName: file.displayName,
          relativePath: file.relativePath,
          origin: file.origin,
          mimeType: file.mimeType,
          sourceChatId: file.sourceChatId,
          runId: null,
          skipIfLatestMatches: false,
          publishCurrent: false,
        });
        preservedExternalEditVersion = preserved.version;
        preservedFile = preserved.file;
      }
    }

    // 3. No-op only when live `current/` AND latest committed version already match `targetVersion`.
    if (
      preservedExternalEditVersion === null &&
      latestVersion !== undefined &&
      latestVersion.sha256 === targetVersion.sha256 &&
      liveMatchesTarget
    ) {
      onRestored?.(scope, fileId);
      return {
        file,
        version: latestVersion,
        preservedExternalEditVersion: null,
      } satisfies StudioRestoreLibraryFileVersionResult;
    }

    // 4. Record the restore as a new version, publish `current/` atomically after SQLite commits, re-index FTS5, and prune.
    const restored = yield* promoteFileVersionToLibrary({
      store,
      directories,
      scope,
      fileId,
      sourceAbsPath: snapshotAbs,
      expectedSha256: targetVersion.sha256,
      expectedSizeBytes: snapHashed.sizeBytes,
      displayName: file.displayName,
      relativePath: file.relativePath,
      origin: file.origin,
      mimeType: file.mimeType,
      sourceChatId: file.sourceChatId,
      runId: null,
      skipIfLatestMatches: false,
      pruneMaxVersions: maxVersions,
      ...(options?.onCommitted !== undefined ? { onCommitted: options.onCommitted } : {}),
      ...(options?.beforePublishCurrent !== undefined
        ? { beforePublishCurrent: options.beforePublishCurrent }
        : {}),
    }).pipe(
      Effect.tapError(() =>
        preservedFile !== null
          ? emitLibraryUpserted(projection, scope, preservedFile)
          : Effect.void,
      ),
    );

    onRestored?.(scope, fileId);
    yield* emitLibraryUpserted(projection, scope, restored.file);

    return {
      file: restored.file,
      version: restored.version,
      preservedExternalEditVersion,
    } satisfies StudioRestoreLibraryFileVersionResult;
  });

  return fileLock(scope, fileId, work).pipe(
    Effect.map((data): StudioAnswer<StudioRestoreLibraryFileVersionResult> => ({ ok: true, data })),
    Effect.catch((error) => Effect.succeed(mapRestoreError(scope, error, onStoreError))),
  );
};
