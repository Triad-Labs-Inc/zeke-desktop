import type {
  StudioAttachmentRef,
  StudioChat,
  StudioLibraryFile,
  StudioLibraryFileVersion,
} from "@zeke/shared";
import type { StoreApi } from "zustand/vanilla";
import type { StudioRestoreLibraryFileVersionResult } from "../../studioIpc.ts";
import { pruneFileCachesForLibraryFiles } from "./studioPatches.ts";
import { activeProjectIdOf } from "./studioProjects.ts";
import {
  draftKeyOf,
  newChatPermissionMode,
  type StudioApiProvider,
  type StudioStoreActions,
  type StudioStoreSlice,
} from "./studioStoreTypes.ts";

/**
 * Attachment import, pending composer attachment chips, scope library refresh,
 * and "Start new chat with file" actions for Studio's Zustand store.
 * Plain TypeScript — ZERO Effect imports.
 */

export const studioMaxPendingAttachments = 32;

export const mergeAttachments = (
  existing: ReadonlyArray<StudioAttachmentRef>,
  incoming: ReadonlyArray<StudioAttachmentRef>,
): {
  readonly merged: ReadonlyArray<StudioAttachmentRef>;
  readonly added: ReadonlyArray<StudioAttachmentRef>;
  readonly skippedNames: ReadonlyArray<string>;
} => {
  if (incoming.length === 0) {
    return { merged: existing, added: [], skippedNames: [] };
  }
  const seen = new Set(existing.map((item) => item.fileId ?? item.relativePath));
  const next = existing.slice();
  const added: Array<StudioAttachmentRef> = [];
  const skippedNames: Array<string> = [];
  for (const att of incoming) {
    const key = att.fileId ?? att.relativePath;
    if (seen.has(key)) {
      continue;
    }
    if (next.length >= studioMaxPendingAttachments) {
      skippedNames.push(att.name);
      continue;
    }
    seen.add(key);
    next.push(att);
    added.push(att);
  }
  return { merged: next, added, skippedNames };
};

export const formatAttachmentLimitNotice = (skippedNames: ReadonlyArray<string>): string => {
  const preview = skippedNames.slice(0, 3).join(", ");
  const extra = skippedNames.length > 3 ? ` (+${skippedNames.length - 3} more)` : "";
  return `At most ${studioMaxPendingAttachments} files can be attached per message. Not added: ${preview}${extra}.`;
};

const upsertLibraryFile = (
  files: ReadonlyArray<StudioLibraryFile>,
  incoming: StudioLibraryFile,
): ReadonlyArray<StudioLibraryFile> => {
  const next = [incoming, ...files.filter((f) => f.fileId !== incoming.fileId)];
  next.sort((a, b) => {
    const cmp = b.updatedAt.localeCompare(a.updatedAt);
    return cmp !== 0 ? cmp : a.fileId.localeCompare(b.fileId);
  });
  return next;
};

const shouldCacheFileVersions = (
  prev: StudioStoreSlice,
  fileId: string,
  versions: ReadonlyArray<StudioLibraryFileVersion>,
  hadActiveFileAtStart: boolean,
): boolean => {
  const activeFile = prev.libraryFiles.find((file) => file.fileId === fileId);
  if (activeFile === undefined) {
    return !hadActiveFileAtStart;
  }
  if (activeFile.deletedAt !== null) {
    return false;
  }
  if (activeFile.latestVersionId !== null) {
    return versions[0]?.versionId === activeFile.latestVersionId;
  }
  return true;
};

export interface StudioFileStoreActionsDeps {
  readonly getApi: StudioApiProvider;
  readonly get: () => StudioStoreSlice;
  readonly set: StoreApi<StudioStoreSlice>["setState"];
  readonly syncMainVisibility: () => void;
  readonly fetchChatPage: (chatId: string, forceReset: boolean) => Promise<boolean>;
  readonly onResetHandoff: () => void;
  readonly onFileRestored?: (fileId: string) => void;
  readonly onLibraryFilesReconciled?: (files: ReadonlyArray<StudioLibraryFile>) => void;
}

export const createStudioFileStoreActions = (
  deps: StudioFileStoreActionsDeps,
): Pick<
  StudioStoreActions,
  | "pickAttachments"
  | "importAttachments"
  | "removePendingAttachment"
  | "refreshLibraryFiles"
  | "startNewChatWithFile"
  | "listFileVersions"
  | "restoreFileVersion"
  | "openLibraryFile"
