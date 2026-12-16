import type { StudioAttachmentRef, StudioChat } from "@zeke/shared";
import type { StoreApi } from "zustand/vanilla";
import {
  draftKeyOf,
  type StudioApiProvider,
  type StudioStoreActions,
  type StudioStoreSlice,
} from "./studioStoreTypes.ts";

/**
 * Attachment import, pending composer attachment chips, scope library refresh,
 * and "Start new chat with file" actions for Studio's Zustand store.
 * Plain TypeScript — ZERO Effect imports.
 */

const mergeAttachments = (
  existing: ReadonlyArray<StudioAttachmentRef>,
  incoming: ReadonlyArray<StudioAttachmentRef>,
): ReadonlyArray<StudioAttachmentRef> => {
  if (incoming.length === 0) {
    return existing;
  }
  const seen = new Set(existing.map((item) => item.fileId ?? item.relativePath));
  const next = existing.slice();
  for (const att of incoming) {
    const key = att.fileId ?? att.relativePath;
    if (!seen.has(key)) {
      seen.add(key);
      next.push(att);
    }
  }
  return next;
};

export interface StudioFileStoreActionsDeps {
  readonly getApi: StudioApiProvider;
  readonly get: () => StudioStoreSlice;
  readonly set: StoreApi<StudioStoreSlice>["setState"];
  readonly syncMainVisibility: () => void;
  readonly fetchChatPage: (chatId: string, forceReset: boolean) => Promise<boolean>;
  readonly onResetHandoff: () => void;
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
> => {
  const { getApi, get, set, syncMainVisibility, fetchChatPage, onResetHandoff } = deps;

  const appendPendingAttachments = (
    chatId: string | null,
    attachments: ReadonlyArray<StudioAttachmentRef>,
  ) => {
    if (attachments.length === 0) {
      return;
    }
    const key = draftKeyOf(chatId);
    set((prev) => ({
      pendingAttachmentsByChat: {
        ...prev.pendingAttachmentsByChat,
        [key]: mergeAttachments(prev.pendingAttachmentsByChat[key] ?? [], attachments),
      },
      actionError: null,
    }));
  };

  return {
    pickAttachments: async () => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return [];
      }
      const gen = state.scopeGeneration;
      const targetChatId = state.selectedChatId;
      try {
        const answer = await api.pickStudioAttachments({
          chatId: targetChatId,
          expectedScope: state.scope,
        });
        if (get().scopeGeneration !== gen) {
          return [];
        }
        if (!answer.ok) {
          set({ actionError: answer.message });
          return [];
        }
        appendPendingAttachments(targetChatId, answer.data);
        return answer.data;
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
      const targetChatId = state.selectedChatId;
      try {
        const answer = await api.importStudioAttachments({
          chatId: targetChatId,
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
        appendPendingAttachments(targetChatId, answer.data);
        return answer.data;
      } catch {
        if (get().scopeGeneration === gen) {
          set({ actionError: "Could not import attached files. Try again." });
        }
        return [];
      }
    },

    removePendingAttachment: (chatId, relativePath) => {
      const key = draftKeyOf(chatId);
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
          set({ libraryFiles: answer.data });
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
          selectedChatId: chat.chatId,
          selectedPermissionMode: "supervised",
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
  };
};
