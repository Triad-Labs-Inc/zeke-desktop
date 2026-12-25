import type { StudioScope } from "@zeke/shared";
import type { StudioChatDiffSummary } from "@zeke/shared/studioDiff";
import type { StudioChatPrStatus } from "@zeke/shared/studioPrLoop";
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
 * other organize actions these answer their outcome, so the drawer
 * that links one can say what went wrong next to the choice that caused it.
 */

type CodebaseActionKeys =
  | "pickCodebaseFolder"
  | "newRepositoryOptions"
  | "pickNewRepositoryPlace"
  | "createRepository"
  | "attachProjectCodebase"
  | "updateProjectCodebase"
  | "findPrivateFiles"
  | "moveCodebaseToProject"
  | "detachProjectCodebase"
  | "inspectCodebaseRemoval"
  | "removeManagedCodebase"
  | "revealCodebaseFolder"
  | "openCodebaseInTerminal"
  | "pickCodebaseStorageFolder"
  | "getCodebaseStorageUsage"
  | "setExecutionTarget"
  | "inspectChatWorktree"
  | "openChatInTerminal"
  | "openChatInEditor"
  | "revealChatFolder"
  | "refreshDiffSummary"
  | "loadFileDiff"
  | "openDiffPane"
  | "selectDiffFile"
  | "closeDiffPane"
  | "openPrPanel"
  | "closePrPanel"
  | "refreshPrStatus"
  | "commitChatChanges"
  | "pushChatBranch"
  | "createChatPr"
  | "mergeChatPr"
  | "refreshTurnSnapshots"
  | "undoChatTurn";

export interface StudioCodebaseDeps {
  readonly getApi: () => StudioZekeApi | undefined;
  readonly get: () => StudioStoreSlice;
  readonly set: StoreApi<StudioStoreSlice>["setState"];
}

const notReady: StudioCodebaseResult<never> = {
  ok: false,
  message: "Studio isn't ready yet. Try again in a moment.",
};

const omitKeys = <T>(
  record: Readonly<Record<string, T>>,
  keys: ReadonlySet<string>,
): Readonly<Record<string, T>> => {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (keys.has(k)) {
      changed = true;
    } else {
      next[k] = v;
    }
  }
  return changed ? next : record;
};

