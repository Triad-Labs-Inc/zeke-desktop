import type {
  RunnerProviderCapability,
  RunTarget,
  StudioPermissionMode,
  StudioScope,
  StudioProvider,
} from "@zeke/shared";
import {
  capPermissionMode,
  findOptionValueForLegacyEffort,
  sanitizeRunTargetExtraOptions,
  studioPrimaryThinkingOptionIds,
} from "@zeke/shared/studioState";
import { useEffect } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { SlidesPresenterZekeApi } from "../../slidesPresenterIpc.ts";
import { hasGuidedInstall, hasGuidedSignIn } from "../../studio/providerSetup.ts";
import type {
  StudioAnswer,
  StudioDeleteChatOptions,
  StudioStopThreadResult,
  StudioZekeApi,
} from "../../studioIpc.ts";
import { withHiddenShown } from "./shownText.ts";
import { readKeepsAsking, writeKeepsAsking } from "./studioApps.ts";
import { createStudioFileStoreActions } from "./studioFileActions.ts";
import { createStudioCodebaseActions } from "./studioCodebaseActions.ts";
import { createStudioOrganizeActions } from "./studioOrganizeActions.ts";
import { createStudioBoardAskActions } from "./studioBoardAskActions.ts";
import {
  buildRunTarget,
  clampPermissionModeForProvider,
  classifyModelChoiceOptions,
  modelOptionsForChoice,
  modelsForProvider,
  readDefaultPermissionMode,
  readFullAccessAcknowledged,
  readOnboardingCompleted,
  readStickyEfforts,
  type LastModelByProvider,
  readLastModels,
  readStickyModelOptions,
  readStudioFavorites,
  reconcileModelSelection,
  resolveEffectiveModelOptions,
  resolveEffortForModel,
  studioModelKey,
  updateStickyModelOption,
  writeDefaultPermissionMode,
  writeFullAccessAcknowledged,
  writeOnboardingCompleted,
  writeStickyEfforts,
  writeLastModels,
  writeStickyModelOptions,
  writeStudioFavorites,
} from "./studioModels.ts";
import { findLastEligibleBaselineRun } from "./studioModelSwitch.ts";
import { removeChatsFromState, settleChatsInState } from "./studioPatches.ts";
import { withWordsAdded } from "./studioNewThreadDrafts.ts";
import { activeProjectIdOf } from "./studioProjects.ts";
import { createStudioPreviewAndSearchActions } from "./studioPreviewAndSearchActions.ts";
import { createStudioStoreSync } from "./studioStoreSync.ts";
import { flushPendingDocSavesForScope } from "./studioWorkspaceSwitch.ts";
import {
  draftKeyOf,
  initialScopedFields,
  initialStudioStoreState,
  makeClientRequestId,
  newChatPermissionMode,
  sameStudioScope,
  type StudioProviderSetupState,
  type StudioProviderUpdateState,
  type StudioSetupStep,
  type StudioStoreActions,
  type StudioStoreSlice,
  type StudioStoreState,
  withSupportedPermissionMode,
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

/** Stop came too late for the task it was aimed at. */
const taskOverText = "That task had already ended. Nothing that came after it was stopped.";
const talkChangedText =
  "These threads changed just now, so nothing was decided. Check and press again.";

interface EndedAppChoice {
  /** How many had ended by then. */
  readonly count: number;
  readonly notSaved: string | null;
}

/** The choices of connected apps that main saves, or has answered, in one opening of a workspace. */
interface AppChoices {
  /** By thread and app, only the newest: main answers in the order it is asked. */
  readonly underWay: Map<string, Map<string, Promise<unknown>>>;
  /** What became of the last one of each app. */
  readonly ended: Map<string, Map<string, EndedAppChoice>>;
  endedCount: number;
}

const noAppChoices = (): AppChoices => ({
  underWay: new Map(),
  ended: new Map(),
  endedCount: 0,
});

const choiceNotSaved: StudioAnswer<never> = {
  ok: false,
  error: "internal_error",
  message: "Zeke couldn’t save this. Try again.",
};

/**
 * Why the agent would work with other apps than the person chose, or `null`. One that is gone
 * can't be turned off, and the agent can't have it either.
 */
const whyNotAsChosen = (saved: StudioAnswer<unknown>, isOn: boolean): string | null =>
  !saved.ok && (isOn || saved.error !== "not_found") ? withHiddenShown(saved.message) : null;

/** Waits until the thread has no choice under way, then says why one failed after `since`. */
const whyNotSaved = async (
  { underWay, ended }: AppChoices,
  chatId: string,
  since: number,
): Promise<string | null> => {
  let saving = underWay.get(chatId);
  while (saving !== undefined) {
    await Promise.all(saving.values());
    saving = underWay.get(chatId);
  }
  for (const { count, notSaved } of ended.get(chatId)?.values() ?? []) {
    if (count > since && notSaved !== null) return notSaved;
  }
  return null;
};

const defaultApiProvider: StudioWindowApiProvider = () =>
  typeof window !== "undefined" ? window.zeke : undefined;

/** `providerSetup` with one provider's entry replaced, or left out when `next` is undefined. */
const withProviderSetup = (
  { providerSetup }: Pick<StudioStoreState, "providerSetup">,
  provider: StudioProvider,
  next: StudioProviderSetupState | undefined,
): StudioStoreState["providerSetup"] => {
  const { [provider]: _replaced, ...others } = providerSetup;
  return next === undefined ? others : { ...others, [provider]: next };
};

export const createStudioStore = (
  getApi: StudioWindowApiProvider = defaultApiProvider,
): StoreApi<StudioStoreSlice> => {
  let sendInFlight = false;
  let appChoices = noAppChoices();
  let lastReportedVisibleChat: string | null | undefined = undefined;
  let lastReportedScope: StudioScope | null = null;
  const setupAttempts = new Map<StudioProvider, number>();
  let capabilitiesRequestSeq = 0;
  let capabilitiesVersion = 0;
  let handoffPreviewSeq = 0;
  let fullAccessUseAppsTurn = 0;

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
          extra: sanitizeRunTargetExtraOptions(state.selectedModelOptions),
        },
        userPickedModel: state.userPickedModel,
        capabilities,
        // Keep restored chat history isolated from global model stickies even
        // when live capabilities arrive after `selectChat`.
        ...(state.selectionFromChatTarget
          ? { stickyOptions: {} }
          : { stickyEfforts: state.stickyEfforts, stickyOptions: state.stickyModelOptions }),
      });
      // Never touches `selectedPermissionMode` or `draftsByChat`; callers pass the
      // result through `withSupportedPermissionMode`, which can only narrow the mode.
      return {
        selectedProvider: nextModel.provider,
        selectedModel: nextModel.model,
        selectedReasoningEffort: nextModel.reasoningEffort,
        selectedModelOptions: nextModel.extra ?? {},
      };
    };

    const applyTargetFromChat = (target: RunTarget | null) => {
      const state = get();
      if (target === null) {
        return {
          selectedPermissionMode: newChatPermissionMode(state),
          selectionFromChatTarget: false,
        };
      }
      const explicitExtra = sanitizeRunTargetExtraOptions(target.options.extra);
      const reconciled = reconcileModelSelection({
        current: {
          provider: target.provider,
          model: target.model,
          reasoningEffort: target.options.reasoningEffort,
          extra: explicitExtra,
        },
        userPickedModel: true,
        capabilities: state.capabilities,
        // Keep chat history isolated from another model/thread's sticky options
        // while still resolving descriptor defaults when live capabilities exist.
        stickyOptions: {},
      });
      const restoredMode = clampPermissionModeForProvider(
        target.options.permissionMode,
        reconciled.provider,
        state.capabilities,
      );
      return {
        selectedProvider: reconciled.provider,
        selectedModel: reconciled.model,
        selectedReasoningEffort: reconciled.reasoningEffort,
        selectedModelOptions: reconciled.extra ?? {},
        // Never silently restore a pre-upgrade Full access thread before the current
        // Full access disclosure has been acknowledged in this workspace.
        selectedPermissionMode:
          restoredMode === "full_access" && !state.fullAccessAcknowledged
            ? "supervised"
            : restoredMode,
        userPickedModel: true,
        selectionFromChatTarget: true,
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
      onSnapshotApplied: () => {
        tellMainOfFullAccess();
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
        if (providerSetup[provider]?.error === null) {
          actions.cancelProviderSetup(provider);
        }
      }
    };

    const resetTransientTrackers = () => {
      sync.resetSyncTrackers();
      previewAndSearch.resetTrackers();
      codebaseActions.resetTrackers();
      sendInFlight = false;
      // What main never answered in the workspace before must not hold a message here.
      appChoices = noAppChoices();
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
      /**
       * Takes the reason where the person acted elsewhere than in Studio, which then shows none.
       * Told also once another workspace is open.
       */
      readonly onFailed?: ((message: string) => void) | undefined;
    }): Promise<void> => {
      const fail = options.onFailed ?? ((actionError: string) => set({ actionError }));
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
        const isStillOpen = get().scopeGeneration === gen;
        if (!answer.ok) {
          if (isStillOpen || options.onFailed !== undefined) {
            fail(answer.message);
          }
          return;
        }
        if (!isStillOpen) {
          return;
        }
        if (options.onSuccess !== undefined) {
          options.onSuccess(answer.data);
        } else if (busy) {
          set({ actionError: null });
        }
      } catch {
        if (get().scopeGeneration === gen || options.onFailed !== undefined) {
          fail(options.fallbackError);
        }
      } finally {
        if (busy && get().scopeGeneration === gen) {
          set({ busyAction: false });
        }
      }
    };

    /**
     * Main lets nothing go out, or change in a Space or in Personal, unasked until it knows the
     * person agreed. When it could not be told, agents ask, and the next snapshot tries again.
     */
    const tellMainOfFullAccess = () => {
      const api = getApi();
      const { scope, scopeGeneration, fullAccessAcknowledged, studioSettings } = get();
      if (
        api === undefined ||
        scope === null ||
        !fullAccessAcknowledged ||
        (studioSettings.fullAccessMaySend === true &&
          studioSettings.fullAccessMayEditSpaces === true &&
          studioSettings.fullAccessMayEditPersonal === true)
      ) {
        return;
      }
      api
        .updateStudioSettings({
          fullAccessMaySend: true,
          fullAccessMayEditSpaces: true,
          fullAccessMayEditPersonal: true,
          expectedScope: scope,
        })
        .then(
          (answer) => {
            if (answer.ok && get().scopeGeneration === scopeGeneration) {
              set({ studioSettings: answer.data });
            }
          },
          () => undefined,
        );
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
        fallbackError: "Could not delete this thread.",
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

    /** Records a model the person picked or sent to. Opening a chat to read it does not count. */
    const rememberModel = (provider: StudioProvider, model: string): LastModelByProvider => {
      const state = get();
      const next: LastModelByProvider = {
        ...state.lastModels,
        [provider]: model,
      };
      if (state.scope !== null) {
        writeLastModels(next, state.scope);
      }
      return next;
    };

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
        const stickyModelOptions = nextScope !== null ? readStickyModelOptions(nextScope) : {};
        const lastModels = nextScope !== null ? readLastModels(nextScope) : {};
        const defaultPermissionMode =
          nextScope !== null ? readDefaultPermissionMode(nextScope) : "supervised";
        const fullAccessAcknowledged =
          nextScope !== null ? readFullAccessAcknowledged(nextScope) : false;
        const keepsAskingAboutApps = nextScope !== null && readKeepsAsking(nextScope);
        const onboardingCompleted = nextScope !== null ? readOnboardingCompleted(nextScope) : false;
        const scoped = initialScopedFields();
        const initialChoice =
          nextScope !== null
            ? modelsForProvider(scoped.selectedProvider, prev.capabilities).find(
                (entry) => entry.model === scoped.selectedModel,
              )
            : undefined;
        const initialOptions =
          nextScope !== null
            ? resolveEffectiveModelOptions({
                choice: initialChoice,
                stickyOptions: stickyModelOptions,
                stickyEfforts,
              })
            : { extra: undefined, reasoningEffort: scoped.selectedReasoningEffort };
        set({
          scope: nextScope,
          scopeGeneration: prev.scopeGeneration + 1,
          ...scoped,
          selectedReasoningEffort: initialOptions.reasoningEffort,
          selectedModelOptions: initialOptions.extra ?? {},
          favorites,
          stickyEfforts,
          stickyModelOptions,
          lastModels,
          defaultPermissionMode,
          fullAccessAcknowledged,
          keepsAskingAboutApps,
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
            selectionFromChatTarget: false,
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
          selectionFromChatTarget: false,
          selectionEpoch: prev.selectionEpoch + 1,
          pendingHandoff: null,
          loadingHandoffPreview: false,
          actionError: null,
        }));
        syncMainVisibility();
      },

      setDraft: (chatId, text) => {
        const prevState = get();
        const key = draftKeyOf(chatId, prevState.newChatProjectId);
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
        if (
          state.userPickedModel &&
          state.selectedProvider === provider &&
          state.selectedModel === model
        ) {
          // Picking the current model again keeps its options, which in a
          // reopened chat can differ from the sticky ones. It is still a pick, so
          // a chat page or handoff preview in flight must not replace it.
          handoffPreviewSeq += 1;
          set({
            lastModels: rememberModel(provider, model),
            loadingHandoffPreview: false,
            selectionEpoch: state.selectionEpoch + 1,
          });
          return;
        }
        handoffPreviewSeq += 1;
        const key = studioModelKey(provider, model);
        const choice = modelsForProvider(provider, state.capabilities).find(
          (entry) => entry.model === model,
        );
        const savedExtra = sanitizeRunTargetExtraOptions(state.stickyModelOptions[key]);
        const hasNativeOptions = choice?.options !== undefined && choice.options.length > 0;
        const resolved =
          choice !== undefined
            ? resolveEffectiveModelOptions({
                choice,
                stickyOptions: state.stickyModelOptions,
                stickyEfforts: state.stickyEfforts,
              })
            : {
                extra: savedExtra,
                reasoningEffort: state.stickyEfforts[key],
              };
        // Before live capabilities load, preserve saved native sticky options
        // (e.g. `reasoning_effort: "xhigh"`, `service_tier: "fast"`) so late
        // capability reconciliation never clobbers them with a synthetic default.
        const nextModelOptions = hasNativeOptions
          ? (resolved.extra ?? {})
          : (savedExtra ?? resolved.extra ?? {});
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
          selectedReasoningEffort: resolved.reasoningEffort,
          selectedModelOptions: nextModelOptions,
          lastModels: rememberModel(provider, model),
          selectedPermissionMode: nextPermissionMode,
          userPickedModel: true,
          selectionFromChatTarget: false,
          loadingHandoffPreview: false,
          selectionEpoch: state.selectionEpoch + 1,
        });
      },

      setModelOption: (optionId, valueId) => {
        const state = get();
        const choice = modelsForProvider(state.selectedProvider, state.capabilities).find(
          (entry) => entry.model === state.selectedModel,
        );
        if (choice === undefined) {
          return;
        }
        const descriptors = modelOptionsForChoice(choice);
        const descriptor = descriptors.find((entry) => entry.id === optionId);
        if (descriptor === undefined) {
          return;
        }
        const trimmed = valueId.trim();
        const matchedValue =
          descriptor.values.find((entry) => entry.id === trimmed)?.id ??
          descriptor.values.find((entry) => entry.id.toLowerCase() === trimmed.toLowerCase())?.id;
        if (matchedValue === undefined) {
          return;
        }
        const isStaticFallbackThinkingEdit =
          choice.driverKind === undefined && descriptor.id === "reasoningEffort";
        const withoutStaleNativeThinking = (
          entries: Readonly<Record<string, string>> | undefined,
        ): Record<string, string> => {
          const out: Record<string, string> = {};
          if (entries === undefined) {
            return out;
          }
          for (const [k, v] of Object.entries(entries)) {
            if (
              isStaticFallbackThinkingEdit &&
              (studioPrimaryThinkingOptionIds as ReadonlyArray<string>).includes(k)
            ) {
              continue;
            }
            out[k] = v;
          }
          return out;
        };
        const modelKey = studioModelKey(state.selectedProvider, state.selectedModel);
        const baseStickyModelOptions = isStaticFallbackThinkingEdit
          ? {
              ...state.stickyModelOptions,
              [modelKey]: withoutStaleNativeThinking(state.stickyModelOptions[modelKey]),
            }
          : state.stickyModelOptions;
        const nextStickyModelOptions = updateStickyModelOption(
          baseStickyModelOptions,
          state.selectedProvider,
          state.selectedModel,
          descriptor.id,
          matchedValue,
        );
        const preservedBeforeEdit = withoutStaleNativeThinking(state.selectedModelOptions);
        const resolved = resolveEffectiveModelOptions({
          choice,
          stickyOptions: nextStickyModelOptions,
          stickyEfforts: state.stickyEfforts,
          explicitExtra: {
            ...preservedBeforeEdit,
            [descriptor.id]: matchedValue,
          },
        });
        // While using static fallback metadata (`driverKind === undefined`), keep
        // untouched native fields (e.g. `service_tier: "fast"`) alongside the new
        // edit so live capability discovery can validate them instead of resetting them.
        const nextSelectedModelOptions =
          choice.driverKind === undefined
            ? (sanitizeRunTargetExtraOptions({
                ...preservedBeforeEdit,
                ...(resolved.extra ?? { [descriptor.id]: matchedValue }),
              }) ?? {})
            : (resolved.extra ?? {});
        handoffPreviewSeq += 1;
        if (state.scope !== null) {
          writeStickyModelOptions(nextStickyModelOptions, state.scope);
        }
        const classified = classifyModelChoiceOptions(choice);
        let nextStickyEfforts = state.stickyEfforts;
        if (classified.thinking?.id === descriptor.id && resolved.reasoningEffort !== undefined) {
          if (state.stickyEfforts[modelKey] !== resolved.reasoningEffort) {
            nextStickyEfforts = { ...state.stickyEfforts, [modelKey]: resolved.reasoningEffort };
            if (state.scope !== null) {
              writeStickyEfforts(nextStickyEfforts, state.scope);
            }
          }
        }
        set({
          selectedModelOptions: nextSelectedModelOptions,
          selectedReasoningEffort: resolved.reasoningEffort,
          stickyModelOptions: nextStickyModelOptions,
          stickyEfforts: nextStickyEfforts,
          loadingHandoffPreview: false,
          selectionEpoch: state.selectionEpoch + 1,
        });
      },

      setReasoningEffort: (effort) => {
        const state = get();
        const choice = modelsForProvider(state.selectedProvider, state.capabilities).find(
          (entry) => entry.model === state.selectedModel,
        );
        const classified = classifyModelChoiceOptions(choice);
        if (classified.thinking !== null) {
          const mapped = findOptionValueForLegacyEffort(classified.thinking, effort);
          if (mapped !== undefined) {
            actions.setModelOption(classified.thinking.id, mapped);
            return;
          }
        }
        const key = studioModelKey(state.selectedProvider, state.selectedModel);
        const resolved = resolveEffortForModel(choice, effort);
        if (resolved === undefined) {
          return;
        }
        handoffPreviewSeq += 1;
        const nextStickyEfforts = { ...state.stickyEfforts, [key]: resolved };
        if (state.scope !== null) {
          writeStickyEfforts(nextStickyEfforts, state.scope);
        }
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
        tellMainOfFullAccess();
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
        const explicitExtra = sanitizeRunTargetExtraOptions(target.options.extra);
        const resolved = resolveEffectiveModelOptions({
          choice,
          stickyOptions: state.stickyModelOptions,
          stickyEfforts: state.stickyEfforts,
          explicitExtra,
          explicitReasoningEffort: target.options.reasoningEffort,
        });
        let nextStickyEfforts = state.stickyEfforts;
        if (
          resolved.reasoningEffort !== undefined &&
          state.stickyEfforts[key] !== resolved.reasoningEffort
        ) {
          nextStickyEfforts = { ...state.stickyEfforts, [key]: resolved.reasoningEffort };
          if (state.scope !== null) {
            writeStickyEfforts(nextStickyEfforts, state.scope);
          }
        }
        let nextStickyModelOptions = state.stickyModelOptions;
        const effectiveExtra = choice !== undefined ? resolved.extra : explicitExtra;
        if (choice !== undefined && effectiveExtra !== undefined) {
          let updated = nextStickyModelOptions;
          for (const [optId, valId] of Object.entries(effectiveExtra)) {
            updated = updateStickyModelOption(updated, target.provider, target.model, optId, valId);
          }
          if (updated !== nextStickyModelOptions) {
            nextStickyModelOptions = updated;
            if (state.scope !== null) {
              writeStickyModelOptions(nextStickyModelOptions, state.scope);
            }
          }
        }
        set({
          selectedProvider: target.provider,
          selectedModel: target.model,
          selectedReasoningEffort: resolved.reasoningEffort,
          selectedModelOptions: effectiveExtra ?? {},
          selectedPermissionMode: clampPermissionModeForProvider(
            target.options.permissionMode,
            target.provider,
            state.capabilities,
          ),
          stickyEfforts: nextStickyEfforts,
          stickyModelOptions: nextStickyModelOptions,
          lastModels: rememberModel(target.provider, target.model),
          userPickedModel: true,
          selectionFromChatTarget: false,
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
          action === "sign_in" ||
          action === "sign_out";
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
        const last = get().providerSetup[provider];
        if (last !== undefined && last.error === null) {
          return;
        }
        const attempt = (setupAttempts.get(provider) ?? 0) + 1;
        setupAttempts.set(provider, attempt);
        const update = (next: StudioProviderSetupState | undefined) => {
          if (setupAttempts.get(provider) === attempt) {
            set((prev) => ({ providerSetup: withProviderSetup(prev, provider, next) }));
          }
        };
        const statusNow = () => get().capabilities.find((cap) => cap.provider === provider)?.status;
        const before = statusNow();
        const needsInstall = before === "not_installed" || before === "unsupported_version";
        const installed =
          last?.error != null && last.step === "sign_in" && last.steps.includes("install");
        const steps: ReadonlyArray<StudioSetupStep> = [
          // A retried sign-in still shows the install this same setup already did.
          ...((needsInstall && hasGuidedInstall(provider)) || installed
            ? ["install" as const]
            : []),
          ...(hasGuidedSignIn(provider) ? ["sign_in" as const] : []),
        ];
        for (const step of steps) {
          if (
            (step === "install" && !needsInstall) ||
            (step === "sign_in" && statusNow() === "ready")
          ) {
            continue;
          }
          update({ steps, step, error: null });
          const result = await get().actions.triggerProviderAction(provider, step);
          if (setupAttempts.get(provider) !== attempt) {
            return;
          }
          if (result?.setup?.outcome !== "done") {
            update(
              result?.setup?.outcome === "cancelled"
                ? undefined
                : {
                    steps,
                    step,
                    error: result?.setup?.message ?? "Could not finish setup. Try again.",
                  },
            );
            return;
          }
        }
        update(undefined);
      },

      cancelProviderSetup: (provider) => {
        const atWork = get().providerSetup[provider]?.error === null;
        setupAttempts.set(provider, (setupAttempts.get(provider) ?? 0) + 1);
        set((prev) => ({ providerSetup: withProviderSetup(prev, provider, undefined) }));
        if (atWork) {
          void get().actions.triggerProviderAction(provider, "cancel_setup");
        }
      },

      checkProviderUpdates: async () => {
        await get().actions.refreshCapabilities(true);
        const installed = get().capabilities.filter((cap) => cap.version !== null);
        await Promise.all(
          installed.map(async ({ provider }) => {
            if (get().providerUpdates[provider]?.updating === true) {
              return;
            }
            const result = await get().actions.triggerProviderAction(provider, "check_update");
            const found = result?.update;
            if (found !== undefined && get().providerUpdates[provider]?.updating !== true) {
              set((prev) => ({
                providerUpdates: {
                  ...prev.providerUpdates,
                  [provider]: { ...found, updating: false, error: null },
                },
              }));
            }
          }),
        );
      },

      updateProvider: async (provider) => {
        const found = get().providerUpdates[provider];
        if (found === undefined || found.updating) {
          return;
        }
        const working = { ...found, updating: true, error: null };
        const settle = (next: StudioProviderUpdateState) => {
          // A cancelled update has already been put back.
          if (get().providerUpdates[provider] === working) {
            set((prev) => ({ providerUpdates: { ...prev.providerUpdates, [provider]: next } }));
          }
        };
        set((prev) => ({ providerUpdates: { ...prev.providerUpdates, [provider]: working } }));
        // Asked of Main directly: it goes on, and its answer counts, after a workspace switch.
        const { scope } = get();
        const answer =
          scope === null
            ? undefined
            : await getApi()
                ?.triggerStudioProviderAction({ provider, action: "update", expectedScope: scope })
                .catch(() => undefined);
        const setup = answer?.ok === true ? answer.data.setup : undefined;
        await get().actions.refreshCapabilities(false);
        settle({
          ...found,
          error:
            setup?.outcome === "done" || setup?.outcome === "cancelled"
              ? null
              : (setup?.message ??
                (answer?.ok === false
                  ? answer.message
                  : "Could not finish the update. Try again.")),
        });
      },

      cancelProviderUpdate: (provider) => {
        const found = get().providerUpdates[provider];
        if (found?.updating !== true) {
          return;
        }
        set((prev) => ({
          providerUpdates: {
            ...prev.providerUpdates,
            [provider]: { ...found, updating: false, error: null },
          },
        }));
        void get().actions.triggerProviderAction(provider, "cancel_setup");
      },

      submitSignInCode: async (provider, code) => {
        const failed = "Studio could not pass that code on. Try again.";
        const { scope } = get();
        const api = getApi();
        if (api === undefined || scope === null) {
          return failed;
        }
        try {
          const answer = await api.triggerStudioProviderAction({
            provider,
            action: "submit_sign_in_code",
            code,
            expectedScope: scope,
          });
          return answer.ok ? (answer.data.codeRefusal ?? null) : answer.message;
        } catch {
          return failed;
        }
      },

      signOutProvider: async (provider) => {
        const result = await get().actions.triggerProviderAction(provider, "sign_out");
        return result?.setup?.outcome === "done"
          ? null
          : (result?.setup?.message ?? "Could not sign out. Try again.");
      },

      sendPrompt: async (rawPrompt, targetOverride, { fromMessageBox = true } = {}) => {
        const prompt = rawPrompt.trim();
        const api = getApi();
        const state = get();
        if (prompt.length === 0 || sendInFlight || api === undefined || state.scope === null) {
          return false;
        }
        const gen = state.scopeGeneration;
        const expectedScope = state.scope;
        const sourceDraftKey = draftKeyOf(state.selectedChatId, state.newChatProjectId);
        const submittedDraft = fromMessageBox
          ? (state.draftsByChat[sourceDraftKey] ?? rawPrompt)
          : rawPrompt;
        const submittedAttachments = fromMessageBox
          ? (state.pendingAttachmentsByChat[sourceDraftKey] ?? [])
          : [];
        const target =
          targetOverride ??
          buildRunTarget(
            {
              provider: state.selectedProvider,
              model: state.selectedModel,
              reasoningEffort: state.selectedReasoningEffort,
              extra: state.selectedModelOptions,
            },
            state.selectedPermissionMode,
            state.capabilities,
          );

        const restoreSubmittedDraft = (chatId: string | null) => {
          set((prev) => {
            const targetKey = draftKeyOf(
              chatId,
              activeProjectIdOf(state.newChatProjectId, prev.projects),
            );
            const newDraft = prev.draftsByChat[targetKey] ?? "";
            if (!fromMessageBox) {
              // What waits there was never sent, so these words join it.
              const joined = withWordsAdded(newDraft, submittedDraft);
              return { draftsByChat: { ...prev.draftsByChat, [targetKey]: joined } };
            }
            const hasNewDraft = newDraft.length > 0;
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
        const choices = appChoices;
        const choicesEnded = choices.endedCount;
        // Optimistically clear ONLY the submitted draft and attachments right away so
        // anything added while `createStudioChat`/`startStudioRun` is pending is kept.
        const lastModels = rememberModel(target.provider, target.model);
        set((prev) => ({
          sending: true,
          actionError: null,
          lastModels,
          draftsByChat:
            !fromMessageBox || prev.draftsByChat[sourceDraftKey] === ""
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
              restoreSubmittedDraft(null);
              set({ sending: false, actionError: created.message });
              return false;
            }
            activeChatId = created.data.chatId;
            createdNew = true;
            const nextChatId = activeChatId;
            set((prev) => {
              const typedWhileCreating = fromMessageBox
                ? (prev.draftsByChat[sourceDraftKey] ?? "")
                : "";
              const attachedWhileCreating = fromMessageBox
                ? (prev.pendingAttachmentsByChat[sourceDraftKey] ?? [])
                : [];
              // Someone who went on to another thread or project meanwhile stays, and types, there.
              const isStillOpen =
                prev.selectedChatId === null && prev.newChatProjectId === state.newChatProjectId;
              return {
                ...(isStillOpen ? { selectedChatId: nextChatId } : {}),
                // Sent from a project's home, the new thread opens in its place.
                ...(isStillOpen && prev.activeView === "project"
                  ? { activeView: "chats" as const }
                  : {}),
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
                  ...(fromMessageBox ? { [sourceDraftKey]: "" } : {}),
                  ...(typedWhileCreating.length > 0 ? { [nextChatId]: typedWhileCreating } : {}),
                },
                ...(fromMessageBox && sourceDraftKey in prev.appChoicesByDraft
                  ? {
                      appChoicesByDraft: {
                        ...prev.appChoicesByDraft,
                        [sourceDraftKey]: {},
                        [nextChatId]: prev.appChoicesByDraft[sourceDraftKey] ?? {},
                      },
                    }
                  : {}),
                ...(attachedWhileCreating.length > 0
                  ? {
                      pendingAttachmentsByChat: {
                        ...prev.pendingAttachmentsByChat,
                        [sourceDraftKey]: [],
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

          // Each time round, as another app may be switched while one is waited for.
          const sentChoices = new Set<string>();
          while (true) {
            const notSaved = await whyNotSaved(choices, activeChatId, choicesEnded);
            if (get().scopeGeneration !== gen) {
              return false;
            }
            if (notSaved !== null) {
              restoreSubmittedDraft(activeChatId);
              set({ sending: false, actionError: notSaved });
              return false;
            }
            const next = Object.entries(get().appChoicesByDraft[activeChatId] ?? {}).find(
              ([connectionId]) => !sentChoices.has(connectionId),
            );
            if (next === undefined) break;
            const [connectionId, isOn] = next;
            sentChoices.add(connectionId);
            const saved = await api.setStudioThreadConnection({
              chatId: activeChatId,
              connectionId,
              isOn,
              expectedScope,
            });
            if (get().scopeGeneration !== gen) {
              return false;
            }
            const notTaken = whyNotAsChosen(saved, isOn);
            if (notTaken !== null) {
              // Main may never take it, and the next try must not fail for it again.
              if (isOn) actions.forgetAppChoice(activeChatId, connectionId);
              restoreSubmittedDraft(activeChatId);
              set({ sending: false, actionError: notTaken });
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
            return answer.ok;
          }
          if (!answer.ok) {
            restoreSubmittedDraft(activeChatId);
            set({ sending: false, actionError: answer.message });
            return false;
          }
          set({ sending: false, actionError: null });
          // Until the task runs, these say what is on: the thread may have been read before them.
          if (activeChatId in get().appChoicesByDraft) {
            const { [activeChatId]: _saved, ...appChoicesByDraft } = get().appChoicesByDraft;
            set({ appChoicesByDraft });
          }
          return true;
        } catch {
          if (get().scopeGeneration === gen) {
            restoreSubmittedDraft(activeChatId);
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
            extra: state.selectedModelOptions,
          },
          state.selectedPermissionMode,
          state.capabilities,
        );
        // Noted now, as one could fail while the preview is made, before the message is on its way.
        const choices = appChoices;
        const choicesEnded = choices.endedCount;
        set({ loadingHandoffPreview: true, actionError: null });
        try {
          const answer = await api.previewStudioHandoff({
            chatId,
            target,
            prompt,
            expectedScope,
          });
          const notSaved = await whyNotSaved(choices, chatId, choicesEnded);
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
          if (notSaved !== null) {
            set({ loadingHandoffPreview: false, actionError: notSaved });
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

      stopThread: async (chatId, seen, isForAll = false) => {
        let result: StudioStopThreadResult | null = null;
        await runScopedAction({
          fallbackError: "Could not stop this thread.",
          run: (api, scope) =>
            api.stopStudioThread({
              chatId,
              ...(seen === undefined ? {} : { seen }),
              ...(isForAll ? { isForAll } : {}),
              expectedScope: scope,
            }),
          onSuccess: (stopped) => {
            result = stopped;
            if (seen !== undefined && !stopped.stopped) set({ actionError: taskOverText });
          },
        });
        return result;
      },

      moveThread: async (chatId, parentChatId) => {
        await runScopedAction({
          busy: true,
          fallbackError: "Could not move this thread.",
          run: (api, scope) => api.moveStudioThread({ chatId, parentChatId, expectedScope: scope }),
        });
      },

      decideApproval: async (runId, approvalId, decision) => {
        let isSaved = false;
        await runScopedAction({
          fallbackError: "Could not record approval decision.",
          run: (api, scope) =>
            api.decideStudioApproval({ runId, approvalId, decision, expectedScope: scope }),
          onSuccess: () => {
            isSaved = true;
          },
        });
        return isSaved;
      },

      chooseAppForDraft: (draftKey, connectionId, isOn) => {
        set((prev) => ({
          appChoicesByDraft: {
            ...prev.appChoicesByDraft,
            [draftKey]: { ...prev.appChoicesByDraft[draftKey], [connectionId]: isOn },
          },
        }));
      },

      saveAppChoice: async (request) => {
        const { chatId, connectionId, isOn } = request;
        const api = getApi();
        if (api === undefined) return choiceNotSaved;
        const choices = appChoices;
        const inThread = choices.underWay.get(chatId) ?? new Map<string, Promise<unknown>>();
        const saving = api.setStudioThreadConnection(request).catch(() => choiceNotSaved);
        choices.underWay.set(chatId, inThread.set(connectionId, saving));
        const answer = await saving;
        // One from before the first message, which would hide what main has now.
        if (answer.ok && choices === appChoices) actions.forgetAppChoice(chatId, connectionId);
        if (inThread.get(connectionId) === saving) {
          inThread.delete(connectionId);
          if (inThread.size === 0) choices.underWay.delete(chatId);
          choices.endedCount += 1;
          const ended = choices.ended.get(chatId) ?? new Map<string, EndedAppChoice>();
          ended.set(connectionId, {
            count: choices.endedCount,
            notSaved: whyNotAsChosen(answer, isOn),
          });
          choices.ended.set(chatId, ended);
        }
        return answer;
      },

      forgetAppChoice: (draftKey, connectionId) => {
        const { appChoicesByDraft } = get();
        const choices = appChoicesByDraft[draftKey];
        if (choices === undefined || !(connectionId in choices)) return;
        const { [connectionId]: _forgotten, ...others } = choices;
        set({ appChoicesByDraft: { ...appChoicesByDraft, [draftKey]: others } });
      },

      allowAppTool: async (runId, approvalId) => {
        let isSaved: boolean | null = null;
        await runScopedAction({
          fallbackError: "Could not record approval decision.",
          run: (api, scope) =>
            api.allowStudioConnectionTool({ runId, approvalId, expectedScope: scope }),
          onSuccess: ({ isAllowedForThread }) => {
            isSaved = isAllowedForThread;
          },
        });
        return isSaved;
      },

      letFullAccessUseApps: async (mayUseApps, onFailed) => {
        const turn = ++fullAccessUseAppsTurn;
        let isSaved = false;
        await runScopedAction({
          fallbackError: "Could not save that. Try again.",
          run: (api, scope) => api.letStudioFullAccessUseApps({ mayUseApps, expectedScope: scope }),
          onSuccess: ({ fullAccessMayUseApps }) => {
            isSaved = true;
            // A yes is answered only once what waited was let go, and may be taken back by then.
            if (turn !== fullAccessUseAppsTurn) return;
            // The rest of the answer may be as old, and other settings saved since.
            set(({ studioSettings }) => ({
              studioSettings: { ...studioSettings, fullAccessMayUseApps },
            }));
            // Taken back is a no as well: the next question must not bring the offer along.
            get().actions.setKeepsAskingAboutApps(!mayUseApps);
          },
          onFailed,
        });
        return isSaved;
      },

      setKeepsAskingAboutApps: (keepsAskingAboutApps) => {
        const { scope } = get();
        if (scope === null) return;
        writeKeepsAsking(scope, keepsAskingAboutApps);
        set({ keepsAskingAboutApps });
      },

      tryHeldRunNow: async (runId) => {
        await runScopedAction({
          busy: true,
          fallbackError: "Could not try this task now.",
          run: (api, scope) => api.tryHeldStudioRunNow({ runId, expectedScope: scope }),
        });
      },

      continueWithMail: async (chatId) => {
        await runScopedAction({
          busy: true,
          fallbackError: "Could not go on with this thread.",
          run: (api, scope) => api.continueStudioChatWithMail({ chatId, expectedScope: scope }),
        });
      },

      decideTalk: async ({ kind, threads }, decision) => {
        await runScopedAction({
          busy: true,
          fallbackError: "Could not save that. Try again.",
          run: (api, scope) =>
            api.decideStudioTalk({
              kind,
              chatIds: threads.map(({ chatId }) => chatId),
              decision,
              expectedScope: scope,
            }),
          onSuccess: ({ decided }) => {
            if (!decided) set({ actionError: talkChangedText });
          },
        });
      },

      answerQuestion: async (questionId, reply) => {
        const api = getApi();
        const { scope, scopeGeneration } = get();
        if (api === undefined || scope === null) {
          return { kind: "left" };
        }
        const answer = await api
          .answerStudioQuestion({ questionId, reply, expectedScope: scope })
          .catch(() => ({
            ok: false as const,
            message: "Could not send your answer. Try again.",
          }));
        if (answer.ok) {
          return { kind: "saved" };
        }
        return get().scopeGeneration === scopeGeneration
          ? { kind: "failed", reason: answer.message }
          : { kind: "left" };
      },

      answerSend: async (sendId, action) => {
        const api = getApi();
        const { scope, scopeGeneration } = get();
        if (api === undefined || scope === null) {
          return { kind: "left" };
        }
        const answer = await api
          .answerStudioSend({ sendId, action, expectedScope: scope })
          .catch(() => ({ ok: false as const, message: "That did not work. Try again." }));
        if (answer.ok) {
          return { kind: "saved" };
        }
        return get().scopeGeneration === scopeGeneration
          ? { kind: "failed", reason: answer.message }
          : { kind: "left" };
      },

      sendPassage: async (request) => {
        const api = getApi();
        const { scope, scopeGeneration } = get();
        if (api === undefined || scope === null) {
          return { kind: "left" };
        }
        const answer = await api
          .sendStudioPassage({ ...request, expectedScope: scope })
          .catch(() => ({ ok: false as const, error: "outcome_unknown" as const, message: "" }));
        if (answer.ok) {
          return { kind: "saved" };
        }
        return get().scopeGeneration === scopeGeneration
          ? { kind: "failed", reason: answer.message, isUnsure: answer.error === "outcome_unknown" }
          : { kind: "left" };
      },

      answerSpaceEdit: async (editId, action) => {
        const api = getApi();
        const { scope, scopeGeneration } = get();
        if (api === undefined || scope === null) {
          return { kind: "left" };
        }
        const answer = await api
          .answerStudioSpaceEdit({ editId, action, expectedScope: scope })
          .catch(() => ({ ok: false as const, message: "That did not work. Try again." }));
        if (answer.ok) {
          return { kind: "saved" };
        }
        return get().scopeGeneration === scopeGeneration
          ? { kind: "failed", reason: answer.message }
          : { kind: "left" };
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
          fallbackError: "Could not settle this thread.",
          run: (api, scope) => api.archiveStudioChat(chatId, scope),
          onSuccess: () => set((prev) => settleChatsInState(prev, [chatId])),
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
