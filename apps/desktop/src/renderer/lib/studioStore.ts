import type {
  RunnerProviderCapability,
  RunTarget,
  StudioPermissionMode,
  StudioScope,
} from "@zeke/shared";
import { useEffect } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { StudioAnswer, StudioZekeApi } from "../../studioIpc.ts";
import {
  buildRunTarget,
  modelsForProvider,
  readStickyEfforts,
  readStudioFavorites,
  reconcileModelSelection,
  resolveEffortForModel,
  studioModelKey,
  writeStickyEfforts,
  writeStudioFavorites,
} from "./studioModels.ts";
import { removeChatsFromState } from "./studioPatches.ts";
import { createStudioStoreSync } from "./studioStoreSync.ts";
import {
  draftKeyOf,
  initialScopedFields,
  initialStudioStoreState,
  makeClientRequestId,
  newChatDraftKey,
  sameStudioScope,
  type StudioApiProvider,
  type StudioStoreActions,
  type StudioStoreSlice,
} from "./studioStoreTypes.ts";

export {
  draftKeyOf,
  newChatDraftKey,
  type StudioApiProvider,
  type StudioStoreActions,
  type StudioStoreSlice,
} from "./studioStoreTypes.ts";

/**
 * Scoped Zustand 5 store for Agentic Studio's private-chat renderer state.
 * Plain React + Zustand — ZERO Effect imports.
 */

const defaultApiProvider: StudioApiProvider = () =>
  typeof window !== "undefined" ? window.zeke : undefined;

