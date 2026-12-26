import type { StudioLibraryFile, StudioLibraryFileFilter, StudioScope } from "@zeke/shared";
import { docImageContentTypeOf, docImageKindOf, docImageProblem } from "@zeke/shared/docImageRules";
import {
  extractStudioBoardBodyFromEnvelope,
  studioBoardExtension,
} from "@zeke/shared/studioBoards";
import {
  type StudioDocumentKind,
  type StudioDocumentPatchRequest,
  studioMaxDocumentTitleLength,
} from "@zeke/shared/studioDocumentContracts";
import { studioFileKindForPath } from "@zeke/shared/studioFileUrls";
import type { StoreApi } from "zustand/vanilla";
import type {
  StudioDocumentIpcAnswer,
  StudioDocumentPatchResult,
  StudioEditMarkdownFileResult,
} from "../../studioIpc.ts";
import { dataUrlOf } from "./studioDocEditing.ts";
import { livePreviewPayloadAfterPatch, refreshesLivePreviewInPlace } from "./studioLivePreview.ts";
import { upsertRunFile } from "./studioPatches.ts";
import { pendingDocSaveInFlight, saveStudioFile } from "./studioWorkspaceSwitch.ts";
import {
  sameStudioScope,
  type StudioApiProvider,
  type StudioFilesUiFilter,
  type StudioPreviewDisclosure,
  type StudioStoreActions,
  type StudioStoreSlice,
} from "./studioStoreTypes.ts";

/**
 * Preview loading, file actions (reveal / save copy), source-chat navigation,
 * and private FTS5 search state/actions for Studio's Zustand store.
 *
 * Guarantees stale-response safety via monotonic request sequence counters +
 * `scopeGeneration` + active target verification, and preserves per-chat drafts
 * and pending attachments across every Chats <-> Files <-> Preview transition.
 * Plain TypeScript — ZERO Effect imports.
 */

export const mapUiFilterToStoreFilter = (filter: StudioFilesUiFilter): StudioLibraryFileFilter => {
  switch (filter) {
    case "all":
    case "recent":
      return "all";
    case "docs":
      return "markdown";
    case "slides":
      return "presentation";
    case "whiteboards":
      return "whiteboard";
    case "sheets":
      return "spreadsheet";
    case "images":
      return "image";
    case "code":
      return "code";
    case "pdf":
      return "pdf";
    default:
      return "all";
  }
};

const docExtensions = new Set(["md", "markdown", "txt", "docx", "doc", "rtf"]);

const extensionOf = (filePath: string): string => {
  const base = filePath.split(/[\\/]/).at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
};

export const matchesUiFileFilter = (
  file: Pick<StudioLibraryFile, "relativePath" | "displayName">,
  filter: StudioFilesUiFilter,
): boolean => {
  if (filter === "all" || filter === "recent") {
    return true;
  }
  const pathLike = file.relativePath || file.displayName;
  const ext = extensionOf(pathLike);
  const kind = studioFileKindForPath(pathLike);
  switch (filter) {
    case "docs":
      return kind === "markdown" || kind === "text" || docExtensions.has(ext);
    case "slides":
      return kind === "presentation";
    case "whiteboards":
      return kind === "whiteboard";
    case "sheets":
      return kind === "spreadsheet" || kind === "csv";
    case "images":
      return kind === "image" || ext === "svg";
    case "code":
      return kind === "code";
    case "pdf":
      return kind === "pdf";
    default:
      return true;
  }
};

export interface StudioPreviewAndSearchActionsDeps {
  readonly getApi: StudioApiProvider;
  readonly get: () => StudioStoreSlice;
  readonly set: StoreApi<StudioStoreSlice>["setState"];
  readonly selectChat: (chatId: string | null) => Promise<void>;
  readonly refreshLibraryFiles: () => Promise<void>;
  readonly listFileVersions: (fileId: string) => Promise<unknown>;
}

/** What an export's warnings show over the preview it came from; `null` when it has none. */
const exportDisclosure = (
  fileId: string,
  versionNumber: number | null,
  fileName: string,
  warnings: ReadonlyArray<string> | undefined,
): StudioPreviewDisclosure | null =>
  warnings !== undefined && warnings.length > 0
    ? { fileId, versionNumber, title: `Downloaded ${fileName}`, warnings }
    : null;

/** What Edit says over the doc it opened; `null` when there is nothing the person has to know. */
const editedDisclosure = (
  fileId: string,
  outcome: StudioEditMarkdownFileResult["outcome"],
  notes: ReadonlyArray<string>,
): StudioPreviewDisclosure | null => {
  const shown = { fileId, versionNumber: null };
  switch (outcome) {
    case "opened":
      return {
        ...shown,
        title: "This is the doc you made from this file before",
        warnings: ["The file hasn't changed since, so no new doc was made."],
      };
    case "made-again":
      return {
        ...shown,
        title: "The file changed, so this is a new doc",
        warnings: ["The doc you made from it before is still in your files.", ...notes],
      };
    default:
      return notes.length === 0
        ? null
        : { ...shown, title: "Not all of the file could come along", warnings: notes };
  }
};

const untitledTitleOf: Readonly<Record<StudioDocumentKind, string>> = {
  doc: "Untitled",
  slides: "Untitled deck",
  sheets: "Untitled sheet",
  whiteboard: "Untitled whiteboard",
};

const nounOf: Readonly<Record<StudioDocumentKind, string>> = {
  doc: "doc",
  slides: "deck",
  sheets: "sheet",
  whiteboard: "whiteboard",
};