> => {
  const {
    getApi,
    get,
    set,
    syncMainVisibility,
    fetchChatPage,
    onResetHandoff,
    onFileRestored,
    onLibraryFilesReconciled,
  } = deps;
  const fileVersionRequestSeq = new Map<string, number>();

  const nextFileVersionSeq = (fileId: string): number => {
    const next = (fileVersionRequestSeq.get(fileId) ?? 0) + 1;
    fileVersionRequestSeq.set(fileId, next);
    return next;
  };

  /** Adds to the message box the files were picked in, even when another is open by now. */
  const appendPendingAttachments = (
    { selectedChatId, newChatProjectId }: StudioStoreSlice,
    attachments: ReadonlyArray<StudioAttachmentRef>,
  ): ReadonlyArray<StudioAttachmentRef> => {
    if (attachments.length === 0) {
      return [];
    }
    const key = draftKeyOf(selectedChatId, activeProjectIdOf(newChatProjectId, get().projects));
    let addedResult: ReadonlyArray<StudioAttachmentRef> = [];
    set((prev) => {
      const { merged, added, skippedNames } = mergeAttachments(
        prev.pendingAttachmentsByChat[key] ?? [],
        attachments,
      );
      addedResult = added;
      return {
        pendingAttachmentsByChat: {
          ...prev.pendingAttachmentsByChat,
          [key]: merged,
        },
        actionError: skippedNames.length > 0 ? formatAttachmentLimitNotice(skippedNames) : null,
      };
    });
    return addedResult;
  };

  return {
    pickAttachments: async () => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return [];
      }
      const gen = state.scopeGeneration;
      try {
        const answer = await api.pickStudioAttachments({
          chatId: state.selectedChatId,
          expectedScope: state.scope,
        });
        if (get().scopeGeneration !== gen) {
          return [];
        }
        if (!answer.ok) {
          set({ actionError: answer.message });
          return [];
        }
        return appendPendingAttachments(state, answer.data);
      } catch {
        if (get().scopeGeneration === gen) {
          set({ actionError: "Could not attach files right now. Try again." });
        }
        return [];
      }
    },

    importAttachments: async (files) => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null || files.length === 0) {
        return [];
      }
      const gen = state.scopeGeneration;
      try {
        const answer = await api.importStudioAttachments({
          chatId: state.selectedChatId,
          files,
          expectedScope: state.scope,
        });
        if (get().scopeGeneration !== gen) {
          return [];
        }
        if (!answer.ok) {
          set({ actionError: answer.message });
          return [];
        }
        return appendPendingAttachments(state, answer.data);
      } catch {
        if (get().scopeGeneration === gen) {
          set({ actionError: "Could not import attached files. Try again." });
        }
        return [];
      }
    },

    removePendingAttachment: (chatId, relativePath) => {
      const key = draftKeyOf(chatId, get().newChatProjectId);
      set((prev) => {
        const existing = prev.pendingAttachmentsByChat[key];
        if (existing === undefined || existing.length === 0) {
          return prev;
        }
        const filtered = existing.filter((att) => att.relativePath !== relativePath);
        if (filtered.length === existing.length) {
          return prev;
        }
        return {
          pendingAttachmentsByChat: {
            ...prev.pendingAttachmentsByChat,
            [key]: filtered,
          },
        };
      });
    },

    refreshLibraryFiles: async () => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return;
      }
      const gen = state.scopeGeneration;
      try {
        const answer = await api.listStudioLibraryFiles({ expectedScope: state.scope });
        if (get().scopeGeneration !== gen) {
          return;
        }
        if (answer.ok) {
          set((prev) => ({
            libraryFiles: answer.data,
            ...pruneFileCachesForLibraryFiles(
              answer.data,
              prev.fileVersionsById,
              prev.renameAmbiguitiesByFileId,
            ),
          }));
          onLibraryFilesReconciled?.(answer.data);
        }
      } catch {
        // Best-effort refresh; existing library state remains intact.
      }
    },

    startNewChatWithFile: async (fileId): Promise<StudioChat | null> => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return null;
      }
      const gen = state.scopeGeneration;
      set({ busyAction: true, actionError: null });
      try {
        const answer = await api.startNewStudioChatWithFile({
          fileId,
          expectedScope: state.scope,
        });
        if (get().scopeGeneration !== gen) {
          return null;
        }
        if (!answer.ok) {
          set({ busyAction: false, actionError: answer.message });
          return null;
        }
        const { chat, attachment } = answer.data;
        onResetHandoff();
        set((prev) => ({
          busyAction: false,
          actionError: null,
          activeView: "chats",
          selectedChatId: chat.chatId,
          selectedPermissionMode: newChatPermissionMode(prev),
          selectionEpoch: prev.selectionEpoch + 1,
          pendingHandoff: null,
          loadingHandoffPreview: false,
          pendingAttachmentsByChat: {
            ...prev.pendingAttachmentsByChat,
            [chat.chatId]: [attachment],
          },
        }));
        syncMainVisibility();
        await fetchChatPage(chat.chatId, false);
        return chat;
      } catch {
        if (get().scopeGeneration === gen) {
          set({
            busyAction: false,
            actionError: "Could not start a new conversation with this file. Try again.",
          });
        }
        return null;
      }
    },

    listFileVersions: async (fileId): Promise<ReadonlyArray<StudioLibraryFileVersion>> => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return [];
      }
      const gen = state.scopeGeneration;
      const reqSeq = nextFileVersionSeq(fileId);
      const hadActiveFileAtStart = state.libraryFiles.some(
        (file) => file.fileId === fileId && file.deletedAt === null,
      );
      try {
        const answer = await api.listStudioLibraryFileVersions({
          fileId,
          expectedScope: state.scope,
        });
        if (get().scopeGeneration !== gen || fileVersionRequestSeq.get(fileId) !== reqSeq) {
          return [];
        }
        if (!answer.ok) {
          set({ actionError: answer.message });
          return [];
        }
        set((prev) =>
          shouldCacheFileVersions(prev, fileId, answer.data, hadActiveFileAtStart)
            ? {
                fileVersionsById: {
                  ...prev.fileVersionsById,
                  [fileId]: answer.data,
                },
              }
            : prev,
        );
        return answer.data;
      } catch {
        if (get().scopeGeneration === gen && fileVersionRequestSeq.get(fileId) === reqSeq) {
          set({ actionError: "Could not load file version history. Try again." });
        }
        return [];
      }
    },

    restoreFileVersion: async (
      fileId,
      versionNumber,
    ): Promise<StudioRestoreLibraryFileVersionResult | null> => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return null;
      }
      const gen = state.scopeGeneration;
      const scope = state.scope;
      set({ busyAction: true, actionError: null });
      try {
        const answer = await api.restoreStudioLibraryFileVersion({
          fileId,
          versionNumber,
          expectedScope: scope,
        });
        if (get().scopeGeneration !== gen) {
          return null;
        }
        if (!answer.ok) {
          set({ busyAction: false, actionError: answer.message });
          return null;
        }
        const restored = answer.data;
        const refreshSeq = nextFileVersionSeq(fileId);
        set((prev) => {
          let nextAmbiguities = prev.renameAmbiguitiesByFileId;
          if (fileId in prev.renameAmbiguitiesByFileId) {
            const copy = { ...prev.renameAmbiguitiesByFileId };
            delete copy[fileId];
            nextAmbiguities = copy;
          }
          let nextVersions = prev.fileVersionsById;
          if (fileId in prev.fileVersionsById) {
            const copy = { ...prev.fileVersionsById };
            delete copy[fileId];
            nextVersions = copy;
          }
          return {
            busyAction: false,
            actionError: null,
            libraryFiles: upsertLibraryFile(prev.libraryFiles, restored.file),
            fileVersionsById: nextVersions,
            renameAmbiguitiesByFileId: nextAmbiguities,
          };
        });
        const refreshed = await api
          .listStudioLibraryFileVersions({ fileId, expectedScope: scope })
          .catch(() => null);
        if (
          refreshed !== null &&
          refreshed.ok &&
          get().scopeGeneration === gen &&
          fileVersionRequestSeq.get(fileId) === refreshSeq
        ) {
          set((prev) =>
            shouldCacheFileVersions(prev, fileId, refreshed.data, true)
              ? {
                  fileVersionsById: {
                    ...prev.fileVersionsById,
                    [fileId]: refreshed.data,
                  },
                }
              : prev,
          );
        }
        if (get().scopeGeneration === gen && get().previewTarget?.fileId === fileId) {
          onFileRestored?.(fileId);
        }
        return restored;
      } catch {
        if (get().scopeGeneration === gen) {
          set({
            busyAction: false,
            actionError: "Could not restore this file version. Try again.",
          });
        }
        return null;
      }
    },

    openLibraryFile: async (fileId, versionNumber): Promise<boolean> => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return false;
      }
      const gen = state.scopeGeneration;
      try {
        const answer = await api.openStudioLibraryFile({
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
        return true;
      } catch {
        if (get().scopeGeneration === gen) {
          set({ actionError: "Could not open this file right now. Try again." });
        }
        return false;
      }
    },
  };
};
