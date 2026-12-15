import {
  type StudioArtifact,
  type StudioArtifactVersion,
  type StudioAttachmentRef,
  studioSafeServeMimeType,
  type StudioScope,
} from "@zeke/shared";
import { Effect, Semaphore, type Scope } from "effect";
import { randomUUID } from "node:crypto";
import { closeSync, createReadStream, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { StudioAnswer, StudioInvalidatedEvent } from "../../studioIpc.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioStoreError } from "./store/studioStoreErrors.ts";
import {
  restoreStudioArtifactVersion,
  snapshotChatWorkArtifacts,
  StudioArtifactError,
} from "./StudioArtifacts.ts";
import type { DeferredSnapshotDrainer } from "./studioSnapshotDrain.ts";
import type { StudioDirectoriesService, StudioFileShellService } from "./StudioDirectories.ts";
import type { StudioExternalWatcher } from "./studioExternalWatch.ts";
import {
  assertAgentWritableWorkPath,
  assertContainedPath,
  chmodDirNoFollow,
  copyFileCoW,
  copyFileCoWAsync,
  lstatIfExists,
  openFileNoFollow,
  studioMaxFileBytes,
  StudioPathContainmentError,
} from "./studioPathContainment.ts";
import {
  formatStudioStoreError,
  runStoreAnswer,
  sameScope,
  scopeKeyOf,
  storeErrorAnswer,
  type StudioService,
} from "./studioProjection.ts";

/**
 * Main-process Studio file actions (`zeke-file://studio/...` streaming,
 * Save a copy, Reveal in Finder, Open externally, attachment picker,
 * version restore, and account-level cleanup).
 */

export type StudioServedArtifact =
  | {
      readonly status: "ok";
      readonly stream: ReadableStream<Uint8Array>;
      readonly sizeBytes: number;
      readonly contentType: string;
    }
  | { readonly status: "not-found" };

/** Per-chat file/snapshot serializer with idle map cleanup so concurrent actions never race. */
export const makeChatFileLock = () => {
  const locks = new Map<string, { readonly sem: Semaphore.Semaphore; pending: number }>();
  return <A, E>(
    scope: StudioScope,
    chatId: string,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      const key = `${scopeKeyOf(scope)}:${chatId}`;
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

interface ResolvedArtifactVersion {
  readonly artifact: StudioArtifact;
  readonly version: StudioArtifactVersion;
  readonly snapshotPath: string;
  readonly liveWorkPath: string | null;
  readonly isLatest: boolean;
}

const resolveContainedArtifactVersion = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  artifactId: string,
  versionNumber: number,
  options?: {
    readonly includeLiveWorkPath?: boolean;
    readonly recordError?: (err: StudioStoreError) => void;
  },
): Effect.Effect<StudioAnswer<ResolvedArtifactVersion>> =>
  Effect.gen(function* () {
    const artifactResult = yield* runStoreAnswer(
      store.getArtifact(scope, artifactId),
      options?.recordError,
    );
    if (!artifactResult.ok) {
      return artifactResult;
    }
    const artifact = artifactResult.data;
    if (artifact === undefined) {
      return { ok: false as const, error: "not_found" as const, message: "File was not found." };
    }

    const versionResult = yield* runStoreAnswer(
      store.getArtifactVersion(scope, artifactId, versionNumber),
      options?.recordError,
    );
    if (!versionResult.ok) {
      return versionResult;
    }
    const version = versionResult.data;
    if (version === undefined) {
      return {
        ok: false as const,
        error: "not_found" as const,
        message: `Version v${versionNumber} was not found.`,
      };
    }

    const verified = yield* Effect.try(() => {
      const chatPaths = directories.chatPaths(scope, artifact.chatId);
      const snapshotPath = assertContainedPath(chatPaths.versionsDir, version.snapshotPath, {
        rejectSymlinks: true,
      });
      const snapStat = lstatSync(snapshotPath);
      if (!snapStat.isFile()) {
        return null;
      }
      const isLatest = artifact.latestVersionId === version.versionId;
      let liveWorkPath: string | null = null;
      if (
        options?.includeLiveWorkPath !== false &&
        isLatest &&
        lstatIfExists(chatPaths.workDir)?.isDirectory()
      ) {
        try {
          const candidate = assertAgentWritableWorkPath(chatPaths, artifact.relativePath);
          if (lstatSync(candidate).isFile()) {
            liveWorkPath = candidate;
          }
        } catch {
          liveWorkPath = null;
        }
      }
      return { snapshotPath, liveWorkPath, isLatest };
    }).pipe(Effect.orElseSucceed(() => null));

    if (verified === null) {
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "Saved file snapshot is unavailable on disk.",
      };
    }

    return {
      ok: true as const,
      data: {
        artifact,
        version,
        snapshotPath: verified.snapshotPath,
        liveWorkPath: verified.liveWorkPath,
        isLatest: verified.isLatest,
      },
    };
  });

/**
 * Streams a verified Studio artifact snapshot using `O_NOFOLLOW` without
 * buffering the whole file synchronously on the main-process event loop.
 */
export const serveStudioArtifactBytes = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  artifactId: string,
  versionNumber: number,
): Effect.Effect<StudioServedArtifact> =>
  Effect.gen(function* () {
    const resolved = yield* resolveContainedArtifactVersion(
      store,
      directories,
      scope,
      artifactId,
      versionNumber,
      { includeLiveWorkPath: false },
    );
    if (!resolved.ok) {
      return { status: "not-found" as const };
    }
    const opened = yield* Effect.try(() => {
      const { fd, stat } = openFileNoFollow(resolved.data.snapshotPath);
      if (stat.size > studioMaxFileBytes) {
        closeSync(fd);
        return null;
      }
      try {
        const nodeStream = createReadStream("", { fd, autoClose: true });
        const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
        return { stream: webStream, sizeBytes: stat.size };
      } catch (err) {
        try {
          closeSync(fd);
        } catch {
          // Already closed.
        }
        throw err;
      }
    }).pipe(Effect.orElseSucceed(() => null));

    if (opened === null) {
      return { status: "not-found" as const };
    }
    return {
      status: "ok" as const,
      stream: opened.stream,
      sizeBytes: opened.sizeBytes,
      contentType: studioSafeServeMimeType(resolved.data.artifact.mimeType),
    };
  });

