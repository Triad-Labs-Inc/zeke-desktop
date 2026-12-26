import {
  type RunTarget,
  type StudioAttachmentRef,
  type StudioChat,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  studioMimeTypeForPath,
  type StudioScope,
} from "@zeke/shared";
import { studioUntitledChatTitle } from "@zeke/shared/studioTitles";
import { Data, Effect } from "effect";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  copyFileUniqueAsync,
  sha256FileNoFollowAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import type { StudioAnswer, StudioStartNewChatWithFileResult } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import {
  sanitizeAttachmentName,
  type StudioDirectoriesService,
  type StudioDirectoryError,
} from "./StudioDirectories.ts";
import {
  cleanupUncommittedDir,
  promoteFileVersionToLibrary,
  recordStagedManifestEntry,
  safeLstatEffect,
  safeVersionExtensionFor,
  type StagedAttachmentEntry,
  type StudioLibraryFileLock,
  StudioPromotionError,
} from "./studioLibraryPromotion.ts";
import { runStoreAnswer, scopeKeyOf, type StudioProjection } from "./studioProjection.ts";

export { safeVersionExtensionFor, type StagedAttachmentEntry };

/**
 * Scope-owned attachment import, verified working-copy staging into agent
 * `workDir`, and "Start new chat with file" orchestration.
 *
 * Security & durability invariants:
 * - Imported originals ALWAYS live in protected read-only `imports/<fileId>/...`
 *   outside agent-writable `chats/<chatId>/work/`.
 * - Scope-owned library copies live in protected `library/<fileId>/{current,versions}`
 *   with SHA-256 read-back verification and atomic SQLite file+version commit.
 * - Picking/importing attachments does NOT eagerly copy into `workDir`, so
 *   removing a pending chip never exposes the file to the agent. Working copies
 *   are staged at `startRun` time under the per-chat file lock, with durable
 *   provenance recorded in `chats/<chatId>/staged-manifest.json` (outside `work/`).
 */

export const studioMaxAttachmentsPerRequest = 32;

export class StudioStagedAttachmentTracker {
  private readonly byChat = new Map<string, Array<StagedAttachmentEntry>>();

  private keyOf(scopeKey: string, chatId: string): string {
    return `${scopeKey}:${chatId}`;
  }

  record(scopeKey: string, chatId: string, entry: StagedAttachmentEntry): void {
    const key = this.keyOf(scopeKey, chatId);
    const existing = this.byChat.get(key) ?? [];
    const filtered = existing.filter((item) => item.stagedWorkRelPath !== entry.stagedWorkRelPath);
    filtered.push(entry);
    this.byChat.set(key, filtered);
  }

  list(scopeKey: string, chatId: string): ReadonlyArray<StagedAttachmentEntry> {
    return this.byChat.get(this.keyOf(scopeKey, chatId)) ?? [];
  }

  clearChat(scopeKey: string, chatId: string): void {
    this.byChat.delete(this.keyOf(scopeKey, chatId));
  }

  clearScope(scopeKey: string): void {
    const prefix = `${scopeKey}:`;
    for (const key of Array.from(this.byChat.keys())) {
      if (key.startsWith(prefix)) {
        this.byChat.delete(key);
      }
    }
  }
}

class StudioStageError extends Data.TaggedError("StudioStageError")<{
  readonly message: string;
}> {}

const toImportErrorAnswer = (
  error: StudioDirectoryError,
): {
  readonly ok: false;
  readonly error: "invalid_request" | "storage_error";
  readonly message: string;
} => ({
  ok: false as const,
  error:
    error.code === "invalid_attachment" ||
    error.code === "too_large" ||
    error.code === "containment"
      ? ("invalid_request" as const)
      : ("storage_error" as const),
  message: error.message,
});

export const resolveLibraryFileBackingPath = (
  directories: StudioDirectoriesService,
  scope: StudioScope,
  file: StudioLibraryFile,
): Effect.Effect<
  { readonly relativePath: string; readonly absolutePath: string },
  StudioDirectoryError
