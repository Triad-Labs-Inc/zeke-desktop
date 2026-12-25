import type {
  StudioChat,
  StudioLibraryFile,
  StudioPermissionMode,
  StudioProject,
  StudioScope,
} from "@zeke/shared";
import type { StoreApi } from "zustand/vanilla";
import type {
  StudioAnswer,
  StudioChatSummary,
  StudioDeleteChatOptions,
  StudioZekeApi,
} from "../../studioIpc.ts";
import { clampPermissionModeForProvider, writeDefaultPermissionMode } from "./studioModels.ts";
import { withoutVanishedDrafts } from "./studioNewThreadDrafts.ts";
import { upsertStudioProject } from "./studioPatches.ts";
import { studioSettledPage, withSettledRead } from "./studioSettled.ts";
import {
  newChatPermissionMode,
  type StudioStoreActions,
  type StudioStoreSlice,
} from "./studioStoreTypes.ts";

/**
 * Projects, the sidebar's scope and Settled drawer, thread renames and
 * moves, and Settings › Studio for Studio's scoped store. Main also sends
 * each change as a scope patch; applying the answer here too keeps the
 * window right when the patch and the answer arrive in either order.
 */

type OrganizeActionKeys =
  | "selectProject"
  | "openProjectHome"
  | "setSidebarPane"
  | "openSettled"
  | "refreshSettled"
  | "countSettled"
  | "closeSettled"
  | "createProject"
  | "updateProject"
  | "archiveProject"
  | "renameChat"
  | "reopenChat"
  | "deleteSettledChat"
  | "moveChatToProject"
  | "moveFileToProject"
  | "moveFilesToProject"
  | "updateStudioSettings"
  | "setDefaultPermissionMode";

export interface StudioOrganizeDeps {
  readonly getApi: () => StudioZekeApi | undefined;
  readonly get: () => StudioStoreSlice;
  readonly set: StoreApi<StudioStoreSlice>["setState"];
  readonly runScopedAction: <T>(options: {
    readonly busy?: boolean;
    readonly fallbackError: string;
    readonly run: (api: StudioZekeApi, scope: StudioScope) => Promise<StudioAnswer<T>>;
    readonly onSuccess?: (data: T) => void;
  }) => Promise<void>;
  /** Resolves `true` only when Main deleted the chat in the scope it started in. */
  readonly deleteChat: (chatId: string, options?: StudioDeleteChatOptions) => Promise<boolean>;
  readonly syncMainVisibility: () => void;
  readonly onResetHandoff: () => void;
}

/** Puts a changed chat into the sidebar's summaries and its open page, if any. */
export const withChatChanged = (
  state: StudioStoreSlice,
  chat: StudioChat,
): Partial<StudioStoreSlice> => {
  const index = state.chats.findIndex((entry) => entry.chat.chatId === chat.chatId);
  let chats = state.chats;
  if (chat.status !== "active") {
    chats = index === -1 ? chats : chats.filter((entry) => entry.chat.chatId !== chat.chatId);
  } else if (index === -1) {
    const summary: StudioChatSummary = {
      chat,
      activeRunStatus: null,
      pendingApprovalCount: 0,
      hasInterruptedRun: false,
    };
    chats = [summary, ...chats];
  } else {
    const next = chats.slice();
    next[index] = { ...next[index]!, chat };
    chats = next;
  }
  const page = state.chatPages[chat.chatId];
  return {
    chats,
    ...(page !== undefined
      ? { chatPages: { ...state.chatPages, [chat.chatId]: { ...page, chat } } }
      : {}),
  };
};

const withFileChanged = (
  files: ReadonlyArray<StudioLibraryFile>,
  file: StudioLibraryFile,
): ReadonlyArray<StudioLibraryFile> =>
  files.some((entry) => entry.fileId === file.fileId)
    ? files.map((entry) => (entry.fileId === file.fileId ? file : entry))
    : [file, ...files];

