import type {
  RunnerProviderCapability,
  RunTarget,
  StudioPermissionMode,
  StudioScope,
} from "@zeke/shared";
import { useEffect } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  type StudioAnswer,
  studioChatStream,
  type StudioStream,
  type StudioZekeApi,
} from "../../studioIpc.ts";
import {
  buildRunTarget,
  modelsForProvider,
  reconcileModelSelection,
  resolveEffortForModel,
} from "./studioModels.ts";
import { applyChatPatches, applyScopePatches, removeChatsFromState } from "./studioPatches.ts";
import {
  draftKeyOf,
  initialScopedFields,
  makeClientRequestId,
  newChatDraftKey,
  sameStudioScope,
  type StudioApiProvider,
  type StudioStoreActions,
  type StudioStoreSlice,
  type StudioStoreState,
} from "./studioStoreTypes.ts";

export {
  draftKeyOf,
  newChatDraftKey,
  type StudioApiProvider,
  type StudioStoreActions,
  type StudioStoreSlice,
  type StudioStoreState,
} from "./studioStoreTypes.ts";

/**
 * Scoped Zustand 5 store for Agentic Studio's private-chat renderer state.
 * Plain React + Zustand — ZERO Effect imports.
 */

const defaultApiProvider: StudioApiProvider = () =>
  typeof window !== "undefined" ? window.zeke : undefined;

interface ResyncEntry {
  readonly gen: number;
  highestSeenRev: number;
  highestArrivedDuringFetch: number;
  forceResetPending: boolean;
}