/**
 * Copies a historical `.zeke-versions/` snapshot to a read-only (`0o400`) file
 * inside the chat's managed `.previews/` directory so external apps never mutate
 * version history and Trash deletion of the chat/account cleans up all previews.
 */
const stageReadOnlyHistoricalCopy = (
  chatDir: string,
  snapshotPath: string,
  displayName: string,
  versionNumber: number,
): string => {
  const previewDir = assertContainedPath(chatDir, ".previews", {
    allowNonExistent: true,
    rejectSymlinks: true,
  });
  const existing = lstatIfExists(previewDir);
  if (existing === undefined) {
    mkdirSync(previewDir, { mode: 0o700 });
  } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
    throw new StudioPathContainmentError({
      reason: "symlink_rejected",
      message: "Managed Studio preview directory is invalid.",
    });
  }
  chmodDirNoFollow(previewDir, 0o700);
  const safeBase = path.basename(displayName).replace(/[\0/\\:*?"<>|]/g, "_") || "file";
  const rawExt = path.extname(safeBase);
  const ext = rawExt.slice(0, 24);
  const stem = (rawExt.length > 0 ? safeBase.slice(0, -rawExt.length) : safeBase).slice(0, 160);
  const previewPath = assertContainedPath(
    previewDir,
    `${stem}-v${versionNumber}-${randomUUID().slice(0, 8)}${ext}`,
    { allowNonExistent: true, rejectSymlinks: true },
  );
  copyFileCoW(snapshotPath, previewPath, 0o400);
  return previewPath;
};

export const saveStudioArtifactCopyAction = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  fileShell: StudioFileShellService,
  scope: StudioScope,
  artifactId: string,
  versionNumber: number,
  recordError: (err: StudioStoreError) => void,
): Effect.Effect<StudioAnswer<{ readonly savedPath: string | null }>> =>
  Effect.gen(function* () {
    const resolved = yield* resolveContainedArtifactVersion(
      store,
      directories,
      scope,
      artifactId,
      versionNumber,
      { includeLiveWorkPath: false, recordError },
    );
    if (!resolved.ok) {
      return resolved;
    }
    const picked = yield* fileShell.pickSavePath(resolved.data.artifact.displayName).pipe(
      Effect.map((targetPath) => ({ ok: true as const, targetPath })),
      Effect.catch((err) =>
        Effect.succeed({
          ok: false as const,
          error: "internal_error" as const,
          message: err.message,
        }),
      ),
    );
    if (!picked.ok) {
      return picked;
    }
    const targetPath = picked.targetPath;
    if (targetPath === null) {
      return { ok: true as const, data: { savedPath: null } };
    }
    return yield* Effect.tryPromise({
      try: async () => {
        await copyFileCoWAsync(resolved.data.snapshotPath, targetPath, 0o644);
        return { ok: true as const, data: { savedPath: targetPath } };
      },
      catch: () => ({
        ok: false as const,
        error: "internal_error" as const,
        message: "Could not save a copy of that file.",
      }),
    }).pipe(Effect.catch((answer) => Effect.succeed(answer)));
  });