export const createStudioStore = (
  getApi: StudioApiProvider = defaultApiProvider,
): StoreApi<StudioStoreSlice> => {
  let sendInFlight = false;
  let lastReportedVisibleChat: string | null | undefined = undefined;
  let lastReportedScope: StudioScope | null = null;
  let capabilitiesRequestSeq = 0;
  let capabilitiesVersion = 0;

  return createStore<StudioStoreSlice>((set, get) => {
    const syncMainVisibility = () => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return;
      }
      const nextVisibleChat = state.visible ? state.selectedChatId : null;
      if (
        sameStudioScope(lastReportedScope, state.scope) &&
        lastReportedVisibleChat === nextVisibleChat
      ) {
        return;
      }
      lastReportedScope = state.scope;
      lastReportedVisibleChat = nextVisibleChat;
      void api.setStudioVisibleChat(nextVisibleChat, state.scope).catch(() => undefined);
    };

    const reconcileCapabilitiesIntoState = (
      capabilities: ReadonlyArray<RunnerProviderCapability>,
    ) => {
      const state = get();
      const nextModel = reconcileModelSelection({
        current: {
          provider: state.selectedProvider,
          model: state.selectedModel,
          reasoningEffort: state.selectedReasoningEffort,
        },
        userPickedModel: state.userPickedModel,
        capabilities,
        stickyEfforts: state.stickyEfforts,
      });
      // Intentionally NEVER touches `selectedPermissionMode` or `draftsByChat`.
      return {
        selectedProvider: nextModel.provider,
        selectedModel: nextModel.model,
        selectedReasoningEffort: nextModel.reasoningEffort,
      };
    };

    const applyTargetFromChat = (target: RunTarget | null) => {
      if (target === null) {
        return { selectedPermissionMode: "supervised" as StudioPermissionMode };
      }
      const state = get();
      const reconciled = reconcileModelSelection({
        current: {
          provider: target.provider,
          model: target.model,
          reasoningEffort: target.options.reasoningEffort,
        },
        userPickedModel: true,
        capabilities: state.capabilities,
      });
      return {
        selectedProvider: reconciled.provider,
        selectedModel: reconciled.model,
        selectedReasoningEffort: reconciled.reasoningEffort,
        selectedPermissionMode: target.options.permissionMode,
        userPickedModel: true,
      };
    };

    const sync = createStudioStoreSync({
      getApi,
      get,
      set,
      syncMainVisibility,
      reconcileCapabilitiesIntoState,
      applyTargetFromChat,
      getCapabilitiesVersion: () => capabilitiesVersion,
      onCapabilitiesPublished: () => {
        capabilitiesVersion += 1;
      },
      onRequestCapabilities: () => {
        void actions.refreshCapabilities(false);
      },
    });

    const resetTransientTrackers = () => {
      sync.resetSyncTrackers();
      sendInFlight = false;
      lastReportedVisibleChat = undefined;
      lastReportedScope = null;
      capabilitiesRequestSeq += 1;
      capabilitiesVersion += 1;
    };

    const runScopedAction = async <T>(options: {
      readonly busy?: boolean;
      readonly fallbackError: string;
      readonly run: (api: StudioZekeApi, scope: StudioScope) => Promise<StudioAnswer<T>>;
      readonly onSuccess?: (data: T) => void;
    }): Promise<void> => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return;
      }
      const gen = state.scopeGeneration;
      const busy = options.busy === true;
      if (busy) {
        set({ busyAction: true, actionError: null });
      }
      try {
        const answer = await options.run(api, state.scope);
        if (get().scopeGeneration !== gen) {
          return;
        }
        if (!answer.ok) {
          set({ actionError: answer.message });
          return;
        }
        if (options.onSuccess !== undefined) {
          options.onSuccess(answer.data);
        } else if (busy) {
          set({ actionError: null });
        }
      } catch {
        if (get().scopeGeneration === gen) {
          set({ actionError: options.fallbackError });
        }
      } finally {
        if (busy && get().scopeGeneration === gen) {
          set({ busyAction: false });
        }
      }
    };

    const onChatRemoved = (chatId: string) => {
      sync.clearChatCaches([chatId]);
      set((prev) => removeChatsFromState(prev, [chatId]).patch);
      syncMainVisibility();
    };

    const actions: StudioStoreActions = {
      setScope: (nextScope) => {
        const prev = get();
        if (sameStudioScope(prev.scope, nextScope)) {
          return;
        }
        resetTransientTrackers();
        const favorites = nextScope !== null ? readStudioFavorites(nextScope) : [];
        const stickyEfforts = nextScope !== null ? readStickyEfforts(nextScope) : {};
        set({
          scope: nextScope,
          scopeGeneration: prev.scopeGeneration + 1,
          ...initialScopedFields(),
          favorites,
          stickyEfforts,
        });
        if (nextScope !== null) {
          void sync.fetchSnapshot(true);
        }
      },

      setVisible: (visible) => {
        const prev = get();
        if (prev.visible === visible) {
          return;
        }
        set({ visible });
        syncMainVisibility();
        if (visible && prev.scope !== null) {
          if (!prev.snapshotLoaded && !prev.loadingSnapshot) {
            void sync.fetchSnapshot(false);
          }
          if (
            prev.selectedChatId !== null &&
            (prev.dirtyChats[prev.selectedChatId] === true ||
              !(prev.selectedChatId in prev.chatPages))
          ) {
            void sync.fetchChatPage(prev.selectedChatId, false);
          }
        }
      },

      loadSnapshot: async () => {
        await sync.fetchSnapshot(false);
      },

      loadChatPage: async (chatId) => {
        await sync.fetchChatPage(chatId, false);
      },

      selectChat: async (chatId) => {
        const state = get();
        const nextSelectionEpoch = state.selectionEpoch + 1;
        if (chatId === null) {
          set({
            selectedChatId: null,
            selectedPermissionMode: "supervised",
            selectionEpoch: nextSelectionEpoch,
            actionError: null,
          });
          syncMainVisibility();
          return;
        }
        const existingPage = state.chatPages[chatId];
        const summary = state.chats.find((entry) => entry.chat.chatId === chatId);
        const targetUpdate =
          existingPage !== undefined
            ? applyTargetFromChat(existingPage.chat.lastTarget)
            : summary !== undefined
              ? applyTargetFromChat(summary.chat.lastTarget)
              : { selectedPermissionMode: "supervised" as StudioPermissionMode };
        set({
          selectedChatId: chatId,
          selectionEpoch: nextSelectionEpoch,
          actionError: null,
          ...targetUpdate,
        });
        syncMainVisibility();
        if (existingPage === undefined || state.dirtyChats[chatId] === true) {
          await sync.fetchChatPage(chatId, false);
        }
      },

      startNewChat: () => {
        set((prev) => ({
          selectedChatId: null,
          selectedPermissionMode: "supervised",
          selectionEpoch: prev.selectionEpoch + 1,
          actionError: null,
        }));
        syncMainVisibility();
      },

      setDraft: (chatId, text) => {
        const key = draftKeyOf(chatId);
        set((prev) =>
          prev.draftsByChat[key] === text
            ? prev
            : { draftsByChat: { ...prev.draftsByChat, [key]: text } },
        );
      },

      flushDraft: async (chatId) => {
        const api = getApi();
        const state = get();
        const draftText = state.draftsByChat[chatId];
        if (api === undefined || state.scope === null || draftText === undefined) {
          return;
        }
        try {
          await api.updateStudioDraft({ chatId, draftText, expectedScope: state.scope });
        } catch {
          // Best-effort persistence; local Zustand draft remains intact.
        }
      },

      setModelSelection: (provider, model) => {
        const state = get();
        const key = studioModelKey(provider, model);
        const choice = modelsForProvider(provider, state.capabilities).find(
          (entry) => entry.model === model,
        );
        const nextEffort = resolveEffortForModel(
          choice,
          state.stickyEfforts[key] ?? state.selectedReasoningEffort,
        );
        set({
          selectedProvider: provider,
          selectedModel: model,
          selectedReasoningEffort: nextEffort,
          userPickedModel: true,
          selectionEpoch: state.selectionEpoch + 1,
        });
      },

      setReasoningEffort: (effort) => {
        const state = get();
        const key = studioModelKey(state.selectedProvider, state.selectedModel);
        const choice = modelsForProvider(state.selectedProvider, state.capabilities).find(
          (entry) => entry.model === state.selectedModel,
        );
        const resolved = resolveEffortForModel(choice, effort);
        if (resolved === undefined) {
          return;
        }
        const nextStickyEfforts = { ...state.stickyEfforts, [key]: resolved };
        writeStickyEfforts(nextStickyEfforts, state.scope);
        set({
          selectedReasoningEffort: resolved,
          stickyEfforts: nextStickyEfforts,
          selectionEpoch: state.selectionEpoch + 1,
        });
      },

      setPermissionMode: (mode) => {
        set((prev) => ({
          selectedPermissionMode: mode,
          selectionEpoch: prev.selectionEpoch + 1,
        }));
      },

      setRunTarget: (target) => {
        const state = get();
        const key = studioModelKey(target.provider, target.model);
        const choice = modelsForProvider(target.provider, state.capabilities).find(
          (entry) => entry.model === target.model,
        );
        const resolvedEffort = resolveEffortForModel(
          choice,
          target.options.reasoningEffort ?? state.stickyEfforts[key],
        );
        let nextStickyEfforts = state.stickyEfforts;
        if (resolvedEffort !== undefined && state.stickyEfforts[key] !== resolvedEffort) {
          nextStickyEfforts = { ...state.stickyEfforts, [key]: resolvedEffort };
          writeStickyEfforts(nextStickyEfforts, state.scope);
        }
        set({
          selectedProvider: target.provider,
          selectedModel: target.model,
          selectedReasoningEffort: resolvedEffort,
          selectedPermissionMode: target.options.permissionMode,
          stickyEfforts: nextStickyEfforts,
          userPickedModel: true,
          selectionEpoch: state.selectionEpoch + 1,
        });
      },

      toggleFavorite: (provider, model) => {
        const state = get();
        const key = studioModelKey(provider, model);
        const nextFavorites = state.favorites.includes(key)
          ? state.favorites.filter((item) => item !== key)
          : [...state.favorites, key];
        writeStudioFavorites(nextFavorites, state.scope);
        set({ favorites: nextFavorites });
      },

      triggerProviderAction: async (provider, action, authUrl) => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return null;
        }
        const gen = state.scopeGeneration;
        const mutatesCapabilities =
          action === "connect" || action === "disconnect" || action === "recheck";
        const reqSeq = mutatesCapabilities ? ++capabilitiesRequestSeq : capabilitiesRequestSeq;
        const startCapVersion = capabilitiesVersion;
        try {
          const answer = await api.triggerStudioProviderAction({
            provider,
            action,
            ...(authUrl !== undefined ? { authUrl } : {}),
            expectedScope: state.scope,
          });
          if (get().scopeGeneration !== gen) {
            return null;
          }
          if (!answer.ok) {
            set({ actionError: answer.message });
            return null;
          }
          if (
            answer.data.capabilities !== undefined &&
            (!mutatesCapabilities ||
              (capabilitiesRequestSeq === reqSeq && capabilitiesVersion === startCapVersion))
          ) {
            capabilitiesVersion += 1;
            const nextCapabilities = answer.data.capabilities;
            set({
              capabilities: nextCapabilities,
              ...reconcileCapabilitiesIntoState(nextCapabilities),
            });
          }
          return answer.data;
        } catch {
          if (get().scopeGeneration === gen) {
            set({ actionError: "Could not complete that setup action. Try again." });
          }
          return null;
        }
      },

      sendPrompt: async (rawPrompt) => {
        const prompt = rawPrompt.trim();
        const api = getApi();
        const state = get();
        if (prompt.length === 0 || sendInFlight || api === undefined || state.scope === null) {
          return false;
        }
        const gen = state.scopeGeneration;
        const expectedScope = state.scope;
        const sourceDraftKey = draftKeyOf(state.selectedChatId);
        const submittedDraft = state.draftsByChat[sourceDraftKey] ?? rawPrompt;
        const target = buildRunTarget(
          {
            provider: state.selectedProvider,
            model: state.selectedModel,
            reasoningEffort: state.selectedReasoningEffort,
          },
          state.selectedPermissionMode,
        );

        const restoreSubmittedDraft = (targetKey: string) => {
          set((prev) => {
            // Preserve any new text typed after pressing Send; restore only if still blank.
            if ((prev.draftsByChat[targetKey] ?? "").length > 0) {
              return prev;
            }
            return {
              draftsByChat: { ...prev.draftsByChat, [targetKey]: submittedDraft },
            };
          });
        };

        sendInFlight = true;
        // Optimistically clear ONLY the submitted draft right away so any new text
        // typed while `createStudioChat`/`startStudioRun` is pending is never erased.
        set((prev) => ({
          sending: true,
          actionError: null,
          draftsByChat:
            prev.draftsByChat[sourceDraftKey] === ""
              ? prev.draftsByChat
              : { ...prev.draftsByChat, [sourceDraftKey]: "" },
        }));
        let activeChatId: string | null = state.selectedChatId;
        try {
          let createdNew = false;
          if (activeChatId === null) {
            const created = await api.createStudioChat({ lastTarget: target, expectedScope });
            if (get().scopeGeneration !== gen) {
              return false;
            }
            if (!created.ok) {
              restoreSubmittedDraft(newChatDraftKey);
              set({ sending: false, actionError: created.message });
              return false;
            }
            activeChatId = created.data.chatId;
            createdNew = true;
            const nextChatId = activeChatId;
            set((prev) => {
              const typedWhileCreating = prev.draftsByChat[newChatDraftKey] ?? "";
              return {
                selectedChatId: nextChatId,
                draftsByChat: {
                  ...prev.draftsByChat,
                  [newChatDraftKey]: "",
                  ...(typedWhileCreating.length > 0 ? { [nextChatId]: typedWhileCreating } : {}),
                },
              };
            });
            syncMainVisibility();
          }

          if (createdNew || !(activeChatId in get().chatPages)) {
            await sync.fetchChatPage(activeChatId, false);
            if (get().scopeGeneration !== gen) {
              return false;
            }
          }

          const answer = await api.startStudioRun({
            chatId: activeChatId,
            clientRequestId: makeClientRequestId(),
            prompt,
            target,
            expectedScope,
          });
          if (get().scopeGeneration !== gen) {
            return false;
          }
          if (!answer.ok) {
            restoreSubmittedDraft(activeChatId);
            set({ sending: false, actionError: answer.message });
            return false;
          }
          set({ sending: false, actionError: null });
          return true;
        } catch {
          if (get().scopeGeneration === gen) {
            restoreSubmittedDraft(activeChatId ?? newChatDraftKey);
            set({ sending: false, actionError: "Could not send message. Try again." });
          }
          return false;
        } finally {
          if (get().scopeGeneration === gen) {
            sendInFlight = false;
          }
        }
      },

      cancelRun: async (runId) => {
        await runScopedAction({
          fallbackError: "Could not stop this task.",
          run: (api, scope) => api.cancelStudioRun({ runId, expectedScope: scope }),
        });
      },

      decideApproval: async (runId, approvalId, decision) => {
        await runScopedAction({
          fallbackError: "Could not record approval decision.",
          run: (api, scope) =>
            api.decideStudioApproval({ runId, approvalId, decision, expectedScope: scope }),
        });
      },

      recoverRun: async (chatId, runId, mode) => {
        await runScopedAction({
          busy: true,
          fallbackError: "Could not recover this task.",
          run: (api, scope) =>
            api.recoverStudioRun({
              chatId,
              runId,
              mode,
              clientRequestId: makeClientRequestId(),
              expectedScope: scope,
            }),
        });
      },

      archiveChat: async (chatId) => {
        await runScopedAction({
          busy: true,
          fallbackError: "Could not archive this conversation.",
          run: (api, scope) => api.archiveStudioChat(chatId, scope),
          onSuccess: () => onChatRemoved(chatId),
        });
      },

      deleteChat: async (chatId) => {
        await runScopedAction({
          busy: true,
          fallbackError: "Could not delete this conversation.",
          run: (api, scope) => api.deleteStudioChat(chatId, scope),
          onSuccess: () => onChatRemoved(chatId),
        });
      },

      refreshCapabilities: async (force = false) => {
        const api = getApi();
        if (api === undefined) {
          return;
        }
        const gen = get().scopeGeneration;
        const reqSeq = ++capabilitiesRequestSeq;
        const startCapVersion = capabilitiesVersion;
        try {
          const capabilities = await api.getStudioCapabilities(force);
          if (
            get().scopeGeneration !== gen ||
            capabilitiesRequestSeq !== reqSeq ||
            capabilitiesVersion !== startCapVersion
          ) {
            return;
          }
          capabilitiesVersion += 1;
          set({ capabilities, ...reconcileCapabilitiesIntoState(capabilities) });
        } catch {
          // Ignore transient capability probe errors.
        }
      },

      dismissError: () => {
        set({ actionError: null, snapshotError: null });
      },

      applyChangedEvent: sync.applyChangedEvent,
      applyInvalidatedEvent: sync.applyInvalidatedEvent,

      resetForTests: () => {
        resetTransientTrackers();
        set(initialStudioStoreState());
      },
    };

    return {
      ...initialStudioStoreState(),
      actions,
    };
  });
};