export const createStudioStore = (
  getApi: StudioApiProvider = defaultApiProvider,
): StoreApi<StudioStoreSlice> => {
  // Tracks coalesced gap resyncs per stream so bursts of gapped events issue ONE resync.
  const resyncInFlight = new Map<StudioStream, ResyncEntry>();
  // Records revisions observed while initial `loadSnapshot`/`loadChatPage` is still in flight.
  let pendingScopeHighestRev = 0;
  const pendingChatHighestRev = new Map<string, number>();
  // Tracks real (non-heartbeat) activity IDs per run so heartbeats never overwrite parents.
  const realActivityParentIdsByRun = new Map<string, Set<string>>();
  let sendInFlight = false;
  let lastReportedVisibleChat: string | null | undefined = undefined;
  let lastReportedScope: StudioScope | null = null;
  let snapshotFetchSeq = 0;
  const chatFetchSeq = new Map<string, number>();

  const clearChatCaches = (chatIds: ReadonlyArray<string>) => {
    for (const chatId of chatIds) {
      pendingChatHighestRev.delete(chatId);
      chatFetchSeq.delete(chatId);
    }
  };

  const resetTransientTrackers = () => {
    resyncInFlight.clear();
    pendingScopeHighestRev = 0;
    pendingChatHighestRev.clear();
    realActivityParentIdsByRun.clear();
    chatFetchSeq.clear();
    sendInFlight = false;
    lastReportedVisibleChat = undefined;
    lastReportedScope = null;
  };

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
      };
    };

    const fetchSnapshot = async (forceReset = false): Promise<boolean> => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return false;
      }
      const gen = state.scopeGeneration;
      const expectedScope = state.scope;
      const reqSeq = ++snapshotFetchSeq;
      set({ loadingSnapshot: true, snapshotError: null });
      try {
        const snapshot = await api.getStudioSnapshot();
        const latest = get();
        if (latest.scopeGeneration !== gen) {
          return false;
        }
        if (snapshot.scope !== null && !sameStudioScope(snapshot.scope, expectedScope)) {
          return false;
        }
        if (latest.snapshotLoaded && !forceReset && snapshot.scopeRevision < latest.scopeRevision) {
          if (snapshotFetchSeq === reqSeq) {
            set({ loadingSnapshot: false });
          }
          return false;
        }

        const modelUpdate = reconcileCapabilitiesIntoState(snapshot.capabilities);
        const snapshotChatIds = new Set(snapshot.chats.map((entry) => entry.chat.chatId));
        const disappearedIds: Array<string> = [];
        if (latest.selectedChatId !== null && !snapshotChatIds.has(latest.selectedChatId)) {
          disappearedIds.push(latest.selectedChatId);
        }

        set((prev) => {
          const removed = removeChatsFromState(prev, disappearedIds);
          return {
            ...removed.patch,
            enabled: snapshot.enabled,
            loadingSnapshot: false,
            snapshotLoaded: true,
            snapshotError: null,
            scopeRevision: snapshot.scopeRevision,
            chats: snapshot.chats,
            activeRuns: snapshot.activeRuns,
            pendingApprovals: snapshot.pendingApprovals,
            capabilities: snapshot.capabilities,
            runnerPhase: snapshot.runnerPhase,
            notice: snapshot.notice,
            ...modelUpdate,
          };
        });
        if (disappearedIds.length > 0) {
          clearChatCaches(disappearedIds);
        }
        syncMainVisibility();
        const pendingScopeRev = pendingScopeHighestRev;
        pendingScopeHighestRev = 0;
        if (pendingScopeRev > snapshot.scopeRevision) {
          resyncStream("scope", pendingScopeRev);
        }
        return true;
      } catch {
        if (get().scopeGeneration === gen) {
          pendingScopeHighestRev = 0;
          set({
            loadingSnapshot: false,
            snapshotError: "Could not load Studio right now. Try again.",
          });
        }
        return false;
      }
    };

    const fetchChatPage = async (chatId: string, forceReset = false): Promise<boolean> => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return false;
      }
      const gen = state.scopeGeneration;
      const expectedScope = state.scope;
      const reqSeq = (chatFetchSeq.get(chatId) ?? 0) + 1;
      chatFetchSeq.set(chatId, reqSeq);
      set((prev) => ({
        chatLoading: { ...prev.chatLoading, [chatId]: true },
        chatErrors: { ...prev.chatErrors, [chatId]: null },
      }));
      try {
        const answer = await api.getStudioChatPage(chatId, expectedScope);
        const latest = get();
        if (latest.scopeGeneration !== gen) {
          return false;
        }
        if (!answer.ok) {
          pendingChatHighestRev.delete(chatId);
          set((prev) => ({
            chatLoading: { ...prev.chatLoading, [chatId]: false },
            chatErrors: { ...prev.chatErrors, [chatId]: answer.message },
          }));
          return false;
        }
        const page = answer.data;
        if (!sameStudioScope(page.scope, expectedScope)) {
          return false;
        }
        if (
          chatId in latest.chatPages &&
          !forceReset &&
          page.chatRevision < (latest.chatRevisions[chatId] ?? -1)
        ) {
          if (chatFetchSeq.get(chatId) === reqSeq) {
            set((prev) => ({
              chatLoading: { ...prev.chatLoading, [chatId]: false },
            }));
          }
          return false;
        }

        set((prev) => {
          const nextDirty = { ...prev.dirtyChats };
          delete nextDirty[chatId];
          const nextDrafts =
            chatId in prev.draftsByChat
              ? prev.draftsByChat
              : { ...prev.draftsByChat, [chatId]: page.chat.draftText };
          const targetUpdate =
            prev.selectedChatId === chatId && !(chatId in prev.chatPages)
              ? applyTargetFromChat(page.chat.lastTarget)
              : {};
          return {
            chatPages: { ...prev.chatPages, [chatId]: page },
            chatRevisions: { ...prev.chatRevisions, [chatId]: page.chatRevision },
            chatLoading: { ...prev.chatLoading, [chatId]: false },
            chatErrors: { ...prev.chatErrors, [chatId]: null },
            dirtyChats: nextDirty,
            draftsByChat: nextDrafts,
            ...targetUpdate,
          };
        });

        const pendingRev = pendingChatHighestRev.get(chatId);
        pendingChatHighestRev.delete(chatId);
        if (pendingRev !== undefined && pendingRev > page.chatRevision) {
          resyncStream(studioChatStream(chatId), pendingRev);
        }
        return true;
      } catch {
        pendingChatHighestRev.delete(chatId);
        if (get().scopeGeneration === gen) {
          set((prev) => ({
            chatLoading: { ...prev.chatLoading, [chatId]: false },
            chatErrors: {
              ...prev.chatErrors,
              [chatId]: "Could not load this conversation. Try again.",
            },
          }));
        }
        return false;
      }
    };

    const resyncStream = (stream: StudioStream, observedRev: number, forceReset = false): void => {
      const state = get();
      if (state.scope === null) {
        return;
      }
      const gen = state.scopeGeneration;
      const existing = resyncInFlight.get(stream);
      if (existing !== undefined && existing.gen === gen) {
        existing.highestSeenRev = Math.max(existing.highestSeenRev, observedRev);
        existing.highestArrivedDuringFetch = Math.max(
          existing.highestArrivedDuringFetch,
          observedRev,
        );
        if (forceReset) {
          existing.forceResetPending = true;
        }
        return;
      }
      const chatId = stream.startsWith("chat:") ? stream.slice("chat:".length) : null;
      const revBeforeFetch =
        chatId === null
          ? state.snapshotLoaded
            ? state.scopeRevision
            : -1
          : (state.chatRevisions[chatId] ?? -1);
      const entry: ResyncEntry = {
        gen,
        highestSeenRev: observedRev,
        highestArrivedDuringFetch: -1,
        forceResetPending: false,
      };
      resyncInFlight.set(stream, entry);
      const work = chatId === null ? fetchSnapshot(forceReset) : fetchChatPage(chatId, forceReset);

      void work.then(
        (succeeded) => {
          if (resyncInFlight.get(stream) !== entry) {
            return;
          }
          resyncInFlight.delete(stream);
          const after = get();
          if (after.scopeGeneration !== gen) {
            return;
          }
          if (entry.forceResetPending) {
            resyncStream(stream, 0, true);
            return;
          }
          if (!succeeded) {
            return;
          }
          const settledRev =
            chatId === null ? after.scopeRevision : (after.chatRevisions[chatId] ?? -1);
          const madeProgress = settledRev > revBeforeFetch;
          const higherArrivedDuringFetch = entry.highestArrivedDuringFetch > settledRev;
          if (entry.highestSeenRev > settledRev && (madeProgress || higherArrivedDuringFetch)) {
            resyncStream(stream, entry.highestSeenRev);
          }
        },
        () => {
          if (resyncInFlight.get(stream) === entry) {
            resyncInFlight.delete(stream);
          }
        },
      );
    };

    const runScopedAction = async <T>(options: {
      readonly busy?: boolean;
      readonly preSet?: Partial<StudioStoreState>;
      readonly fallbackError: string;
      readonly run: (api: StudioZekeApi, scope: StudioScope) => Promise<StudioAnswer<T>>;
      readonly onSuccess?: (data: T) => Promise<void> | void;
    }): Promise<T | null> => {
      const api = getApi();
      const state = get();
      if (api === undefined || state.scope === null) {
        return null;
      }
      const gen = state.scopeGeneration;
      const busy = options.busy === true;
      if (busy || options.preSet !== undefined) {
        set({
          ...(busy ? { busyAction: true, actionError: null } : {}),
          ...options.preSet,
        });
      }
      try {
        const answer = await options.run(api, state.scope);
        if (get().scopeGeneration !== gen) {
          return null;
        }
        if (!answer.ok) {
          set({ actionError: answer.message });
          return null;
        }
        if (options.onSuccess !== undefined) {
          await options.onSuccess(answer.data);
        } else if (busy) {
          set({ actionError: null });
        }
        return answer.data;
      } catch {
        if (get().scopeGeneration === gen) {
          set({ actionError: options.fallbackError });
        }
        return null;
      } finally {
        if (busy && get().scopeGeneration === gen) {
          set({ busyAction: false });
        }
      }
    };

    const onChatRemoved = (chatId: string) => {
      clearChatCaches([chatId]);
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
        set({
          scope: nextScope,
          scopeGeneration: prev.scopeGeneration + 1,
          ...initialScopedFields(),
        });
        if (nextScope !== null) {
          void fetchSnapshot(true);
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
            void fetchSnapshot(false);
          }
          if (
            prev.selectedChatId !== null &&
            (prev.dirtyChats[prev.selectedChatId] === true ||
              !(prev.selectedChatId in prev.chatPages))
          ) {
            void fetchChatPage(prev.selectedChatId, false);
          }
        }
      },

      loadSnapshot: async () => {
        await fetchSnapshot(false);
      },

      loadChatPage: async (chatId) => {
        await fetchChatPage(chatId, false);
      },

      selectChat: async (chatId) => {
        const state = get();
        if (chatId === null) {
          set({ selectedChatId: null, selectedPermissionMode: "supervised", actionError: null });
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
              : {};
        set({ selectedChatId: chatId, actionError: null, ...targetUpdate });
        syncMainVisibility();
        if (existingPage === undefined || state.dirtyChats[chatId] === true) {
          await fetchChatPage(chatId, false);
        }
      },

      startNewChat: () => {
        set({ selectedChatId: null, selectedPermissionMode: "supervised", actionError: null });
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
        const choice = modelsForProvider(provider, state.capabilities).find(
          (entry) => entry.model === model,
        );
        set({
          selectedProvider: provider,
          selectedModel: model,
          selectedReasoningEffort: resolveEffortForModel(choice, state.selectedReasoningEffort),
          userPickedModel: true,
        });
      },

      setPermissionMode: (mode) => {
        set({ selectedPermissionMode: mode });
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
        const target = buildRunTarget(
          {
            provider: state.selectedProvider,
            model: state.selectedModel,
            reasoningEffort: state.selectedReasoningEffort,
          },
          state.selectedPermissionMode,
        );

        sendInFlight = true;
        set({ sending: true, actionError: null });
        try {
          let chatId = state.selectedChatId;
          let createdNew = false;
          if (chatId === null) {
            const created = await api.createStudioChat({ lastTarget: target, expectedScope });
            if (get().scopeGeneration !== gen) {
              return false;
            }
            if (!created.ok) {
              set({ sending: false, actionError: created.message });
              return false;
            }
            chatId = created.data.chatId;
            createdNew = true;
            set({ selectedChatId: chatId });
            syncMainVisibility();
          }

          if (createdNew || !(chatId in get().chatPages)) {
            await fetchChatPage(chatId, false);
            if (get().scopeGeneration !== gen) {
              return false;
            }
          }

          const answer = await api.startStudioRun({
            chatId,
            clientRequestId: makeClientRequestId(),
            prompt,
            target,
            expectedScope,
          });
          if (get().scopeGeneration !== gen) {
            return false;
          }
          if (!answer.ok) {
            set({ sending: false, actionError: answer.message });
            return false;
          }
          set((prev) => ({
            sending: false,
            actionError: null,
            draftsByChat: {
              ...prev.draftsByChat,
              [chatId]: "",
              ...(createdNew ? { [newChatDraftKey]: "" } : {}),
            },
          }));
          return true;
        } catch {
          if (get().scopeGeneration === gen) {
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
        try {
          const capabilities = await api.getStudioCapabilities(force);
          if (get().scopeGeneration === gen) {
            set({ capabilities, ...reconcileCapabilitiesIntoState(capabilities) });
          }
        } catch {
          // Ignore transient capability probe errors.
        }
      },

      dismissError: () => {
        set({ actionError: null, snapshotError: null });
      },

      applyChangedEvent: (event) => {
        const state = get();
        if (
          state.scope === null ||
          !sameStudioScope(state.scope, {
            accountId: event.accountId,
            workspaceId: event.workspaceId,
          })
        ) {
          return;
        }
        if (event.stream === "scope") {
          if (!state.snapshotLoaded) {
            pendingScopeHighestRev = Math.max(pendingScopeHighestRev, event.nextRevision);
            return;
          }
          if (event.nextRevision <= state.scopeRevision) {
            return;
          }
          if (event.baseRevision !== state.scopeRevision) {
            resyncStream("scope", event.nextRevision);
            return;
          }
          const applied = applyScopePatches(
            {
              chats: state.chats,
              activeRuns: state.activeRuns,
              pendingApprovals: state.pendingApprovals,
              capabilities: state.capabilities,
              runnerPhase: state.runnerPhase,
              notice: state.notice,
            },
            event.patches,
          );
          const modelUpdate = applied.capabilitiesChanged
            ? reconcileCapabilitiesIntoState(applied.next.capabilities)
            : {};
          let selectionCleared = false;
          set((prev) => {
            const removed = removeChatsFromState(prev, applied.deletedChatIds);
            selectionCleared = removed.selectionCleared;
            return {
              scopeRevision: event.nextRevision,
              ...removed.patch,
              ...applied.next,
              ...modelUpdate,
            };
          });
          if (applied.deletedChatIds.length > 0) {
            clearChatCaches(applied.deletedChatIds);
          }
          if (selectionCleared) {
            syncMainVisibility();
          }
          return;
        }

        if (event.stream.startsWith("chat:")) {
          const chatId = event.stream.slice("chat:".length);
          const page = state.chatPages[chatId];
          if (page === undefined) {
            if (state.chatLoading[chatId] === true) {
              pendingChatHighestRev.set(
                chatId,
                Math.max(pendingChatHighestRev.get(chatId) ?? 0, event.nextRevision),
              );
            }
            return;
          }
          const currentRev = state.chatRevisions[chatId] ?? page.chatRevision;
          if (event.nextRevision <= currentRev) {
            return;
          }
          if (event.baseRevision !== currentRev) {
            resyncStream(event.stream, event.nextRevision);
            return;
          }
          const updatedPage = applyChatPatches(
            page,
            event.patches,
            event.nextRevision,
            realActivityParentIdsByRun,
          );
          set((prev) => ({
            chatPages: { ...prev.chatPages, [chatId]: updatedPage },
            chatRevisions: { ...prev.chatRevisions, [chatId]: event.nextRevision },
          }));
        }
      },

      applyInvalidatedEvent: (event) => {
        const state = get();
        const eventScope =
          event.accountId !== null && event.workspaceId !== null
            ? { accountId: event.accountId, workspaceId: event.workspaceId }
            : null;
        if (event.reason === "scope_changed") {
          if (eventScope !== null && sameStudioScope(state.scope, eventScope)) {
            resyncStream("scope", 0, true);
          }
          return;
        }
        if (state.scope === null || !sameStudioScope(state.scope, eventScope)) {
          return;
        }
        if (event.reason === "background_chat_changed") {
          const chatId =
            event.chatId ??
            (event.stream.startsWith("chat:") ? event.stream.slice("chat:".length) : null);
          if (chatId === null) {
            return;
          }
          if (state.visible && state.selectedChatId === chatId) {
            resyncStream(studioChatStream(chatId), event.nextRevision);
          } else {
            set((prev) =>
              prev.dirtyChats[chatId] === true
                ? prev
                : { dirtyChats: { ...prev.dirtyChats, [chatId]: true } },
            );
          }
          return;
        }
        if (event.stream === "scope") {
          resyncStream("scope", event.nextRevision);
          if (state.visible && state.selectedChatId !== null) {
            // Pass 0 so the scope stream's revision never contaminates the chat stream.
            resyncStream(studioChatStream(state.selectedChatId), 0);
          }
          return;
        }
        if (event.stream.startsWith("chat:") && state.visible && state.selectedChatId !== null) {
          const selectedStream = studioChatStream(state.selectedChatId);
          if (event.stream === selectedStream) {
            resyncStream(selectedStream, event.nextRevision);
          }
        }
      },

      resetForTests: () => {
        resetTransientTrackers();
        set({
          scope: null,
          scopeGeneration: 0,
          visible: false,
          enabled: true,
          capabilities: [],
          runnerPhase: "idle",
          ...initialScopedFields(),
        });
      },
    };

    return {
      scope: null,
      scopeGeneration: 0,
      visible: false,
      enabled: true,
      capabilities: [],
      runnerPhase: "idle",
      ...initialScopedFields(),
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
