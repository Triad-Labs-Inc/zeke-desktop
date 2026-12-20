import type { StudioScope } from "@zeke/shared";
import type { StoreApi } from "zustand/vanilla";
import type { StudioAnswer, StudioZekeApi } from "../../studioIpc.ts";
import { withChatChanged } from "./studioOrganizeActions.ts";
import { upsertStudioCodebase } from "./studioPatches.ts";
import type {
  StudioCodebaseResult,
  StudioStoreActions,
  StudioStoreSlice,
} from "./studioStoreTypes.ts";

/**
 * Folders attached to projects, and which one a thread works in. Unlike the
 * other organize actions these answer their outcome, so the Attach codebase
 * drawer can say what went wrong next to the choice that caused it.
 */

type CodebaseActionKeys =
  | "pickCodebaseFolder"
  | "attachProjectCodebase"
  | "updateProjectCodebase"
  | "detachProjectCodebase"
  | "setExecutionTarget"
  | "inspectChatWorktree"
  | "openChatInTerminal"
  | "openChatInEditor"
  | "revealChatFolder";

export interface StudioCodebaseDeps {
  readonly getApi: () => StudioZekeApi | undefined;
  readonly get: () => StudioStoreSlice;
  readonly set: StoreApi<StudioStoreSlice>["setState"];
}

const notReady: StudioCodebaseResult<never> = {
  ok: false,
  message: "Studio isn't ready yet. Try again in a moment.",
};

export const createStudioCodebaseActions = (
  deps: StudioCodebaseDeps,
): Pick<StudioStoreActions, CodebaseActionKeys> => {
  const { getApi, get, set } = deps;

  /** Runs one call in the current scope; a scope switch mid-call drops its answer. */
  const call = async <T>(
    fallback: string,
    run: (api: StudioZekeApi, scope: StudioScope) => Promise<StudioAnswer<T>>,
    onSuccess?: (data: T) => void,
  ): Promise<StudioCodebaseResult<T>> => {
    const api = getApi();
    const state = get();
    if (api === undefined || state.scope === null) {
      return notReady;
    }
    const gen = state.scopeGeneration;
    try {
      const answer = await run(api, state.scope);
      if (get().scopeGeneration !== gen) {
        return notReady;
      }
      if (!answer.ok) {
        return { ok: false, message: answer.message };
      }
      onSuccess?.(answer.data);
      return { ok: true, data: answer.data };
    } catch {
      return { ok: false, message: fallback };
    }
  };

  return {
    pickCodebaseFolder: () =>
      call("Could not open the folder picker.", (api, scope) =>
        api.pickStudioCodebaseFolder({ expectedScope: scope }),
      ),

    attachProjectCodebase: (input) =>
      call(
        "Could not attach this folder.",
        (api, scope) =>
          api.attachStudioProjectCodebase({
            projectId: input.projectId,
            rootPath: input.rootPath,
            defaultMode: input.defaultMode,
            setupCommand: input.setupCommand,
            setupApproved: input.setupApproved,
            trustConfirmed: true,
            expectedScope: scope,
          }),
        (codebase) =>
          set((prev) => ({ codebases: upsertStudioCodebase(prev.codebases, codebase) })),
      ),

    updateProjectCodebase: (codebaseId, patch) =>
      call(
        "Could not save this folder's settings.",
        (api, scope) =>
          api.updateStudioProjectCodebase({ codebaseId, ...patch, expectedScope: scope }),
        (codebase) =>
          set((prev) => ({ codebases: upsertStudioCodebase(prev.codebases, codebase) })),
      ),

    detachProjectCodebase: async (codebaseId) => {
      const result = await call(
        "Could not detach this folder.",
        (api, scope) => api.detachStudioProjectCodebase({ codebaseId, expectedScope: scope }),
        () =>
          set((prev) => ({
            codebases: prev.codebases.filter((codebase) => codebase.codebaseId !== codebaseId),
            ...(prev.newChatCodebaseId === codebaseId
              ? { newChatCodebaseId: null, newChatExecutionMode: "project_only" as const }
              : {}),
          })),
      );
      return result.ok ? { ok: true, data: true } : result;
    },

    setExecutionTarget: async (target) => {
      const chatId = get().selectedChatId;
      if (chatId === null) {
        set({ newChatCodebaseId: target.codebaseId, newChatExecutionMode: target.executionMode });
        return;
      }
      const result = await call(
        "Could not change this thread's folder.",
        (api, scope) =>
          api.setStudioChatExecutionTarget({
            chatId,
            codebaseId: target.codebaseId,
            executionMode: target.executionMode,
            expectedScope: scope,
          }),
        (chat) => set((prev) => withChatChanged(prev, chat)),
      );
      if (!result.ok) {
        set({ actionError: result.message });
      }
    },

    inspectChatWorktree: async (chatId) => {
      const result = await call("Could not read this thread's worktree.", (api, scope) =>
        api.inspectStudioChatWorktree({ chatId, expectedScope: scope }),
      );
      return result.ok ? result.data : null;
    },

    openChatInTerminal: async (chatId) => {
      const result = await call("Could not open Terminal.", (api, scope) =>
        api.openStudioChatInTerminal({ chatId, expectedScope: scope }),
      );
      if (!result.ok) {
        set({ actionError: result.message });
      }
    },

    openChatInEditor: async (chatId) => {
      const result = await call("Could not open this folder.", (api, scope) =>
        api.openStudioChatInEditor({ chatId, expectedScope: scope }),
      );
      if (!result.ok) {
        set({ actionError: result.message });
      }
    },

    revealChatFolder: async (chatId) => {
      const result = await call("Could not show this folder.", (api, scope) =>
        api.revealStudioChatFolder({ chatId, expectedScope: scope }),
      );
      if (!result.ok) {
        set({ actionError: result.message });
      }
    },
  };
};
