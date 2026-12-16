import {
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  studioMimeTypeForPath,
  type StudioScope,
} from "@zeke/shared";
import { Data, Effect, type Scope } from "effect";
import { randomUUID } from "node:crypto";
import { sha256FileNoFollowAsync, studioMaxFileBytes } from "../../studio/fsHelpers.ts";
import { StudioPathContainmentError } from "../../studio/pathContainment.ts";
import type { StudioAnswer, StudioPatch } from "../../studioIpc.ts";
import {
  type StudioStoreError,
  StudioStoreIOError,
  type StudioStoreService,
} from "./store/StudioStore.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";
import type { StudioStagedAttachmentTracker } from "./studioFileImport.ts";
import {
  makeKeyedEffectLock,
  makeLibraryFileLock,
  promoteFileVersionToLibrary,
  pruneExcessVersions,
  readStagedManifest,
  recordStagedManifestEntries,
  reRecordVerifiedSnapshotAsLatest,
  safeLstatEffect,
  selectPrunableVersionIds,
  type StagedAttachmentEntry,
  type StudioLibraryFileLock,
  studioMaxLibraryVersions,
  StudioPromotionError,
} from "./studioLibraryPromotion.ts";
import { scopeKeyOf, type StudioProjection } from "./studioProjection.ts";
import {
  collectWorkFiles,
  studioMaxScanFiles,
  verifyProtectedCopyExists,
} from "./studioWorkScan.ts";

export { selectPrunableVersionIds, studioMaxLibraryVersions, studioMaxScanFiles };

/**
 * Post-run and pre-delete capture of agent-generated outputs from disposable
 * `chats/<chatId>/work/` into protected scope-owned `library/<fileId>/` storage.
 *
 * Security & durability invariants:
 * - Only regular non-symlink files strictly contained inside `work/` are
 *   captured; symlinks and ignored temp/VCS files are skipped.
 * - Every promoted copy is serialized per `(scope, fileId)` with SHA-256
 *   read-back verification, exclusive version snapshots, and atomic SQLite
 *   file+version commit before publishing `current/`.
 * - Untouched staged attachments (tracked in-memory AND durably in
 *   `chats/<chatId>/staged-manifest.json` outside `work/`) are never duplicated;
 *   modified staged attachments create a new version on their stable `fileId`
 *   while keeping protected `imports/<fileId>/` originals completely untouched.
 * - `drainAndVerifyBeforeDelete` awaits any in-flight scan and drains ALL
 *   remaining regular files with strict verification before `deleteChat` removes
 *   `chats/<chatId>/`, failing closed if any regular file cannot be verified.
 */

export const studioMaxScanTotalBytes = 512 * 1024 * 1024;
const maxTrackedDrainChats = 256;
const maxDrainPasses = 200;

export class StudioCaptureError extends Data.TaggedError("StudioCaptureError")<{
  readonly code: "containment" | "io_error";
  readonly message: string;
}> {}

export interface CapturedFileEntry {
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion;
}

export interface CaptureScanSummary {
  readonly scannedCount: number;
  readonly scannedRelativePaths: ReadonlyArray<string>;
  readonly hasDeferredFiles: boolean;
  readonly skippedRegularFiles: number;
  readonly retryableErrorCount: number;
  readonly captured: ReadonlyArray<CapturedFileEntry>;
  readonly prunedVersionCount: number;
}

export const emptyCaptureSummary: CaptureScanSummary = {
  scannedCount: 0,
  scannedRelativePaths: [],
  hasDeferredFiles: false,
  skippedRegularFiles: 0,
  retryableErrorCount: 0,
  captured: [],
  prunedVersionCount: 0,
};

