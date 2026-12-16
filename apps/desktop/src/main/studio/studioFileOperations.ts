import {
  sameStudioScope,
  type StudioAttachmentRef,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  type StudioLibrarySearchMatch,
  type StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import type {
  StudioAnswer,
  StudioImportAttachmentsRequest,
  StudioListLibraryFilesRequest,
  StudioListLibraryFileVersionsRequest,
  StudioOpenLibraryFileRequest,
  StudioOpenLibraryFileResult,
  StudioPickAttachmentsRequest,
  StudioRestoreLibraryFileVersionRequest,
  StudioRestoreLibraryFileVersionResult,
  StudioSearchLibraryFilesRequest,
  StudioStartNewChatWithFileRequest,
  StudioStartNewChatWithFileResult,
} from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { makeStudioExternalWatchController } from "./studioExternalWatch.ts";
import {
  importAttachmentsToLibrary,
  startNewChatWithLibraryFile,
  type StudioStagedAttachmentTracker,
} from "./studioFileImport.ts";
import { makeLibraryFileLock, type StudioLibraryFileLock } from "./studioLibraryPromotion.ts";
import { runStoreAnswer, studioDisabledAnswer, type StudioProjection } from "./studioProjection.ts";
import { listLibraryFileVersions, restoreLibraryFileVersion } from "./studioVersionHistory.ts";

/**
 * Main-process scoped file, library, version-history, and external-watch
 * operations for Agentic Studio, separated from `Studio.ts` to keep the main
 * orchestrator concise and modular.
 */

export interface StudioFileOperationsService {
  readonly pickAttachments: (
    request: StudioPickAttachmentsRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>>;
  readonly importAttachments: (
    request: StudioImportAttachmentsRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>>;
  readonly listLibraryFiles: (
    request?: StudioListLibraryFilesRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibraryFile>>>;
  readonly searchLibraryFiles: (
    request: StudioSearchLibraryFilesRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibrarySearchMatch>>>;
  readonly startNewChatWithFile: (
    request: StudioStartNewChatWithFileRequest,
  ) => Effect.Effect<StudioAnswer<StudioStartNewChatWithFileResult>>;
  readonly listLibraryFileVersions: (
    request: StudioListLibraryFileVersionsRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibraryFileVersion>>>;
  readonly restoreLibraryFileVersion: (
    request: StudioRestoreLibraryFileVersionRequest,
  ) => Effect.Effect<StudioAnswer<StudioRestoreLibraryFileVersionResult>>;
  readonly openLibraryFile: (
    request: StudioOpenLibraryFileRequest,
  ) => Effect.Effect<StudioAnswer<StudioOpenLibraryFileResult>>;
}

export interface StudioFileOperationsDeps {
  readonly enabled: boolean;
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly projection: StudioProjection;
  readonly stagedTracker: StudioStagedAttachmentTracker;
  readonly fileLock?: StudioLibraryFileLock;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  readonly runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>;
  readonly resolveActiveScope: Effect.Effect<StudioScope | null>;
  readonly withActiveScope: <A>(
    expectedScope: StudioScope | undefined,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ) => Effect.Effect<StudioAnswer<A>>;
  readonly recordScopeError: (scope: StudioScope, error: StudioStoreError) => void;
}

export const makeStudioFileOperations = (deps: StudioFileOperationsDeps) => {
  const {
    enabled,
    store,
    directories,
    projection,
    stagedTracker,
    isScopeOpen,
    runPromise,
    resolveActiveScope,
    withActiveScope,
    recordScopeError,
  } = deps;
  const fileLock = deps.fileLock ?? makeLibraryFileLock();

  const externalWatcher = makeStudioExternalWatchController({
    store,
    directories,
    fileLock,
    projection,
    isScopeOpen,
    runPromise,
    onStoreError: recordScopeError,
  });

  const publicApi: StudioFileOperationsService = {
    pickAttachments: (
      request: StudioPickAttachmentsRequest,
    ): Effect.Effect<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>> =>
      Effect.gen(function* () {
        if (!enabled) {
          return studioDisabledAnswer();
        }
        const preScope = yield* resolveActiveScope;
        if (preScope === null) {
          return {
            ok: false as const,
            error: "not_signed_in" as const,
            message: "Sign in and select a workspace to use Studio.",
          };
        }
        if (
          request.expectedScope !== undefined &&
          !sameStudioScope(preScope, request.expectedScope)
        ) {
          return {
            ok: false as const,
            error: "scope_mismatch" as const,
            message: "Active workspace changed. Please try again.",
          };
        }

        // Open the native OS picker OUTSIDE `scopeSyncMutex` so other scope
        // operations never block while the file dialog is open.
        const picked = yield* directories.pickFiles.pipe(
          Effect.map((paths) => ({ ok: true as const, paths })),
          Effect.catch((error) =>
            Effect.succeed({
              ok: false as const,
              error: "storage_error" as const,
              message: error.message,
            }),
          ),
        );
        if (!picked.ok) {
          return picked;
        }
        if (picked.paths.length === 0) {
          return { ok: true as const, data: [] };
        }

        // Re-verify active scope after the dialog closes so a workspace switch
        // mid-dialog can never import into the wrong workspace.
        const targetGuard = request.expectedScope ?? preScope;
        return yield* withActiveScope(targetGuard, (scope) =>
          importAttachmentsToLibrary({
            store,
            directories,
            scope,
            chatId: request.chatId,
            filePaths: picked.paths,
            stagedTracker,
            fileLock,
            projection,
            onStoreError: recordScopeError,
          }).pipe(
            Effect.map((res) =>
              res.ok ? { ok: true as const, data: res.data.map((entry) => entry.attachment) } : res,
            ),
          ),
        );
      }),

    importAttachments: (
      request: StudioImportAttachmentsRequest,
    ): Effect.Effect<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>> =>
      withActiveScope(request.expectedScope, (scope) =>
        importAttachmentsToLibrary({
          store,
          directories,
          scope,
          chatId: request.chatId,
          filePaths: request.filePaths,
          stagedTracker,
          fileLock,
          projection,
          onStoreError: recordScopeError,
        }).pipe(
          Effect.map((res) =>
            res.ok ? { ok: true as const, data: res.data.map((entry) => entry.attachment) } : res,
          ),
        ),
      ),

    listLibraryFiles: (
      request?: StudioListLibraryFilesRequest,
    ): Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibraryFile>>> =>
      withActiveScope(request?.expectedScope, (scope) =>
        runStoreAnswer(
          store.listLibraryFiles(scope, {
            ...(request?.sourceChatId !== undefined ? { sourceChatId: request.sourceChatId } : {}),
            ...(request?.origin !== undefined ? { origin: request.origin } : {}),
            ...(request?.filter !== undefined ? { filter: request.filter } : {}),
            ...(request?.limit !== undefined ? { limit: request.limit } : {}),
          }),
          (err) => recordScopeError(scope, err),
        ),
      ),

    searchLibraryFiles: (
      request: StudioSearchLibraryFilesRequest,
    ): Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibrarySearchMatch>>> =>
      withActiveScope(request.expectedScope, (scope) =>
        runStoreAnswer(
          store.searchLibraryFiles(scope, request.query, {
            ...(request.filter !== undefined ? { filter: request.filter } : {}),
            ...(request.sourceChatId !== undefined ? { sourceChatId: request.sourceChatId } : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          }),
          (err) => recordScopeError(scope, err),
        ),
      ),

    startNewChatWithFile: (
      request: StudioStartNewChatWithFileRequest,
    ): Effect.Effect<StudioAnswer<StudioStartNewChatWithFileResult>> =>
      withActiveScope(request.expectedScope, (scope) =>
        startNewChatWithLibraryFile({
          store,
          directories,
          projection,
          scope,
          fileId: request.fileId,
          ...(request.title !== undefined ? { title: request.title } : {}),
          ...(request.lastTarget !== undefined ? { lastTarget: request.lastTarget } : {}),
          stagedTracker,
          onStoreError: recordScopeError,
        }),
      ),

    listLibraryFileVersions: (
      request: StudioListLibraryFileVersionsRequest,
    ): Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibraryFileVersion>>> =>
      withActiveScope(request.expectedScope, (scope) =>
        listLibraryFileVersions({ store, onStoreError: recordScopeError }, scope, request.fileId),
      ),

    restoreLibraryFileVersion: (
      request: StudioRestoreLibraryFileVersionRequest,
    ): Effect.Effect<StudioAnswer<StudioRestoreLibraryFileVersionResult>> =>
      withActiveScope(request.expectedScope, (scope) =>
        restoreLibraryFileVersion(
          {
            store,
            directories,
            fileLock,
            projection,
            onStoreError: recordScopeError,
            onRestored: (restoredScope, restoredFileId) => {
              externalWatcher.clearAmbiguity(restoredScope, restoredFileId);
            },
          },
          scope,
          request.fileId,
          request.versionNumber,
        ),
      ),

    openLibraryFile: (
      request: StudioOpenLibraryFileRequest,
    ): Effect.Effect<StudioAnswer<StudioOpenLibraryFileResult>> =>
      withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          const fileResult = yield* runStoreAnswer(
            store.getLibraryFile(scope, request.fileId),
            (err) => recordScopeError(scope, err),
          );
          if (!fileResult.ok) {
            return fileResult;
          }
          const file = fileResult.data;
          if (file === undefined || file.deletedAt !== null) {
            return {
              ok: false as const,
              error: "not_found" as const,
              message: "That library file was not found.",
            };
          }
          const opened = yield* directories
            .openLibraryCurrentFile(scope, request.fileId, file.storagePath)
            .pipe(
              Effect.as({ ok: true as const }),
              Effect.catch((error) =>
                Effect.succeed({
                  ok: false as const,
                  error: "storage_error" as const,
                  message: error.message,
                }),
              ),
            );
          if (!opened.ok) {
            return opened;
          }
          const watched = externalWatcher.watchLibraryFile(scope, request.fileId);
          return { ok: true as const, data: { watched } };
        }),
      ),
  };

  return {
    ...publicApi,
    publicApi,
    externalWatcher,
    closeScopeWatchersAndAwait: (scopeKey: string) => externalWatcher.closeScopeAndAwait(scopeKey),
    closeAllWatchersAndAwait: () => externalWatcher.closeAllAndAwait(),
  };
};
