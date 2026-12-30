import type {
  RunnerProviderCapability,
  RunTarget,
  StudioLibraryFile,
  StudioProject,
  StudioProjectCodebase,
  StudioProvider,
  StudioReasoningEffort,
} from "@zeke/shared";
import type { StoreApi } from "zustand/vanilla";
import {
  parseStudioChatStream,
  type StudioChangedEvent,
  studioChatStream,
  type StudioInvalidatedEvent,
  type StudioStream,
} from "../../studioIpc.ts";
import {
  applyChatPatches,
  applyScopePatches,
  sortStudioCodebases,
  sortStudioProjects,
  pruneFileCachesForLibraryFiles,
  removeChatsFromState,
  settleChatsInState,
  withPageChats,
  withPatchedPageChats,
} from "./studioPatches.ts";
import { withoutVanishedDrafts } from "./studioNewThreadDrafts.ts";
import {
  newChatPermissionMode,
  sameStudioScope,
  type StudioApiProvider,
  type StudioStoreSlice,
  type StudioStoreState,
  withSupportedPermissionMode,
} from "./studioStoreTypes.ts";

/**
 * Stream fetching, coalesced gap-resync, and revisioned incremental patch /
 * invalidation application for Studio's Zustand store.
 * Plain TypeScript — ZERO Effect imports.
 */

interface ResyncEntry {
  readonly gen: number;
  highestSeenRev: number;
  highestArrivedDuringFetch: number;
  rerunPending: boolean;
  allowRevisionResetPending: boolean;
}

interface ResyncStreamOptions {
  readonly rerunIfInFlight?: boolean;
  readonly allowRevisionReset?: boolean;
}

/**
 * Drops the selected project and the new thread's project when either is no
 * longer active (archived or deleted), so nothing points at it, and keeps
 * what was written for a new thread there.
 */
const withoutVanishedProjects = (
  prev: StudioStoreSlice,
  projects: ReadonlyArray<StudioProject>,
): Partial<StudioStoreSlice> => {
  const isActive = (projectId: string | null) =>
    projectId !== null && projects.some((project) => project.projectId === projectId);
  const selectedGone = prev.selectedProjectId !== null && !isActive(prev.selectedProjectId);
  const draftGone = prev.newChatProjectId !== null && !isActive(prev.newChatProjectId);
  return {
    ...withoutVanishedDrafts(prev, projects),
    ...(selectedGone
      ? {
          selectedProjectId: null,
          sidebarPane: "threads" as const,
          ...(prev.activeView === "project" ? { activeView: "chats" as const } : {}),
        }
      : {}),
    ...(draftGone
      ? {
          newChatProjectId: null,
          newChatCodebaseId: null,
          newChatExecutionMode: "project_only" as const,
        }
      : {}),
  };
};

/** Points the new-thread draft at the project only when its codebase vanished or moved elsewhere. */
const withoutVanishedCodebase = (
  prev: StudioStoreSlice,
  codebases: ReadonlyArray<StudioProjectCodebase>,
): Partial<StudioStoreSlice> =>
  prev.newChatCodebaseId !== null &&
  !codebases.some(
    (codebase) =>
      codebase.codebaseId === prev.newChatCodebaseId &&
      codebase.projectId === prev.newChatProjectId,
  )
    ? { newChatCodebaseId: null, newChatExecutionMode: "project_only" }
    : {};