export const createStudioCodebaseActions = (
  deps: StudioCodebaseDeps,
): {
  readonly actions: Pick<StudioStoreActions, CodebaseActionKeys>;
  readonly resetTrackers: () => void;
} => {
  const { getApi, get, set } = deps;
  // One summary or PR status read per thread at a time: callers share the read in flight.
  const summaryReads = new Map<string, Promise<StudioChatDiffSummary | null>>();
  const rereadAfter = new Set<string>();
  const prStatusReads = new Map<string, Promise<StudioCodebaseResult<StudioChatPrStatus>>>();
  const rereadPrAfter = new Set<string>();
  const turnSnapshotSeq = new Map<string, number>();

  const resetTrackers = () => {
    summaryReads.clear();
    rereadAfter.clear();
    prStatusReads.clear();
    rereadPrAfter.clear();
    turnSnapshotSeq.clear();
  };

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

  const removeCodebaseFromState = (codebaseId: string) =>
    set((prev) => {
      const affectedChatIds = new Set<string>();
      for (const entry of prev.chats) {
        if (entry.chat.codebaseId === codebaseId) {
          affectedChatIds.add(entry.chat.chatId);
        }
      }
      for (const page of Object.values(prev.chatPages)) {
        if (page.chat.codebaseId === codebaseId) {
          affectedChatIds.add(page.chatId);
        }
      }
      const nextCodebases = prev.codebases.filter((codebase) => codebase.codebaseId !== codebaseId);
      return {
        codebases: nextCodebases,
        ...(affectedChatIds.size > 0
          ? {
              diffSummaries: omitKeys(prev.diffSummaries, affectedChatIds),
              diffSummaryErrors: omitKeys(prev.diffSummaryErrors, affectedChatIds),
              prStatuses: omitKeys(prev.prStatuses, affectedChatIds),
              turnSnapshots: omitKeys(prev.turnSnapshots, affectedChatIds),
              ...(prev.diffPane !== null && affectedChatIds.has(prev.diffPane.chatId)
                ? { diffPane: null }
                : {}),
              ...(prev.prPanelChatId !== null && affectedChatIds.has(prev.prPanelChatId)
                ? { prPanelChatId: null }
                : {}),
            }
          : {}),
        ...(prev.newChatCodebaseId === codebaseId
          ? { newChatCodebaseId: null, newChatExecutionMode: "project_only" as const }
          : {}),
      };
    });

  return {
    resetTrackers,
    actions: {
      pickCodebaseFolder: (linkedCodebaseId) =>
        call(
          linkedCodebaseId === undefined
            ? "Could not open the folder picker."
            : "Could not read this folder.",
          (api, scope) =>
            api.pickStudioCodebaseFolder({
              ...(linkedCodebaseId === undefined ? {} : { linkedCodebaseId }),
              expectedScope: scope,
            }),
        ),

      newRepositoryOptions: () =>
        call("Could not ask GitHub CLI.", (api, scope) =>
          api.getNewStudioRepositoryOptions({ expectedScope: scope }),
        ),

      pickNewRepositoryPlace: () =>
        call("Could not open the folder picker.", (api, scope) =>
          api.pickNewStudioRepositoryPlace({ expectedScope: scope }),
        ),

      createRepository: (input) =>
        call(
          "Could not create this repo.",
          (api, scope) => api.createStudioRepository({ ...input, expectedScope: scope }),
          ({ codebase }) =>
            set((prev) => ({ codebases: upsertStudioCodebase(prev.codebases, codebase) })),
        ),

      attachProjectCodebase: (input) =>
        call(
          "Could not link this folder.",
          (api, scope) =>
            api.attachStudioProjectCodebase({
              projectId: input.projectId,
              rootPath: input.rootPath,
              setupCommand: input.setupCommand,
              setupApproved: input.setupApproved,
              ...(input.privateFiles !== undefined ? { privateFiles: input.privateFiles } : {}),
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

      findPrivateFiles: (where) =>
        call("Could not look for private files.", (api, scope) =>
          api.findStudioPrivateFiles({ ...where, expectedScope: scope }),
        ),

      moveCodebaseToProject: (codebaseId, projectId) =>
        call(
          "Could not move this repo.",
          (api, scope) =>
            api.moveStudioCodebaseToProject({ codebaseId, projectId, expectedScope: scope }),
          (codebase) =>
            set((prev) => {
              const affectedChatIds = new Set<string>();
              for (const entry of prev.chats) {
                if (
                  entry.chat.codebaseId === codebase.codebaseId &&
                  entry.chat.projectId !== codebase.projectId
                ) {
                  affectedChatIds.add(entry.chat.chatId);
                }
              }
              for (const page of Object.values(prev.chatPages)) {
                if (
                  page.chat.codebaseId === codebase.codebaseId &&
                  page.chat.projectId !== codebase.projectId
                ) {
                  affectedChatIds.add(page.chatId);
                }
              }
              return {
                codebases: upsertStudioCodebase(prev.codebases, codebase),
                ...(affectedChatIds.size > 0
                  ? {
                      diffSummaries: omitKeys(prev.diffSummaries, affectedChatIds),
                      diffSummaryErrors: omitKeys(prev.diffSummaryErrors, affectedChatIds),
                      prStatuses: omitKeys(prev.prStatuses, affectedChatIds),
                      turnSnapshots: omitKeys(prev.turnSnapshots, affectedChatIds),
                      ...(prev.diffPane !== null && affectedChatIds.has(prev.diffPane.chatId)
                        ? { diffPane: null }
                        : {}),
                      ...(prev.prPanelChatId !== null && affectedChatIds.has(prev.prPanelChatId)
                        ? { prPanelChatId: null }
                        : {}),
                    }
                  : {}),
                ...(prev.newChatCodebaseId === codebase.codebaseId &&
                prev.newChatProjectId !== codebase.projectId
                  ? { newChatCodebaseId: null, newChatExecutionMode: "project_only" as const }
                  : {}),
              };
            }),
        ),

      detachProjectCodebase: async (codebaseId) => {
        const result = await call(
          "Could not unlink this folder.",
          (api, scope) => api.detachStudioProjectCodebase({ codebaseId, expectedScope: scope }),
          () => removeCodebaseFromState(codebaseId),
        );
        return result.ok ? { ok: true, data: true } : result;
      },

      inspectCodebaseRemoval: (codebaseId) =>
        call("Could not inspect this repo.", (api, scope) =>
          api.inspectStudioCodebaseRemoval({ codebaseId, expectedScope: scope }),
        ),

      removeManagedCodebase: (codebaseId) =>
        call(
          "Could not remove this repo.",
          (api, scope) => api.removeStudioManagedCodebase({ codebaseId, expectedScope: scope }),
          () => removeCodebaseFromState(codebaseId),
        ),

      revealCodebaseFolder: async (codebaseId) => {
        const result = await call("Could not open this folder in Finder.", (api, scope) =>
          api.revealStudioCodebaseFolder({ codebaseId, expectedScope: scope }),
        );
        return result.ok ? { ok: true, data: result.data.revealed } : result;
      },

      openCodebaseInTerminal: async (codebaseId) => {
        const result = await call("Could not open Terminal.", (api, scope) =>
          api.openStudioCodebaseInTerminal({ codebaseId, expectedScope: scope }),
        );
        return result.ok ? { ok: true, data: result.data.opened } : result;
      },

      pickCodebaseStorageFolder: () =>
        call("Could not open the folder picker.", (api, scope) =>
          api.pickStudioCodebaseStorageFolder({ expectedScope: scope }),
        ),

      getCodebaseStorageUsage: () =>
        call("Could not read Studio's repo storage usage.", (api, scope) =>
          api.getStudioCodebaseStorageUsage({ expectedScope: scope }),
        ),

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
          (chat) =>
            set((prev) => {
              const cleared = new Set([chat.chatId]);
              return {
                ...withChatChanged(prev, chat),
                diffSummaries: omitKeys(prev.diffSummaries, cleared),
                diffSummaryErrors: omitKeys(prev.diffSummaryErrors, cleared),
                prStatuses: omitKeys(prev.prStatuses, cleared),
                turnSnapshots: omitKeys(prev.turnSnapshots, cleared),
                ...(prev.diffPane?.chatId === chat.chatId ? { diffPane: null } : {}),
                ...(prev.prPanelChatId === chat.chatId ? { prPanelChatId: null } : {}),
              };
            }),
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

      refreshDiffSummary: (chatId) => {
        const inFlight = summaryReads.get(chatId);
        if (inFlight !== undefined) {
          // A read already under way may predate what changed since: read once more after it.
          rereadAfter.add(chatId);
          return inFlight;
        }
        const readOnce = (): Promise<StudioChatDiffSummary | null> =>
          call("Could not read this thread's changes.", (api, scope) =>
            api.getStudioChatDiffSummary({ chatId, expectedScope: scope }),
          ).then((result) => {
            if (!result.ok) {
              set((prev) => ({
                diffSummaryErrors: { ...prev.diffSummaryErrors, [chatId]: result.message },
              }));
              return null;
            }
            set((prev) => ({
              diffSummaries: { ...prev.diffSummaries, [chatId]: result.data },
              diffSummaryErrors: omitKeys(prev.diffSummaryErrors, new Set([chatId])),
            }));
            return result.data;
          });
        const read = (async () => {
          let latest = await readOnce();
          while (rereadAfter.delete(chatId)) {
            latest = await readOnce();
          }
          return latest;
        })().finally(() => {
          summaryReads.delete(chatId);
        });
        summaryReads.set(chatId, read);
        return read;
      },

      loadFileDiff: (chatId, filePath) =>
        call("Could not read this file's changes.", (api, scope) =>
          api.getStudioChatFileDiff({ chatId, filePath, expectedScope: scope }),
        ),

      openDiffPane: (chatId, filePath = null) => {
        if (get().previewTarget !== null) {
          get().actions.closeFilePreview();
        }
        set({ diffPane: { chatId, filePath }, prPanelChatId: null, filesDrawerChatId: null });
      },

      selectDiffFile: (filePath) => {
        const pane = get().diffPane;
        if (pane !== null && pane.filePath !== filePath) {
          set({ diffPane: { chatId: pane.chatId, filePath } });
        }
      },

      closeDiffPane: () => {
        set({ diffPane: null });
      },

      openPrPanel: (chatId) => {
        if (get().previewTarget !== null) {
          get().actions.closeFilePreview();
        }
        set({ prPanelChatId: chatId, diffPane: null, filesDrawerChatId: null });
      },

      closePrPanel: () => {
        set({ prPanelChatId: null });
      },

      refreshPrStatus: (chatId) => {
        const inFlight = prStatusReads.get(chatId);
        if (inFlight !== undefined) {
          // A read already under way may predate what changed since: read once more after it.
          rereadPrAfter.add(chatId);
          return inFlight;
        }
        const gen = get().scopeGeneration;
        const readOnce = (): Promise<StudioCodebaseResult<StudioChatPrStatus>> =>
          call(
            "Could not read this branch's pull request.",
            (api, scope) => api.getStudioChatPrStatus({ chatId, expectedScope: scope }),
            (status) => {
              set((prev) => ({ prStatuses: { ...prev.prStatuses, [chatId]: status } }));
            },
          );
        let read: Promise<StudioCodebaseResult<StudioChatPrStatus>> | undefined;
        read = (async () => {
          let latest = await readOnce();
          while (
            get().scopeGeneration === gen &&
            prStatusReads.get(chatId) === read &&
            rereadPrAfter.delete(chatId)
          ) {
            latest = await readOnce();
          }
          return latest;
        })().finally(() => {
          if (prStatusReads.get(chatId) === read) {
            prStatusReads.delete(chatId);
          }
        });
        prStatusReads.set(chatId, read);
        return read;
      },

      commitChatChanges: async (chatId, message) => {
        const result = await call("Could not commit these changes.", (api, scope) =>
          api.commitStudioChatChanges({ chatId, message, stageAll: true, expectedScope: scope }),
        );
        if (result.ok) {
          void get().actions.refreshDiffSummary(chatId);
        }
        return result;
      },

      pushChatBranch: async (chatId) => {
        const result = await call("Could not push this branch.", (api, scope) =>
          api.pushStudioChatBranch({ chatId, expectedScope: scope }),
        );
        return result.ok ? { ok: true, data: true } : result;
      },

      createChatPr: (chatId, input) =>
        call("Could not open this PR.", (api, scope) =>
          api.createStudioChatPr({
            chatId,
            title: input.title,
            body: input.body,
            ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
            draft: input.draft,
            expectedScope: scope,
          }),
        ),

      mergeChatPr: async (chatId, input) => {
        const result = await call("Could not merge this PR.", (api, scope) =>
          api.mergeStudioChatPr({
            chatId,
            prNumber: input.prNumber,
            expectedHeadSha: input.expectedHeadSha,
            method: input.method,
            confirmed: true,
            expectedScope: scope,
          }),
        );
        return result.ok ? { ok: true, data: true } : result;
      },

      refreshTurnSnapshots: async (chatId) => {
        const seq = (turnSnapshotSeq.get(chatId) ?? 0) + 1;
        turnSnapshotSeq.set(chatId, seq);
        await call(
          "Could not read this thread's turns.",
          (api, scope) => api.listStudioChatTurnSnapshots({ chatId, expectedScope: scope }),
          (rows) => {
            if (turnSnapshotSeq.get(chatId) !== seq) {
              return;
            }
            const byRun: Record<string, (typeof rows)[number]> = {};
            for (const row of rows) {
              byRun[row.runId] = row;
            }
            set((prev) => ({ turnSnapshots: { ...prev.turnSnapshots, [chatId]: byRun } }));
          },
        );
      },

      undoChatTurn: async (chatId, runId, confirmed) => {
        const result = await call("Could not undo this turn.", (api, scope) =>
          api.undoStudioChatTurn({
            chatId,
            runId,
            ...(confirmed ? { confirmed: true } : {}),
            expectedScope: scope,
          }),
        );
        if (result.ok && result.data.restored) {
          void get().actions.refreshDiffSummary(chatId);
          void get().actions.refreshTurnSnapshots(chatId);
        }
        return result;
      },
    },
  };
};
