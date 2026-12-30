import type { StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import path from "node:path";
import {
  cleanupStaleTempFiles,
  makeBreather,
  sha256FileNoFollowAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import { type ContainmentRoot, verifyContainmentRoot } from "../../studio/pathContainment.ts";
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
  pruneExcessVersions,
  repairCurrentFromCommittedSnapshot,
  safeLstatEffect,
  type StudioLibraryFileLock,
  studioMaxLibraryVersions,
  unlinkFileBestEffortAsync,
} from "./studioLibraryPromotion.ts";
import { hasVerifiedCommittedCopyOnDiskAsync } from "./studioLibraryPublish.ts";

/**
 * Startup crash/restart recovery for one `(accountId, workspaceId)` Studio scope:
 * 1. Sweeps orphaned temp files left by crashes or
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

/**
 * Where Studio writes files under a temp name first, and how many folders below
 * that. It must never reach into a person's own files, which `worktrees/`,
 * `codebases/`, `snapshots/` and a thread's `work/` hold any number of.
 */
const foldersWithTempFiles: ReadonlyArray<readonly [folder: string, maxDepth: number]> = [
  // library/<fileId>/{current,original,versions}
  ["library", 2],
  ["imports", 1],
  // chats/<chatId>/ for its manifest, and work/ itself for attachments
  ["chats", 2],
  ["previews", 0],
  // Beside the checkout, for private files on their way into it: worktrees/<chatId>/<codebaseId>,
  // or worktrees/<chatId> for older threads.
  ["worktrees", 1],
];

/** Recovery can be stopped between two files, never while it moves the copies of one. */
const lockWholeFile = (
  fileLock: StudioLibraryFileLock | undefined,
): StudioLibraryFileLock | undefined =>
  fileLock === undefined
    ? undefined
    : (scope, fileId, effect) => fileLock(scope, fileId, Effect.uninterruptible(effect));

const repairCommittedCurrentCopies = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  verifiedRoot: ContainmentRoot,
  breathe: () => Promise<void>,
  fileLock?: StudioLibraryFileLock,
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const repairedFileIds: Array<string> = [];
    const seenFileIds = new Set<string>();
    const pageLimit = 500;
    let cursor: { readonly updatedAt: string; readonly fileId: string } | undefined;
    const scopeDir = directories.scopeDir(scope);

    while (true) {
      const files = yield* store
        .listLibraryFiles(scope, {
          limit: pageLimit,
          ...(cursor !== undefined ? { after: cursor } : {}),
        })
        .pipe(Effect.orElseSucceed(() => []));
      if (files.length === 0) {
        break;
      }
      const lastInPage = files.at(-1)!;
      cursor = { updatedAt: lastInPage.updatedAt, fileId: lastInPage.fileId };

      for (const file of files) {
        if (
          seenFileIds.has(file.fileId) ||
          file.deletedAt !== null ||
          file.latestVersionId === null
        ) {
          continue;
        }
        seenFileIds.add(file.fileId);
        yield* Effect.promise(breathe);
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
          // interrupted restore or capture BEFORE repairing `current/`. Older backups are
          // archived atomically (`preserveExistingLatest: true`) so `latest_version_id` and
          // live `current/` can NEVER regress even if recovery is interrupted mid-flight.
          const preBackupLatestVersion = latestVersion;
          const libPaths = yield* Effect.try({
            try: () => directories.libraryFilePaths(scope, file.fileId),
            catch: () => undefined,
          }).pipe(Effect.orElseSucceed(() => null));
          if (libPaths !== null) {
            const backups = listPreservedBackupsInCurrentDir(verifiedRoot, libPaths.currentDir);
            for (const backupAbs of backups) {
              const backupHash = yield* Effect.tryPromise({
                try: () =>
                  sha256FileNoFollowAsync(backupAbs, studioMaxFileBytes, {
                    containmentRoot: verifiedRoot,
                  }),
                catch: () => undefined,
              }).pipe(Effect.orElseSucceed(() => null));
              if (backupHash === null) {
                // Leave unreadable/oversized backups untouched — never discard unknown user data.
                continue;
              }
              const hasProtectedCopyOnDisk = yield* Effect.promise(() =>
                hasVerifiedCommittedCopyOnDiskAsync({
                  studioRoot: verifiedRoot,
                  scopeDir,
                  versions,
                  expectedSha256: backupHash.sha256,
                }),
              );
              if (hasProtectedCopyOnDisk) {
                yield* Effect.promise(() => unlinkFileBestEffortAsync(backupAbs));
                continue;
              }
              const matchesLatestHash = backupHash.sha256 === preBackupLatestVersion.sha256;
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
                preserveExistingLatest: !matchesLatestHash,
              }).pipe(Effect.orElseSucceed(() => null));
              if (preservedBackup !== null) {
                changed = true;
                versions = [preservedBackup.version, ...versions];
                if (matchesLatestHash) {
                  latestVersion = preservedBackup.version;
                }
                yield* Effect.promise(() => unlinkFileBestEffortAsync(backupAbs));
              }
            }
          }

          if (changed) {
            yield* pruneExcessVersions(
              store,
              directories,
              scope,
              file.fileId,
              studioMaxLibraryVersions,
            ).pipe(Effect.orElseSucceed(() => 0));
            versions = yield* store
              .listLibraryFileVersions(scope, file.fileId)
              .pipe(Effect.orElseSucceed(() => versions));
            latestVersion = versions[0] ?? latestVersion;
          }

          const res = yield* repairCurrentFromCommittedSnapshot({
            store,
            directories,
            scope,
            file,
            latestVersion,
            committedVersions: versions,
            verifiedRoot,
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
              sourceExpectedIdentity: { dev: res.liveHash.dev, ino: res.liveHash.ino },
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

      if (files.length < pageLimit) {
        break;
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
    // before sweeping disposable temp files.
    const verifiedRoot = verifyContainmentRoot(directories.studioRoot);
    const breathe = makeBreather();
    const fileLock = lockWholeFile(options?.fileLock);
    const repairedFileIds = yield* repairCommittedCurrentCopies(
      store,
      directories,
      scope,
      verifiedRoot,
      breathe,
      fileLock,
    );
    const removedTempFiles = yield* Effect.promise(async (signal) => {
      let removed = 0;
      for (const [folder, maxDepth] of foldersWithTempFiles) {
        removed += await cleanupStaleTempFiles(path.join(scopeDir, folder), {
          maxDepth,
          boundaryRoot: verifiedRoot,
          signal,
        });
      }
      return removed;
    });

    const maxScanRetries = Math.max(0, options?.maxScanRetries ?? 2);
    const retryDelayMs = Math.max(1, options?.retryDelayMs ?? 50);
    const recoveredOutputFileIds: Array<string> = [];
    const chats = yield* store.listChats(scope).pipe(Effect.orElseSucceed(() => []));
    for (const chat of chats) {
      if (chat.deletedAt !== null) {
        continue;
      }
      yield* Effect.promise(breathe);
      const scannedInSweep = new Set<string>();
      let retryAttempts = 0;
      for (let pass = 0; pass < 50; pass += 1) {
        const passResult = yield* captureChatWorkFiles(store, directories, scope, chat.chatId, {
          runId: null,
          excludeRelativePaths: scannedInSweep,
          ...(options?.stagedTracker !== undefined ? { stagedTracker: options.stagedTracker } : {}),
          verifiedRoot,
          ...(fileLock !== undefined ? { fileLock } : {}),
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