/** Default renderer singleton bound to `window.zeke`. */
export const studioStore = createStudioStore();

export const useStudioStore = <T>(selector: (state: StudioStoreSlice) => T): T =>
  useStore(studioStore, selector);

/**
 * Connects `AppShell`'s active `(accountId, workspaceId)` scope and Studio
 * visibility to `studioStore` without subscribing `AppShell` to streaming state.
 */
export function useStudioSync(scope: StudioScope | null, visible: boolean): void {
  const accountId = scope?.accountId ?? null;
  const workspaceId = scope?.workspaceId ?? null;

  useEffect(() => {
    const api = defaultApiProvider();
    if (api === undefined) {
      return undefined;
    }
    const { actions } = studioStore.getState();
    const unsubChanged = api.onStudioChanged((event) => {
      actions.applyChangedEvent(event);
    });
    const unsubInvalidated = api.onStudioInvalidated((event) => {
      actions.applyInvalidatedEvent(event);
    });
    return () => {
      unsubChanged();
      unsubInvalidated();
    };
  }, []);

  useEffect(() => {
    const nextScope =
      accountId !== null && workspaceId !== null ? { accountId, workspaceId } : null;
    studioStore.getState().actions.setScope(nextScope);
  }, [accountId, workspaceId]);

  useEffect(() => {
    studioStore.getState().actions.setVisible(visible);
  }, [visible]);
}