export const createStudioOrganizeActions = (
  deps: StudioOrganizeDeps,
): Pick<StudioStoreActions, OrganizeActionKeys> => {
  const { getApi, get, set, runScopedAction, syncMainVisibility } = deps;

  /** A failure is told only in the drawer, where the person asked for the list. */
  const settledError = (message: string): Partial<StudioStoreSlice> =>
    get().sidebarMode === "settled" ? { actionError: message } : {};

  // Main answers in the order it is asked, so each answer is newer than what the window knows.
  const loadSettled: StudioStoreActions["refreshSettled"] = async (view = {}) => {
    const api = getApi();
    const state = get();
    if (api === undefined || state.scope === null) {
      return null;
    }
    const gen = state.scopeGeneration;
    const limit = view.limit ?? studioSettledPage;
    set({ settledLoading: true });
    try {
      const answer = await api.listArchivedStudioChats(state.scope, { ...view, limit: limit + 1 });
      if (get().scopeGeneration !== gen) {
        return null;
      }
      if (!answer.ok) {
        set({ settledLoading: false, ...settledError(answer.message) });
        return null;
      }
      const hasMore = answer.data.length > limit;
      set((prev) => ({
        settledChats: withSettledRead(
          prev.settledChats ?? [],
          answer.data.slice(0, limit),
          view,
          hasMore,
        ),
        settledLoading: false,
      }));
      return { hasMore };
    } catch {
      if (get().scopeGeneration === gen) {
        set({ settledLoading: false, ...settledError("Could not load settled threads.") });
      }
      return null;
    }
  };

  const openProjectHome = (projectId: string) => {
    deps.onResetHandoff();
    set((prev) => ({
      selectedProjectId: projectId,
      activeView: "project",
      selectedChatId: null,
      newChatProjectId: projectId,
      newChatCodebaseId: null,
      newChatExecutionMode: "project_only",
      // Project Home starts a new thread, so a chat's own mode must not carry over.
      selectedPermissionMode: newChatPermissionMode(prev),
      selectionFromChatTarget: false,
      sidebarMode: "active",
      pendingHandoff: null,
      loadingHandoffPreview: false,
      actionError: null,
      selectionEpoch: prev.selectionEpoch + 1,
    }));
    syncMainVisibility();
  };

  return {
    selectProject: (projectId) => {
      if (projectId === null) {
        set((prev) => ({
          selectedProjectId: null,
          sidebarPane: "threads",
          ...(prev.selectedChatId === null
            ? {
                newChatProjectId: null,
                newChatCodebaseId: null,
                newChatExecutionMode: "project_only" as const,
                selectedPermissionMode: newChatPermissionMode(prev),
              }
            : {}),
          ...(prev.activeView === "project" ? { activeView: "chats" as const } : {}),
        }));
        return;
      }
      if (!get().projects.some((project) => project.projectId === projectId)) {
        return;
      }
      set({ sidebarPane: "threads" });
      openProjectHome(projectId);
    },

    openProjectHome: (projectId) => {
      if (get().projects.some((project) => project.projectId === projectId)) {
        openProjectHome(projectId);
      }
    },

    setSidebarPane: (pane) => {
      if (get().sidebarPane !== pane) {
        set({ sidebarPane: pane });
      }
    },

    openSettled: () => {
      set({ sidebarMode: "settled" });
    },

    refreshSettled: loadSettled,

    countSettled: async (projectId) => {
      const { scope, scopeGeneration } = get();
      if (scope === null) {
        return null;
      }
      const answer = await getApi()
        ?.countArchivedStudioChats(projectId, scope)
        .catch(() => undefined);
      return answer?.ok === true && get().scopeGeneration === scopeGeneration ? answer.data : null;
    },

    closeSettled: () => {
      set({ sidebarMode: "active" });
    },

    createProject: async (input) => {
      let created: StudioProject | null = null;
      await runScopedAction({
        busy: true,
        fallbackError: "Could not create this project.",
        run: (api, scope) => api.createStudioProject({ ...input, expectedScope: scope }),
        onSuccess: (project) => {
          created = project;
          set((prev) => ({ projects: upsertStudioProject(prev.projects, project) }));
        },
      });
      if (created !== null) {
        set({ sidebarPane: "threads" });
        openProjectHome((created as StudioProject).projectId);
      }
      return created;
    },

    updateProject: async (projectId, patch) => {
      let saved = false;
      await runScopedAction({
        fallbackError: "Could not save this project.",
        run: (api, scope) => api.updateStudioProject({ projectId, ...patch, expectedScope: scope }),
        onSuccess: (project) => {
          saved = true;
          set((prev) => ({ projects: upsertStudioProject(prev.projects, project) }));
        },
      });
      return saved;
    },

    archiveProject: async (projectId) => {
      await runScopedAction({
        busy: true,
        fallbackError: "Could not archive this project.",
        run: (api, scope) => api.archiveStudioProject(projectId, scope),
        onSuccess: (project) => {
          set((prev) => ({
            projects: upsertStudioProject(prev.projects, project),
            ...withoutVanishedDrafts(prev, upsertStudioProject(prev.projects, project)),
            codebases: prev.codebases.filter((codebase) => codebase.projectId !== projectId),
            ...(prev.selectedProjectId === projectId
              ? {
                  selectedProjectId: null,
                  sidebarPane: "threads" as const,
                  ...(prev.activeView === "project" ? { activeView: "chats" as const } : {}),
                }
              : {}),
            ...(prev.newChatProjectId === projectId
              ? {
                  newChatProjectId: null,
                  newChatCodebaseId: null,
                  newChatExecutionMode: "project_only" as const,
                }
              : {}),
          }));
        },
      });
    },

    renameChat: async (chatId, title) => {
      const trimmed = title.trim();
      if (trimmed.length === 0) {
        return false;
      }
      let renamed = false;
      await runScopedAction({
        fallbackError: "Could not rename this thread.",
        run: (api, scope) => api.renameStudioChat({ chatId, title: trimmed, expectedScope: scope }),
        onSuccess: (chat) => {
          renamed = true;
          set((prev) => ({
            ...withChatChanged(prev, chat),
            ...(prev.settledChats !== null
              ? {
                  settledChats: prev.settledChats.map((entry) =>
                    entry.chatId === chat.chatId ? chat : entry,
                  ),
                }
              : {}),
          }));
        },
      });
      return renamed;
    },

    reopenChat: async (chatId) => {
      await runScopedAction({
        busy: true,
        fallbackError: "Could not reopen this thread.",
        run: (api, scope) => api.reopenStudioChat(chatId, scope),
        onSuccess: (chat) => {
          set((prev) => ({
            ...withChatChanged(prev, chat),
            settledChats:
              prev.settledChats?.filter((entry) => entry.chatId !== chatId) ?? prev.settledChats,
          }));
        },
      });
    },

    deleteSettledChat: async (chatId, options) => {
      const gen = get().scopeGeneration;
      const deleted = await deps.deleteChat(chatId, options);
      if (!deleted || get().scopeGeneration !== gen) {
        return;
      }
      set((prev) => ({
        settledChats:
          prev.settledChats?.filter((entry) => entry.chatId !== chatId) ?? prev.settledChats,
      }));
    },

    moveChatToProject: async (chatId, projectId) => {
      await runScopedAction({
        fallbackError: "Could not move this thread.",
        run: (api, scope) =>
          api.moveStudioChatToProject({ chatId, projectId, expectedScope: scope }),
        onSuccess: (chat) => {
          set((prev) => withChatChanged(prev, chat));
        },
      });
    },

    moveFileToProject: async (fileId, projectId) => {
      await runScopedAction({
        fallbackError: "Could not move this file.",
        run: (api, scope) =>
          api.moveStudioFileToProject({ fileId, projectId, expectedScope: scope }),
        onSuccess: (file) => {
          set((prev) => ({ libraryFiles: withFileChanged(prev.libraryFiles, file) }));
        },
      });
    },

    moveFilesToProject: async (fileIds, projectId) => {
      const uniqueIds = Array.from(new Set(fileIds));
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null || uniqueIds.length === 0) {
        return [];
      }
      const gen = state.scopeGeneration;
      const scope = state.scope;
      set({ busyAction: true, actionError: null });
      const movedIds: Array<string> = [];
      let firstError: string | null = null;
      try {
        for (const fileId of uniqueIds) {
          if (get().scopeGeneration !== gen) {
            return movedIds;
          }
          try {
            const answer = await api.moveStudioFileToProject({
              fileId,
              projectId,
              expectedScope: scope,
            });
            if (get().scopeGeneration !== gen) {
              return movedIds;
            }
            if (answer.ok) {
              movedIds.push(fileId);
              // Update only if still live in the store so a concurrent deletion is never resurrected.
              set((prev) =>
                prev.libraryFiles.some((entry) => entry.fileId === answer.data.fileId)
                  ? { libraryFiles: withFileChanged(prev.libraryFiles, answer.data) }
                  : prev,
              );
            } else if (firstError === null) {
              firstError = answer.message;
            }
          } catch {
            if (firstError === null) {
              firstError = "Some files could not be moved. Try again.";
            }
          }
        }
        if (get().scopeGeneration === gen) {
          set({
            busyAction: false,
            ...(firstError !== null ? { actionError: firstError } : {}),
          });
        }
        return movedIds;
      } catch {
        if (get().scopeGeneration === gen) {
          set({ busyAction: false, actionError: "Could not move these files. Try again." });
        }
        return movedIds;
      }
    },

    updateStudioSettings: async (patch) => {
      let saved = false;
      await runScopedAction({
        fallbackError: "Could not save Studio settings.",
        run: (api, scope) => api.updateStudioSettings({ ...patch, expectedScope: scope }),
        onSuccess: (settings) => {
          saved = true;
          set({ studioSettings: settings });
        },
      });
      return saved;
    },

    setDefaultPermissionMode: (requested: StudioPermissionMode) => {
      const state = get();
      writeDefaultPermissionMode(requested, state.scope);
      set((prev) => {
        if (prev.selectedChatId !== null) {
          return { defaultPermissionMode: requested };
        }
        // A new-thread draft follows the sticky default, as far as its harness allows.
        const mode = clampPermissionModeForProvider(
          requested,
          prev.selectedProvider,
          prev.capabilities,
        );
        return {
          defaultPermissionMode: requested,
          selectedPermissionMode: mode,
          selectionEpoch: prev.selectionEpoch + 1,
        };
      });
    },
  };
};