> =>
  Effect.gen(function* () {
    const candidates = [file.storagePath, file.originalPath, file.relativePath].filter(
      (candidate): candidate is string =>
        typeof candidate === "string" &&
        (candidate.startsWith("library/") || candidate.startsWith("imports/")),
    );
    let lastError: StudioDirectoryError | undefined;
    for (const rel of candidates) {
      const resolved = yield* directories.validateAttachmentRelativePath(scope, rel).pipe(
        Effect.map((absolutePath) => ({ ok: true as const, absolutePath })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
      );
      if (resolved.ok) {
        return { relativePath: rel, absolutePath: resolved.absolutePath };
      }
      lastError = resolved.error;
    }
    if (lastError !== undefined) {
      return yield* Effect.fail(lastError);
    }
    return yield* directories
      .validateAttachmentRelativePath(scope, file.storagePath)
      .pipe(Effect.map((absolutePath) => ({ relativePath: file.storagePath, absolutePath })));
  });

/**
 * Stages a verified working copy of a scope-owned file inside the active chat's
 * agent-writable `workDir` while keeping originals in protected `imports/` and
 * `library/` outside agent write paths. Records durable provenance in
 * `chats/<chatId>/staged-manifest.json` (outside `work/`).
 */
export const stageWorkingCopyForChat = (args: {
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly fileId?: string;
  readonly sourceAbsPath: string;
  readonly preferredName: string;
  readonly stagedTracker?: StudioStagedAttachmentTracker;
}): Effect.Effect<
  {
    readonly workDir: string;
    readonly stagedWorkRelPath: string;
    readonly stagedAbsPath: string;
    readonly sha256: string;
  },
  StudioDirectoryError | StudioStageError
> =>
  Effect.gen(function* () {
    const chatPaths = yield* args.directories.ensureChatWorkDir(args.scope, args.chatId);
    const sanitizedName = sanitizeAttachmentName(args.preferredName);
    const srcHash = yield* Effect.tryPromise({
      try: () =>
        sha256FileNoFollowAsync(args.sourceAbsPath, studioMaxFileBytes, {
          containmentRoot: args.directories.studioRoot,
        }),
      catch: () =>
        new StudioStageError({
          message: "Could not verify attachment before staging.",
        }),
    });

    const recordProvenance = (stagedWorkRelPath: string, stagedSha256: string) =>
      args.fileId === undefined
        ? Effect.void
        : Effect.gen(function* () {
            const entry: StagedAttachmentEntry = {
              fileId: args.fileId!,
              stagedWorkRelPath,
              stagedSha256,
            };
            args.stagedTracker?.record(scopeKeyOf(args.scope), args.chatId, entry);
            yield* recordStagedManifestEntry(chatPaths.chatDir, entry);
          });

    const directCandidate = path.join(chatPaths.workDir, sanitizedName);
    const existingStat = yield* safeLstatEffect(directCandidate).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (existingStat !== undefined && !existingStat.isSymbolicLink() && existingStat.isFile()) {
      const existingHash = yield* Effect.tryPromise({
        try: () =>
          sha256FileNoFollowAsync(directCandidate, studioMaxFileBytes, {
            containmentRoot: args.directories.studioRoot,
          }),
        catch: () => new StudioStageError({ message: "existing_unreadable" }),
      }).pipe(Effect.orElseSucceed(() => null));
      if (existingHash !== null && existingHash.sha256 === srcHash.sha256) {
        yield* recordProvenance(sanitizedName, srcHash.sha256);
        return {
          workDir: chatPaths.workDir,
          stagedWorkRelPath: sanitizedName,
          stagedAbsPath: directCandidate,
          sha256: srcHash.sha256,
        };
      }
    }

    const copied = yield* Effect.tryPromise({
      try: () =>
        copyFileUniqueAsync(args.sourceAbsPath, chatPaths.workDir, sanitizedName, {
          mode: 0o600,
          maxBytes: studioMaxFileBytes,
          expectedSha256: srcHash.sha256,
          verifyReadBack: true,
          sourceContainmentRoot: args.directories.studioRoot,
          destinationContainmentRoot: args.directories.studioRoot,
          expectedIdentity: { dev: srcHash.dev, ino: srcHash.ino },
        }),
      catch: () =>
        new StudioStageError({
          message: "Could not stage working copy in Studio workspace.",
        }),
    });

    yield* recordProvenance(copied.fileName, copied.sha256);

    return {
      workDir: chatPaths.workDir,
      stagedWorkRelPath: copied.fileName,
      stagedAbsPath: copied.dstPath,
      sha256: copied.sha256,
    };
  });

export interface ImportedAttachmentRecord {
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion;
  readonly attachment: StudioAttachmentRef;
}

export const importAttachmentsToLibrary = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly chatId: string | null;
  readonly filePaths: ReadonlyArray<string>;
  readonly stagedTracker?: StudioStagedAttachmentTracker;
  readonly fileLock?: StudioLibraryFileLock;
  readonly projection?: StudioProjection;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
  readonly onVersionCommitted?: (
    scope: StudioScope,
    file: StudioLibraryFile,
    version: StudioLibraryFileVersion,
  ) => void;
  /** Defaults to `false`: working copies are staged at `startRun` time so cancelled chips stay out of `workDir`. */
  readonly stageWorkingCopy?: boolean;
  /** Test/fault-injection seam executed before each file import. */
  readonly onBeforeFile?: (
    index: number,
    sourcePath: string,
  ) => Effect.Effect<void, { readonly message: string }>;
}): Effect.Effect<StudioAnswer<ReadonlyArray<ImportedAttachmentRecord>>> =>
  Effect.gen(function* () {
    const { store, directories, scope, chatId, filePaths } = args;
    if (filePaths.length === 0) {
      return { ok: true as const, data: [] };
    }
    if (filePaths.length > studioMaxAttachmentsPerRequest) {
      return {
        ok: false as const,
        error: "invalid_request" as const,
        message: `At most ${studioMaxAttachmentsPerRequest} files can be attached at once.`,
      };
    }

    if (chatId !== null) {
      const chatAnswer = yield* runStoreAnswer(store.getChat(scope, chatId), (err) =>
        args.onStoreError?.(scope, err),
      );
      if (!chatAnswer.ok) {
        return chatAnswer;
      }
      if (chatAnswer.data === undefined || chatAnswer.data.deletedAt !== null) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "This thread was not found.",
        };
      }
      if (chatAnswer.data.status !== "active") {
        return {
          ok: false as const,
          error: "invalid_state" as const,
          message: "A settled thread takes no new files. Reopen it first.",
        };
      }
    }

    const imported: Array<ImportedAttachmentRecord> = [];
    for (let index = 0; index < filePaths.length; index += 1) {
      const sourcePath = filePaths[index]!;
      if (args.onBeforeFile !== undefined) {
        const hookExit = yield* args.onBeforeFile(index, sourcePath).pipe(
          Effect.as({ ok: true as const }),
          Effect.catch(() =>
            Effect.succeed({
              ok: false as const,
              error: "storage_error" as const,
              message: "Attachment import was interrupted.",
            }),
          ),
        );
        if (!hookExit.ok) {
          return hookExit;
        }
      }

      const fileId = randomUUID();
      const copied = yield* directories.copyAttachmentToImports(scope, fileId, sourcePath).pipe(
        Effect.map((ref) => ({ ok: true as const, ref })),
        Effect.catch((error) => Effect.succeed(toImportErrorAnswer(error))),
      );
      if (!copied.ok) {
        return copied;
      }

      let committedToStore = false;
      const singleResult = yield* Effect.gen(function* () {
        const importAbsPath = yield* directories
          .validateAttachmentRelativePath(scope, copied.ref.relativePath)
          .pipe(
            Effect.map((absPath) => ({ ok: true as const, absPath })),
            Effect.catch((error) => Effect.succeed(toImportErrorAnswer(error))),
          );
        if (!importAbsPath.ok) {
          return importAbsPath;
        }

        const hashed = yield* Effect.tryPromise({
          try: () =>
            sha256FileNoFollowAsync(importAbsPath.absPath, studioMaxFileBytes, {
              containmentRoot: directories.studioRoot,
            }),
          catch: () =>
            new StudioStageError({
              message: "Could not verify imported attachment.",
            }),
        }).pipe(
          Effect.map((hash) => ({ ok: true as const, hash })),
          Effect.catch((err) =>
            Effect.succeed({
              ok: false as const,
              error: "storage_error" as const,
              message: err.message,
            }),
          ),
        );
        if (!hashed.ok) {
          return hashed;
        }

        const promoted = yield* promoteFileVersionToLibrary({
          store,
          directories,
          scope,
          fileId,
          sourceAbsPath: importAbsPath.absPath,
          sourceContainmentRoot: directories.studioRoot,
          sourceExpectedIdentity: { dev: hashed.hash.dev, ino: hashed.hash.ino },
          expectedSha256: hashed.hash.sha256,
          expectedSizeBytes: hashed.hash.sizeBytes,
          displayName: copied.ref.name,
          relativePath: copied.ref.relativePath,
          origin: "attachment",
          mimeType: copied.ref.mimeType,
          sourceChatId: chatId,
          originalPathOverride: copied.ref.relativePath,
          writeLibraryOriginal: false,
          checkpointSummary: "Imported",
          ...(args.fileLock !== undefined ? { fileLock: args.fileLock } : {}),
          onCommitted: () => {
            committedToStore = true;
          },
        }).pipe(
          Effect.map((data) => ({ ok: true as const, data })),
          Effect.catch((error) => {
            if (error instanceof StudioPromotionError) {
              return Effect.succeed({
                ok: false as const,
                error:
                  error.code === "containment"
                    ? ("invalid_request" as const)
                    : ("storage_error" as const),
                message: error.message,
              });
            }
            args.onStoreError?.(scope, error);
            return Effect.succeed({
              ok: false as const,
              error: "storage_error" as const,
              message: "Could not save imported attachment to Studio library.",
            });
          }),
        );
        if (!promoted.ok) {
          return promoted;
        }
        committedToStore = true;

        const { file: latestFile, version, currentAbs } = promoted.data;
        args.onVersionCommitted?.(scope, latestFile, version);

        if (chatId !== null && args.stageWorkingCopy === true) {
          yield* stageWorkingCopyForChat({
            directories,
            scope,
            chatId,
            fileId,
            sourceAbsPath: currentAbs,
            preferredName: latestFile.displayName,
            ...(args.stagedTracker !== undefined ? { stagedTracker: args.stagedTracker } : {}),
          }).pipe(Effect.orElseSucceed(() => undefined));
        }

        const attachment: StudioAttachmentRef = {
          fileId,
          name: latestFile.displayName,
          relativePath: copied.ref.relativePath,
          mimeType: latestFile.mimeType,
          sizeBytes: latestFile.sizeBytes,
        };

        if (args.projection !== undefined) {
          const patch = { kind: "library_file_upserted" as const, file: latestFile };
          yield* args.projection.emitScopePatches(scope, [patch]);
          if (chatId !== null) {
            yield* args.projection.emitChatPatchesOrInvalidate(scope, chatId, [patch]);
          }
        }

        return {
          ok: true as const,
          data: {
            file: latestFile,
            version,
            attachment,
          },
        };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (!committedToStore) {
              cleanupUncommittedDir(
                directories.importsRootDir(scope),
                directories.importPaths(scope, fileId).importDir,
              );
              cleanupUncommittedDir(
                directories.libraryRootDir(scope),
                directories.libraryFilePaths(scope, fileId).fileDir,
              );
            }
          }),
        ),
      );

      if (!singleResult.ok) {
        return singleResult;
      }
      imported.push(singleResult.data);
    }

    return { ok: true as const, data: imported };
  });

