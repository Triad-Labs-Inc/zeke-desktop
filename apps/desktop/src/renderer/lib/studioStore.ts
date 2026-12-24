import type {
  ProviderSetupStep,
  RunnerProviderCapability,
  RunTarget,
  StudioPermissionMode,
  StudioScope,
  StudioProvider,
} from "@zeke/shared";
import { capPermissionMode } from "@zeke/shared/studioState";
import { useEffect } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { SlidesPresenterZekeApi } from "../../slidesPresenterIpc.ts";
import { hasGuidedInstall, hasGuidedSignIn } from "../../studio/providerSetup.ts";
import type { StudioAnswer, StudioDeleteChatOptions, StudioZekeApi } from "../../studioIpc.ts";
import { createStudioFileStoreActions } from "./studioFileActions.ts";
import { createStudioCodebaseActions } from "./studioCodebaseActions.ts";
import { createStudioOrganizeActions } from "./studioOrganizeActions.ts";
import { createStudioBoardAskActions } from "./studioBoardAskActions.ts";
import {
  buildRunTarget,
  clampPermissionModeForProvider,
  modelsForProvider,
  readDefaultPermissionMode,
  readFullAccessAcknowledged,
  readOnboardingCompleted,
  readStickyEfforts,
  readStudioFavorites,
  reconcileModelSelection,
  resolveEffortForModel,
  studioModelKey,
  writeDefaultPermissionMode,
  writeFullAccessAcknowledged,
  writeOnboardingCompleted,
  writeStickyEfforts,
  writeStudioFavorites,
} from "./studioModels.ts";
import { findLastEligibleBaselineRun } from "./studioModelSwitch.ts";
import { removeChatsFromState } from "./studioPatches.ts";
import { createStudioPreviewAndSearchActions } from "./studioPreviewAndSearchActions.ts";
import { createStudioStoreSync } from "./studioStoreSync.ts";
import { flushPendingDocSavesForScope } from "./studioWorkspaceSwitch.ts";
import {
  draftKeyOf,
  initialScopedFields,
  initialStudioStoreState,
  makeClientRequestId,
  newChatDraftKey,
  newChatPermissionMode,
  sameStudioScope,
  type StudioStoreActions,
  type StudioStoreSlice,
  withSupportedPermissionMode,
  type StudioProviderSetupState,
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

/**
 * The store's window API: Studio's calls, and presenter view's, which a deck
 * opened from Studio presents through.
 */
type StudioWindowApiProvider = () => (StudioZekeApi & SlidesPresenterZekeApi) | undefined;

const defaultApiProvider: StudioWindowApiProvider = () =>
  typeof window !== "undefined" ? window.zeke : undefined;

export const createStudioStore = (
  getApi: StudioWindowApiProvider = defaultApiProvider,
): StoreApi<StudioStoreSlice> => {
  let sendInFlight = false;
  let lastReportedVisibleChat: string | null | undefined = undefined;
  let lastReportedScope: StudioScope | null = null;
  const setupAttempts = new Map<StudioProvider, number>();
  let capabilitiesRequestSeq = 0;
  let capabilitiesVersion = 0;
  let handoffPreviewSeq = 0;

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
      // Never touches `selectedPermissionMode` or `draftsByChat`; callers pass the
      // result through `withSupportedPermissionMode`, which can only narrow the mode.
      return {
        selectedProvider: nextModel.provider,
        selectedModel: nextModel.model,
        selectedReasoningEffort: nextModel.reasoningEffort,
      };
    };

    const applyTargetFromChat = (target: RunTarget | null) => {
      const state = get();
      if (target === null) {
        return { selectedPermissionMode: newChatPermissionMode(state) };
      }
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
        selectedPermissionMode: clampPermissionModeForProvider(
          target.options.permissionMode,
          reconciled.provider,
          state.capabilities,
        ),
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
      onScopeChangedReset: () => {
        previewAndSearch.resetTrackers();
        codebaseActions.resetTrackers();
      },
      onLibraryFilesReconciled: (files) => {
        previewAndSearch.reconcileLibraryFiles(files);
      },
      onLibraryFilesUpserted: (files) => {
        previewAndSearch.reconcileLibraryUpserts(files);
      },
    });

    const codebaseActions = createStudioCodebaseActions({ getApi, get, set });

    /** A setup step belongs to the workspace it was clicked in: stop it before leaving. */
    const cancelRunningSetups = () => {
      const { providerSetup, actions } = get();
      for (const provider of setupAttempts.keys()) {
        if (providerSetup[provider]?.phase != null) {
          actions.cancelProviderSetup(provider);
        }
      }
    };

    const resetTransientTrackers = () => {
      sync.resetSyncTrackers();
      previewAndSearch.resetTrackers();
      codebaseActions.resetTrackers();
      sendInFlight = false;
      lastReportedVisibleChat = undefined;
      lastReportedScope = null;
      capabilitiesRequestSeq += 1;
      capabilitiesVersion += 1;
      handoffPreviewSeq += 1;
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
      const prev = get();
      if (prev.selectedChatId === chatId || prev.pendingHandoff?.chatId === chatId) {
        handoffPreviewSeq += 1;
      }
      set((state) => ({
        ...removeChatsFromState(state, [chatId], newChatPermissionMode(state)).patch,
      }));
      syncMainVisibility();
    };

    const deleteChatReportingResult = async (
      chatId: string,
      options?: StudioDeleteChatOptions,
    ): Promise<boolean> => {
      let deleted = false;
      await runScopedAction({
        busy: true,
        fallbackError: "Could not delete this conversation.",
        run: (api, scope) => api.deleteStudioChat(chatId, scope, options),
        onSuccess: () => {
          deleted = true;
          onChatRemoved(chatId);
        },
      });
      return deleted;
    };

    const fileActions = createStudioFileStoreActions({
      getApi,
      get,
      set,
      syncMainVisibility,
      fetchChatPage: sync.fetchChatPage,
      onResetHandoff: () => {
        handoffPreviewSeq += 1;
      },
      onFileRestored: (fileId) => {
        void previewAndSearch.actions.openFilePreview(fileId, null);
      },
      onLibraryFilesReconciled: (files) => {
        previewAndSearch.reconcileLibraryFiles(files);
      },
    });

    const previewAndSearch = createStudioPreviewAndSearchActions({
      getApi,
      get,
      set,
      selectChat: (chatId) => actions.selectChat(chatId),
      refreshLibraryFiles: fileActions.refreshLibraryFiles,
      listFileVersions: fileActions.listFileVersions,
    });

    const actions: StudioStoreActions = {
      setScope: (nextScope) => {
        const prev = get();
        if (sameStudioScope(prev.scope, nextScope)) {
          return;
        }
        cancelRunningSetups();
        resetTransientTrackers();
        const favorites = nextScope !== null ? readStudioFavorites(nextScope) : [];
        const stickyEfforts = nextScope !== null ? readStickyEfforts(nextScope) : {};
        const defaultPermissionMode =
          nextScope !== null ? readDefaultPermissionMode(nextScope) : "supervised";
        const fullAccessAcknowledged =
          nextScope !== null ? readFullAccessAcknowledged(nextScope) : false;
        const onboardingCompleted = nextScope !== null ? readOnboardingCompleted(nextScope) : false;
        const scoped = initialScopedFields();
        set({
          scope: nextScope,
          scopeGeneration: prev.scopeGeneration + 1,
          ...scoped,
          favorites,
          stickyEfforts,
          defaultPermissionMode,
          fullAccessAcknowledged,
          onboardingCompleted,
          selectedPermissionMode: newChatPermissionMode({
            defaultPermissionMode,
            selectedProvider: scoped.selectedProvider,
            capabilities: prev.capabilities,
          }),
        });
        if (nextScope !== null) {
          void sync.fetchSnapshot(true);
          void flushPendingDocSavesForScope(nextScope, actions.patchDocument, (fileId) => {
            // An editor open on the file says itself what it could not save.
            if (sameStudioScope(get().scope, nextScope) && get().previewTarget?.fileId !== fileId) {
              set({
                actionError:
                  "The last edit you made here before leaving this workspace could not be saved, because the file changed since.",
              });
            }
          });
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
            prev.chatLoading[prev.selectedChatId] !== true &&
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
        handoffPreviewSeq += 1;
        if (chatId === null) {
          set({
            activeView: "chats",
            selectedChatId: null,
            selectedPermissionMode: newChatPermissionMode(state),
            selectionEpoch: nextSelectionEpoch,
            pendingHandoff: null,
            loadingHandoffPreview: false,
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
          activeView: "chats",
          selectedChatId: chatId,
          selectionEpoch: nextSelectionEpoch,
          pendingHandoff: null,
          loadingHandoffPreview: false,
          actionError: null,
          ...targetUpdate,
        });
        syncMainVisibility();
        if (
          state.chatLoading[chatId] !== true &&
          (existingPage === undefined || state.dirtyChats[chatId] === true)
        ) {
          await sync.fetchChatPage(chatId, false);
        }
      },

      startNewChat: (projectId, target) => {
        handoffPreviewSeq += 1;
        set((prev) => ({
          activeView: "chats",
          selectedChatId: null,
          sidebarMode: "active",
          newChatProjectId: projectId === undefined ? prev.selectedProjectId : projectId,
          newChatCodebaseId: target?.codebaseId ?? null,
          newChatExecutionMode: target?.executionMode ?? "project_only",
          selectedPermissionMode: newChatPermissionMode(prev),
          selectionEpoch: prev.selectionEpoch + 1,
          pendingHandoff: null,
          loadingHandoffPreview: false,
          actionError: null,
        }));
        syncMainVisibility();
      },

      setDraft: (chatId, text) => {
        const key = draftKeyOf(chatId);
        const prevState = get();
        if (prevState.draftsByChat[key] === text) {
          return;
        }
        if (chatId === prevState.selectedChatId) {
          handoffPreviewSeq += 1;
        }
        set((prev) => ({
          draftsByChat: { ...prev.draftsByChat, [key]: text },
          ...(chatId === prev.selectedChatId && prev.loadingHandoffPreview
            ? { loadingHandoffPreview: false }
            : {}),
        }));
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
        handoffPreviewSeq += 1;
        const key = studioModelKey(provider, model);
        const choice = modelsForProvider(provider, state.capabilities).find(
          (entry) => entry.model === model,
        );
        const nextEffort = resolveEffortForModel(
          choice,
          state.stickyEfforts[key] ?? state.selectedReasoningEffort,
        );
        const activePage =
          state.selectedChatId !== null ? state.chatPages[state.selectedChatId] : undefined;
        const baselineRun =
          activePage !== undefined
            ? findLastEligibleBaselineRun(
                activePage.runs,
                activePage.messages,
                activePage.activities,
              )
            : null;
        // A new-chat draft follows the sticky default for the new harness unless the
        // user explicitly opted this draft into thread-scoped Full access; an open
        // chat keeps its mode, capped by a cross-provider baseline and narrowed to
        // what the new harness supports.
        const nextPermissionMode =
          state.selectedChatId === null
            ? state.selectedPermissionMode === "full_access"
              ? clampPermissionModeForProvider("full_access", provider, state.capabilities)
              : newChatPermissionMode(state, provider)
            : clampPermissionModeForProvider(
                baselineRun !== null && baselineRun.target.provider !== provider
                  ? capPermissionMode(
                      state.selectedPermissionMode,
                      baselineRun.target.options.permissionMode,
                    )
                  : state.selectedPermissionMode,
                provider,
                state.capabilities,
              );
        set({
          selectedProvider: provider,
          selectedModel: model,
          selectedReasoningEffort: nextEffort,
          selectedPermissionMode: nextPermissionMode,
          userPickedModel: true,
          loadingHandoffPreview: false,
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
        handoffPreviewSeq += 1;
        const nextStickyEfforts = { ...state.stickyEfforts, [key]: resolved };
        writeStickyEfforts(nextStickyEfforts, state.scope);
        set({
          selectedReasoningEffort: resolved,
          stickyEfforts: nextStickyEfforts,
          loadingHandoffPreview: false,
          selectionEpoch: state.selectionEpoch + 1,
        });
      },

      setPermissionMode: (requested) => {
        const state = get();
        const mode = clampPermissionModeForProvider(
          requested,
          state.selectedProvider,
          state.capabilities,
        );
        handoffPreviewSeq += 1;
        // Switching a thread to Full access in the composer stays scoped to the
        // current thread; setting Full access as the global default stays deliberate
        // in Settings › Studio (`setDefaultPermissionMode`).
        if (mode !== "full_access") {
          writeDefaultPermissionMode(mode, state.scope);
        }
        set((prev) => ({
          selectedPermissionMode: mode,
          ...(mode !== "full_access" ? { defaultPermissionMode: mode } : {}),
          loadingHandoffPreview: false,
          selectionEpoch: prev.selectionEpoch + 1,
        }));
      },

      acknowledgeFullAccess: () => {
        const state = get();
        if (state.fullAccessAcknowledged) {
          return;
        }
        writeFullAccessAcknowledged(true, state.scope);
        set({ fullAccessAcknowledged: true });
      },

      completeOnboarding: (provider) => {
        const state = get();
        if (state.scope === null) {
          return;
        }
        if (!state.onboardingCompleted) {
          writeOnboardingCompleted(true, state.scope);
          set({ onboardingCompleted: true });
        }
        if (provider !== undefined && provider !== state.selectedProvider) {
          const choices = modelsForProvider(provider, state.capabilities);
          const chosen = choices.find((choice) => choice.isDefault) ?? choices[0];
          if (chosen !== undefined) {
            actions.setModelSelection(provider, chosen.model);
          }
        }
      },

      setRunTarget: (target) => {
        const state = get();
        handoffPreviewSeq += 1;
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
          selectedPermissionMode: clampPermissionModeForProvider(
            target.options.permissionMode,
            target.provider,
            state.capabilities,
          ),
          stickyEfforts: nextStickyEfforts,
          userPickedModel: true,
          loadingHandoffPreview: false,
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

      triggerProviderAction: async (provider, action) => {
        const api = getApi();
        const state = get();
        if (api === undefined || state.scope === null) {
          return null;
        }
        const gen = state.scopeGeneration;
        const mutatesCapabilities =
          action === "connect" ||
          action === "disconnect" ||
          action === "recheck" ||
          action === "install" ||
          action === "sign_in";
        const reqSeq = mutatesCapabilities ? ++capabilitiesRequestSeq : capabilitiesRequestSeq;
        const startCapVersion = capabilitiesVersion;
        try {
          const answer = await api.triggerStudioProviderAction({
            provider,
            action,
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
            set((prev) =>
              withSupportedPermissionMode(prev, {
                capabilities: nextCapabilities,
                ...reconcileCapabilitiesIntoState(nextCapabilities),
              }),
            );
          }
          return answer.data;
        } catch {
          if (get().scopeGeneration === gen) {
            set({ actionError: "Could not complete that setup action. Try again." });
          }
          return null;
        }
      },

      setUpProvider: async (provider) => {
        if (get().providerSetup[provider]?.phase != null) {
          return;
        }
        const attempt = (setupAttempts.get(provider) ?? 0) + 1;
        setupAttempts.set(provider, attempt);
        const update = (next: StudioProviderSetupState) => {
          if (setupAttempts.get(provider) === attempt) {
            set((prev) => ({ providerSetup: { ...prev.providerSetup, [provider]: next } }));
          }
        };
        /** Runs one step; `true` means the next one may start. */
        const runStep = async (step: ProviderSetupStep): Promise<boolean> => {
          update({ phase: step === "install" ? "installing" : "signing_in", error: null });
          const result = await get().actions.triggerProviderAction(provider, step);
          if (setupAttempts.get(provider) !== attempt) {
            return false;
          }
          if (result?.setup?.outcome === "done") {
            return true;
          }
          update({
            phase: null,
            error:
              result?.setup?.outcome === "cancelled"
                ? null
                : (result?.setup?.message ?? "Could not finish setup. Try again."),
          });
          return false;
        };
        const statusNow = () => get().capabilities.find((cap) => cap.provider === provider)?.status;
        const before = statusNow();
        if (
          (before === "not_installed" || before === "unsupported_version") &&
          hasGuidedInstall(provider) &&
          !(await runStep("install"))
        ) {
          return;
        }
        if (statusNow() !== "ready" && hasGuidedSignIn(provider) && !(await runStep("sign_in"))) {
          return;
        }
        update({ phase: null, error: null });
      },

      cancelProviderSetup: (provider) => {
        setupAttempts.set(provider, (setupAttempts.get(provider) ?? 0) + 1);
        set((prev) => ({
          providerSetup: { ...prev.providerSetup, [provider]: { phase: null, error: null } },
        }));
        void get().actions.triggerProviderAction(provider, "cancel_setup");
      },

      sendPrompt: async (rawPrompt, targetOverride) => {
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
        const submittedAttachments = state.pendingAttachmentsByChat[sourceDraftKey] ?? [];
        const target =
          targetOverride ??
          buildRunTarget(
            {
              provider: state.selectedProvider,
              model: state.selectedModel,
              reasoningEffort: state.selectedReasoningEffort,
            },
            state.selectedPermissionMode,
            state.capabilities,
          );

        const restoreSubmittedDraft = (targetKey: string) => {
          set((prev) => {
            const hasNewDraft = (prev.draftsByChat[targetKey] ?? "").length > 0;
            const hasNewAttachments = (prev.pendingAttachmentsByChat[targetKey] ?? []).length > 0;
            if (hasNewDraft && hasNewAttachments) {
              return prev;
            }
            return {
              ...(!hasNewDraft
                ? { draftsByChat: { ...prev.draftsByChat, [targetKey]: submittedDraft } }
                : {}),
              ...(!hasNewAttachments && submittedAttachments.length > 0
                ? {
                    pendingAttachmentsByChat: {
                      ...prev.pendingAttachmentsByChat,
                      [targetKey]: submittedAttachments,
                    },
                  }
                : {}),
            };
          });
        };

        sendInFlight = true;
        // Optimistically clear ONLY the submitted draft and attachments right away so
        // anything added while `createStudioChat`/`startStudioRun` is pending is kept.
        set((prev) => ({
          sending: true,
          actionError: null,
          draftsByChat:
            prev.draftsByChat[sourceDraftKey] === ""
              ? prev.draftsByChat
              : { ...prev.draftsByChat, [sourceDraftKey]: "" },
          ...(submittedAttachments.length > 0
            ? {
                pendingAttachmentsByChat: {
                  ...prev.pendingAttachmentsByChat,
                  [sourceDraftKey]: [],
                },
              }
            : {}),
        }));
        let activeChatId: string | null = state.selectedChatId;
        try {
          let createdNew = false;
          if (activeChatId === null) {
            const draftCodebase =
              state.newChatCodebaseId === null
                ? undefined
                : state.codebases.find(
                    (codebase) =>
                      codebase.codebaseId === state.newChatCodebaseId &&
                      codebase.projectId === state.newChatProjectId,
                  );
            const created = await api.createStudioChat({
              lastTarget: target,
              projectId: state.newChatProjectId,
              ...(draftCodebase !== undefined
                ? {
                    codebaseId: draftCodebase.codebaseId,
                    executionMode: state.newChatExecutionMode,
                  }
                : {}),
              expectedScope,
            });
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
              const attachedWhileCreating = prev.pendingAttachmentsByChat[newChatDraftKey] ?? [];
              return {
                selectedChatId: nextChatId,
                // Sent from a project's home, the new thread opens in its place.
                ...(prev.activeView === "project" ? { activeView: "chats" as const } : {}),
                chats: prev.chats.some((entry) => entry.chat.chatId === nextChatId)
                  ? prev.chats
                  : [
                      {
                        chat: created.data,
                        activeRunStatus: null,
                        pendingApprovalCount: 0,
                        hasInterruptedRun: false,
                      },
                      ...prev.chats,
                    ],
                draftsByChat: {
                  ...prev.draftsByChat,
                  [newChatDraftKey]: "",
                  ...(typedWhileCreating.length > 0 ? { [nextChatId]: typedWhileCreating } : {}),
                },
                ...(attachedWhileCreating.length > 0
                  ? {
                      pendingAttachmentsByChat: {
                        ...prev.pendingAttachmentsByChat,
                        [newChatDraftKey]: [],
                        [nextChatId]: attachedWhileCreating,
                      },
                    }
                  : {}),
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
            ...(submittedAttachments.length > 0 ? { attachments: submittedAttachments } : {}),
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

      requestHandoffOrSend: async (rawPrompt) => {
        const prompt = rawPrompt.trim();
        const api = getApi();
        const state = get();
        if (
          prompt.length === 0 ||
          sendInFlight ||
          state.loadingHandoffPreview ||
          api === undefined ||
          state.scope === null
        ) {
          return false;
        }
        const chatId = state.selectedChatId;
        if (chatId === null) {
          return actions.sendPrompt(rawPrompt);
        }
        const page = state.chatPages[chatId];
        const pageMayBeStale = page === undefined || state.dirtyChats[chatId] === true;
        const baselineRun =
          page !== undefined
            ? findLastEligibleBaselineRun(page.runs, page.messages, page.activities)
            : null;
        // Skip the Main handoff preview ONLY when the loaded chat page is fresh and
        // proves this send does not cross provider boundaries.
        if (
          !pageMayBeStale &&
          (baselineRun === null || baselineRun.target.provider === state.selectedProvider)
        ) {
          return actions.sendPrompt(rawPrompt);
        }

        const gen = state.scopeGeneration;
        const startSelectionEpoch = state.selectionEpoch;
        const reqSeq = ++handoffPreviewSeq;
        const expectedScope = state.scope;
        const target = buildRunTarget(
          {
            provider: state.selectedProvider,
            model: state.selectedModel,
            reasoningEffort: state.selectedReasoningEffort,
          },
          state.selectedPermissionMode,
          state.capabilities,
        );
        set({ loadingHandoffPreview: true, actionError: null });
        try {
          const answer = await api.previewStudioHandoff({
            chatId,
            target,
            prompt,
            expectedScope,
          });
          const latest = get();
          if (
            handoffPreviewSeq !== reqSeq ||
            latest.scopeGeneration !== gen ||
            latest.selectedChatId !== chatId ||
            latest.selectionEpoch !== startSelectionEpoch
          ) {
            if (handoffPreviewSeq === reqSeq && latest.scopeGeneration === gen) {
              set({ loadingHandoffPreview: false });
            }
            return false;
          }
          if (!answer.ok) {
            set({ loadingHandoffPreview: false, actionError: answer.message });
            return false;
          }
          if (!answer.data.required) {
            set({ loadingHandoffPreview: false });
            return actions.sendPrompt(rawPrompt);
          }
          set({
            loadingHandoffPreview: false,
            pendingHandoff: {
              chatId,
              prompt,
              rawDraft: rawPrompt,
              target,
              preview: answer.data,
            },
          });
          return false;
        } catch {
          const latest = get();
          if (
            handoffPreviewSeq === reqSeq &&
            latest.scopeGeneration === gen &&
            latest.selectedChatId === chatId &&
            latest.selectionEpoch === startSelectionEpoch
          ) {
            set({
              loadingHandoffPreview: false,
              actionError: "Could not preview context handoff right now. Try again.",
            });
          } else if (handoffPreviewSeq === reqSeq && latest.scopeGeneration === gen) {
            set({ loadingHandoffPreview: false });
          }
          return false;
        }
      },

      confirmHandoff: async () => {
        const state = get();
        const pending = state.pendingHandoff;
        if (sendInFlight) {
          return false;
        }
        if (pending === null || state.selectedChatId !== pending.chatId) {
          set({ pendingHandoff: null });
          return false;
        }
        const gen = state.scopeGeneration;
        const effectivePermissionMode = pending.preview.effectivePermissionMode;
        const effectiveTarget: RunTarget = {
          ...pending.target,
          options: {
            ...pending.target.options,
            permissionMode: effectivePermissionMode,
          },
        };
        set({ selectedPermissionMode: effectivePermissionMode });
        try {
          return await actions.sendPrompt(pending.rawDraft, effectiveTarget);
        } finally {
          const latest = get();
          if (latest.scopeGeneration === gen && latest.pendingHandoff === pending) {
            set({ pendingHandoff: null });
          }
        }
      },

      cancelHandoff: () => {
        handoffPreviewSeq += 1;
        set({ pendingHandoff: null, loadingHandoffPreview: false });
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

      deleteChat: async (chatId, options) => {
        await deleteChatReportingResult(chatId, options);
      },

      ...fileActions,
      ...createStudioBoardAskActions({ getApi, get }),
      ...previewAndSearch.actions,
      ...codebaseActions.actions,
      ...createStudioOrganizeActions({
        getApi,
        get,
        set,
        runScopedAction,
        deleteChat: deleteChatReportingResult,
        syncMainVisibility,
        onResetHandoff: () => {
          handoffPreviewSeq += 1;
        },
      }),

      slidesPresenter: () => getApi(),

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
          set((prev) =>
            withSupportedPermissionMode(prev, {
              capabilities,
              ...reconcileCapabilitiesIntoState(capabilities),
            }),
          );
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