export interface StudioStoreSyncDeps {
  readonly getApi: StudioApiProvider;
  readonly get: () => StudioStoreSlice;
  readonly set: StoreApi<StudioStoreSlice>["setState"];
  readonly syncMainVisibility: () => void;
  readonly reconcileCapabilitiesIntoState: (
    capabilities: ReadonlyArray<RunnerProviderCapability>,
  ) => {
    readonly selectedProvider: StudioProvider;
    readonly selectedModel: string;
    readonly selectedReasoningEffort: StudioReasoningEffort | undefined;
    readonly selectedModelOptions: Readonly<Record<string, string>>;
  };
  readonly applyTargetFromChat: (target: RunTarget | null) => Partial<StudioStoreState>;
  readonly getCapabilitiesVersion: () => number;
  readonly onCapabilitiesPublished: () => void;
  readonly onRequestCapabilities: () => void;
  /** What main holds of this workspace is in the state now. */
  readonly onSnapshotApplied: () => void;
  readonly onScopeChangedReset?: () => void;
  readonly onLibraryFilesReconciled?: (files: ReadonlyArray<StudioLibraryFile>) => void;
  readonly onLibraryFilesUpserted?: (files: ReadonlyArray<StudioLibraryFile>) => void;
}

export const createStudioStoreSync = (deps: StudioStoreSyncDeps) => {
  const {
    getApi,
    get,
    set,
    syncMainVisibility,
    reconcileCapabilitiesIntoState,
    applyTargetFromChat,
    getCapabilitiesVersion,
    onCapabilitiesPublished,
    onRequestCapabilities,
    onSnapshotApplied,
    onScopeChangedReset,
    onLibraryFilesReconciled,
    onLibraryFilesUpserted,
  } = deps;

  // Tracks coalesced gap resyncs per stream so bursts of gapped events issue ONE resync.
  const resyncInFlight = new Map<StudioStream, ResyncEntry>();
  // Records revisions observed while initial `loadSnapshot`/`loadChatPage` is still in flight.
  let pendingScopeHighestRev = 0;
  const pendingChatHighestRev = new Map<string, number>();
  // Tracks hidden invalidations per chat (monotonic counter + optional minimum
  // revision) so an older in-flight `fetchChatPage` cannot clear `dirtyChats[chatId]`.
  const dirtyChatSeq = new Map<string, number>();
  const dirtyChatMinRev = new Map<string, number>();
  // Tracks real (non-heartbeat) activity IDs per run so heartbeats never overwrite parents.
  const realActivityParentIdsByRun = new Map<string, Set<string>>();
  let capabilitiesRequestedForScope = false;
  let snapshotFetchSeq = 0;
  let nextChatFetchSeq = 0;
  const chatFetchSeq = new Map<string, number>();
  const initialSnapshotRetryDelaysMs = [500, 1_500, 3_000, 6_000] as const;
  let initialSnapshotRetryCount = 0;
  let initialSnapshotRetryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearInitialSnapshotRetry = () => {
    if (initialSnapshotRetryTimer !== null) {
      clearTimeout(initialSnapshotRetryTimer);
      initialSnapshotRetryTimer = null;
    }
  };

  const clearChatCaches = (chatIds: ReadonlyArray<string>) => {
    for (const chatId of chatIds) {
      pendingChatHighestRev.delete(chatId);
      dirtyChatSeq.delete(chatId);
      dirtyChatMinRev.delete(chatId);
      chatFetchSeq.set(chatId, ++nextChatFetchSeq);
    }
  };

  const resetSyncTrackers = () => {
    clearInitialSnapshotRetry();
    initialSnapshotRetryCount = 0;
    snapshotFetchSeq += 1;
    resyncInFlight.clear();
    pendingScopeHighestRev = 0;
    pendingChatHighestRev.clear();
    dirtyChatSeq.clear();
    dirtyChatMinRev.clear();
    realActivityParentIdsByRun.clear();
    chatFetchSeq.clear();
    capabilitiesRequestedForScope = false;
  };

  /** The open chat is not among the active ones: it was settled, and stays open, or deleted. */
  const followUnlistedChat = async (chatId: string, gen: number): Promise<void> => {
    const { scope } = get();
    const api = getApi();
    if (api === undefined || scope === null) {
      return;
    }
    const answer = await api.findStudioChat(chatId, scope).catch(() => undefined);
    const now = get();
    if (
      answer?.ok !== true ||
      now.scopeGeneration !== gen ||
      now.chats.some(({ chat }) => chat.chatId === chatId)
    ) {
      return;
    }
    if (answer.data === null) {
      set((prev) =>
        withSupportedPermissionMode(
          prev,
          removeChatsFromState(prev, [chatId], newChatPermissionMode(prev)).patch,
        ),
      );
      clearChatCaches([chatId]);
      syncMainVisibility();
    } else if (answer.data.status === "archived") {
      set((prev) => settleChatsInState(prev, [chatId]));
    }
  };

  const fetchSnapshot = async (forceReset = false): Promise<boolean> => {
    const api = getApi();
    const state = get();
    if (api === undefined || state.scope === null) {
      return false;
    }
    clearInitialSnapshotRetry();
    const gen = state.scopeGeneration;
    const startCapVersion = getCapabilitiesVersion();
    const expectedScope = state.scope;
    const reqSeq = ++snapshotFetchSeq;
    set({ loadingSnapshot: true, snapshotError: null });
    try {
      const snapshot = await api.getStudioSnapshot();
      const latest = get();
      if (latest.scopeGeneration !== gen || snapshotFetchSeq !== reqSeq) {
        return false;
      }
      if (snapshot.scope !== null && !sameStudioScope(snapshot.scope, expectedScope)) {
        set({ loadingSnapshot: false });
        return false;
      }
      if (latest.snapshotLoaded && !forceReset && snapshot.scopeRevision < latest.scopeRevision) {
        set({ loadingSnapshot: false });
        const highestArrived = Math.max(
          pendingScopeHighestRev,
          resyncInFlight.get("scope")?.highestArrivedDuringFetch ?? 0,
        );
        pendingScopeHighestRev = 0;
        if (highestArrived > latest.scopeRevision) {
          resyncStream("scope", highestArrived, { rerunIfInFlight: true });
        }
        return false;
      }

      const shouldApplyCapabilities = getCapabilitiesVersion() === startCapVersion;
      const modelUpdate = shouldApplyCapabilities
        ? reconcileCapabilitiesIntoState(snapshot.capabilities)
        : {};
      if (shouldApplyCapabilities && snapshot.capabilities.length > 0) {
        onCapabilitiesPublished();
      }
      const snapshotChatIds = new Set(snapshot.chats.map((entry) => entry.chat.chatId));
      set((prev) => {
        const prunedFileCaches =
          snapshot.libraryFiles !== undefined
            ? pruneFileCachesForLibraryFiles(
                snapshot.libraryFiles,
                prev.fileVersionsById,
                prev.renameAmbiguitiesByFileId,
              )
            : null;
        return withSupportedPermissionMode(prev, {
          enabled: snapshot.enabled,
          loadingSnapshot: false,
          snapshotLoaded: true,
          snapshotError: null,
          scopeRevision: snapshot.scopeRevision,
          chats: snapshot.chats,
          // Main says what changed about a chat only here when the event that did was missed.
          chatPages: withPageChats(prev.chatPages, snapshot.chats),
          activeRuns: snapshot.activeRuns,
          pendingApprovals: snapshot.pendingApprovals,
          ...(shouldApplyCapabilities ? { capabilities: snapshot.capabilities } : {}),
          runnerPhase: snapshot.runnerPhase,
          notice: snapshot.notice,
          projects: sortStudioProjects(snapshot.projects),
          codebases: sortStudioCodebases(snapshot.codebases),
          archivedChatCount: snapshot.archivedChatCount,
          // Missing when main could not read them, which is not the same as none.
          heldMailByChat: snapshot.heldMailByChat ?? prev.heldMailByChat,
          questionsForPerson: snapshot.questionsForPerson ?? prev.questionsForPerson,
          pausedTalks: snapshot.pausedTalks ?? prev.pausedTalks,
          studioSettings: snapshot.settings,
          runWaits: snapshot.runWaits ?? prev.runWaits,
          ...withoutVanishedProjects(prev, snapshot.projects),
          ...withoutVanishedCodebase(prev, snapshot.codebases),
          ...(snapshot.libraryFiles !== undefined && prunedFileCaches !== null
            ? {
                libraryFiles: snapshot.libraryFiles,
                fileVersionsById: prunedFileCaches.fileVersionsById,
                renameAmbiguitiesByFileId: prunedFileCaches.renameAmbiguitiesByFileId,
              }
            : {}),
          ...modelUpdate,
        });
      });
      if (snapshot.libraryFiles !== undefined) {
        onLibraryFilesReconciled?.(snapshot.libraryFiles);
      }
      syncMainVisibility();
      if (snapshot.enabled) {
        onSnapshotApplied();
        const hasUnverifiedDiskSeed = snapshot.capabilities.some(
          (cap) => cap.status === "ready" && cap.modelInfos !== undefined && cap.detail === null,
        );
        if (snapshot.capabilities.length > 0 && !hasUnverifiedDiskSeed) {
          capabilitiesRequestedForScope = true;
        } else if (!capabilitiesRequestedForScope) {
          capabilitiesRequestedForScope = true;
          onRequestCapabilities();
        }
      }
      initialSnapshotRetryCount = 0;
      const openChatId = get().selectedChatId;
      if (openChatId !== null && !snapshotChatIds.has(openChatId)) {
        await followUnlistedChat(openChatId, gen);
        if (get().scopeGeneration !== gen) {
          return false;
        }
      }
      const pendingScopeRev = pendingScopeHighestRev;
      pendingScopeHighestRev = 0;
      if (pendingScopeRev > snapshot.scopeRevision) {
        resyncStream("scope", pendingScopeRev);
      }
      return true;
    } catch {
      if (get().scopeGeneration === gen && snapshotFetchSeq === reqSeq) {
        pendingScopeHighestRev = 0;
        set({
          loadingSnapshot: false,
          snapshotError: "Could not load Studio right now. Try again.",
        });
        // While `enabled` has never been confirmed (`!snapshotLoaded`), automatically
        // retry initial discovery so a transient startup IPC error does not hide Studio.
        if (
          !get().snapshotLoaded &&
          initialSnapshotRetryCount < initialSnapshotRetryDelaysMs.length
        ) {
          const delay = initialSnapshotRetryDelaysMs[initialSnapshotRetryCount];
          initialSnapshotRetryCount += 1;
          if (delay !== undefined) {
            clearInitialSnapshotRetry();
            initialSnapshotRetryTimer = setTimeout(() => {
              initialSnapshotRetryTimer = null;
              const current = get();
              if (
                current.scopeGeneration === gen &&
                !current.snapshotLoaded &&
                current.scope !== null
              ) {
                void fetchSnapshot(true);
              }
            }, delay);
          }
        }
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
    const selectionEpochAtStart = state.selectionEpoch;
    const expectedScope = state.scope;
    const dirtySeqAtStart = dirtyChatSeq.get(chatId) ?? 0;
    const reqSeq = ++nextChatFetchSeq;
    chatFetchSeq.set(chatId, reqSeq);
    set((prev) => ({
      chatLoading: { ...prev.chatLoading, [chatId]: true },
      chatErrors: { ...prev.chatErrors, [chatId]: null },
    }));
    try {
      const answer = await api.getStudioChatPage(chatId, expectedScope);
      const latest = get();
      if (latest.scopeGeneration !== gen || chatFetchSeq.get(chatId) !== reqSeq) {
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
        set((prev) => ({
          chatLoading: { ...prev.chatLoading, [chatId]: false },
        }));
        return false;
      }
      if (
        chatId in latest.chatPages &&
        !forceReset &&
        page.chatRevision < (latest.chatRevisions[chatId] ?? -1)
      ) {
        set((prev) => ({
          chatLoading: { ...prev.chatLoading, [chatId]: false },
        }));
        const stream = studioChatStream(chatId);
        const currentDirtySeq = dirtyChatSeq.get(chatId) ?? 0;
        const requiredDirtyRev = dirtyChatMinRev.get(chatId);
        const pendingRev = Math.max(
          pendingChatHighestRev.get(chatId) ?? 0,
          resyncInFlight.get(stream)?.highestArrivedDuringFetch ?? 0,
          requiredDirtyRev ?? 0,
        );
        pendingChatHighestRev.delete(chatId);
        const currentRev = latest.chatRevisions[chatId] ?? page.chatRevision;
        if (pendingRev > currentRev) {
          resyncStream(stream, pendingRev, { rerunIfInFlight: true });
        } else if (
          currentDirtySeq !== dirtySeqAtStart &&
          latest.visible &&
          latest.selectedChatId === chatId
        ) {
          resyncStream(stream, requiredDirtyRev ?? 0, { rerunIfInFlight: true });
        }
        return false;
      }

      const currentDirtySeq = dirtyChatSeq.get(chatId) ?? 0;
      const requiredDirtyRev = dirtyChatMinRev.get(chatId);
      const dirtySatisfied =
        currentDirtySeq === dirtySeqAtStart ||
        (requiredDirtyRev !== undefined && page.chatRevision >= requiredDirtyRev);
      if (dirtySatisfied) {
        dirtyChatMinRev.delete(chatId);
      }

      set((prev) => {
        const nextDirty = { ...prev.dirtyChats };
        if (dirtySatisfied) {
          delete nextDirty[chatId];
        } else {
          nextDirty[chatId] = true;
        }
        const nextDrafts =
          chatId in prev.draftsByChat
            ? prev.draftsByChat
            : { ...prev.draftsByChat, [chatId]: page.chat.draftText };
        const targetUpdate =
          prev.selectedChatId === chatId &&
          !(chatId in prev.chatPages) &&
          prev.selectionEpoch === selectionEpochAtStart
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
      const afterSet = get();
      if (pendingRev !== undefined && pendingRev > page.chatRevision) {
        resyncStream(studioChatStream(chatId), pendingRev, { rerunIfInFlight: true });
      } else if (!dirtySatisfied && afterSet.visible && afterSet.selectedChatId === chatId) {
        resyncStream(studioChatStream(chatId), requiredDirtyRev ?? 0, { rerunIfInFlight: true });
      }
      return true;
    } catch {
      if (get().scopeGeneration === gen && chatFetchSeq.get(chatId) === reqSeq) {
        pendingChatHighestRev.delete(chatId);
        set((prev) => ({
          chatLoading: { ...prev.chatLoading, [chatId]: false },
          chatErrors: {
            ...prev.chatErrors,
            [chatId]: "Could not load this thread. Try again.",
          },
        }));
      }
      return false;
    }
  };

  const resyncStream = (
    stream: StudioStream,
    observedRev: number,
    options?: ResyncStreamOptions,
  ): void => {
    const state = get();
    if (state.scope === null) {
      return;
    }
    const rerunIfInFlight = options?.rerunIfInFlight === true;
    const allowRevisionReset = options?.allowRevisionReset === true;
    const gen = state.scopeGeneration;
    const existing = resyncInFlight.get(stream);
    if (existing !== undefined && existing.gen === gen) {
      existing.highestSeenRev = Math.max(existing.highestSeenRev, observedRev);
      existing.highestArrivedDuringFetch = Math.max(
        existing.highestArrivedDuringFetch,
        observedRev,
      );
      if (rerunIfInFlight || allowRevisionReset) {
        existing.rerunPending = true;
      }
      if (allowRevisionReset) {
        existing.allowRevisionResetPending = true;
      }
      return;
    }
    const chatId = parseStudioChatStream(stream);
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
      rerunPending: false,
      allowRevisionResetPending: false,
    };
    resyncInFlight.set(stream, entry);
    const work =
      chatId === null
        ? fetchSnapshot(allowRevisionReset)
        : fetchChatPage(chatId, allowRevisionReset);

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
        if (entry.rerunPending) {
          resyncStream(
            stream,
            entry.allowRevisionResetPending ? 0 : Math.max(0, entry.highestSeenRev),
            {
              rerunIfInFlight: true,
              allowRevisionReset: entry.allowRevisionResetPending,
            },
          );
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

  const applyChangedEvent = (event: StudioChangedEvent): void => {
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
          libraryFiles: state.libraryFiles,
          fileVersionsById: state.fileVersionsById,
          renameAmbiguitiesByFileId: state.renameAmbiguitiesByFileId,
          projects: state.projects,
          codebases: state.codebases,
          archivedChatCount: state.archivedChatCount,
          heldMailByChat: state.heldMailByChat,
          questionsForPerson: state.questionsForPerson,
          pausedTalks: state.pausedTalks,
          studioSettings: state.studioSettings,
          runWaits: state.runWaits,
        },
        event.patches,
      );
      if (applied.capabilitiesChanged) {
        onCapabilitiesPublished();
      }
      const modelUpdate = applied.capabilitiesChanged
        ? reconcileCapabilitiesIntoState(applied.next.capabilities)
        : {};
      let selectionCleared = false;
      set((prev) => {
        const removed = removeChatsFromState(
          prev,
          applied.deletedChatIds,
          newChatPermissionMode(prev),
        );
        selectionCleared = removed.selectionCleared;
        const kept = { ...prev, ...removed.patch };
        const settled = settleChatsInState(kept, applied.settledChatIds);
        return withSupportedPermissionMode(prev, {
          scopeRevision: event.nextRevision,
          ...removed.patch,
          ...settled,
          ...applied.next,
          chatPages: withPatchedPageChats(settled.chatPages ?? kept.chatPages, event.patches),
          ...modelUpdate,
          ...(applied.next.projects !== undefined
            ? withoutVanishedProjects({ ...prev, ...removed.patch }, applied.next.projects)
            : {}),
          ...(applied.next.codebases !== undefined
            ? withoutVanishedCodebase(prev, applied.next.codebases)
            : {}),
        });
      });
      if (applied.deletedChatIds.length > 0) {
        clearChatCaches(applied.deletedChatIds);
      }
      const upsertedLibraryFiles: Array<StudioLibraryFile> = [];
      const updatedSnapshotChats = new Set<string>();
      for (const patch of event.patches) {
        if (patch.kind === "library_file_upserted") {
          upsertedLibraryFiles.push(patch.file);
        } else if (patch.kind === "turn_snapshot_updated") {
          updatedSnapshotChats.add(patch.chatId);
        }
      }
      if (upsertedLibraryFiles.length > 0) {
        onLibraryFilesUpserted?.(upsertedLibraryFiles);
      }
      for (const updatedChatId of updatedSnapshotChats) {
        if (get().selectedChatId === updatedChatId) {
          void get().actions.refreshTurnSnapshots(updatedChatId);
        }
      }
      if (selectionCleared) {
        syncMainVisibility();
      }
      return;
    }

    const chatId = parseStudioChatStream(event.stream);
    if (chatId !== null) {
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
        if (state.chatLoading[chatId] === true) {
          pendingChatHighestRev.set(
            chatId,
            Math.max(pendingChatHighestRev.get(chatId) ?? 0, event.nextRevision),
          );
          return;
        }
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
  };

  const applyInvalidatedEvent = (event: StudioInvalidatedEvent): void => {
    const state = get();
    const eventScope =
      event.accountId !== null && event.workspaceId !== null
        ? { accountId: event.accountId, workspaceId: event.workspaceId }
        : null;
    if (event.reason === "scope_changed") {
      if (eventScope !== null && sameStudioScope(state.scope, eventScope)) {
        snapshotFetchSeq += 1;
        pendingScopeHighestRev = 0;
        const trackedChatIds = new Set<string>([
          ...Object.keys(state.chatPages),
          ...Object.keys(state.chatLoading),
          ...pendingChatHighestRev.keys(),
          ...chatFetchSeq.keys(),
        ]);
        if (trackedChatIds.size > 0) {
          clearChatCaches(Array.from(trackedChatIds));
        }
        pendingChatHighestRev.clear();
        dirtyChatSeq.clear();
        dirtyChatMinRev.clear();
        realActivityParentIdsByRun.clear();
        onScopeChangedReset?.();
        set({
          snapshotLoaded: false,
          scopeRevision: 0,
          chatPages: {},
          chatRevisions: {},
          dirtyChats: {},
          chatLoading: {},
          chatErrors: {},
          fileVersionsById: {},
          renameAmbiguitiesByFileId: {},
          previewTarget: null,
          previewState: { status: "idle" },
          fileSearchQuery: "",
          fileSearchResults: null,
          fileSearchLoading: false,
          fileSearchError: null,
        });
        resyncStream("scope", 0, { rerunIfInFlight: true, allowRevisionReset: true });
        if (state.visible && state.selectedChatId !== null) {
          resyncStream(studioChatStream(state.selectedChatId), 0, {
            rerunIfInFlight: true,
            allowRevisionReset: true,
          });
        }
      }
      return;
    }
    if (state.scope === null || !sameStudioScope(state.scope, eventScope)) {
      return;
    }
    const chatId = event.chatId ?? parseStudioChatStream(event.stream);
    if (chatId !== null) {
      if (state.visible && state.selectedChatId === chatId) {
        resyncStream(studioChatStream(chatId), event.nextRevision);
      } else {
        dirtyChatSeq.set(chatId, (dirtyChatSeq.get(chatId) ?? 0) + 1);
        dirtyChatMinRev.set(chatId, Math.max(dirtyChatMinRev.get(chatId) ?? 0, event.nextRevision));
        set((prev) =>
          prev.dirtyChats[chatId] === true
            ? prev
            : { dirtyChats: { ...prev.dirtyChats, [chatId]: true } },
        );
      }
      return;
    }
    if (event.stream === "scope") {
      const resyncingSelectedId = state.visible ? state.selectedChatId : null;
      const trackedIds = new Set<string>([
        ...Object.keys(state.chatPages),
        ...Object.keys(state.chatLoading).filter((id) => state.chatLoading[id] === true),
      ]);
      if (resyncingSelectedId !== null) {
        trackedIds.delete(resyncingSelectedId);
      }
      for (const id of trackedIds) {
        dirtyChatSeq.set(id, (dirtyChatSeq.get(id) ?? 0) + 1);
        dirtyChatMinRev.delete(id);
      }
      set((prev) => {
        const cachedIds = Array.from(
          new Set<string>([
            ...Object.keys(prev.chatPages),
            ...Object.keys(prev.chatLoading).filter((id) => prev.chatLoading[id] === true),
          ]),
        ).filter((id) => id !== resyncingSelectedId);
        if (cachedIds.length === 0) {
          return prev;
        }
        const nextDirty = { ...prev.dirtyChats };
        let changed = false;
        for (const id of cachedIds) {
          if (nextDirty[id] !== true) {
            nextDirty[id] = true;
            changed = true;
          }
        }
        return changed ? { dirtyChats: nextDirty } : prev;
      });
      resyncStream("scope", event.nextRevision);
      if (resyncingSelectedId !== null) {
        // Queue a follow-up refetch if a chat resync is in flight, without disabling the
        // stale-revision guard (Main only resets revisions on `scope_changed`).
        resyncStream(studioChatStream(resyncingSelectedId), 0, { rerunIfInFlight: true });
      }
    }
  };

  return {
    clearChatCaches,
    resetSyncTrackers,
    fetchSnapshot,
    fetchChatPage,
    resyncStream,
    applyChangedEvent,
    applyInvalidatedEvent,
  };
};
