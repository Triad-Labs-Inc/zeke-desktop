import type { StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import {
  cleanupStaleTempFiles,
  sha256FileNoFollowAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import { StudioStoreIOError, type StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  type CaptureChatOptions,
  captureChatWorkFiles,
  StudioCaptureError,
} from "./studioFileCapture.ts";
import type { StudioStagedAttachmentTracker } from "./studioFileImport.ts";
import {
  listPreservedBackupsInCurrentDir,
  promoteFileVersionToLibrary,
  repairCurrentFromCommittedSnapshot,
  safeLstatEffect,
  type StudioLibraryFileLock,
  studioMaxLibraryVersions,
  unlinkFileBestEffortAsync,
} from "./studioLibraryPromotion.ts";

/**
 * Startup crash/restart recovery for one `(accountId, workspaceId)` Studio scope:
 * 1. Sweeps orphaned `.tmp-*` / `.stage-*` temp files left by crashes or
 *    interrupted imports/captures.
 * 2. Repairs any active library file whose `current/` copy is missing or stale
 *    relative to its committed latest version snapshot.
 * 3. Captures any uncaptured regular outputs left in active chats' `work/`
 *    directories so interrupted final captures never lose outputs on restart.
 */

export interface ScopeRecoveryReport {
  readonly removedTempFiles: number;
  readonly repairedFileIds: ReadonlyArray<string>;
  readonly recoveredOutputFileIds: ReadonlyArray<string>;
}

const repairCommittedCurrentCopies = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  fileLock?: StudioLibraryFileLock,
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const repairedFileIds: Array<string> = [];
    const files = yield* store
      .listLibraryFiles(scope, { limit: 1_000 })
      .pipe(Effect.orElseSucceed(() => []));

    for (const file of files) {
      if (file.deletedAt !== null || file.latestVersionId === null) {
        continue;
      }
      const repairOne = Effect.gen(function* () {
        let versions = yield* store
          .listLibraryFileVersions(scope, file.fileId)
          .pipe(Effect.orElseSucceed(() => []));
        let latestVersion = versions[0];
        if (latestVersion === undefined) {
          return false;
        }
        let changed = false;

        // Reconcile any `.preserve-prev-*` / `.preserve-discard-*` backups left by an
        // interrupted restore or capture BEFORE repairing `current/` so concurrent external
        // edits moved aside prior to a crash are permanently captured in version history.
        const libPaths = yield* Effect.try({
          try: () => directories.libraryFilePaths(scope, file.fileId),
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => null));
        if (libPaths !== null) {
          const backups = listPreservedBackupsInCurrentDir(
            directories.studioRoot,
            libPaths.currentDir,
          );
          for (const backupAbs of backups) {
            const backupHash = yield* Effect.tryPromise({
              try: () =>
                sha256FileNoFollowAsync(backupAbs, studioMaxFileBytes, {
                  containmentRoot: directories.studioRoot,
                }),
              catch: () => undefined,
            }).pipe(Effect.orElseSucceed(() => null));
            if (backupHash === null) {
              // Leave unreadable/oversized backups untouched — never discard unknown user data.
              continue;
            }
            if (versions.some((v) => v.sha256 === backupHash.sha256)) {
              yield* Effect.promise(() => unlinkFileBestEffortAsync(backupAbs));
              continue;
            }
            const preservedBackup = yield* promoteFileVersionToLibrary({
              store,
              directories,
              scope,
              fileId: file.fileId,
              sourceAbsPath: backupAbs,
              sourceContainmentRoot: directories.studioRoot,
              sourceExpectedIdentity: { dev: backupHash.dev, ino: backupHash.ino },
              expectedSha256: backupHash.sha256,
              expectedSizeBytes: backupHash.sizeBytes,
              displayName: file.displayName,
              relativePath: file.relativePath,
              origin: file.origin,
              mimeType: file.mimeType,
              sourceChatId: file.sourceChatId,
              runId: null,
              skipIfLatestMatches: false,
              publishCurrent: false,
              pruneMaxVersions: studioMaxLibraryVersions,
            }).pipe(Effect.orElseSucceed(() => null));
            if (preservedBackup !== null) {
              changed = true;
              versions = [preservedBackup.version, ...versions];
              latestVersion = preservedBackup.version;
              yield* Effect.promise(() => unlinkFileBestEffortAsync(backupAbs));
            }
          }
        }

        const res = yield* repairCurrentFromCommittedSnapshot({
          store,
          directories,
          scope,
          file,
          latestVersion,
          committedVersions: versions,
        }).pipe(Effect.orElseSucceed(() => null));
        if (res?.hasUnsavedExternalEdit === true && res.liveHash !== undefined) {
          // Preserve unsaved external edits made while Zeke was closed without overwriting `current/`.
          const preserved = yield* promoteFileVersionToLibrary({
            store,
            directories,
            scope,
            fileId: file.fileId,
            sourceAbsPath: res.currentAbs,
            sourceContainmentRoot: directories.studioRoot,
            expectedSha256: res.liveHash.sha256,
            expectedSizeBytes: res.liveHash.sizeBytes,
            displayName: file.displayName,
            relativePath: file.relativePath,
            origin: file.origin,
            mimeType: file.mimeType,
            sourceChatId: file.sourceChatId,
            runId: null,
            skipIfLatestMatches: false,
            publishCurrent: false,
            pruneMaxVersions: studioMaxLibraryVersions,
          }).pipe(Effect.orElseSucceed(() => null));
          return changed || (preserved !== null && !preserved.skipped);
        }
        return changed || res?.repaired === true;
      });
      const repaired = yield* fileLock !== undefined
        ? fileLock(scope, file.fileId, repairOne)
        : repairOne;
      if (repaired) {
        repairedFileIds.push(file.fileId);
      }
    }

    return repairedFileIds;
  });

