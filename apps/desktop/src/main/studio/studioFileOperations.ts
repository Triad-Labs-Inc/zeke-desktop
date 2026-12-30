import {
  resolveStudioSheetChartSpec,
  sameStudioScope,
  studioMaxDocumentCharts,
  type StudioAttachmentRef,
  type StudioChartSpec,
  type StudioDocumentCreateResult,
  type StudioDocumentExportResult,
  type StudioDocumentOpFailureWire,
  type StudioDocumentOpResponse,
  type StudioDocumentOpResult,
  type StudioDocumentPatchResult,
  type StudioDocumentReadResult,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  type StudioLibrarySearchMatch,
  type StudioScope,
} from "@zeke/shared";
import { isNativeStudioDocumentPath } from "@zeke/shared/studioDisplayNames";
import { Effect, type Scope } from "effect";
import type {
  StudioBoardRun,
  StudioDocRun,
  StudioDocRunRequest,
  StudioDocUndone,
  StudioListDocRunsRequest,
  StudioListBoardRunsRequest,
  StudioSettleBoardRunRequest,
  StudioSettleBoardRunResult,
  StudioAnswer,
  StudioCreateDocumentIpcRequest,
  StudioDocumentIpcAnswer,
  StudioExportDocumentIpcRequest,
  StudioImportAttachmentsRequest,
  StudioImportSlidesImageRequest,
  StudioSlidesImageImport,
  StudioImportDocImageRequest,
  StudioDocImageImport,
  StudioEditMarkdownFileRequest,
  StudioEditMarkdownFileResult,
  StudioImportSpreadsheetCopyRequest,
  StudioImportSpreadsheetCopyResult,
  StudioLibraryFilePreviewPayload,
  StudioListLibraryFilesRequest,
  StudioListLibraryFileVersionsRequest,
  StudioOpenLibraryFileRequest,
  StudioOpenLibraryFileResult,
  StudioPatchDocumentIpcRequest,
  StudioPickAttachmentsRequest,
  StudioReadDocumentIpcRequest,
  StudioReadLibraryFilePreviewRequest,
  StudioRestoreLibraryFileVersionRequest,
  StudioRestoreLibraryFileVersionResult,
  StudioRevealLibraryFileRequest,
  StudioRevealLibraryFileResult,
  StudioSaveDocumentExportIpcRequest,
  StudioSavedExport,
  StudioSaveLibraryFileCopyRequest,
  StudioSaveLibraryFileCopyResult,
  StudioSearchLibraryFilesRequest,
  StudioStartNewChatWithFileRequest,
  StudioShowDocumentExportRequest,
  StudioStartNewChatWithFileResult,
} from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { docMakerOf, docRunOf } from "./studioDocRuns.ts";
import { makeStudioDocumentOps, type StudioDocumentHandlerRegistry } from "./studioDocumentOps.ts";
import { writeExportedBytesToPath } from "./studioContainedFile.ts";
import { makeEditMarkdownFile } from "./studioEditMarkdown.ts";
import { makeStudioExportDownloads } from "./studioExportDownloads.ts";
import { makeStudioBoardAsks } from "./studioBoardAsks.ts";
import { makeStudioBoardHandler } from "./studioBoardHandler.ts";
import type { StudioBoardPreviewRenderer } from "./studioBoardPreview.ts";
import { makeStudioSlidesHandler } from "./studioSlidesHandler.ts";
import type { StudioSlidesPdfPrinter } from "./studioSlidesPdfExport.ts";
import type { StudioSlidesPreviewRenderer } from "./studioSlidesPreview.ts";
import { makeStudioSheetsEngine, type SheetsWorkerFactory } from "./studioSheetsEngine.ts";
import { makeStudioSheetsHandler } from "./studioSheetsHandler.ts";
import {
  commitImportedSheetsCopy,
  convertSpreadsheetToWorkbook,
  prepareSpreadsheetImport,
} from "./studioSheetsImport.ts";
import { makeStudioExternalWatchController } from "./studioExternalWatch.ts";
import {
  importAttachmentsToLibrary,
  startNewChatWithLibraryFile,
  type StudioStagedAttachmentTracker,
} from "./studioFileImport.ts";
import { type ExtractionWorkerFactory, makeStudioLibraryIndexer } from "./studioLibraryIndexer.ts";
import { makeLibraryFileLock, type StudioLibraryFileLock } from "./studioLibraryPromotion.ts";
import {
  defaultSaveFileNameFor,
  exportContainedLibraryFileToPath,
  readStudioLibraryFilePreview,
  resolveContainedLibraryFile,
  stageReadOnlyHistoricalPreviewCopy,
} from "./studioPreviewReader.ts";
import {
  runStoreAnswer,
  scopeKeyOf,
  studioDisabledAnswer,
  type StudioProjection,
} from "./studioProjection.ts";
import { importSlidesImageToLibrary } from "./studioSlidesImageImport.ts";
import {
  type ImportedDocImages,
  importDocImageToLibrary,
  importDocImagesToLibrary,
  purgeLibraryFiles,
  readLibraryDocImage,
} from "./studioDocImages.ts";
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
  readonly importSlidesImage: (
    request: StudioImportSlidesImageRequest,
  ) => Effect.Effect<StudioAnswer<StudioSlidesImageImport>>;
  /** An image for a private doc, added to the library (`importDocImageToLibrary`). */
  readonly importDocImage: (
    request: StudioImportDocImageRequest,
  ) => Effect.Effect<StudioAnswer<StudioDocImageImport>>;
  /**
   * The checked bytes of a library image (`studioDocImages.ts`), or `null`
   * for one gone or not an image a doc takes: a publish's images, and a
   * private whiteboard's as they show.
   */
  readonly readLibraryDocImage: (request: {
    readonly expectedScope: StudioScope;
    readonly libraryFileId: string;
  }) => Effect.Effect<StudioAnswer<Uint8Array | null>>;
  /**
   * Adds images to the library, all or none, without telling the window
   * yet (`importDocImagesToLibrary`): a private copy's images. Main process only.
   */
  readonly importDocImages: (request: {
    readonly expectedScope: StudioScope;
    readonly images: ReadonlyArray<Uint8Array>;
  }) => Effect.Effect<StudioAnswer<ImportedDocImages>>;
  /**
   * Shows the images `importDocImages` added, once kept, in the window's
   * library, if their scope is still the active one. Main process only.
   */
  readonly showImportedDocImages: (request: {
    readonly expectedScope: StudioScope;
    readonly fileIds: ReadonlyArray<string>;
  }) => Effect.Effect<StudioAnswer<null>>;
  /**
   * Removes the images `importDocImages` added, as if never added, in the
   * `scope` it answered: whichever scope is active now, so a workspace
   * switched meanwhile never strands them. Never fails; what it cannot
   * remove is logged. Main process only.
   */
  readonly purgeImportedDocImages: (request: {
    readonly scope: StudioScope;
    readonly fileIds: ReadonlyArray<string>;
  }) => Effect.Effect<void>;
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
  readonly readLibraryFilePreview: (
    request: StudioReadLibraryFilePreviewRequest,
  ) => Effect.Effect<StudioAnswer<StudioLibraryFilePreviewPayload>>;
  readonly revealLibraryFile: (
    request: StudioRevealLibraryFileRequest,
  ) => Effect.Effect<StudioAnswer<StudioRevealLibraryFileResult>>;
  readonly saveLibraryFileCopy: (
    request: StudioSaveLibraryFileCopyRequest,
  ) => Effect.Effect<StudioAnswer<StudioSaveLibraryFileCopyResult>>;
  readonly createDocument: (
    request: StudioCreateDocumentIpcRequest,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocumentCreateResult>>;
  readonly readDocument: (
    request: StudioReadDocumentIpcRequest,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocumentReadResult>>;
  readonly patchDocument: (
    request: StudioPatchDocumentIpcRequest,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocumentPatchResult>>;
  readonly listBoardRuns: (
    request: StudioListBoardRunsRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioBoardRun>>>;
  readonly listDocRuns: (
    request: StudioListDocRunsRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioDocRun>>>;
  readonly undoDocRun: (
    request: StudioDocRunRequest,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocUndone>>;
  readonly closeDocRun: (request: StudioDocRunRequest) => Effect.Effect<StudioAnswer<null>>;
  readonly settleBoardRun: (
    request: StudioSettleBoardRunRequest,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioSettleBoardRunResult>>;
  readonly exportDocument: (
    request: StudioExportDocumentIpcRequest,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocumentExportResult>>;
  readonly saveDocumentExport: (
    request: StudioSaveDocumentExportIpcRequest,
  ) => Effect.Effect<StudioAnswer<StudioSaveLibraryFileCopyResult>>;
  readonly editMarkdownFile: (
    request: StudioEditMarkdownFileRequest,
  ) => Effect.Effect<StudioAnswer<StudioEditMarkdownFileResult>>;
  readonly importSpreadsheetCopy: (
    request: StudioImportSpreadsheetCopyRequest,
  ) => Effect.Effect<StudioAnswer<StudioImportSpreadsheetCopyResult>>;
  /** Exports to the Downloads folder under a free name; see `studioExportDownloads.ts`. */
  readonly saveDocumentExportToDownloads: (
    request: StudioSaveDocumentExportIpcRequest,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioSavedExport>>;
  readonly showDocumentExport: (
    request: StudioShowDocumentExportRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly shown: boolean }>>;
  readonly documentRegistry: StudioDocumentHandlerRegistry;
  readonly whenIndexIdle: () => Promise<void>;
}

export interface StudioFileOperationsDeps {
  readonly enabled: boolean;
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly projection: StudioProjection;
  readonly stagedTracker: StudioStagedAttachmentTracker;
  readonly serviceScope: Scope.Scope;
  readonly fileLock?: StudioLibraryFileLock;
  readonly indexWorkerFactory?: ExtractionWorkerFactory;
  readonly sheetsWorkerFactory?: SheetsWorkerFactory;
  readonly slidesPdfPrinter?: StudioSlidesPdfPrinter;
  readonly slidesPreviewRenderer?: StudioSlidesPreviewRenderer;
  readonly boardPreviewRenderer?: StudioBoardPreviewRenderer;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  readonly runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>;
  readonly runFork: (effect: Effect.Effect<void>) => void;
  readonly resolveActiveScope: Effect.Effect<StudioScope | null>;
  readonly withActiveScope: <A>(
    expectedScope: StudioScope | undefined,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ) => Effect.Effect<StudioAnswer<A>>;
  readonly readActiveScope: <A>(
    expectedScope: StudioScope | undefined,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ) => Effect.Effect<StudioAnswer<A>>;
  readonly recordScopeError: (scope: StudioScope, error: StudioStoreError) => void;
}

const mapDocFailureToAnswer = (res: {
  readonly error: string;
  readonly message: string;
}): StudioAnswer<never> => ({
  ok: false as const,
  error:
    res.error === "not_found"
      ? ("not_found" as const)
      : res.error === "invalid_payload" ||
          res.error === "unsupported_format" ||
          res.error === "unauthorized_asset"
        ? ("invalid_request" as const)
        : ("storage_error" as const),
  message: res.message,
});

type PreparedExportOutcome =
  | {
      readonly kind: "ready";
      readonly scope: StudioScope;
      readonly render: () => Effect.Effect<StudioDocumentOpResult<StudioDocumentExportResult>>;
    }
  | {
      readonly kind: "failed";
      readonly failure: StudioDocumentOpFailureWire;
    };

export const makeStudioFileOperations = (deps: StudioFileOperationsDeps) => {
  const {
    enabled,
    store,
    directories,
    projection,
    stagedTracker,
    serviceScope,
    isScopeOpen,
    runPromise,
    runFork,
    resolveActiveScope,
    withActiveScope,
    readActiveScope,
    recordScopeError,
  } = deps;
  const fileLock = deps.fileLock ?? makeLibraryFileLock();

  const indexer = makeStudioLibraryIndexer({
    store,
    directories,
    serviceScope,
    isScopeOpen,
    runFork,
    ...(deps.indexWorkerFactory !== undefined ? { workerFactory: deps.indexWorkerFactory } : {}),
  });

  const externalWatcher = makeStudioExternalWatchController({
    store,
    directories,
    fileLock,
    projection,
    isScopeOpen,
    runPromise,
    onStoreError: recordScopeError,
    onVersionCommitted: (scope, file, version) => {
      indexer.enqueue(scope, file, version);
    },
  });

  const sheetsEngine = makeStudioSheetsEngine(
    deps.sheetsWorkerFactory !== undefined
      ? { workerFactory: deps.sheetsWorkerFactory }
      : undefined,
  );

  const docOps = makeStudioDocumentOps({
    store,
    directories,
    projection,
    fileLock,
    isScopeActive: (scope) => enabled && isScopeOpen(scopeKeyOf(scope)),
    onStoreError: recordScopeError,
    onVersionCommitted: (scope, file, version) => {
      indexer.enqueue(scope, file, version);
    },
    onRestored: (scope, fileId) => {
      externalWatcher.clearAmbiguity(scope, fileId);
    },
  });
  docOps.registry.register(
    makeStudioSlidesHandler({
      ...(deps.slidesPdfPrinter !== undefined ? { pdfPrinter: deps.slidesPdfPrinter } : {}),
      ...(deps.slidesPreviewRenderer !== undefined
        ? { previewRenderer: deps.slidesPreviewRenderer }
        : {}),
    }),
  );
  docOps.registry.register(makeStudioSheetsHandler({ engine: sheetsEngine }));
  docOps.registry.register(
    makeStudioBoardHandler(
      deps.boardPreviewRenderer !== undefined ? { previewRenderer: deps.boardPreviewRenderer } : {},
    ),
  );

  /**
   * Runs `act` on a file people brought or an agent made. Zeke's own documents
   * are JSON on disk, which is never opened, shown or handed over: they are
   * downloaded in a format of their kind (`downloadFormats.ts`).
   */
  const unlessZekesOwn = <A>(
    request: { readonly fileId: string; readonly expectedScope?: StudioScope },
    act: Effect.Effect<StudioAnswer<A>>,
  ): Effect.Effect<StudioAnswer<A>> =>
    withActiveScope(request.expectedScope, (scope) =>
      runStoreAnswer(store.getLibraryFile(scope, request.fileId), (err) =>
        recordScopeError(scope, err),
      ),
    ).pipe(
      Effect.flatMap((found) =>
        found.ok && found.data !== undefined && isNativeStudioDocumentPath(found.data.relativePath)
          ? Effect.succeed({
              ok: false as const,
              error: "invalid_request" as const,
              message: "Download this file to use it outside Zeke.",
            })
          : act,
      ),
    );

  const runScopedDocumentOp = <T>(
    expectedScope: StudioScope | undefined,
    work: (scope: StudioScope) => Effect.Effect<StudioDocumentOpResult<T>>,
  ): Effect.Effect<StudioDocumentIpcAnswer<T>> =>
    withActiveScope(expectedScope, (scope) =>
      work(scope).pipe(Effect.map((result) => ({ ok: true as const, data: result }))),
    ).pipe(Effect.map((outer): StudioDocumentIpcAnswer<T> => (outer.ok ? outer.data : outer)));

  const exportDownloads = makeStudioExportDownloads({
    exportDocument: (request) => publicApi.exportDocument(request),
    directories,
    activeScope: resolveActiveScope,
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
            onVersionCommitted: (committedScope, file, version) => {
              indexer.enqueue(committedScope, file, version);
            },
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
          onVersionCommitted: (committedScope, file, version) => {
            indexer.enqueue(committedScope, file, version);
          },
        }).pipe(
          Effect.map((res) =>
            res.ok ? { ok: true as const, data: res.data.map((entry) => entry.attachment) } : res,
          ),
        ),
      ),

    importSlidesImage: (
      request: StudioImportSlidesImageRequest,
    ): Effect.Effect<StudioAnswer<StudioSlidesImageImport>> =>
      withActiveScope(request.expectedScope, (scope) =>
        importSlidesImageToLibrary({
          store,
          directories,
          scope,
          name: request.name,
          bytes: request.bytes,
          fileLock,
          projection,
          onStoreError: recordScopeError,
          onVersionCommitted: (committedScope, file, version) => {
            indexer.enqueue(committedScope, file, version);
          },
        }),
      ),

    importDocImage: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        importDocImageToLibrary({
          store,
          directories,
          scope,
          name: request.name,
          bytes: request.bytes,
          fileLock,
          projection,
          onStoreError: recordScopeError,
          onVersionCommitted: (committedScope, file, version) => {
            indexer.enqueue(committedScope, file, version);
          },
        }),
      ),

    readLibraryDocImage: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        readLibraryDocImage({
          store,
          directories,
          scope,
          libraryFileId: request.libraryFileId,
        }).pipe(Effect.map((bytes) => ({ ok: true as const, data: bytes }))),
      ),

    importDocImages: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        importDocImagesToLibrary({
          store,
          directories,
          scope,
          images: request.images,
          fileLock,
          onStoreError: recordScopeError,
          onVersionCommitted: (committedScope, file, version) => {
            indexer.enqueue(committedScope, file, version);
          },
        }),
      ),

    showImportedDocImages: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          const files = yield* Effect.forEach(request.fileIds, (fileId) =>
            store.getLibraryFile(scope, fileId).pipe(Effect.orElseSucceed(() => undefined)),
          );
          const patches = files.flatMap((file) =>
            file === undefined ? [] : [{ kind: "library_file_upserted" as const, file }],
          );
          if (patches.length > 0) {
            yield* projection.emitScopePatches(scope, patches);
          }
          return { ok: true as const, data: null };
        }),
      ),

    purgeImportedDocImages: (request) =>
      purgeLibraryFiles({ store, directories, scope: request.scope, fileIds: request.fileIds }),

    listLibraryFiles: (
      request?: StudioListLibraryFilesRequest,
    ): Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibraryFile>>> =>
      readActiveScope(request?.expectedScope, (scope) =>
        runStoreAnswer(
          store.listLibraryFiles(scope, {
            ...(request?.sourceChatId !== undefined ? { sourceChatId: request.sourceChatId } : {}),
            ...(request?.projectId !== undefined ? { projectId: request.projectId } : {}),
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
      readActiveScope(request.expectedScope, (scope) =>
        runStoreAnswer(
          store.searchLibraryFiles(scope, request.query, {
            ...(request.filter !== undefined ? { filter: request.filter } : {}),
            ...(request.sourceChatId !== undefined ? { sourceChatId: request.sourceChatId } : {}),
            ...(request.projectId !== undefined ? { projectId: request.projectId } : {}),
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
            onVersionCommitted: (committedScope, file, version) => {
              indexer.enqueue(committedScope, file, version);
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
      unlessZekesOwn(
        request,
        withActiveScope(request.expectedScope, (scope) =>
          Effect.gen(function* () {
            if (request.versionNumber !== undefined) {
              const resolved = yield* resolveContainedLibraryFile({
                store,
                directories,
                scope,
                fileId: request.fileId,
                versionNumber: request.versionNumber,
                onStoreError: (err) => recordScopeError(scope, err),
              });
              if (!resolved.ok) {
                return resolved;
              }
              if (!resolved.data.isLatest) {
                const staged = yield* stageReadOnlyHistoricalPreviewCopy({
                  directories,
                  scope,
                  snapshotPath: resolved.data.absolutePath,
                  displayName: resolved.data.file.displayName,
                  versionNumber: request.versionNumber,
                });
                if (!staged.ok) {
                  return staged;
                }
                const openedHistorical = yield* directories.openExternalPath(staged.data).pipe(
                  Effect.map((openErr) =>
                    openErr.length === 0
                      ? ({ ok: true as const } as const)
                      : ({
                          ok: false as const,
                          error: "storage_error" as const,
                          message: "Could not open this file in its external app.",
                        } as const),
                  ),
                  Effect.catch((error) =>
                    Effect.succeed({
                      ok: false as const,
                      error: "storage_error" as const,
                      message: error.message,
                    }),
                  ),
                );
                if (!openedHistorical.ok) {
                  return openedHistorical;
                }
                return { ok: true as const, data: { watched: false } };
              }
            }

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
      ),

    readLibraryFilePreview: (
      request: StudioReadLibraryFilePreviewRequest,
    ): Effect.Effect<StudioAnswer<StudioLibraryFilePreviewPayload>> =>
      Effect.gen(function* () {
        const readOutcome = yield* withActiveScope(request.expectedScope, (scope) =>
          readStudioLibraryFilePreview({
            store,
            directories,
            scope,
            fileId: request.fileId,
            ...(request.versionNumber !== undefined
              ? { versionNumber: request.versionNumber }
              : {}),
            onStoreError: (err) => recordScopeError(scope, err),
          }).pipe(
            Effect.map((res) =>
              res.ok ? { ok: true as const, data: { scope, payload: res.data } } : res,
            ),
          ),
        );
        if (!readOutcome.ok) {
          return readOutcome;
        }
        const { scope, payload } = readOutcome.data;
        if (
          payload.kind !== "sheets" ||
          sheetsEngine.isEvaluatedWorkbookTrusted(payload.workbook)
        ) {
          return { ok: true as const, data: payload };
        }
        // Recalculate externally edited or untrusted `.sheets.json` previews
        // OUTSIDE `scopeSyncMutex` so stale cached values/charts are never shown.
        const evaluated = yield* sheetsEngine
          .evaluateWorkbook({
            workbook: payload.workbook,
            verifySnapshot: false,
            includeSnapshot: false,
          })
          .pipe(
            Effect.map((res) => ({ ok: true as const, workbook: res.workbook })),
            Effect.catch((err) =>
              Effect.succeed({
                ok: false as const,
                error: "invalid_request" as const,
                message: err.message,
              }),
            ),
          );
        const stillActive = yield* withActiveScope(scope, () =>
          Effect.succeed({ ok: true as const, data: true as const }),
        );
        if (!stillActive.ok) {
          return stillActive;
        }
        if (!evaluated.ok) {
          return evaluated;
        }
        const chartMap = new Map<string, StudioChartSpec>();
        for (const chart of payload.charts) {
          chartMap.set(chart.id, chart);
        }
        for (const binding of evaluated.workbook.charts) {
          const resolved = resolveStudioSheetChartSpec(evaluated.workbook, binding);
          if (resolved !== null) {
            chartMap.set(binding.id, resolved);
          } else {
            chartMap.delete(binding.id);
          }
        }
        return {
          ok: true as const,
          data: {
            ...payload,
            workbook: evaluated.workbook,
            charts: Array.from(chartMap.values()).slice(0, studioMaxDocumentCharts),
          },
        };
      }),

    revealLibraryFile: (
      request: StudioRevealLibraryFileRequest,
    ): Effect.Effect<StudioAnswer<StudioRevealLibraryFileResult>> =>
      unlessZekesOwn(
        request,
        withActiveScope(request.expectedScope, (scope) =>
          Effect.gen(function* () {
            const resolved = yield* resolveContainedLibraryFile({
              store,
              directories,
              scope,
              fileId: request.fileId,
              ...(request.versionNumber !== undefined
                ? { versionNumber: request.versionNumber }
                : {}),
              onStoreError: (err) => recordScopeError(scope, err),
            });
            if (!resolved.ok) {
              return resolved;
            }
            let pathToReveal = resolved.data.absolutePath;
            if (request.versionNumber !== undefined && !resolved.data.isLatest) {
              const staged = yield* stageReadOnlyHistoricalPreviewCopy({
                directories,
                scope,
                snapshotPath: resolved.data.absolutePath,
                displayName: resolved.data.file.displayName,
                versionNumber: request.versionNumber,
              });
              if (!staged.ok) {
                return staged;
              }
              pathToReveal = staged.data;
            }
            yield* directories.revealPath(pathToReveal);
            return { ok: true as const, data: { revealed: true } };
          }),
        ),
      ),

    saveLibraryFileCopy: (
      request: StudioSaveLibraryFileCopyRequest,
    ): Effect.Effect<StudioAnswer<StudioSaveLibraryFileCopyResult>> =>
      unlessZekesOwn(
        request,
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

          const preCheck = yield* withActiveScope(request.expectedScope ?? preScope, (scope) =>
            resolveContainedLibraryFile({
              store,
              directories,
              scope,
              fileId: request.fileId,
              ...(request.versionNumber !== undefined
                ? { versionNumber: request.versionNumber }
                : {}),
              onStoreError: (err) => recordScopeError(scope, err),
            }),
          );
          if (!preCheck.ok) {
            return preCheck;
          }

          // Open native OS save dialog OUTSIDE `scopeSyncMutex`.
          const defaultName = defaultSaveFileNameFor(
            preCheck.data.file.displayName,
            request.versionNumber,
          );
          const picked = yield* directories.pickSavePath(defaultName).pipe(
            Effect.map((dest) => ({ ok: true as const, dest })),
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
          if (picked.dest === null) {
            return { ok: true as const, data: { saved: false, fileName: null } };
          }
          const destinationPath = picked.dest;

          // Re-verify active scope & file containment after save dialog closes.
          return yield* withActiveScope(request.expectedScope ?? preScope, (scope) =>
            Effect.gen(function* () {
              const resolved = yield* resolveContainedLibraryFile({
                store,
                directories,
                scope,
                fileId: request.fileId,
                ...(request.versionNumber !== undefined
                  ? { versionNumber: request.versionNumber }
                  : {}),
                onStoreError: (err) => recordScopeError(scope, err),
              });
              if (!resolved.ok) {
                return resolved;
              }
              return yield* exportContainedLibraryFileToPath({
                directories,
                sourcePath: resolved.data.absolutePath,
                destinationPath,
              });
            }),
          );
        }),
      ),

    createDocument: (request: StudioCreateDocumentIpcRequest) =>
      runScopedDocumentOp(request.expectedScope, (scope) =>
        docOps.createDocument({ scope }, request),
      ),

    readDocument: (request: StudioReadDocumentIpcRequest) =>
      runScopedDocumentOp(request.expectedScope, (scope) =>
        docOps.readDocument({ scope }, request),
      ),

    patchDocument: (request: StudioPatchDocumentIpcRequest) =>
      runScopedDocumentOp(request.expectedScope, (scope) =>
        docOps.patchDocument({ scope }, request),
      ),

    listBoardRuns: (request: StudioListBoardRunsRequest) =>
      withActiveScope(request.expectedScope, (scope) =>
        store.listBoardRuns(scope, request.fileId).pipe(
          Effect.map((runs) => ({ ok: true as const, data: runs })),
          Effect.catch((error) => {
            recordScopeError(scope, error);
            return Effect.succeed({
              ok: false as const,
              error: "storage_error" as const,
              message: "Could not read what changed on this whiteboard.",
            });
          }),
        ),
      ),

    listDocRuns: (request: StudioListDocRunsRequest) =>
      withActiveScope(request.expectedScope, (scope) =>
        store.listDocRuns(scope, request.fileId).pipe(
          Effect.map(({ records, maker }) => ({
            ok: true as const,
            data: [...(maker === null ? [] : [docMakerOf(maker)]), ...records.map(docRunOf)],
          })),
          Effect.catch((error) => {
            recordScopeError(scope, error);
            return Effect.succeed({
              ok: false as const,
              error: "storage_error" as const,
              message: "Could not read what changed in this doc.",
            });
          }),
        ),
      ),

    undoDocRun: (request: StudioDocRunRequest) =>
      runScopedDocumentOp(request.expectedScope, (scope) => docOps.undoDocRun({ scope }, request)),

    closeDocRun: ({ fileId, runId, expectedScope }: StudioDocRunRequest) =>
      withActiveScope(expectedScope, (scope) =>
        store.closeDocRun(scope, runId, fileId).pipe(
          Effect.as({ ok: true as const, data: null }),
          Effect.catch((error) => {
            recordScopeError(scope, error);
            return Effect.succeed({
              ok: false as const,
              error: "storage_error" as const,
              message: "Could not close this.",
            });
          }),
        ),
      ),

    settleBoardRun: (request: StudioSettleBoardRunRequest) =>
      runScopedDocumentOp(request.expectedScope, (scope) =>
        docOps.settleBoardRun({ scope }, request),
      ),

    exportDocument: (request: StudioExportDocumentIpcRequest) =>
      Effect.gen(function* () {
        // Phase 1: Load document + assets inside `scopeSyncMutex` and `fileLock`.
        const prepared = yield* withActiveScope(request.expectedScope, (scope) =>
          docOps
            .prepareExport({ scope }, request)
            .pipe(
              Effect.map((res): StudioAnswer<PreparedExportOutcome> =>
                res.ok
                  ? { ok: true as const, data: { kind: "ready", scope, render: res.render } }
                  : { ok: true as const, data: { kind: "failed", failure: res } },
              ),
            ),
        );
        if (!prepared.ok) {
          return prepared;
        }
        if (prepared.data.kind === "failed") {
          return prepared.data.failure;
        }
        // Phase 2: Render PDF / PPTX OUTSIDE `scopeSyncMutex` so sign-out / workspace
        // switches and other IPC requests are never blocked by slow rendering.
        const rendered = yield* prepared.data.render();
        // Phase 3: Re-verify the scope remained active before returning exported bytes.
        const stillActive = yield* withActiveScope(prepared.data.scope, () =>
          Effect.succeed({ ok: true as const, data: true as const }),
        );
        if (!stillActive.ok) {
          return stillActive;
        }
        return rendered;
      }),

    saveDocumentExport: (
      request: StudioSaveDocumentExportIpcRequest,
    ): Effect.Effect<StudioAnswer<StudioSaveLibraryFileCopyResult>> =>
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

        const targetScope = request.expectedScope ?? preScope;
        // Phase 1: Load document + resolve scoped assets inside `scopeSyncMutex`.
        const prepared = yield* withActiveScope(targetScope, (scope) =>
          docOps
            .prepareExport({ scope }, request)
            .pipe(
              Effect.map(
                (
                  res,
                ): StudioAnswer<
                  () => Effect.Effect<StudioDocumentOpResult<StudioDocumentExportResult>>
                > =>
                  res.ok ? { ok: true as const, data: res.render } : mapDocFailureToAnswer(res),
              ),
            ),
        );
        if (!prepared.ok) {
          return prepared;
        }

        // Phase 2: Render PDF / PPTX OUTSIDE `scopeSyncMutex`.
        const rendered = yield* prepared.data();
        if (!rendered.ok) {
          return mapDocFailureToAnswer(rendered);
        }

        // Re-verify active scope before prompting the OS Save dialog.
        const postRenderScopeCheck = yield* withActiveScope(targetScope, () =>
          Effect.succeed({ ok: true as const, data: true as const }),
        );
        if (!postRenderScopeCheck.ok) {
          return postRenderScopeCheck;
        }

        // Phase 3: Open native OS save dialog OUTSIDE `scopeSyncMutex`, preserving `-vN`
        // suffixes for historical versions just like `saveLibraryFileCopy`.
        const defaultName = defaultSaveFileNameFor(rendered.data.fileName, request.versionNumber);
        const picked = yield* directories.pickSavePath(defaultName).pipe(
          Effect.map((dest) => ({ ok: true as const, dest })),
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
        if (picked.dest === null) {
          return { ok: true as const, data: { saved: false, fileName: null } };
        }
        const destinationPath = picked.dest;

        const bytes =
          rendered.data.encoding === "base64" && rendered.data.contentBase64 !== undefined
            ? new Uint8Array(Buffer.from(rendered.data.contentBase64, "base64"))
            : rendered.data.contentUtf8 !== undefined
              ? new Uint8Array(Buffer.from(rendered.data.contentUtf8, "utf8"))
              : new Uint8Array(0);

        // Phase 4: Re-verify active scope after save dialog closes before writing to disk.
        const exportWarnings = rendered.data.warnings;
        return yield* withActiveScope(targetScope, () =>
          writeExportedBytesToPath({
            directories,
            bytes,
            destinationPath,
          }).pipe(
            Effect.map((res) =>
              res.ok && exportWarnings !== undefined && exportWarnings.length > 0
                ? { ok: true as const, data: { ...res.data, warnings: exportWarnings } }
                : res,
            ),
          ),
        );
      }),

    editMarkdownFile: makeEditMarkdownFile({
      store,
      docOps,
      readLibraryFilePreview: (request) => publicApi.readLibraryFilePreview(request),
      withActiveScope,
      recordScopeError,
    }),

    importSpreadsheetCopy: (
      request: StudioImportSpreadsheetCopyRequest,
    ): Effect.Effect<StudioAnswer<StudioImportSpreadsheetCopyResult>> =>
      Effect.gen(function* () {
        if (!enabled) {
          return studioDisabledAnswer();
        }
        // Phase 1: Read scoped source `.xlsx` / `.csv` bytes read-only inside `scopeSyncMutex`.
        const prepared = yield* withActiveScope(request.expectedScope, (scope) =>
          prepareSpreadsheetImport({
            store,
            directories,
            scope,
            fileId: request.fileId,
            ...(request.versionNumber !== undefined
              ? { versionNumber: request.versionNumber }
              : {}),
            onStoreError: (err) => recordScopeError(scope, err),
          }),
        );
        if (!prepared.ok) {
          return prepared;
        }

        // Phase 2: Inspect OOXML fidelity and recalculate/parse OUTSIDE `scopeSyncMutex`.
        const converted = yield* convertSpreadsheetToWorkbook({
          prepared: prepared.data,
          sheetsEngine,
        });
        if (!converted.ok) {
          return converted;
        }

        // Phase 3: Re-verify active scope and commit brand-new `.sheets.json` copy
        // without ever modifying the original `.xlsx` / `.csv` file.
        return yield* withActiveScope(prepared.data.scope, (scope) =>
          commitImportedSheetsCopy({
            store,
            docOps,
            scope,
            sourceFile: prepared.data.sourceFile,
            converted: converted.data,
            onStoreError: (err) => recordScopeError(scope, err),
          }),
        );
      }),

    saveDocumentExportToDownloads: (request: StudioSaveDocumentExportIpcRequest) =>
      enabled ? exportDownloads.saveToDownloads(request) : Effect.succeed(studioDisabledAnswer()),

    showDocumentExport: (request: StudioShowDocumentExportRequest) =>
      exportDownloads
        .showExport(request.exportId)
        .pipe(Effect.map((shown) => ({ ok: true as const, data: { shown } }))),

    documentRegistry: docOps.registry,

    whenIndexIdle: () => indexer.whenIdle(),
  };

  return {
    ...publicApi,
    publicApi,
    docOps,
    boardAsks: makeStudioBoardAsks(docOps),
    executeDocumentOpForRun: (args: {
      readonly scope: StudioScope;
      readonly chatId: string;
      readonly runId: string;
      readonly request: unknown;
      readonly isActive?: () => boolean;
    }): Effect.Effect<StudioDocumentOpResponse> => {
      const call = docOps.execute(
        {
          scope: args.scope,
          chatId: args.chatId,
          runId: args.runId,
          caller: "agent",
          ...(args.isActive !== undefined ? { isActive: args.isActive } : {}),
        },
        args.request,
      );
      return Effect.suspend((): Effect.Effect<StudioDocumentOpResponse> => {
        if (!enabled || !isScopeOpen(scopeKeyOf(args.scope))) {
          return Effect.succeed({
            ok: false as const,
            error: "not_found" as const,
            message: "Studio workspace scope is not currently open.",
          });
        }
        return call;
      });
    },
    externalWatcher,
    indexer,
    enqueueIndex: (
      scope: StudioScope,
      file: StudioLibraryFile,
      version: StudioLibraryFileVersion,
    ) => indexer.enqueue(scope, file, version),
    enqueueIndexBackfill: (scope: StudioScope) => indexer.enqueueBackfill(scope),
    cancelScopeIndexAndAwait: (scopeKey: string) => indexer.cancelScopeAndAwait(scopeKey),
    disposeIndexer: () => indexer.dispose(),
    disposeSheetsEngine: () => sheetsEngine.dispose(),
    closeScopeWatchersAndAwait: (scopeKey: string) => externalWatcher.closeScopeAndAwait(scopeKey),
    closeAllWatchersAndAwait: () => externalWatcher.closeAllAndAwait(),
  };
};