/**
 * Validates every submitted run attachment strictly within the active
 * `(accountId, workspaceId)` scope and stages working copies into the chat's
 * agent-writable `workDir` so originals stay outside agent write paths.
 *
 * When `fileId` is omitted (legacy/direct `imports/` refs), `library/` paths
 * are strictly rejected so deleted files or raw historical snapshots cannot be
 * attached, and metadata is derived authoritatively from disk.
 */
export interface ValidatedRunAttachments {
  readonly attachments: ReadonlyArray<StudioAttachmentRef>;
  readonly stagedWorkRelPaths: ReadonlyArray<string>;
}

export const validateAndStageRunAttachments = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly attachments: ReadonlyArray<StudioAttachmentRef>;
  readonly stagedTracker?: StudioStagedAttachmentTracker;
  readonly withChatFileLock?: <A, E>(
    scope: StudioScope,
    chatId: string,
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
}): Effect.Effect<StudioAnswer<ValidatedRunAttachments>> => {
  const work = Effect.gen(function* () {
    const { store, directories, scope, chatId, attachments } = args;
    if (attachments.length === 0) {
      return { ok: true as const, data: { attachments: [], stagedWorkRelPaths: [] } };
    }

    const resolvedRefs: Array<StudioAttachmentRef> = [];
    const stagedWorkRelPaths: Array<string> = [];
    for (const att of attachments) {
      const verifiedPath = yield* directories
        .validateAttachmentRelativePath(scope, att.relativePath)
        .pipe(
          Effect.map((absPath) => ({ ok: true as const, absPath })),
          Effect.catch((error) => Effect.succeed(toImportErrorAnswer(error))),
        );
      if (!verifiedPath.ok) {
        return verifiedPath;
      }

      if (att.fileId !== undefined) {
        const fileAnswer = yield* runStoreAnswer(store.getLibraryFile(scope, att.fileId), (err) =>
          args.onStoreError?.(scope, err),
        );
        if (!fileAnswer.ok) {
          return fileAnswer;
        }
        const file = fileAnswer.data;
        if (file === undefined || file.deletedAt !== null) {
          return {
            ok: false as const,
            error: "not_found" as const,
            message: "Attached Studio file was not found in this workspace.",
          };
        }

        const allowedRelPaths = new Set(
          [file.storagePath, file.originalPath, file.relativePath].filter(
            (candidate): candidate is string => typeof candidate === "string",
          ),
        );
        if (!allowedRelPaths.has(att.relativePath)) {
          return {
            ok: false as const,
            error: "invalid_request" as const,
            message: "Attachment path does not match the scoped Studio library file.",
          };
        }

        const backing = yield* resolveLibraryFileBackingPath(directories, scope, file).pipe(
          Effect.map((data) => ({ ok: true as const, data })),
          Effect.catch((error) => Effect.succeed(toImportErrorAnswer(error))),
        );
        if (!backing.ok) {
          return backing;
        }

        const staged = yield* stageWorkingCopyForChat({
          directories,
          scope,
          chatId,
          fileId: file.fileId,
          sourceAbsPath: backing.data.absolutePath,
          preferredName: file.displayName,
          ...(args.stagedTracker !== undefined ? { stagedTracker: args.stagedTracker } : {}),
        }).pipe(
          Effect.map((data) => ({ ok: true as const, data })),
          Effect.catch((error) =>
            Effect.succeed({
              ok: false as const,
              error: "storage_error" as const,
              message: error.message,
            }),
          ),
        );
        if (!staged.ok) {
          return staged;
        }

        stagedWorkRelPaths.push(staged.data.stagedWorkRelPath);
        resolvedRefs.push({
          fileId: file.fileId,
          name: file.displayName,
          relativePath: att.relativePath,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
        });
      } else {
        // Without a scoped `fileId`, only protected `imports/` files are allowed
        // (never `library/` files, which could be soft-deleted or raw version snapshots).
        if (!att.relativePath.startsWith("imports/")) {
          return {
            ok: false as const,
            error: "invalid_request" as const,
            message: "Library attachments must include a valid fileId.",
          };
        }
        const statResult = yield* safeLstatEffect(
          verifiedPath.absPath,
          "Could not inspect attached file.",
        ).pipe(
          Effect.map((stat) => ({ ok: true as const, stat })),
          Effect.catch((error) =>
            Effect.succeed({
              ok: false as const,
              error: "storage_error" as const,
              message: error.message,
            }),
          ),
        );
        if (!statResult.ok) {
          return statResult;
        }
        const stat = statResult.stat;
        if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
          return {
            ok: false as const,
            error: "invalid_request" as const,
            message: "Attachment path must refer to an existing regular file.",
          };
        }
        const authoritativeName = sanitizeAttachmentName(path.basename(att.relativePath));
        const staged = yield* stageWorkingCopyForChat({
          directories,
          scope,
          chatId,
          sourceAbsPath: verifiedPath.absPath,
          preferredName: authoritativeName,
          ...(args.stagedTracker !== undefined ? { stagedTracker: args.stagedTracker } : {}),
        }).pipe(
          Effect.map((data) => ({ ok: true as const, data })),
          Effect.catch((error) =>
            Effect.succeed({
              ok: false as const,
              error: "storage_error" as const,
              message: error.message,
            }),
          ),
        );
        if (!staged.ok) {
          return staged;
        }
        stagedWorkRelPaths.push(staged.data.stagedWorkRelPath);
        resolvedRefs.push({
          name: authoritativeName,
          relativePath: att.relativePath,
          mimeType: studioMimeTypeForPath(authoritativeName),
          sizeBytes: stat.size,
        });
      }
    }

    return { ok: true as const, data: { attachments: resolvedRefs, stagedWorkRelPaths } };
  });

  return args.withChatFileLock !== undefined
    ? args.withChatFileLock(args.scope, args.chatId, work)
    : work;
};