export const createStudioPreviewAndSearchActions = (
  deps: StudioPreviewAndSearchActionsDeps,
): {
  readonly actions: Pick<
    StudioStoreActions,
    | "setActiveView"
    | "openFilePreview"
    | "refreshLivePreview"
    | "closeFilePreview"
    | "revealLibraryFile"
    | "saveLibraryFileCopy"
    | "saveDocumentExport"
    | "editMarkdownFile"
    | "importSpreadsheetCopy"
    | "dismissPreviewDisclosure"
    | "importSlidesImage"
    | "importDocImage"
    | "reportUnsaved"
    | "readBoardPicture"
    | "readLibraryPicture"
    | "readLatestBoard"
    | "duplicateBoard"
    | "createPrivateDoc"
    | "importLibraryFiles"
    | "deleteLibraryFile"
    | "deleteLibraryFiles"
    | "openFilesDrawer"
    | "closeFilesDrawer"
    | "takeTitleFocus"
    | "takeTextFocus"
    | "patchDocument"
    | "exportDocumentToDownloads"
    | "showDocumentExport"
    | "openSourceChat"
    | "setFileSearchQuery"
    | "setFileSearchFilter"
    | "searchLibraryFiles"
  >;
  readonly resetTrackers: () => void;
  readonly reconcileLibraryFiles: (activeFiles: ReadonlyArray<StudioLibraryFile>) => void;
  readonly reconcileLibraryUpserts: (upsertedFiles: ReadonlyArray<StudioLibraryFile>) => void;
} => {
  const { getApi, get, set, selectChat, refreshLibraryFiles, listFileVersions } = deps;
  let previewRequestSeq = 0;
  let searchRequestSeq = 0;
  let loadingLivePreviewTarget: {
    readonly fileId: string;
    readonly startedVersionId: string | null;
  } | null = null;

  // The read begun last, which is the one that fills the pane: an earlier one drops its answer.
  let lastPreviewRead: Promise<void> = Promise.resolve();
  const openFilePreviewInternal = (...args: Parameters<typeof readFilePreview>): Promise<void> => {
    lastPreviewRead = readFilePreview(...args);
    return lastPreviewRead;
  };

  const readFilePreview = async (
    fileId: string,
    versionNumber: number | null,
    retriedForVersionId: string | null,
    silent = false,
  ): Promise<void> => {
    const api = getApi();
    const state = get();
    if (api === undefined || state.scope === null) {
      return;
    }
    const gen = state.scopeGeneration;
    const reqSeq = ++previewRequestSeq;
    const targetVersion = versionNumber ?? null;
    if (targetVersion === null) {
      const currentFile = state.libraryFiles.find((f) => f.fileId === fileId);
      loadingLivePreviewTarget = {
        fileId,
        startedVersionId: currentFile?.latestVersionId ?? null,
      };
    } else {
      loadingLivePreviewTarget = null;
    }
    if (!silent) {
      set((prev) => ({
        previewTarget: { fileId, versionNumber: targetVersion },
        previewState: { status: "loading", fileId, versionNumber: targetVersion },
        // One pane on the right: a file preview replaces the diff viewer, PR panel, or files drawer.
        diffPane: null,
        prPanelChatId: null,
        filesDrawerChatId: null,
        ...(prev.previewDisclosure !== null &&
        (prev.previewDisclosure.fileId !== fileId ||
          prev.previewDisclosure.versionNumber !== targetVersion)
          ? { previewDisclosure: null }
          : {}),
      }));
    }

    if (!(fileId in state.fileVersionsById)) {
      void listFileVersions(fileId);
    }

    // An edit held across a workspace switch lands before the doc is read.
    const heldSave = pendingDocSaveInFlight(state.scope, fileId);
    if (heldSave !== undefined) {
      await heldSave;
    }

    try {
      const answer = await api.readStudioLibraryFilePreview({
        fileId,
        ...(targetVersion !== null ? { versionNumber: targetVersion } : {}),
        expectedScope: state.scope,
      });
      const latest = get();
      if (
        latest.scopeGeneration !== gen ||
        previewRequestSeq !== reqSeq ||
        latest.previewTarget?.fileId !== fileId ||
        latest.previewTarget?.versionNumber !== targetVersion
      ) {
        return;
      }
      if (!answer.ok) {
        loadingLivePreviewTarget = null;
        if (!silent) {
          set({
            previewState: {
              status: "error",
              fileId,
              versionNumber: targetVersion,
              code: answer.error,
              message: answer.message,
            },
          });
        }
        return;
      }
      if (targetVersion === null) {
        const activeMeta = latest.libraryFiles.find((f) => f.fileId === fileId);
        if (activeMeta !== undefined && activeMeta.deletedAt !== null) {
          loadingLivePreviewTarget = null;
          previewRequestSeq += 1;
          set({
            previewTarget: null,
            previewState: { status: "idle" },
          });
          return;
        }
        if (
          activeMeta !== undefined &&
          activeMeta.latestVersionId !== null &&
          answer.data.versionId !== activeMeta.latestVersionId &&
          retriedForVersionId !== activeMeta.latestVersionId
        ) {
          // A newer version committed while this live preview read was in flight — reload
          // once for that `latestVersionId` instead of publishing stale bytes (bounded so
          // a metadata/payload mismatch can never loop).
          void openFilePreviewInternal(fileId, null, activeMeta.latestVersionId, silent);
          return;
        }
      }
      loadingLivePreviewTarget = null;
      set({
        previewState: {
          status: "ready",
          payload: answer.data,
        },
      });
    } catch {
      const latest = get();
      if (
        latest.scopeGeneration === gen &&
        previewRequestSeq === reqSeq &&
        latest.previewTarget?.fileId === fileId &&
        latest.previewTarget?.versionNumber === targetVersion
      ) {
        loadingLivePreviewTarget = null;
        if (!silent) {
          set({
            previewState: {
              status: "error",
              fileId,
              versionNumber: targetVersion,
              code: "internal_error",
              message: "Preview could not be loaded right now.",
            },
          });
        }
      }
    }
  };

  const openFilePreview = (fileId: string, versionNumber: number | null = null): Promise<void> =>
    openFilePreviewInternal(fileId, versionNumber, null);

  const searchLibraryFiles = async (
    queryOverride?: string,
    filterOverride?: StudioFilesUiFilter,
  ): Promise<void> => {
    const api = getApi();
    const state = get();
    const rawQuery = queryOverride ?? state.fileSearchQuery;
    const activeFilter = filterOverride ?? state.fileSearchFilter;
    const trimmed = rawQuery.trim();
    const reqSeq = ++searchRequestSeq;

    if (trimmed.length === 0) {
      set({
        fileSearchResults: null,
        fileSearchLoading: false,
        fileSearchError: null,
      });
      return;
    }

    if (api === undefined || state.scope === null) {
      set({
        fileSearchResults: [],
        fileSearchLoading: false,
        fileSearchError: null,
      });
      return;
    }

    const gen = state.scopeGeneration;
    set({ fileSearchLoading: true, fileSearchError: null });
    try {
      const answer = await api.searchStudioLibraryFiles({
        query: trimmed,
        filter: mapUiFilterToStoreFilter(activeFilter),
        limit: activeFilter === "recent" ? 20 : 200,
        expectedScope: state.scope,
      });
      if (get().scopeGeneration !== gen || searchRequestSeq !== reqSeq) {
        return;
      }
      if (!answer.ok) {
        set({
          fileSearchLoading: false,
          fileSearchError: answer.message,
        });
        return;
      }
      set({
        fileSearchResults: answer.data,
        fileSearchLoading: false,
        fileSearchError: null,
      });
    } catch {
      if (get().scopeGeneration === gen && searchRequestSeq === reqSeq) {
        set({
          fileSearchLoading: false,
          fileSearchError: "Could not search private files right now.",
        });
      }
    }
  };

  const reconcileLibraryFiles = (activeFiles: ReadonlyArray<StudioLibraryFile>): void => {
    const activeById = new Map<string, StudioLibraryFile>();
    for (const file of activeFiles) {
      if (file.deletedAt === null) {
        activeById.set(file.fileId, file);
      }
    }

    let closedPreview = false;
    let refreshLivePreviewFileId: string | null = null;
    let refreshLivePreviewSilent = false;
    let reloadVersionsFileId: string | null = null;

    set((prev) => {
      let nextSearchResults = prev.fileSearchResults;
      if (prev.fileSearchResults !== null && prev.fileSearchResults.length > 0) {
        const filtered = prev.fileSearchResults.filter((match) => activeById.has(match.fileId));
        if (filtered.length !== prev.fileSearchResults.length) {
          nextSearchResults = filtered;
        }
      }

      let nextPreviewTarget = prev.previewTarget;
      let nextPreviewState = prev.previewState;
      let nextPreviewDisclosure = prev.previewDisclosure;
      if (nextPreviewDisclosure !== null && !activeById.has(nextPreviewDisclosure.fileId)) {
        nextPreviewDisclosure = null;
      }
      if (prev.previewTarget !== null) {
        const active = activeById.get(prev.previewTarget.fileId);
        if (active === undefined) {
          closedPreview = true;
          nextPreviewTarget = null;
          nextPreviewState = { status: "idle" };
          nextPreviewDisclosure = null;
        } else {
          if (!(prev.previewTarget.fileId in prev.fileVersionsById)) {
            reloadVersionsFileId = prev.previewTarget.fileId;
          }
          if (prev.previewTarget.versionNumber === null && active.latestVersionId !== null) {
            const readyAdvanced =
              prev.previewState.status === "ready" &&
              prev.previewState.payload.fileId === prev.previewTarget.fileId &&
              prev.previewState.payload.versionId !== active.latestVersionId;
            const loadingAdvanced =
              prev.previewState.status === "loading" &&
              loadingLivePreviewTarget?.fileId === prev.previewTarget.fileId &&
              loadingLivePreviewTarget.startedVersionId !== active.latestVersionId;
            if (readyAdvanced || loadingAdvanced) {
              refreshLivePreviewFileId = prev.previewTarget.fileId;
              refreshLivePreviewSilent =
                readyAdvanced &&
                prev.previewState.status === "ready" &&
                refreshesLivePreviewInPlace(prev.previewState.payload);
            }
          }
        }
      }

      let nextChatPages = prev.chatPages;
      for (const [chatId, page] of Object.entries(prev.chatPages)) {
        let updatedFilesByRun: Record<string, ReadonlyArray<StudioLibraryFile>> | undefined;
        if (page.filesByRun !== undefined) {
          for (const [runId, files] of Object.entries(page.filesByRun)) {
            let changed = false;
            const updated: Array<StudioLibraryFile> = [];
            for (const entry of files) {
              const active = activeById.get(entry.fileId);
              if (active !== undefined && active !== entry) {
                changed = true;
                updated.push(active);
              } else {
                // Keep entries outside a limited library snapshot; confirmed soft-deletes
                // arrive via `reconcileLibraryUpserts` with `deletedAt !== null`.
                updated.push(entry);
              }
            }
            if (changed) {
              updatedFilesByRun ??= { ...page.filesByRun };
              updatedFilesByRun[runId] = updated;
            }
          }
        }
        const nextFilesByRun = updatedFilesByRun ?? page.filesByRun;
        let nextPageLibraryFiles = page.libraryFiles;
        if (page.libraryFiles !== undefined) {
          let changed = false;
          const updated: Array<StudioLibraryFile> = [];
          for (const entry of page.libraryFiles) {
            const active = activeById.get(entry.fileId);
            if (active !== undefined && active !== entry) {
              changed = true;
              updated.push(active);
            } else {
              updated.push(entry);
            }
          }
          if (changed) {
            nextPageLibraryFiles = updated;
          }
        }
        if (nextFilesByRun !== page.filesByRun || nextPageLibraryFiles !== page.libraryFiles) {
          if (nextChatPages === prev.chatPages) {
            nextChatPages = { ...prev.chatPages };
          }
          nextChatPages = {
            ...nextChatPages,
            [chatId]: {
              ...page,
              ...(nextFilesByRun !== undefined ? { filesByRun: nextFilesByRun } : {}),
              ...(nextPageLibraryFiles !== undefined ? { libraryFiles: nextPageLibraryFiles } : {}),
            },
          };
        }
      }

      if (
        nextSearchResults === prev.fileSearchResults &&
        nextPreviewTarget === prev.previewTarget &&
        nextPreviewState === prev.previewState &&
        nextPreviewDisclosure === prev.previewDisclosure &&
        nextChatPages === prev.chatPages
      ) {
        return prev;
      }

      return {
        ...(nextSearchResults !== prev.fileSearchResults
          ? { fileSearchResults: nextSearchResults }
          : {}),
        ...(nextPreviewTarget !== prev.previewTarget ? { previewTarget: nextPreviewTarget } : {}),
        ...(nextPreviewState !== prev.previewState ? { previewState: nextPreviewState } : {}),
        ...(nextPreviewDisclosure !== prev.previewDisclosure
          ? { previewDisclosure: nextPreviewDisclosure }
          : {}),
        ...(nextChatPages !== prev.chatPages ? { chatPages: nextChatPages } : {}),
      };
    });

    if (closedPreview) {
      loadingLivePreviewTarget = null;
      previewRequestSeq += 1;
    } else {
      if (refreshLivePreviewFileId !== null) {
        void openFilePreviewInternal(
          refreshLivePreviewFileId,
          null,
          null,
          refreshLivePreviewSilent,
        );
      } else if (reloadVersionsFileId !== null) {
        void listFileVersions(reloadVersionsFileId);
      }
    }
  };

  const reconcileLibraryUpserts = (upsertedFiles: ReadonlyArray<StudioLibraryFile>): void => {
    if (upsertedFiles.length === 0) {
      return;
    }
    const deletedIds = new Set<string>();
    const activeById = new Map<string, StudioLibraryFile>();
    for (const file of upsertedFiles) {
      if (file.deletedAt !== null) {
        deletedIds.add(file.fileId);
        activeById.delete(file.fileId);
      } else {
        deletedIds.delete(file.fileId);
        activeById.set(file.fileId, file);
      }
    }

    let closedPreview = false;
    let refreshLivePreviewFileId: string | null = null;
    let refreshLivePreviewSilent = false;
    let reloadVersionsFileId: string | null = null;

    set((prev) => {
      let nextSearchResults = prev.fileSearchResults;
      if (
        deletedIds.size > 0 &&
        prev.fileSearchResults !== null &&
        prev.fileSearchResults.length > 0
      ) {
        const filtered = prev.fileSearchResults.filter((match) => !deletedIds.has(match.fileId));
        if (filtered.length !== prev.fileSearchResults.length) {
          nextSearchResults = filtered;
        }
      }

      let nextPreviewTarget = prev.previewTarget;
      let nextPreviewState = prev.previewState;
      let nextPreviewDisclosure = prev.previewDisclosure;
      if (nextPreviewDisclosure !== null && deletedIds.has(nextPreviewDisclosure.fileId)) {
        nextPreviewDisclosure = null;
      }
      if (prev.previewTarget !== null) {
        if (deletedIds.has(prev.previewTarget.fileId)) {
          closedPreview = true;
          nextPreviewTarget = null;
          nextPreviewState = { status: "idle" };
          nextPreviewDisclosure = null;
        } else {
          const active = activeById.get(prev.previewTarget.fileId);
          if (active !== undefined) {
            if (!(prev.previewTarget.fileId in prev.fileVersionsById)) {
              reloadVersionsFileId = prev.previewTarget.fileId;
            }
            if (prev.previewTarget.versionNumber === null && active.latestVersionId !== null) {
              const readyAdvanced =
                prev.previewState.status === "ready" &&
                prev.previewState.payload.fileId === prev.previewTarget.fileId &&
                prev.previewState.payload.versionId !== active.latestVersionId;
              const loadingAdvanced =
                prev.previewState.status === "loading" &&
                loadingLivePreviewTarget?.fileId === prev.previewTarget.fileId &&
                loadingLivePreviewTarget.startedVersionId !== active.latestVersionId;
              if (readyAdvanced || loadingAdvanced) {
                refreshLivePreviewFileId = prev.previewTarget.fileId;
                refreshLivePreviewSilent =
                  readyAdvanced &&
                  prev.previewState.status === "ready" &&
                  refreshesLivePreviewInPlace(prev.previewState.payload);
              }
            }
          }
        }
      }

      let nextChatPages = prev.chatPages;
      for (const [chatId, page] of Object.entries(prev.chatPages)) {
        let nextFilesByRun = page.filesByRun;
        let nextPageLibraryFiles = page.libraryFiles;
        for (const file of upsertedFiles) {
          nextFilesByRun = upsertRunFile(nextFilesByRun, file, null);
          if (
            nextPageLibraryFiles !== undefined &&
            nextPageLibraryFiles.some((entry) => entry.fileId === file.fileId)
          ) {
            nextPageLibraryFiles =
              file.deletedAt !== null
                ? nextPageLibraryFiles.filter((entry) => entry.fileId !== file.fileId)
                : nextPageLibraryFiles.map((entry) =>
                    entry.fileId === file.fileId ? file : entry,
                  );
          }
        }
        if (nextFilesByRun !== page.filesByRun || nextPageLibraryFiles !== page.libraryFiles) {
          if (nextChatPages === prev.chatPages) {
            nextChatPages = { ...prev.chatPages };
          }
          nextChatPages = {
            ...nextChatPages,
            [chatId]: {
              ...page,
              ...(nextFilesByRun !== undefined ? { filesByRun: nextFilesByRun } : {}),
              ...(nextPageLibraryFiles !== undefined ? { libraryFiles: nextPageLibraryFiles } : {}),
            },
          };
        }
      }

      if (
        nextSearchResults === prev.fileSearchResults &&
        nextPreviewTarget === prev.previewTarget &&
        nextPreviewState === prev.previewState &&
        nextPreviewDisclosure === prev.previewDisclosure &&
        nextChatPages === prev.chatPages
      ) {
        return prev;
      }

      return {
        ...(nextSearchResults !== prev.fileSearchResults
          ? { fileSearchResults: nextSearchResults }
          : {}),
        ...(nextPreviewTarget !== prev.previewTarget ? { previewTarget: nextPreviewTarget } : {}),
        ...(nextPreviewState !== prev.previewState ? { previewState: nextPreviewState } : {}),
        ...(nextPreviewDisclosure !== prev.previewDisclosure
          ? { previewDisclosure: nextPreviewDisclosure }
          : {}),
        ...(nextChatPages !== prev.chatPages ? { chatPages: nextChatPages } : {}),
      };
    });

    if (closedPreview) {
      loadingLivePreviewTarget = null;
      previewRequestSeq += 1;
    } else {
      if (refreshLivePreviewFileId !== null) {
        void openFilePreviewInternal(
          refreshLivePreviewFileId,
          null,
          null,
          refreshLivePreviewSilent,
        );
      } else if (reloadVersionsFileId !== null) {
        void listFileVersions(reloadVersionsFileId);
      }
    }
  };

  return {
    resetTrackers: () => {
      loadingLivePreviewTarget = null;
      previewRequestSeq += 1;
      searchRequestSeq += 1;
    },
    reconcileLibraryFiles,
    reconcileLibraryUpserts,
    actions: {
      setActiveView: (view) => {
        if (get().activeView === view) {
          return;
        }
        set({ activeView: view });
        if (view === "files") {
          void refreshLibraryFiles();
        }
      },

      openFilePreview,
      refreshLivePreview: async (fileId) => {
        // A late save answer from an editor that has closed may still ask;
        // only the live preview that is open now refreshes.
        const target = get().previewTarget;
        if (target?.fileId !== fileId || target.versionNumber !== null) {
          return;
        }
        let read = openFilePreviewInternal(fileId, null, null, true);
        await read;
        // A save arriving meanwhile starts a read of its own, which replaces this one.
        while (read !== lastPreviewRead) {
          read = lastPreviewRead;
          await read;
        }
      },

      closeFilePreview: () => {
        previewRequestSeq += 1;
        set({
          previewTarget: null,
          previewState: { status: "idle" },
          previewDisclosure: null,
        });
      },

      dismissPreviewDisclosure: () => {
        set({ previewDisclosure: null });
      },

      revealLibraryFile: async (fileId, versionNumber) => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return false;
        }
        const gen = state.scopeGeneration;
        try {
          const answer = await api.revealStudioLibraryFile({
            fileId,
            ...(versionNumber !== undefined ? { versionNumber } : {}),
            expectedScope: state.scope,
          });
          if (get().scopeGeneration !== gen) {
            return false;
          }
          if (!answer.ok) {
            set({ actionError: answer.message });
            return false;
          }
          return answer.data.revealed;
        } catch {
          if (get().scopeGeneration === gen) {
            set({ actionError: "Could not show this file in Finder." });
          }
          return false;
        }
      },

      saveLibraryFileCopy: async (fileId, versionNumber) => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return false;
        }
        const gen = state.scopeGeneration;
        set({ busyAction: true, actionError: null });
        try {
          const answer = await api.saveStudioLibraryFileCopy({
            fileId,
            ...(versionNumber !== undefined ? { versionNumber } : {}),
            expectedScope: state.scope,
          });
          if (get().scopeGeneration !== gen) {
            return false;
          }
          if (!answer.ok) {
            set({ busyAction: false, actionError: answer.message });
            return false;
          }
          set({ busyAction: false, actionError: null });
          return answer.data.saved;
        } catch {
          if (get().scopeGeneration === gen) {
            set({
              busyAction: false,
              actionError: "Could not save a copy of this file.",
            });
          }
          return false;
        }
      },

      saveDocumentExport: async (fileId, format, versionNumber, sheetId) => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return false;
        }
        const gen = state.scopeGeneration;
        set({ busyAction: true, actionError: null });
        try {
          // Main writes the latest saved version: an open editor's last edits go into it
          // first. An earlier version the person picked never holds them.
          const isSaved =
            versionNumber !== undefined || (await saveStudioFile(state.scope, fileId));
          if (get().scopeGeneration !== gen) {
            return false;
          }
          if (!isSaved) {
            set({
              busyAction: false,
              actionError: "Your last changes to this file aren't saved, so it wasn't downloaded.",
            });
            return false;
          }
          const answer = await api.saveStudioDocumentExport({
            fileId,
            format,
            ...(versionNumber !== undefined ? { versionNumber } : {}),
            ...(sheetId !== undefined ? { sheetId } : {}),
            expectedScope: state.scope,
          });
          if (get().scopeGeneration !== gen) {
            return false;
          }
          if (!answer.ok) {
            set({ busyAction: false, actionError: answer.message });
            return false;
          }
          const warnings = answer.data.warnings;
          const targetVersion = versionNumber ?? null;
          set((prev) => {
            const sameOpenPreview =
              prev.previewTarget !== null &&
              prev.previewTarget.fileId === fileId &&
              prev.previewTarget.versionNumber === targetVersion;
            if (answer.data.saved && sameOpenPreview) {
              return {
                busyAction: false,
                actionError: null,
                previewDisclosure: exportDisclosure(
                  fileId,
                  targetVersion,
                  answer.data.fileName ?? format.toUpperCase(),
                  warnings,
                ),
              };
            }
            // Nowhere else to say it. That a CSV is one sheet, the menu said.
            const isNews = answer.data.saved && format !== "csv" && (warnings ?? []).length > 0;
            return {
              busyAction: false,
              actionError: isNews ? `Downloaded. ${warnings?.join(" ")}` : null,
            };
          });
          // Native slides PDF export caches a verified companion PDF for this version;
          // silently refresh the ready preview in place (without flashing a loader) so
          // the `Slides | PDF` switcher appears immediately while preserving slide state.
          if (format === "pdf") {
            const openState = get();
            const openTarget = openState.previewTarget;
            if (
              openTarget !== null &&
              openTarget.fileId === fileId &&
              openTarget.versionNumber === targetVersion &&
              openState.previewState.status === "ready" &&
              openState.previewState.payload.fileId === fileId
            ) {
              const refreshSeq = previewRequestSeq;
              const expectedVersionId = openState.previewState.payload.versionId;
              void api
                .readStudioLibraryFilePreview({
                  fileId,
                  ...(versionNumber !== undefined ? { versionNumber } : {}),
                  expectedScope: state.scope,
                })
                .then((refreshed) => {
                  const current = get();
                  const latestFileVersionId =
                    targetVersion === null
                      ? current.libraryFiles.find((f) => f.fileId === fileId)?.latestVersionId
                      : undefined;
                  if (
                    refreshed.ok &&
                    current.scopeGeneration === gen &&
                    previewRequestSeq === refreshSeq &&
                    current.previewTarget?.fileId === fileId &&
                    current.previewTarget.versionNumber === targetVersion &&
                    current.previewState.status === "ready" &&
                    current.previewState.payload.fileId === fileId &&
                    current.previewState.payload.versionId === expectedVersionId &&
                    refreshed.data.versionId === expectedVersionId &&
                    (latestFileVersionId === undefined ||
                      latestFileVersionId === null ||
                      refreshed.data.versionId === latestFileVersionId) &&
                    refreshed.data.companionPdfBytes !== undefined
                  ) {
                    set({ previewState: { status: "ready", payload: refreshed.data } });
                  }
                })
                .catch(() => undefined);
            }
          }
          return answer.data.saved;
        } catch {
          if (get().scopeGeneration === gen) {
            set({
              busyAction: false,
              actionError: `Could not export this file as ${format.toUpperCase()}.`,
            });
          }
          return false;
        }
      },

      editMarkdownFile: async (fileId, contentSha256) => {
        const api = getApi();
        const { scope, scopeGeneration: gen, activeView, selectedChatId } = get();
        if (api === undefined || scope === null) {
          return;
        }
        const isStillOpen = () => {
          const { previewTarget } = get();
          return previewTarget?.fileId === fileId && previewTarget.versionNumber === null;
        };
        set({ busyAction: true, actionError: null });
        const answer = await api
          .editStudioMarkdownFile({
            fileId,
            contentSha256,
            ...(activeView === "chats" && selectedChatId !== null
              ? { chatId: selectedChatId }
              : {}),
            expectedScope: scope,
          })
          .catch(() => ({
            ok: false as const,
            message: "Couldn't open this file for editing. Try again.",
          }));
        if (get().scopeGeneration !== gen) {
          return;
        }
        if (!answer.ok) {
          set({ busyAction: false, actionError: answer.message });
          // It may be refused because the agent saved it again: show how it is now.
          if (isStillOpen()) {
            await openFilePreviewInternal(fileId, null, null, true);
          }
          return;
        }
        const { file, outcome, notes } = answer.data;
        const opensIt = isStillOpen();
        const disclosure = editedDisclosure(file.fileId, outcome, notes);
        set((prev) => ({
          busyAction: false,
          libraryFiles: prev.libraryFiles.some((entry) => entry.fileId === file.fileId)
            ? prev.libraryFiles
            : [file, ...prev.libraryFiles],
          ...(opensIt
            ? { pendingTextFocusFileId: file.fileId, previewDisclosure: disclosure }
            : {}),
        }));
        if (opensIt) {
          await openFilePreview(file.fileId, null);
        }
      },

      importSpreadsheetCopy: async (fileId, versionNumber) => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return null;
        }
        const gen = state.scopeGeneration;
        const startedTarget = state.previewTarget;
        set({ busyAction: true, actionError: null });
        try {
          const answer = await api.importStudioSpreadsheetCopy({
            fileId,
            ...(versionNumber !== undefined ? { versionNumber } : {}),
            expectedScope: state.scope,
          });
          if (get().scopeGeneration !== gen) {
            return null;
          }
          if (!answer.ok) {
            set({ busyAction: false, actionError: answer.message });
            return null;
          }
          const { file, version, warnings } = answer.data;
          let shouldOpenImportedCopy = false;
          set((prev) => {
            const exists = prev.libraryFiles.some((f) => f.fileId === file.fileId);
            const nextLibraryFiles = exists
              ? prev.libraryFiles.map((f) => (f.fileId === file.fileId ? file : f))
              : [file, ...prev.libraryFiles];
            const previewUnchanged =
              startedTarget !== null &&
              prev.previewTarget !== null &&
              prev.previewTarget.fileId === startedTarget.fileId &&
              prev.previewTarget.versionNumber === startedTarget.versionNumber;
            shouldOpenImportedCopy = previewUnchanged;
            return {
              busyAction: false,
              actionError: null,
              libraryFiles: nextLibraryFiles,
              fileVersionsById: {
                ...prev.fileVersionsById,
                [file.fileId]: [version],
              },
              ...(previewUnchanged
                ? {
                    previewDisclosure: {
                      fileId: file.fileId,
                      versionNumber: null,
                      title: `Created editable copy ${file.displayName}`,
                      warnings:
                        warnings.length > 0
                          ? warnings
                          : ["The original spreadsheet file was preserved untouched."],
                    },
                  }
                : {}),
            };
          });
          if (shouldOpenImportedCopy) {
            void openFilePreview(file.fileId, null);
          }
          return file;
        } catch {
          if (get().scopeGeneration === gen) {
            set({
              busyAction: false,
              actionError: "Could not import an editable Studio Sheet copy.",
            });
          }
          return null;
        }
      },

      importSlidesImage: async (request, docScope) => {
        const api = getApi();
        if (api === undefined || docScope === undefined) {
          return {
            ok: false,
            error: "not_signed_in",
            message: "Studio is not ready to add pictures right now.",
          };
        }
        return api.importStudioSlidesImage({ ...request, expectedScope: docScope });
      },

      readBoardPicture: async (libraryFileId, docScope) => {
        const answer = await getApi()?.readStudioDocImage({
          libraryFileId,
          expectedScope: docScope,
        });
        const bytes = answer?.ok === true ? answer.data : null;
        const kind = bytes === null ? null : docImageKindOf(bytes);
        if (bytes === null || kind === null) {
          throw new Error("The picture could not be read.");
        }
        return dataUrlOf(docImageContentTypeOf(kind), bytes);
      },

      readLibraryPicture: async (fileId, versionNumber, docScope) => {
        const { scope, scopeGeneration } = get();
        const answer = sameStudioScope(scope, docScope)
          ? await getApi()?.readStudioLibraryFilePreview({
              fileId,
              versionNumber,
              expectedScope: docScope,
            })
          : undefined;
        if (
          answer?.ok !== true ||
          get().scopeGeneration !== scopeGeneration ||
          answer.data.versionNumber !== versionNumber
        ) {
          throw new Error("The picture could not be read.");
        }
        // The bytes say what it is, never the file's name or type: an SVG
        // called `.png` is no picture here.
        const { bytes } = answer.data;
        const kind = docImageKindOf(bytes);
        if (kind === null || docImageProblem(bytes) !== null) {
          throw new Error("The file is not a picture that can be shown.");
        }
        return new Blob([new Uint8Array(bytes)], { type: docImageContentTypeOf(kind) });
      },

      reportUnsaved: (title, docScope, why) => {
        if (sameStudioScope(get().scope, docScope)) {
          set({
            actionError:
              why === "newer-app"
                ? `Your last changes to “${title}” were not saved, because a newer version of Zeke saved it. Update Zeke to edit it.`
                : `Your last changes to “${title}” could not be saved.`,
          });
        }
      },

      readLatestBoard: async (fileId, docScope) => {
        const answer = await getApi()
          ?.readStudioDocument({ fileId, expectedScope: docScope })
          .catch(() => undefined);
        if (answer?.ok !== true) {
          return null;
        }
        const { document, version } = answer.data;
        const body = extractStudioBoardBodyFromEnvelope(document);
        return body === null
          ? null
          : {
              versionNumber: version.versionNumber,
              title: document.title,
              body,
              assets: document.assets,
            };
      },

      duplicateBoard: async (title, { body, assets }) => {
        const failed = "Could not duplicate this whiteboard. Try again in a moment.";
        const api = getApi();
        const { scope, scopeGeneration } = get();
        if (api === undefined || scope === null) {
          return failed;
        }
        const suffix = " (copy)";
        const name = `${title.slice(0, studioMaxDocumentTitleLength - suffix.length)}${suffix}`;
        const answer = await api
          .createStudioDocument({
            kind: "whiteboard",
            title: name,
            // The library shows the file's name: as it is written, where a file can have it.
            ...(/^[\w ()'-]{1,80}$/.test(name)
              ? { relativePath: `${name}${studioBoardExtension}` }
              : {}),
            initialBody: body,
            initialAssets: assets,
            expectedScope: scope,
          })
          .catch(() => undefined);
        if (get().scopeGeneration !== scopeGeneration) {
          return null;
        }
        if (answer?.ok !== true) {
          return answer?.message ?? failed;
        }
        const { file, version } = answer.data;
        set((prev) => ({
          libraryFiles: prev.libraryFiles.some((entry) => entry.fileId === file.fileId)
            ? prev.libraryFiles
            : [file, ...prev.libraryFiles],
          fileVersionsById: { ...prev.fileVersionsById, [file.fileId]: [version] },
        }));
        void openFilePreview(file.fileId, null);
        return null;
      },

      importDocImage: async (request, docScope) => {
        const api = getApi();
        if (api === undefined || docScope === undefined) {
          return {
            ok: false,
            error: "not_signed_in",
            message: "Studio is not ready to add images right now.",
          };
        }
        return api.importStudioDocImage({ ...request, expectedScope: docScope });
      },

      createPrivateDoc: async (kind = "doc") => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return null;
        }
        const gen = state.scopeGeneration;
        set({ busyAction: true, actionError: null });
        try {
          const answer = await api.createStudioDocument({
            kind,
            title: untitledTitleOf[kind],
            expectedScope: state.scope,
          });
          if (get().scopeGeneration !== gen) {
            return null;
          }
          if (!answer.ok) {
            set({ busyAction: false, actionError: answer.message });
            return null;
          }
          const { file, version } = answer.data;
          set((prev) => ({
            busyAction: false,
            libraryFiles: prev.libraryFiles.some((f) => f.fileId === file.fileId)
              ? prev.libraryFiles
              : [file, ...prev.libraryFiles],
            fileVersionsById: { ...prev.fileVersionsById, [file.fileId]: [version] },
            // A new doc or whiteboard is named first; the others show no title to type into.
            ...(kind === "doc" || kind === "whiteboard"
              ? { pendingTitleFocusFileId: file.fileId }
              : {}),
          }));
          void openFilePreview(file.fileId, null);
          return file.fileId;
        } catch {
          if (get().scopeGeneration === gen) {
            set({
              busyAction: false,
              actionError: `Could not start a new private ${nounOf[kind]}.`,
            });
          }
          return null;
        }
      },

      importLibraryFiles: async (projectId = null) => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return 0;
        }
        const gen = state.scopeGeneration;
        const scope = state.scope;
        try {
          // No chat: the files go to the library only, never into a message draft.
          const answer = await api.pickStudioAttachments({ chatId: null, expectedScope: scope });
          if (get().scopeGeneration !== gen) {
            return 0;
          }
          if (!answer.ok) {
            set({ actionError: answer.message });
            return 0;
          }
          const fileIds = answer.data.flatMap((ref) =>
            ref.fileId === undefined ? [] : [ref.fileId],
          );
          if (projectId !== null) {
            for (const fileId of fileIds) {
              await api.moveStudioFileToProject({ fileId, projectId, expectedScope: scope });
            }
          }
          if (fileIds.length > 0 && get().scopeGeneration === gen) {
            await refreshLibraryFiles();
          }
          return fileIds.length;
        } catch {
          if (get().scopeGeneration === gen) {
            set({ actionError: "Could not import files right now. Try again." });
          }
          return 0;
        }
      },

      deleteLibraryFile: async (fileId) => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return false;
        }
        const gen = state.scopeGeneration;
        set({ busyAction: true, actionError: null });
        try {
          const answer = await api.deleteStudioLibraryFile({ fileId, expectedScope: state.scope });
          if (get().scopeGeneration !== gen) {
            return false;
          }
          if (!answer.ok) {
            set({ busyAction: false, actionError: answer.message });
            return false;
          }
          set((prev) => ({
            busyAction: false,
            libraryFiles: prev.libraryFiles.filter((entry) => entry.fileId !== fileId),
          }));
          reconcileLibraryUpserts([answer.data]);
          return true;
        } catch {
          if (get().scopeGeneration === gen) {
            set({ busyAction: false, actionError: "Could not delete this file. Try again." });
          }
          return false;
        }
      },

      deleteLibraryFiles: async (fileIds) => {
        const uniqueIds = Array.from(new Set(fileIds));
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null || uniqueIds.length === 0) {
          return [];
        }
        const gen = state.scopeGeneration;
        const scope = state.scope;
        set({ busyAction: true, actionError: null });
        const deletedIds: Array<string> = [];
        const deletedSet = new Set<string>();
        const upserts: Array<StudioLibraryFile> = [];
        let firstError: string | null = null;
        try {
          for (const fileId of uniqueIds) {
            if (get().scopeGeneration !== gen) {
              return deletedIds;
            }
            try {
              const answer = await api.deleteStudioLibraryFile({ fileId, expectedScope: scope });
              if (get().scopeGeneration !== gen) {
                return deletedIds;
              }
              if (answer.ok) {
                deletedIds.push(fileId);
                deletedSet.add(fileId);
                upserts.push(answer.data);
              } else if (firstError === null) {
                firstError = answer.message;
              }
            } catch {
              if (firstError === null) {
                firstError = "Some files could not be deleted. Try again.";
              }
            }
          }
          if (get().scopeGeneration === gen) {
            set((prev) => ({
              busyAction: false,
              libraryFiles: prev.libraryFiles.filter((entry) => !deletedSet.has(entry.fileId)),
              ...(firstError !== null ? { actionError: firstError } : {}),
            }));
            if (upserts.length > 0) {
              reconcileLibraryUpserts(upserts);
            }
          }
          return deletedIds;
        } catch {
          if (get().scopeGeneration === gen) {
            set({ busyAction: false, actionError: "Could not delete these files. Try again." });
          }
          return deletedIds;
        }
      },

      openFilesDrawer: (chatId) => {
        if (get().previewTarget !== null) {
          previewRequestSeq += 1;
          loadingLivePreviewTarget = null;
          set({
            previewTarget: null,
            previewState: { status: "idle" },
            previewDisclosure: null,
            diffPane: null,
            prPanelChatId: null,
            filesDrawerChatId: chatId,
          });
          return;
        }
        set({
          diffPane: null,
          prPanelChatId: null,
          filesDrawerChatId: chatId,
        });
      },

      closeFilesDrawer: () => {
        set({ filesDrawerChatId: null });
      },

      takeTitleFocus: (fileId) => {
        if (get().pendingTitleFocusFileId !== fileId) {
          return false;
        }
        set({ pendingTitleFocusFileId: null });
        return true;
      },

      takeTextFocus: (fileId) => {
        if (get().pendingTextFocusFileId !== fileId) {
          return false;
        }
        set({ pendingTextFocusFileId: null });
        return true;
      },

      patchDocument: async (
        request: StudioDocumentPatchRequest,
        docScope?: StudioScope,
      ): Promise<StudioDocumentIpcAnswer<StudioDocumentPatchResult>> => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return {
            ok: false,
            error: "not_signed_in",
            message: "Studio is not ready to save edits right now.",
          };
        }
        if (docScope !== undefined && !sameStudioScope(docScope, state.scope)) {
          return {
            ok: false,
            error: "scope_mismatch",
            message: "Active workspace changed while saving.",
          };
        }
        const gen = state.scopeGeneration;
        try {
          const answer = await api.patchStudioDocument({
            ...request,
            expectedScope: state.scope,
          });
          if (get().scopeGeneration !== gen) {
            // Saved in the workspace it was sent to: the editor must not hold
            // it again, and the now-active workspace's state is not its.
            if (answer.ok) {
              return answer;
            }
            return {
              ok: false,
              error: "scope_mismatch",
              message: "Active workspace changed while saving.",
            };
          }
          if (!answer.ok) {
            return answer;
          }
          const { file, version } = answer.data;
          // Update library metadata + live sheets or slides preview monotonically without flashing
          // a loading state and without ever touching `draftsByChat` or attachments.
          let updatedLivePreview = false;
          set((prev) => {
            const existingFile = prev.libraryFiles.find((f) => f.fileId === file.fileId);
            const existingVersions = prev.fileVersionsById[file.fileId];
            const currentPayload =
              prev.previewState.status === "ready" ? prev.previewState.payload : null;
            const highestKnownVersionNumber = existingVersions?.reduce(
              (max, v) => (v.versionNumber > max ? v.versionNumber : max),
              0,
            );
            const loadingNewerExternalVersion =
              loadingLivePreviewTarget?.fileId === file.fileId &&
              loadingLivePreviewTarget.startedVersionId !== null &&
              loadingLivePreviewTarget.startedVersionId !== file.latestVersionId &&
              loadingLivePreviewTarget.startedVersionId !== request.expectedBaseVersionId &&
              loadingLivePreviewTarget.startedVersionId !== currentPayload?.versionId;
            const libraryMovedAheadExternally =
              existingFile !== undefined &&
              existingFile.latestVersionId !== null &&
              existingFile.latestVersionId !== file.latestVersionId &&
              existingFile.latestVersionId !== request.expectedBaseVersionId &&
              existingFile.latestVersionId !== currentPayload?.versionId;
            const isStaleLibraryUpdate =
              libraryMovedAheadExternally ||
              loadingNewerExternalVersion ||
              (existingFile !== undefined &&
                existingFile.latestVersionId !== file.latestVersionId &&
                highestKnownVersionNumber !== undefined &&
                version.versionNumber < highestKnownVersionNumber);
            // Do not resurrect a file deleted mid-flight and do not regress a newer version.
            const nextLibraryFiles =
              existingFile === undefined || isStaleLibraryUpdate
                ? prev.libraryFiles
                : prev.libraryFiles.map((f) => (f.fileId === file.fileId ? file : f));
            const nextFileVersionsById =
              existingVersions !== undefined
                ? {
                    ...prev.fileVersionsById,
                    [file.fileId]: existingVersions.some((v) => v.versionId === version.versionId)
                      ? existingVersions
                      : [version, ...existingVersions].toSorted(
                          (a, b) => b.versionNumber - a.versionNumber,
                        ),
                  }
                : prev.fileVersionsById;
            const currentVersionNum = currentPayload?.versionNumber ?? 0;
            const isLivePreviewOfFile =
              !isStaleLibraryUpdate &&
              existingFile !== undefined &&
              prev.previewTarget?.fileId === file.fileId &&
              prev.previewTarget.versionNumber === null &&
              currentPayload !== null &&
              currentPayload.fileId === file.fileId &&
              version.versionNumber >= currentVersionNum;
            const unchangedPreview = {
              libraryFiles: nextLibraryFiles,
              fileVersionsById: nextFileVersionsById,
            };
            const nextPayload = isLivePreviewOfFile
              ? livePreviewPayloadAfterPatch(currentPayload, answer.data)
              : null;
            if (nextPayload === null) {
              return unchangedPreview;
            }
            updatedLivePreview = true;
            return { ...unchangedPreview, previewState: { status: "ready", payload: nextPayload } };
          });
          if (updatedLivePreview) {
            // Invalidate any stale in-flight preview read triggered by `library_file_upserted`.
            previewRequestSeq += 1;
            if (loadingLivePreviewTarget?.fileId === file.fileId) {
              loadingLivePreviewTarget = null;
            }
          }
          return answer;
        } catch {
          return {
            ok: false,
            error: "internal_error",
            message: "Could not save changes to this document right now.",
          };
        }
      },

      openSourceChat: async (chatId, options) => {
        const gen = get().scopeGeneration;
        set({ activeView: "chats" });
        await selectChat(chatId);
        if (get().scopeGeneration !== gen) {
          return;
        }
        if (options?.previewFileId !== undefined) {
          void openFilePreview(options.previewFileId, options.versionNumber ?? null);
        }
      },

      setFileSearchQuery: (query) => {
        if (get().fileSearchQuery === query) {
          return;
        }
        if (query.trim().length === 0) {
          searchRequestSeq += 1;
          set({
            fileSearchQuery: query,
            fileSearchResults: null,
            fileSearchLoading: false,
            fileSearchError: null,
          });
          return;
        }
        set({ fileSearchQuery: query });
      },

      setFileSearchFilter: (filter) => {
        if (get().fileSearchFilter === filter) {
          return;
        }
        set({ fileSearchFilter: filter });
        const currentQuery = get().fileSearchQuery;
        if (currentQuery.trim().length > 0) {
          void searchLibraryFiles(currentQuery, filter);
        }
      },

      searchLibraryFiles,

      exportDocumentToDownloads: async (fileId, format, versionNumber) => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return { ok: false, message: "Sign in and select a workspace to use Studio." };
        }
        const gen = state.scopeGeneration;
        const stillInScope = () => get().scopeGeneration === gen;
        // The preview the export starts from, which its warnings belong to.
        const startedTarget = state.previewTarget;
        set({ busyAction: true });
        try {
          const answer = await api.saveStudioDocumentExportToDownloads({
            fileId,
            format,
            ...(versionNumber !== undefined ? { versionNumber } : {}),
            expectedScope: state.scope,
          });
          if (!stillInScope()) {
            return { ok: false, message: "Active workspace changed. Please try again." };
          }
          if (!answer.ok) {
            set({ busyAction: false });
            return { ok: false, message: answer.message };
          }
          // Only while the preview the export started from is still open, keyed
          // to its version: an agent may save a newer one meanwhile.
          const openNow = get().previewTarget;
          const fromOpenPreview =
            startedTarget?.fileId === fileId &&
            openNow?.fileId === fileId &&
            openNow.versionNumber === startedTarget.versionNumber;
          const disclosure = fromOpenPreview
            ? exportDisclosure(
                fileId,
                startedTarget.versionNumber,
                answer.data.fileName,
                answer.data.warnings,
              )
            : null;
          set(
            disclosure !== null
              ? { busyAction: false, previewDisclosure: disclosure }
              : { busyAction: false },
          );
          // A PDF export keeps a copy beside the version: an open live deck
          // reloads in place, so its ⋯ menu offers the PDF copy at once.
          if (format === "pdf" && fromOpenPreview && startedTarget.versionNumber === null) {
            void openFilePreviewInternal(fileId, null, null, true);
          }
          return { ok: true, saved: answer.data };
        } catch {
          if (stillInScope()) {
            set({ busyAction: false });
          }
          return { ok: false, message: "Could not download this file." };
        }
      },

      showDocumentExport: async (exportId) => {
        await getApi()?.showStudioDocumentExport({ exportId });
      },
    },
  };
};
