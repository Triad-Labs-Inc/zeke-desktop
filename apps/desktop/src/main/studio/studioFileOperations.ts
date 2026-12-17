import {
  sameStudioScope,
  type StudioAttachmentRef,
  type StudioLibraryFile,
  type StudioLibrarySearchMatch,
  type StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import type {
  StudioAnswer,
  StudioImportAttachmentsRequest,
  StudioListLibraryFilesRequest,
  StudioPickAttachmentsRequest,
  StudioSearchLibraryFilesRequest,
  StudioStartNewChatWithFileRequest,
  StudioStartNewChatWithFileResult,
} from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  importAttachmentsToLibrary,
  startNewChatWithLibraryFile,
  type StudioStagedAttachmentTracker,
} from "./studioFileImport.ts";
import type { StudioLibraryFileLock } from "./studioLibraryPromotion.ts";
import { runStoreAnswer, studioDisabledAnswer, type StudioProjection } from "./studioProjection.ts";

/**
 * Main-process scoped file & library operations for Agentic Studio, separated
 * from `Studio.ts` to keep the main orchestrator concise and modular.
 */

export interface StudioFileOperationsDeps {
  readonly enabled: boolean;
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly projection: StudioProjection;
  readonly stagedTracker: StudioStagedAttachmentTracker;
  readonly fileLock?: StudioLibraryFileLock;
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
    fileLock,
    resolveActiveScope,
    withActiveScope,
    recordScopeError,
  } = deps;

  return {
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
            ...(fileLock !== undefined ? { fileLock } : {}),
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
          ...(fileLock !== undefined ? { fileLock } : {}),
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
  };
};