/**
 * Associates standalone pending attachments (`origin === "attachment"` with
 * `sourceChatId === null`) to `chatId` AFTER the chat's derived title and run
 * commit, emitting live `library_file_upserted` patches to scope & chat streams.
 */
export const bindPendingAttachmentsToChat = (args: {
  readonly store: StudioStoreService;
  readonly projection: StudioProjection;
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly chatTitle: string;
  readonly attachments: ReadonlyArray<StudioAttachmentRef>;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const updatedFiles: Array<StudioLibraryFile> = [];
    for (const att of args.attachments) {
      if (att.fileId === undefined) {
        continue;
      }
      const file = yield* args.store
        .getLibraryFile(args.scope, att.fileId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (
        file === undefined ||
        file.deletedAt !== null ||
        file.origin !== "attachment" ||
        file.sourceChatId !== null ||
        file.sourceChatTitle !== null
      ) {
        continue;
      }
      const updated = yield* args.store
        .upsertLibraryFile(args.scope, {
          fileId: file.fileId,
          sourceChatId: args.chatId,
          sourceChatTitle: args.chatTitle,
          origin: file.origin,
          relativePath: file.relativePath,
          storagePath: file.storagePath,
          originalPath: file.originalPath,
          displayName: file.displayName,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (updated !== undefined) {
        updatedFiles.push(updated);
      }
    }
    if (updatedFiles.length > 0) {
      const patches = updatedFiles.map((file) => ({
        kind: "library_file_upserted" as const,
        file,
      }));
      yield* args.projection.emitScopePatches(args.scope, patches);
      yield* args.projection.emitChatPatchesOrInvalidate(args.scope, args.chatId, patches);
    }
  });

/**
 * Creates a brand-new conversation seeded with an existing scope-owned library
 * file, strictly verifying `(accountId, workspaceId)` scope ownership and
 * returning the pending attachment ref. Working-copy staging into `workDir` is
 * deferred until `startRun` so removing the pending chip keeps the file out of
 * the agent's working folder.
 */
export const startNewChatWithLibraryFile = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly projection: StudioProjection;
  readonly scope: StudioScope;
  readonly fileId: string;
  readonly title?: string;
  readonly lastTarget?: RunTarget | null;
  readonly stagedTracker?: StudioStagedAttachmentTracker;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
}): Effect.Effect<StudioAnswer<StudioStartNewChatWithFileResult>> =>
  Effect.gen(function* () {
    const { store, directories, projection, scope, fileId } = args;
    const fileAnswer = yield* runStoreAnswer(store.getLibraryFile(scope, fileId), (err) =>
      args.onStoreError?.(scope, err),
    );
    if (!fileAnswer.ok) {
      return fileAnswer;
    }
    const file = fileAnswer.data;
    if (file === undefined || file.deletedAt !== null) {
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "Studio file was not found.",
      };
    }

    const backing = yield* resolveLibraryFileBackingPath(directories, scope, file).pipe(
      Effect.map((data) => ({ ok: true as const, data })),
      Effect.catch((error) => Effect.succeed(toImportErrorAnswer(error))),
    );
    if (!backing.ok) {
      return backing;
    }

    const created = yield* runStoreAnswer(
      store.createChat(scope, {
        title: args.title ?? studioUntitledChatTitle,
        ...(args.lastTarget !== undefined ? { lastTarget: args.lastTarget } : {}),
      }),
      (err) => args.onStoreError?.(scope, err),
    );
    if (!created.ok) {
      return created;
    }

    const createdChat: StudioChat = created.data;
    yield* projection.emitScopePatches(scope, [
      {
        kind: "chat_upserted",
        summary: {
          chat: createdChat,
          activeRunStatus: null,
          pendingApprovalCount: 0,
          hasInterruptedRun: false,
        },
      },
    ]);

    const attachment: StudioAttachmentRef = {
      fileId: file.fileId,
      name: file.displayName,
      relativePath: backing.data.relativePath,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
    };

    return {
      ok: true as const,
      data: {
        chat: createdChat,
        attachment,
      },
    };
  });