export const revealStudioArtifactAction = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  fileShell: StudioFileShellService,
  scope: StudioScope,
  artifactId: string,
  versionNumber: number,
  recordError: (err: StudioStoreError) => void,
): Effect.Effect<StudioAnswer<{ readonly revealed: boolean }>> =>
  Effect.gen(function* () {
    const resolved = yield* resolveContainedArtifactVersion(
      store,
      directories,
      scope,
      artifactId,
      versionNumber,
      { recordError },
    );
    if (!resolved.ok) {
      return resolved;
    }
    const pathToShow = resolved.data.liveWorkPath ?? resolved.data.snapshotPath;
    yield* fileShell.showItemInFolder(pathToShow);
    return { ok: true as const, data: { revealed: true } };
  });

export const openStudioArtifactExternalAction = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  fileShell: StudioFileShellService,
  scope: StudioScope,
  artifactId: string,
  versionNumber: number,
  recordError: (err: StudioStoreError) => void,
  onOpenedLiveWorkFile: (chatId: string) => void,
): Effect.Effect<StudioAnswer<{ readonly opened: boolean }>> =>
  Effect.gen(function* () {
    const resolved = yield* resolveContainedArtifactVersion(
      store,
      directories,
      scope,
      artifactId,
      versionNumber,
      { recordError },
    );
    if (!resolved.ok) {
      return resolved;
    }
    const targetPath = yield* Effect.sync((): StudioAnswer<string> => {
      if (resolved.data.liveWorkPath !== null) {
        return { ok: true as const, data: resolved.data.liveWorkPath };
      }
      try {
        const chatPaths = directories.chatPaths(scope, resolved.data.artifact.chatId);
        return {
          ok: true as const,
          data: stageReadOnlyHistoricalCopy(
            chatPaths.chatDir,
            resolved.data.snapshotPath,
            resolved.data.artifact.displayName,
            resolved.data.version.versionNumber,
          ),
        };
      } catch {
        return {
          ok: false as const,
          error: "internal_error" as const,
          message: `Could not prepare ${resolved.data.artifact.displayName} for external viewing.`,
        };
      }
    });
    if (!targetPath.ok) {
      return targetPath;
    }

    const openResult = yield* fileShell.openPath(targetPath.data).pipe(
      Effect.map((errorMessage) => ({ ok: true as const, errorMessage })),
      Effect.catch((err) =>
        Effect.succeed({
          ok: false as const,
          error: "internal_error" as const,
          message: err.message,
        }),
      ),
    );
    if (!openResult.ok) {
      return openResult;
    }
    if (openResult.errorMessage.length > 0) {
      return {
        ok: false as const,
        error: "internal_error" as const,
        message: `Could not open ${resolved.data.artifact.displayName}: ${openResult.errorMessage}`,
      };
    }
    if (resolved.data.liveWorkPath !== null) {
      onOpenedLiveWorkFile(resolved.data.artifact.chatId);
    }
    return { ok: true as const, data: { opened: true } };
  });