export const recoverInterruptedScopeStorage = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  options?: {
    readonly stagedTracker?: StudioStagedAttachmentTracker;
    readonly fileLock?: StudioLibraryFileLock;
    readonly maxScanRetries?: number;
    readonly retryDelayMs?: number;
    readonly onBeforeFile?: CaptureChatOptions["onBeforeFile"];
  },
): Effect.Effect<ScopeRecoveryReport> =>
  Effect.gen(function* () {
    const scopeDir = directories.scopeDir(scope);
    const scopeStat = yield* safeLstatEffect(scopeDir).pipe(Effect.orElseSucceed(() => undefined));
    if (scopeStat === undefined || scopeStat.isSymbolicLink() || !scopeStat.isDirectory()) {
      return {
        removedTempFiles: 0,
        repairedFileIds: [],
        recoveredOutputFileIds: [],
      };
    }

    // Reconcile recovery-owned `.preserve-*` backups and committed `current/` copies
    // before sweeping disposable `.tmp-*`/`.stage-*` files under `directories.studioRoot`.
    const repairedFileIds = yield* repairCommittedCurrentCopies(
      store,
      directories,
      scope,
      options?.fileLock,
    );
    const removedTempFiles = cleanupStaleTempFiles(scopeDir, 8, directories.studioRoot);

    const maxScanRetries = Math.max(0, options?.maxScanRetries ?? 2);
    const retryDelayMs = Math.max(1, options?.retryDelayMs ?? 50);
    const recoveredOutputFileIds: Array<string> = [];
    const chats = yield* store.listChats(scope).pipe(Effect.orElseSucceed(() => []));
    for (const chat of chats) {
      if (chat.deletedAt !== null) {
        continue;
      }
      const scannedInSweep = new Set<string>();
      let retryAttempts = 0;
      for (let pass = 0; pass < 50; pass += 1) {
        const passResult = yield* captureChatWorkFiles(store, directories, scope, chat.chatId, {
          runId: null,
          excludeRelativePaths: scannedInSweep,
          ...(options?.stagedTracker !== undefined ? { stagedTracker: options.stagedTracker } : {}),
          ...(options?.fileLock !== undefined ? { fileLock: options.fileLock } : {}),
          ...(options?.onBeforeFile !== undefined ? { onBeforeFile: options.onBeforeFile } : {}),
        }).pipe(
          Effect.map((summary) => ({ ok: true as const, summary })),
          Effect.catch((error) =>
            Effect.succeed({
              ok: false as const,
              retryable:
                error instanceof StudioCaptureError
                  ? error.code === "io_error"
                  : error instanceof StudioStoreIOError,
            }),
          ),
        );
        if (!passResult.ok) {
          if (passResult.retryable && retryAttempts < maxScanRetries) {
            retryAttempts += 1;
            yield* Effect.sleep(`${retryDelayMs * retryAttempts} millis`);
            continue;
          }
          break;
        }
        const { summary } = passResult;
        for (const rel of summary.scannedRelativePaths) {
          scannedInSweep.add(rel);
        }
        for (const entry of summary.captured) {
          recoveredOutputFileIds.push(entry.file.fileId);
        }
        if (summary.hasDeferredFiles && summary.scannedCount > 0) {
          retryAttempts = 0;
          continue;
        }
        if (summary.retryableErrorCount > 0 && retryAttempts < maxScanRetries) {
          retryAttempts += 1;
          yield* Effect.sleep(`${retryDelayMs * retryAttempts} millis`);
          continue;
        }
        break;
      }
    }

    return {
      removedTempFiles,
      repairedFileIds,
      recoveredOutputFileIds,
    };
  });