/** Per-`(scope, chatId)` file serializer with idle map cleanup so concurrent actions never race. */
export const makeChatFileLock = () => {
  const keyedLock = makeKeyedEffectLock();
  return <A, E>(
    scope: StudioScope,
    chatId: string,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E> => keyedLock(`${scopeKeyOf(scope)}:${chatId}`, effect);
};

export interface CaptureChatOptions {
  readonly runId?: string | null;
  readonly maxVersions?: number;
  readonly maxScanTotalBytes?: number;
  readonly shouldContinue?: () => boolean;
  readonly excludeRelativePaths?: ReadonlySet<string>;
  readonly stagedTracker?: StudioStagedAttachmentTracker;
  readonly fileLock?: StudioLibraryFileLock;
  /** When `true`, any per-file or scan failure aborts so scratch data is never deleted unverified. */
  readonly strictVerify?: boolean;
  /** Test/fault-injection seam executed before capturing each discovered file. */
  readonly onBeforeFile?: (
    relativePath: string,
    index: number,
  ) => Effect.Effect<void, { readonly message: string }>;
}

interface ReferencedAttachmentInfo {
  readonly file: StudioLibraryFile;
  readonly latestVersion: StudioLibraryFileVersion | undefined;
  readonly exactPaths: ReadonlyMap<string, ReadonlySet<string>>;
  readonly fallbackDisplayNames: ReadonlySet<string>;
}

const collectReferencedAttachments = (
  store: StudioStoreService,
  chatDir: string,
  scope: StudioScope,
  chatId: string,
  stagedTracker?: StudioStagedAttachmentTracker,
): Effect.Effect<ReadonlyArray<ReferencedAttachmentInfo>, StudioStoreError> =>
  Effect.gen(function* () {
    const exactByFileId = new Map<string, Map<string, Set<string>>>();
    const fallbackNamesByFileId = new Map<string, Set<string>>();

    const addExact = (fileId: string, relPath: string, sha256: string) => {
      let byPath = exactByFileId.get(fileId);
      if (byPath === undefined) {
        byPath = new Map();
        exactByFileId.set(fileId, byPath);
      }
      let shas = byPath.get(relPath);
      if (shas === undefined) {
        shas = new Set();
        byPath.set(relPath, shas);
      }
      shas.add(sha256);
    };

    const addFallbackName = (fileId: string, name: string) => {
      let set = fallbackNamesByFileId.get(fileId);
      if (set === undefined) {
        set = new Set();
        fallbackNamesByFileId.set(fileId, set);
      }
      set.add(sanitizeAttachmentName(name));
    };

    const manifestEntries = yield* readStagedManifest(chatDir);
    for (const entry of manifestEntries) {
      addExact(entry.fileId, entry.stagedWorkRelPath, entry.stagedSha256);
    }
    for (const entry of stagedTracker?.list(scopeKeyOf(scope), chatId) ?? []) {
      addExact(entry.fileId, entry.stagedWorkRelPath, entry.stagedSha256);
    }

    const chatAttachmentFiles = yield* store.listLibraryFiles(scope, {
      sourceChatId: chatId,
      origin: "attachment",
    });
    for (const file of chatAttachmentFiles) {
      if (file.deletedAt === null) {
        addFallbackName(file.fileId, file.displayName);
      }
    }

    const messages = yield* store.listMessages(scope, chatId);
    for (const msg of messages) {
      for (const att of msg.attachments) {
        if (att.fileId !== undefined) {
          addFallbackName(att.fileId, att.name);
        }
      }
    }

    const allFileIds = new Set<string>([...exactByFileId.keys(), ...fallbackNamesByFileId.keys()]);
    const results: Array<ReferencedAttachmentInfo> = [];
    for (const fileId of allFileIds) {
      const file = yield* store.getLibraryFile(scope, fileId);
      if (file === undefined || file.deletedAt !== null) {
        continue;
      }
      const versions = yield* store.listLibraryFileVersions(scope, fileId);
      const exactPaths = exactByFileId.get(fileId) ?? new Map<string, Set<string>>();
      const fallbackDisplayNames =
        exactPaths.size === 0
          ? new Set([
              ...(fallbackNamesByFileId.get(fileId) ?? []),
              sanitizeAttachmentName(file.displayName),
            ])
          : new Set<string>();
      results.push({
        file,
        latestVersion: versions[0],
        exactPaths,
        fallbackDisplayNames,
      });
    }
    return results;
  });

const toCaptureError = (error: unknown, fallback: string): StudioCaptureError => {
  if (error instanceof StudioCaptureError) {
    return error;
  }
  if (error instanceof StudioPromotionError) {
    return new StudioCaptureError({
      code: error.code === "containment" ? "containment" : "io_error",
      message: error.message,
    });
  }
  if (error instanceof StudioPathContainmentError) {
    return new StudioCaptureError({ code: "containment", message: error.message });
  }
  // Never expose raw Node ErrnoException paths into user-facing errors.
  return new StudioCaptureError({
    code: "io_error",
    message: fallback,
  });
};

export const captureChatWorkFiles = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  chatId: string,
  options?: CaptureChatOptions,
): Effect.Effect<CaptureScanSummary, StudioStoreError | StudioCaptureError> =>
  Effect.gen(function* () {
    const strictVerify = options?.strictVerify === true;
    const chatPaths = directories.chatPaths(scope, chatId);
    const workStatResult = yield* safeLstatEffect(
      chatPaths.workDir,
      "Could not inspect Studio working directory.",
    ).pipe(
      Effect.map((stat) => ({ ok: true as const, stat })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
    );
    if (!workStatResult.ok) {
      if (strictVerify) {
        return yield* Effect.fail(
          toCaptureError(workStatResult.error, "Could not inspect Studio working directory."),
        );
      }
      return { ...emptyCaptureSummary, retryableErrorCount: 1 };
    }
    const workStat = workStatResult.stat;
    if (workStat === undefined || workStat.isSymbolicLink() || !workStat.isDirectory()) {
      return emptyCaptureSummary;
    }

    const walkResult = collectWorkFiles(
      chatPaths.workDir,
      options?.excludeRelativePaths,
      directories.studioRoot,
    );
    if (
      strictVerify &&
      (walkResult.skippedRegularFiles > 0 || walkResult.retryableWalkErrors > 0)
    ) {
      return yield* Effect.fail(
        new StudioCaptureError({
          code: "io_error",
          message: "Some generated files could not be verified before deleting this conversation.",
        }),
      );
    }

    const discovered = walkResult.files;
    if (discovered.length === 0) {
      return {
        ...emptyCaptureSummary,
        hasDeferredFiles: walkResult.truncated,
        skippedRegularFiles: walkResult.skippedRegularFiles,
        retryableErrorCount: walkResult.retryableWalkErrors,
      };
    }

    const chat = yield* store.getChat(scope, chatId);
    if (chat === undefined || chat.deletedAt !== null) {
      return emptyCaptureSummary;
    }

    const maxVersions = options?.maxVersions ?? studioMaxLibraryVersions;
    const maxScanTotalBytes = options?.maxScanTotalBytes ?? studioMaxScanTotalBytes;
    const runId = options?.runId ?? null;

    const existingChatFiles = yield* store.listLibraryFiles(scope, {
      sourceChatId: chatId,
      limit: 1_000,
    });
    const chatMayHaveMoreFiles = existingChatFiles.length >= 1_000;
    const existingByRelPath = new Map<string, StudioLibraryFile>();
    for (const file of existingChatFiles) {
      if (file.deletedAt === null) {
        existingByRelPath.set(file.relativePath, file);
      }
    }
    const referencedAttachments = yield* collectReferencedAttachments(
      store,
      chatPaths.chatDir,
      scope,
      chatId,
      options?.stagedTracker,
    );

    const scannedRelativePaths: Array<string> = [];
    const captured: Array<CapturedFileEntry> = [];
    const manifestUpdates: Array<StagedAttachmentEntry> = [];
    let prunedVersionCount = 0;
    let scannedBytes = 0;
    let retryableErrorCount = 0;
    let hasDeferredFiles = walkResult.truncated;

    return yield* Effect.gen(function* () {
      for (let index = 0; index < discovered.length; index += 1) {
        const workFile = discovered[index]!;
        if (options?.shouldContinue !== undefined && !options.shouldContinue()) {
          hasDeferredFiles = true;
          break;
        }
        if (
          scannedRelativePaths.length > 0 &&
          scannedBytes + workFile.sizeBytes > maxScanTotalBytes
        ) {
          hasDeferredFiles = true;
          break;
        }

        if (options?.onBeforeFile !== undefined) {
          const hookErr = yield* options.onBeforeFile(workFile.relativePath, index).pipe(
            Effect.as(null),
            Effect.catch(() =>
              Effect.succeed(
                new StudioCaptureError({
                  code: "io_error",
                  message: "File capture was interrupted.",
                }),
              ),
            ),
          );
          if (hookErr !== null) {
            return yield* Effect.fail(hookErr);
          }
        }

        const hashedResult = yield* Effect.tryPromise({
          try: () =>
            sha256FileNoFollowAsync(workFile.absolutePath, studioMaxFileBytes, {
              containmentRoot: walkResult.workReal,
              expectedIdentity: { dev: workFile.dev, ino: workFile.ino },
            }),
          catch: (error) => toCaptureError(error, "Could not hash generated file."),
        }).pipe(
          Effect.map((hash) => ({ ok: true as const, hash })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );
        if (!hashedResult.ok) {
          if (strictVerify) {
            return yield* Effect.fail(hashedResult.error);
          }
          if (hashedResult.error.code === "io_error") {
            retryableErrorCount += 1;
          }
          continue;
        }

        const hashed = hashedResult.hash;
        scannedBytes += hashed.sizeBytes;

        // 1. Match existing generated file for this chat by work-relative path
        //    (falling back to direct indexed lookup when a chat exceeds the list cap).
        let matchedFile = existingByRelPath.get(workFile.relativePath);
        if (matchedFile === undefined && chatMayHaveMoreFiles) {
          const directMatch = yield* store.getLibraryFileByChatPath(
            scope,
            chatId,
            workFile.relativePath,
          );
          if (directMatch !== undefined && directMatch.deletedAt === null) {
            matchedFile = directMatch;
            existingByRelPath.set(directMatch.relativePath, directMatch);
          }
        }

        let forceRepairFromWork = false;
        let preserveHistoryOnly = false;
        if (matchedFile !== undefined) {
          // Skip untouched previously-captured bytes during ordinary capture. During `strictVerify`,
          // let latest-matching files go through `skipIfLatestMatches` repair, while older/stale
          // captured drafts whose snapshot was pruned are saved to history ONLY under one `fileLock`.
          const matchedRef = referencedAttachments.find(
            (ref) => ref.file.fileId === matchedFile?.fileId,
          );
          const lastCapturedShas = matchedRef?.exactPaths.get(workFile.relativePath);
          if (lastCapturedShas?.has(hashed.sha256) === true) {
            if (!strictVerify) {
              scannedRelativePaths.push(workFile.relativePath);
              continue;
            }
            const latestMatched = (yield* store.listLibraryFileVersions(
              scope,
              matchedFile.fileId,
            ))[0];
            if (latestMatched !== undefined && latestMatched.sha256 !== hashed.sha256) {
              const verifiedOnDisk = yield* verifyProtectedCopyExists(
                store,
                directories,
                scope,
                matchedFile,
                hashed.sha256,
              );
              if (verifiedOnDisk) {
                scannedRelativePaths.push(workFile.relativePath);
                continue;
              }
              forceRepairFromWork = true;
              preserveHistoryOnly = true;
            }
          }
        }

        if (matchedFile === undefined) {
          // 2. Check exact staged-manifest/tracker path first (handles collision-renamed files like notes-2.md).
          const exactRef = referencedAttachments.find((ref) =>
            ref.exactPaths.has(workFile.relativePath),
          );
          if (exactRef !== undefined) {
            const stagedShas = exactRef.exactPaths.get(workFile.relativePath);
            if (
              stagedShas?.has(hashed.sha256) === true ||
              exactRef.latestVersion?.sha256 === hashed.sha256
            ) {
              if (!strictVerify) {
                // Untouched staged working copy — never duplicate or regress newer versions.
                scannedRelativePaths.push(workFile.relativePath);
                continue;
              }
              const verifiedOnDisk = yield* verifyProtectedCopyExists(
                store,
                directories,
                scope,
                exactRef.file,
                hashed.sha256,
              );
              if (verifiedOnDisk) {
                scannedRelativePaths.push(workFile.relativePath);
                continue;
              }
              forceRepairFromWork = true;
              if (
                exactRef.latestVersion !== undefined &&
                exactRef.latestVersion.sha256 !== hashed.sha256
              ) {
                preserveHistoryOnly = true;
              }
            }
            matchedFile = exactRef.file;
          } else {
            // 3. Fallback for pre-manifest chats: match by fallback displayName ONLY if hash matches (untouched) or uniquely matched.
            const fallbackUntouched = referencedAttachments.find(
              (ref) =>
                ref.fallbackDisplayNames.has(workFile.relativePath) &&
                ref.latestVersion?.sha256 === hashed.sha256,
            );
            if (fallbackUntouched !== undefined) {
              if (!strictVerify) {
                scannedRelativePaths.push(workFile.relativePath);
                continue;
              }
              const verifiedOnDisk = yield* verifyProtectedCopyExists(
                store,
                directories,
                scope,
                fallbackUntouched.file,
                hashed.sha256,
              );
              if (verifiedOnDisk) {
                scannedRelativePaths.push(workFile.relativePath);
                continue;
              }
              matchedFile = fallbackUntouched.file;
              forceRepairFromWork = true;
            } else {
              const fallbackMatches = referencedAttachments.filter((ref) =>
                ref.fallbackDisplayNames.has(workFile.relativePath),
              );
              if (fallbackMatches.length === 1) {
                matchedFile = fallbackMatches[0]!.file;
              }
            }
          }
        }

        const existingMatched = matchedFile;
        const fileId = existingMatched?.fileId ?? randomUUID();
        const basePromoteArgs = {
          store,
          directories,
          scope,
          fileId,
          sourceAbsPath: workFile.absolutePath,
          sourceContainmentRoot: walkResult.workReal,
          sourceExpectedIdentity: { dev: hashed.dev, ino: hashed.ino },
          expectedSha256: hashed.sha256,
          expectedSizeBytes: hashed.sizeBytes,
          displayName: existingMatched?.displayName ?? workFile.displayName,
          relativePath:
            existingMatched === undefined ? workFile.relativePath : existingMatched.relativePath,
          origin: existingMatched === undefined ? ("generated" as const) : existingMatched.origin,
          mimeType:
            existingMatched === undefined
              ? studioMimeTypeForPath(workFile.relativePath)
              : existingMatched.mimeType,
          sourceChatId: existingMatched === undefined ? chatId : existingMatched.sourceChatId,
          writeLibraryOriginal: existingMatched === undefined,
          runId,
          preferCoWFromSource: false,
        };

        const runPromotion = preserveHistoryOnly
          ? (() => {
              const atomicHistorySave = Effect.gen(function* () {
                const authoritativeHead = (yield* store.listLibraryFileVersions(scope, fileId))[0];
                const savedHistory = yield* promoteFileVersionToLibrary({
                  ...basePromoteArgs,
                  skipIfLatestMatches: false,
                  publishCurrent: false,
                });
                if (authoritativeHead !== undefined && authoritativeHead.sha256 !== hashed.sha256) {
                  const restoredHead = yield* reRecordVerifiedSnapshotAsLatest({
                    store,
                    directories,
                    scope,
                    file: savedHistory.file,
                    targetVersion: authoritativeHead,
                    fallbackLiveCurrentAbs: savedHistory.currentAbs,
                    pruneMaxVersions: maxVersions,
                  });
                  if (restoredHead === null) {
                    return yield* Effect.fail(
                      new StudioPromotionError({
                        code: "io_error",
                        message:
                          "Could not keep latest Studio library version intact while archiving working draft.",
                      }),
                    );
                  }
                  return restoredHead;
                }
                const pruned = yield* pruneExcessVersions(
                  store,
                  directories,
                  scope,
                  fileId,
                  maxVersions,
                );
                return { ...savedHistory, prunedVersionCount: pruned };
              });
              return options?.fileLock !== undefined
                ? options.fileLock(scope, fileId, atomicHistorySave)
                : atomicHistorySave;
            })()
          : promoteFileVersionToLibrary({
              ...basePromoteArgs,
              skipIfLatestMatches: !forceRepairFromWork,
              publishCurrent: true,
              pruneMaxVersions: maxVersions,
              ...(options?.fileLock !== undefined ? { fileLock: options.fileLock } : {}),
            });

        const promoteResult = yield* runPromotion.pipe(
          Effect.map((entry) => ({ ok: true as const, entry })),
          Effect.catch((error) =>
            Effect.succeed({
              ok: false as const,
              error: toCaptureError(error, "Could not save generated file to Studio library."),
            }),
          ),
        );

        if (!promoteResult.ok) {
          if (strictVerify) {
            return yield* Effect.fail(promoteResult.error);
          }
          if (promoteResult.error.code === "io_error") {
            retryableErrorCount += 1;
          }
          continue;
        }
        const finalEntry = promoteResult.entry;
        scannedRelativePaths.push(workFile.relativePath);
        const capturedEntry = {
          fileId: finalEntry.file.fileId,
          stagedWorkRelPath: workFile.relativePath,
          stagedSha256: hashed.sha256,
        };
        options?.stagedTracker?.record(scopeKeyOf(scope), chatId, capturedEntry);
        manifestUpdates.push(capturedEntry);
        if (finalEntry.skipped) {
          continue;
        }
        prunedVersionCount += finalEntry.prunedVersionCount;
        existingByRelPath.set(finalEntry.file.relativePath, finalEntry.file);
        captured.push({
          file: finalEntry.file,
          version: finalEntry.version,
        });
      }

      return {
        scannedCount: scannedRelativePaths.length,
        scannedRelativePaths,
        hasDeferredFiles,
        skippedRegularFiles: walkResult.skippedRegularFiles,
        retryableErrorCount: retryableErrorCount + walkResult.retryableWalkErrors,
        captured,
        prunedVersionCount,
      };
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          manifestUpdates.length > 0
            ? recordStagedManifestEntries(chatPaths.chatDir, manifestUpdates)
            : Effect.void,
        ),
      ),
    );
  });

export interface StudioFileCaptureControllerDeps {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly projection: StudioProjection;
  readonly serviceScope: Scope.Scope;
  readonly stagedTracker: StudioStagedAttachmentTracker;
  readonly fileLock?: StudioLibraryFileLock;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  readonly isChatDeleting: (scopeKey: string, chatId: string) => boolean;
  readonly hasActiveRunForChat: (scopeKey: string, chatId: string) => boolean;
  readonly maxVersions?: number;
  readonly maxScanTotalBytes?: number;
  readonly yieldDelayMs?: number;
  readonly maxRetryAttempts?: number;
  readonly retryDelayMs?: number;
  readonly onVersionCommitted?: (
    scope: StudioScope,
    file: StudioLibraryFile,
    version: StudioLibraryFileVersion,
  ) => void;
}

const defaultCaptureMaxRetries = 3;
const defaultCaptureRetryDelayMs = 250;

const isRetryableCaptureError = (error: StudioStoreError | StudioCaptureError): boolean =>
  error instanceof StudioCaptureError
    ? error.code === "io_error"
    : error instanceof StudioStoreIOError;

const captureChatKey = (scopeKey: string, chatId: string): string => `${scopeKey}:${chatId}`;

export const makeStudioFileCaptureController = (deps: StudioFileCaptureControllerDeps) => {
  const withChatFileLock = makeChatFileLock();
  const fileLock = deps.fileLock ?? makeLibraryFileLock();
  const activeTokens = new Map<string, symbol>();
  const inflightByChat = new Map<string, Set<Promise<void>>>();

  const setActiveToken = (key: string, token: symbol): void => {
    activeTokens.delete(key);
    if (activeTokens.size >= maxTrackedDrainChats) {
      const oldest = activeTokens.keys().next().value;
      if (oldest !== undefined) {
        activeTokens.delete(oldest);
      }
    }
    activeTokens.set(key, token);
  };

  const trackInflight = (key: string, work: Effect.Effect<void>): Effect.Effect<void> =>
    Effect.suspend(() => {
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      let set = inflightByChat.get(key);
      if (set === undefined) {
        set = new Set();
        inflightByChat.set(key, set);
      }
      set.add(donePromise);
      return work.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            set?.delete(donePromise);
            if (set !== undefined && set.size === 0 && inflightByChat.get(key) === set) {
              inflightByChat.delete(key);
            }
            resolveDone();
          }),
        ),
      );
    });

  const emitCapturedPatches = (
    scope: StudioScope,
    chatId: string,
    captured: ReadonlyArray<CapturedFileEntry>,
  ): Effect.Effect<void> => {
    if (captured.length === 0) {
      return Effect.void;
    }
    const patches: ReadonlyArray<StudioPatch> = captured.map((entry) => {
      deps.onVersionCommitted?.(scope, entry.file, entry.version);
      return {
        kind: "library_file_upserted" as const,
        file: entry.file,
      };
    });
    return Effect.gen(function* () {
      yield* deps.projection.emitScopePatches(scope, patches);
      yield* deps.projection.emitChatPatchesOrInvalidate(scope, chatId, patches);
    });
  };

  const schedulePostRunCapture = (
    scope: StudioScope,
    chatId: string,
    runId: string | null,
    extraOptions?: Pick<CaptureChatOptions, "onBeforeFile">,
  ): Effect.Effect<void> => {
    const sKey = scopeKeyOf(scope);
    if (!deps.isScopeOpen(sKey) || deps.isChatDeleting(sKey, chatId)) {
      return Effect.void;
    }
    const key = captureChatKey(sKey, chatId);
    const token = Symbol("studio-post-run-capture");
    setActiveToken(key, token);

    const isCurrent = () =>
      activeTokens.get(key) === token &&
      deps.isScopeOpen(sKey) &&
      !deps.isChatDeleting(sKey, chatId) &&
      !deps.hasActiveRunForChat(sKey, chatId);

    const maxRetries = Math.max(0, deps.maxRetryAttempts ?? defaultCaptureMaxRetries);
    const retryDelayMs = Math.max(1, deps.retryDelayMs ?? defaultCaptureRetryDelayMs);

    const task = trackInflight(
      key,
      Effect.gen(function* () {
        const scannedInSweep = new Set<string>();
        let retryAttempts = 0;
        for (let pass = 0; pass < maxDrainPasses; pass += 1) {
          if (pass > 0) {
            yield* Effect.sleep(`${deps.yieldDelayMs ?? 15} millis`);
          }
          if (!isCurrent()) {
            return;
          }
          const passResult = yield* withChatFileLock(
            scope,
            chatId,
            Effect.gen(function* () {
              if (!isCurrent()) {
                return { status: "cancelled" as const };
              }
              return yield* captureChatWorkFiles(deps.store, deps.directories, scope, chatId, {
                runId,
                stagedTracker: deps.stagedTracker,
                fileLock,
                ...(deps.maxVersions !== undefined ? { maxVersions: deps.maxVersions } : {}),
                ...(deps.maxScanTotalBytes !== undefined
                  ? { maxScanTotalBytes: deps.maxScanTotalBytes }
                  : {}),
                shouldContinue: isCurrent,
                excludeRelativePaths: scannedInSweep,
                ...(extraOptions?.onBeforeFile !== undefined
                  ? { onBeforeFile: extraOptions.onBeforeFile }
                  : {}),
              }).pipe(
                Effect.map((summary) => ({ status: "ok" as const, summary })),
                Effect.catch((error) =>
                  Effect.succeed({
                    status: "failed" as const,
                    retryable: isRetryableCaptureError(error),
                  }),
                ),
              );
            }),
          );
          if (passResult.status === "cancelled") {
            return;
          }
          if (passResult.status === "failed") {
            if (!passResult.retryable || retryAttempts >= maxRetries || !isCurrent()) {
              return;
            }
            retryAttempts += 1;
            yield* Effect.sleep(`${retryDelayMs * retryAttempts} millis`);
            continue;
          }
          const { summary } = passResult;
          for (const rel of summary.scannedRelativePaths) {
            scannedInSweep.add(rel);
          }
          if (summary.captured.length > 0 && deps.isScopeOpen(sKey)) {
            yield* emitCapturedPatches(scope, chatId, summary.captured);
          }
          if (!isCurrent()) {
            return;
          }
          if (summary.hasDeferredFiles && summary.scannedCount > 0) {
            retryAttempts = 0;
            continue;
          }
          if (summary.retryableErrorCount > 0 && retryAttempts < maxRetries) {
            retryAttempts += 1;
            yield* Effect.sleep(`${retryDelayMs * retryAttempts} millis`);
            continue;
          }
          return;
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (activeTokens.get(key) === token) {
              activeTokens.delete(key);
            }
          }),
        ),
      ),
    );

    return Effect.forkIn(task, deps.serviceScope).pipe(Effect.asVoid);
  };

  /**
   * Awaits any in-flight capture scan for `chatId` and performs a strict
   * verified capture drain of ALL regular files in `workDir` BEFORE `deleteChat`
   * removes the chat row and trashes `chats/<chatId>/`.
   */
  const drainAndVerifyBeforeDelete = (
    scope: StudioScope,
    chatId: string,
    extraOptions?: Pick<CaptureChatOptions, "onBeforeFile">,
  ): Effect.Effect<StudioAnswer<{ readonly capturedCount: number }>> =>
    Effect.gen(function* () {
      const sKey = scopeKeyOf(scope);
      const key = captureChatKey(sKey, chatId);
      activeTokens.delete(key);

      while (true) {
        const pending = inflightByChat.get(key);
        if (pending === undefined || pending.size === 0) {
          break;
        }
        yield* Effect.promise(() => Promise.all(Array.from(pending)));
      }

      return yield* withChatFileLock(
        scope,
        chatId,
        Effect.gen(function* () {
          const scannedInSweep = new Set<string>();
          let totalCaptured = 0;
          let remainingDeferred = false;
          for (let pass = 0; pass < maxDrainPasses; pass += 1) {
            const passResult = yield* captureChatWorkFiles(
              deps.store,
              deps.directories,
              scope,
              chatId,
              {
                runId: null,
                stagedTracker: deps.stagedTracker,
                fileLock,
                strictVerify: true,
                ...(deps.maxVersions !== undefined ? { maxVersions: deps.maxVersions } : {}),
                ...(deps.maxScanTotalBytes !== undefined
                  ? { maxScanTotalBytes: deps.maxScanTotalBytes }
                  : {}),
                excludeRelativePaths: scannedInSweep,
                ...(extraOptions?.onBeforeFile !== undefined
                  ? { onBeforeFile: extraOptions.onBeforeFile }
                  : {}),
              },
            ).pipe(
              Effect.map((summary) => ({ ok: true as const, summary })),
              Effect.catch((error) =>
                Effect.succeed({
                  ok: false as const,
                  error: "storage_error" as const,
                  message:
                    error instanceof StudioCaptureError
                      ? error.message
                      : "Could not verify generated files before deleting conversation.",
                }),
              ),
            );
            if (!passResult.ok) {
              return passResult;
            }
            const { summary } = passResult;
            if (summary.skippedRegularFiles > 0 || summary.retryableErrorCount > 0) {
              return {
                ok: false as const,
                error: "storage_error" as const,
                message:
                  "Some generated files could not be verified before deleting this conversation.",
              };
            }
            for (const rel of summary.scannedRelativePaths) {
              scannedInSweep.add(rel);
            }
            totalCaptured += summary.captured.length;
            if (summary.captured.length > 0 && deps.isScopeOpen(sKey)) {
              yield* emitCapturedPatches(scope, chatId, summary.captured);
            }
            remainingDeferred = summary.hasDeferredFiles;
            if (!summary.hasDeferredFiles) {
              break;
            }
            if (summary.scannedCount === 0) {
              break;
            }
          }
          if (remainingDeferred) {
            return {
              ok: false as const,
              error: "storage_error" as const,
              message:
                "Too many generated files remained unverified before deleting this conversation.",
            };
          }
          return { ok: true as const, data: { capturedCount: totalCaptured } };
        }),
      );
    });

  const cancelScopeAndAwait = (scopeKey: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const prefix = `${scopeKey}:`;
      for (const key of Array.from(activeTokens.keys())) {
        if (key.startsWith(prefix)) {
          activeTokens.delete(key);
        }
      }
      while (true) {
        const pending: Array<Promise<void>> = [];
        for (const [key, set] of inflightByChat.entries()) {
          if (key.startsWith(prefix)) {
            for (const p of set) {
              pending.push(p);
            }
          }
        }
        if (pending.length === 0) {
          break;
        }
        yield* Effect.promise(() => Promise.all(pending));
      }
    });

  return {
    withChatFileLock,
    fileLock,
    schedulePostRunCapture,
    drainAndVerifyBeforeDelete,
    cancelScopeAndAwait,
    hasPendingCapture: (scopeKey: string, chatId: string): boolean => {
      const key = captureChatKey(scopeKey, chatId);
      return activeTokens.has(key) || (inflightByChat.get(key)?.size ?? 0) > 0;
    },
  };
};

export type StudioFileCaptureController = ReturnType<typeof makeStudioFileCaptureController>;