export const copyStudioAttachmentPaths = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  scope: StudioScope,
  chatId: string,
  filePaths: ReadonlyArray<string>,
  recordError: (err: StudioStoreError) => void,
): Effect.Effect<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>> =>
  Effect.gen(function* () {
    const chat = yield* runStoreAnswer(store.getChat(scope, chatId), recordError);
    if (!chat.ok) {
      return chat;
    }
    if (chat.data === undefined || chat.data.deletedAt !== null) {
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "Conversation was not found.",
      };
    }
    if (chat.data.status !== "active") {
      return {
        ok: false as const,
        error: "invalid_state" as const,
        message: "Archived conversations cannot accept new attachments.",
      };
    }
    const copied: Array<StudioAttachmentRef> = [];
    for (const sourcePath of filePaths) {
      const ref = yield* directories.copyAttachmentToInputs(scope, chatId, sourcePath).pipe(
        Effect.map((data) => ({ ok: true as const, data })),
        Effect.catch((err) =>
          Effect.succeed({
            ok: false as const,
            error:
              err.code === "invalid_attachment" || err.code === "too_large"
                ? ("invalid_request" as const)
                : ("internal_error" as const),
            message: err.message,
          }),
        ),
      );
      if (!ref.ok) {
        return ref;
      }
      copied.push(ref.data);
    }
    return { ok: true as const, data: copied };
  });

