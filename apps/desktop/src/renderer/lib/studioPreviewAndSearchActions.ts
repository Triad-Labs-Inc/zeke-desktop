import type { StudioLibraryFile, StudioLibraryFileFilter } from "@zeke/shared";
import { studioFileKindForPath } from "@zeke/shared/studioFileUrls";
import type { StoreApi } from "zustand/vanilla";
import type {
  StudioApiProvider,
  StudioFilesUiFilter,
  StudioStoreActions,
  StudioStoreSlice,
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

export const createStudioPreviewAndSearchActions = (
  deps: StudioPreviewAndSearchActionsDeps,
): {
  readonly actions: Pick<
    StudioStoreActions,
    | "setActiveView"
    | "openFilePreview"
    | "closeFilePreview"
    | "revealLibraryFile"
    | "saveLibraryFileCopy"
    | "saveDocumentExport"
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

  const openFilePreviewInternal = async (
    fileId: string,
    versionNumber: number | null,
    retriedForVersionId: string | null,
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
    set({
      previewTarget: { fileId, versionNumber: targetVersion },
      previewState: { status: "loading", fileId, versionNumber: targetVersion },
    });

    if (!(fileId in state.fileVersionsById)) {
      void listFileVersions(fileId);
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
        set({
          previewState: {
            status: "error",
            fileId,
            versionNumber: targetVersion,
            code: answer.error,
            message: answer.message,
          },
        });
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
          void openFilePreviewInternal(fileId, null, activeMeta.latestVersionId);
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
      if (prev.previewTarget !== null) {
        const active = activeById.get(prev.previewTarget.fileId);
        if (active === undefined) {
          closedPreview = true;
          nextPreviewTarget = null;
          nextPreviewState = { status: "idle" };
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
            }
          }
        }
      }

      if (
        nextSearchResults === prev.fileSearchResults &&
        nextPreviewTarget === prev.previewTarget &&
        nextPreviewState === prev.previewState
      ) {
        return prev;
      }

      return {
        ...(nextSearchResults !== prev.fileSearchResults
          ? { fileSearchResults: nextSearchResults }
          : {}),
        ...(nextPreviewTarget !== prev.previewTarget ? { previewTarget: nextPreviewTarget } : {}),
        ...(nextPreviewState !== prev.previewState ? { previewState: nextPreviewState } : {}),
      };
    });

    if (closedPreview) {
      loadingLivePreviewTarget = null;
      previewRequestSeq += 1;
    } else {
      if (refreshLivePreviewFileId !== null) {
        void openFilePreview(refreshLivePreviewFileId, null);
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
      if (prev.previewTarget !== null) {
        if (deletedIds.has(prev.previewTarget.fileId)) {
          closedPreview = true;
          nextPreviewTarget = null;
          nextPreviewState = { status: "idle" };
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
              }
            }
          }
        }
      }

      if (
        nextSearchResults === prev.fileSearchResults &&
        nextPreviewTarget === prev.previewTarget &&
        nextPreviewState === prev.previewState
      ) {
        return prev;
      }

      return {
        ...(nextSearchResults !== prev.fileSearchResults
          ? { fileSearchResults: nextSearchResults }
          : {}),
        ...(nextPreviewTarget !== prev.previewTarget ? { previewTarget: nextPreviewTarget } : {}),
        ...(nextPreviewState !== prev.previewState ? { previewState: nextPreviewState } : {}),
      };
    });

    if (closedPreview) {
      loadingLivePreviewTarget = null;
      previewRequestSeq += 1;
    } else {
      if (refreshLivePreviewFileId !== null) {
        void openFilePreview(refreshLivePreviewFileId, null);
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

      closeFilePreview: () => {
        previewRequestSeq += 1;
        set({
          previewTarget: null,
          previewState: { status: "idle" },
        });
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

      saveDocumentExport: async (fileId, format, versionNumber) => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return false;
        }
        const gen = state.scopeGeneration;
        set({ busyAction: true, actionError: null });
        try {
          const answer = await api.saveStudioDocumentExport({
            fileId,
            format,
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
          // Native slides PDF export caches a verified companion PDF for this version;
          // silently refresh the ready preview in place (without flashing a loader) so
          // the `Slides | PDF` switcher appears immediately while preserving slide state.
          if (format === "pdf") {
            const openState = get();
            const openTarget = openState.previewTarget;
            const targetVersion = versionNumber ?? null;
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
    },
  };
};