export interface StudioFileOperationsDeps {
  readonly enabled: boolean;
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly fileShell: StudioFileShellService;
  readonly externalWatcher: StudioExternalWatcher;
  readonly serviceScope: Scope.Scope;
  readonly runFork: (effect: Effect.Effect<void>) => unknown;
  readonly knownOpenScopes: ReadonlyMap<string, StudioScope>;
  readonly getCurrentScope: () => StudioScope | null;
  readonly resolveActiveScope: Effect.Effect<StudioScope | null>;
  readonly isAccountSignedOut: (accountId: string) => Effect.Effect<boolean>;
  readonly hasActiveRunForChat: (scopeKey: string, chatId: string) => boolean;
  readonly withChatFileLock: <A, E>(
    scope: StudioScope,
    chatId: string,
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  readonly validateCallerScope: (
    requested: StudioScope,
  ) => Effect.Effect<StudioAnswer<StudioScope>>;
  readonly withValidatedScope: <A>(
    requested: StudioScope,
    run: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ) => Effect.Effect<StudioAnswer<A>>;
  readonly recordScopeError: (scope: StudioScope, error: StudioStoreError) => void;
  readonly emitVisibleOrBackground: (
    scope: StudioScope,
    chatId: string | null,
    backgroundReason?: StudioInvalidatedEvent["reason"],
  ) => Effect.Effect<void>;
  readonly emitInvalidated: (
    scope: StudioScope | null,
    reason: StudioInvalidatedEvent["reason"],
  ) => Effect.Effect<void>;
  readonly cancelAccountScopes: (accountId: string) => Effect.Effect<void>;
  readonly deferredDrainer: DeferredSnapshotDrainer;
}

export const makeStudioFileOperations = (
  deps: StudioFileOperationsDeps,
): Pick<
  StudioService,
  | "pickAttachments"
  | "restoreArtifactVersion"
  | "saveArtifactCopy"
  | "revealArtifact"
  | "openArtifactExternal"
  | "rescanChatArtifacts"
  | "hasAccountData"
  | "deleteAccountData"
  | "serveArtifact"
> => {
  const {
    enabled,
    store,
    directories,
    fileShell,
    externalWatcher,
    serviceScope,
    runFork,
    knownOpenScopes,
    getCurrentScope,
    resolveActiveScope,
    isAccountSignedOut,
    hasActiveRunForChat,
    withChatFileLock,
    validateCallerScope,
    withValidatedScope,
    recordScopeError,
    emitVisibleOrBackground,
    emitInvalidated,
    cancelAccountScopes,
    deferredDrainer,
  } = deps;

  return {
    pickAttachments: (requestedScope, chatId, lastTarget) =>
      withValidatedScope(requestedScope, (scope) =>
        Effect.gen(function* () {
          // Open the native OS picker BEFORE lazily creating a chat so clicking
          // Cancel on "New conversation" never leaves a stray empty chat.
          const pickedResult = yield* fileShell.pickFiles().pipe(
            Effect.map((paths) => ({ ok: true as const, paths })),
            Effect.catch((err) =>
              Effect.succeed({
                ok: false as const,
                error: "internal_error" as const,
                message: err.message,
              }),
            ),
          );
          if (!pickedResult.ok) {
            return pickedResult;
          }
          if (pickedResult.paths.length === 0) {
            return {
              ok: true as const,
              data: { chatId, attachments: [] as ReadonlyArray<StudioAttachmentRef> },
            };
          }

          // Re-validate scope AFTER the blocking native OS picker closes so a sign-out
          // or workspace switch mid-dialog never reopens a closed SQLite database.
          const postDialogCheck = yield* validateCallerScope(scope);
          if (!postDialogCheck.ok) {
            return postDialogCheck;
          }

          let targetChatId = chatId;
          let createdNewChat = false;
          if (targetChatId === null) {
            const created = yield* runStoreAnswer(
              store.createChat(scope, {
                title: "New conversation",
                ...(lastTarget !== undefined ? { lastTarget } : {}),
              }),
              (err) => recordScopeError(scope, err),
            );
            if (!created.ok) {
              return created;
            }
            targetChatId = created.data.chatId;
            createdNewChat = true;
          }

          const lockedChatId = targetChatId;
          const copied = yield* withChatFileLock(
            scope,
            lockedChatId,
            Effect.gen(function* () {
              if (!knownOpenScopes.has(scopeKeyOf(scope))) {
                return {
                  ok: false as const,
                  error: "scope_mismatch" as const,
                  message: "Studio scope is no longer active.",
                };
              }
              return yield* copyStudioAttachmentPaths(
                store,
                directories,
                scope,
                lockedChatId,
                pickedResult.paths,
                (err) => recordScopeError(scope, err),
              );
            }),
          );
          if (!copied.ok) {
            if (createdNewChat && knownOpenScopes.has(scopeKeyOf(scope))) {
              yield* store.softDeleteChat(scope, lockedChatId).pipe(Effect.ignore);
              yield* directories.trashChatDirectory(scope, lockedChatId).pipe(Effect.ignore);
            }
            return copied;
          }
          if (createdNewChat && knownOpenScopes.has(scopeKeyOf(scope))) {
            yield* emitVisibleOrBackground(scope, lockedChatId, "chat_list_changed");
          }
          return {
            ok: true as const,
            data: { chatId: lockedChatId, attachments: copied.data },
          };
        }),
      ),

    restoreArtifactVersion: (request) =>
      withValidatedScope(request, (scope) =>
        Effect.gen(function* () {
          const artifactLookup = yield* runStoreAnswer(
            store.getArtifact(scope, request.artifactId),
            (err) => recordScopeError(scope, err),
          );
          if (!artifactLookup.ok) {
            return artifactLookup;
          }
          if (artifactLookup.data === undefined) {
            return {
              ok: false as const,
              error: "not_found" as const,
              message: "Studio file was not found.",
            };
          }
          const chatId = artifactLookup.data.chatId;
          const restored: StudioAnswer<{
            readonly artifact: StudioArtifact;
            readonly version: StudioArtifactVersion;
          }> = yield* withChatFileLock(
            scope,
            chatId,
            Effect.gen(function* () {
              const sKey = scopeKeyOf(scope);
              if (!knownOpenScopes.has(sKey)) {
                return {
                  ok: false as const,
                  error: "scope_mismatch" as const,
                  message: "Studio scope is no longer active.",
                };
              }
              if (hasActiveRunForChat(sKey, chatId)) {
                return {
                  ok: false as const,
                  error: "invalid_state" as const,
                  message: "Wait for the active task to finish before restoring a version.",
                };
              }
              const chatLookup = yield* runStoreAnswer(store.getChat(scope, chatId), (err) =>
                recordScopeError(scope, err),
              );
              if (!chatLookup.ok) {
                return chatLookup;
              }
              if (chatLookup.data === undefined || chatLookup.data.deletedAt !== null) {
                return {
                  ok: false as const,
                  error: "not_found" as const,
                  message: "Conversation was not found.",
                };
              }
              if (chatLookup.data.status !== "active") {
                return {
                  ok: false as const,
                  error: "invalid_state" as const,
                  message: "Archived conversations cannot restore file versions.",
                };
              }
              deferredDrainer.cancel(sKey, chatId);
              return yield* restoreStudioArtifactVersion(
                store,
                directories,
                scope,
                request.artifactId,
                request.versionNumber,
              ).pipe(
                Effect.map(
                  (
                    data,
                  ): StudioAnswer<{
                    readonly artifact: StudioArtifact;
                    readonly version: StudioArtifactVersion;
                  }> => ({ ok: true as const, data }),
                ),
                Effect.catch((err) => {
                  if (err instanceof StudioArtifactError) {
                    return Effect.succeed<StudioAnswer<never>>({
                      ok: false as const,
                      error:
                        err.code === "not_found"
                          ? ("not_found" as const)
                          : ("internal_error" as const),
                      message: err.message,
                    });
                  }
                  recordScopeError(scope, err);
                  return Effect.succeed<StudioAnswer<never>>(storeErrorAnswer(err));
                }),
              );
            }),
          );
          if (restored.ok) {
            yield* emitVisibleOrBackground(scope, restored.data.artifact.chatId);
          }
          return restored;
        }),
      ),

    saveArtifactCopy: (request) =>
      withValidatedScope(request, (scope) =>
        saveStudioArtifactCopyAction(
          store,
          directories,
          fileShell,
          scope,
          request.artifactId,
          request.versionNumber,
          (err) => recordScopeError(scope, err),
        ),
      ),

    revealArtifact: (request) =>
      withValidatedScope(request, (scope) =>
        revealStudioArtifactAction(
          store,
          directories,
          fileShell,
          scope,
          request.artifactId,
          request.versionNumber,
          (err) => recordScopeError(scope, err),
        ),
      ),

    openArtifactExternal: (request) =>
      withValidatedScope(request, (scope) =>
        openStudioArtifactExternalAction(
          store,
          directories,
          fileShell,
          scope,
          request.artifactId,
          request.versionNumber,
          (err) => recordScopeError(scope, err),
          (chatId) => {
            const sKey = scopeKeyOf(scope);
            const paths = directories.chatPaths(scope, chatId);
            externalWatcher.watchChatWorkDir(
              scope,
              sKey,
              chatId,
              paths.workDir,
              (watchedScope, watchedChatId) => {
                runFork(
                  Effect.forkIn(
                    Effect.gen(function* () {
                      const watchedKey = scopeKeyOf(watchedScope);
                      if (
                        !knownOpenScopes.has(watchedKey) ||
                        hasActiveRunForChat(watchedKey, watchedChatId)
                      ) {
                        return;
                      }
                      const summary = yield* withChatFileLock(
                        watchedScope,
                        watchedChatId,
                        Effect.gen(function* () {
                          if (
                            !knownOpenScopes.has(watchedKey) ||
                            hasActiveRunForChat(watchedKey, watchedChatId)
                          ) {
                            return null;
                          }
                          deferredDrainer.cancel(watchedKey, watchedChatId);
                          return yield* snapshotChatWorkArtifacts(
                            store,
                            directories,
                            watchedScope,
                            watchedChatId,
                            null,
                            {
                              shouldContinue: () =>
                                knownOpenScopes.has(watchedKey) &&
                                !hasActiveRunForChat(watchedKey, watchedChatId),
                            },
                          ).pipe(Effect.orElseSucceed(() => null));
                        }),
                      );
                      if (
                        summary !== null &&
                        summary.createdVersions.length > 0 &&
                        knownOpenScopes.has(watchedKey)
                      ) {
                        yield* emitVisibleOrBackground(watchedScope, watchedChatId);
                      }
                      deferredDrainer.schedule(
                        watchedScope,
                        watchedKey,
                        watchedChatId,
                        null,
                        summary,
                      );
                    }),
                    serviceScope,
                  ),
                );
              },
            );
          },
        ),
      ),

    rescanChatArtifacts: (requestedScope, chatId) =>
      withValidatedScope(requestedScope, (scope) =>
        withChatFileLock(
          scope,
          chatId,
          Effect.gen(function* () {
            const sKey = scopeKeyOf(scope);
            if (!knownOpenScopes.has(sKey)) {
              return {
                ok: false as const,
                error: "scope_mismatch" as const,
                message: "Studio scope is no longer active.",
              };
            }
            if (hasActiveRunForChat(sKey, chatId)) {
              return {
                ok: false as const,
                error: "invalid_state" as const,
                message: "Cannot rescan files while a task is actively running.",
              };
            }
            const chat = yield* runStoreAnswer(store.getChat(scope, chatId), (err) =>
              recordScopeError(scope, err),
            );
            if (!chat.ok) {
              return chat;
            }
            if (chat.data === undefined || chat.data.deletedAt !== null) {
              return {
                ok: false as const,
                error: "not_found" as const,
                message: "Conversation was not found.",
              };
            }
            if (chat.data.status !== "active") {
              return {
                ok: false as const,
                error: "invalid_state" as const,
                message: "Archived conversations cannot rescan files.",
              };
            }
            deferredDrainer.cancel(sKey, chatId);
            const summary = yield* snapshotChatWorkArtifacts(
              store,
              directories,
              scope,
              chatId,
              null,
              {
                shouldContinue: () =>
                  knownOpenScopes.has(sKey) && !hasActiveRunForChat(sKey, chatId),
              },
            ).pipe(
              Effect.map((data) => ({ ok: true as const, data })),
              Effect.catch((err) =>
                Effect.succeed({
                  ok: false as const,
                  error: "internal_error" as const,
                  message:
                    err instanceof StudioArtifactError ? err.message : formatStudioStoreError(err),
                }),
              ),
            );
            if (!summary.ok) {
              return summary;
            }
            if (summary.data.createdVersions.length > 0) {
              yield* emitVisibleOrBackground(scope, chatId);
            }
            deferredDrainer.schedule(scope, sKey, chatId, null, summary.data);
            return {
              ok: true as const,
              data: { createdCount: summary.data.createdVersions.length },
            };
          }),
        ),
      ),

    hasAccountData: (accountId) =>
      Effect.gen(function* () {
        if (!enabled) {
          return false;
        }
        if (!(yield* isAccountSignedOut(accountId))) {
          return false;
        }
        return yield* directories.hasAccountDirectories(accountId);
      }),

    deleteAccountData: (accountId) =>
      Effect.gen(function* () {
        if (!enabled) {
          return {
            ok: false as const,
            error: "studio_disabled" as const,
            message: "Studio is turned off in this build.",
          };
        }
        if (!(yield* isAccountSignedOut(accountId))) {
          return {
            ok: false as const,
            error: "scope_mismatch" as const,
            message: "Only a signed-out account's local Studio files can be removed here.",
          };
        }
        const wasActiveAccount = getCurrentScope()?.accountId === accountId;
        yield* cancelAccountScopes(accountId);
        if (wasActiveAccount) {
          yield* emitInvalidated(getCurrentScope(), "account_signed_out");
        }
        return yield* directories.trashAccountDirectories(accountId).pipe(
          Effect.map((trashedAccount) => ({ ok: true as const, data: { trashedAccount } })),
          Effect.catch((err) =>
            Effect.succeed({
              ok: false as const,
              error: "internal_error" as const,
              message: err.message,
            }),
          ),
        );
      }),

    serveArtifact: (artifactId, versionNumber) =>
      Effect.gen(function* () {
        if (!enabled) {
          return { status: "not-found" as const };
        }
        const active = yield* resolveActiveScope;
        if (
          active === null ||
          !sameScope(getCurrentScope(), active) ||
          !knownOpenScopes.has(scopeKeyOf(active))
        ) {
          return { status: "not-found" as const };
        }
        return yield* serveStudioArtifactBytes(
          store,
          directories,
          active,
          artifactId,
          versionNumber,
        );
      }),
  };
};
