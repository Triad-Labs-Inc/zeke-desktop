import type {
  RunnerProviderCapability,
  RunTarget,
  StudioApprovalDecision,
  StudioAttachmentRef,
  StudioProvider,
  StudioReasoningEffort,
  StudioScope,
} from "@zeke/shared";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  StudioAnswer,
  StudioArtifactPreviewPayload,
  StudioChatPage,
  StudioPickedAttachments,
  StudioPrivateFileEntry,
  StudioPrivateFileFilter,
  StudioProviderActionKind,
  StudioProviderActionResult,
  StudioRecoverMode,
  StudioSnapshot,
} from "../../studioIpc.ts";
import {
  defaultRunTarget,
  hasLiveReadyModels,
  normalizeTargetEffort,
  readStickyEfforts,
  readStudioFavorites,
  reconcileInitialTarget,
  studioModelKey,
  writeStickyEfforts,
  writeStudioFavorites,
} from "./studioModels.ts";
import {
  type StudioOpenFileInConversationInput,
  type StudioPreviewTarget,
  type StudioRevealTarget,
  useStudioFiles,
} from "./useStudioFiles.ts";

/**
 * Renderer controller for Agentic Studio (plain React 19, zero Effect).
 *
 * Isolation & hydration invariants:
 * - Always registers `onStudioChanged` and `onStudioInvalidated` listeners
 *   BEFORE invoking `getStudioSnapshot()` so zero committed events are missed.
 * - Immediately clears scope-bound projection state (`snapshot.chats`,
 *   `chatPage`, `selectedChatId`, `notice`) synchronously during render on any
 *   `(accountId, workspaceId)` switch so Account A's chats never flash under
 *   Account B.
 * - Rejects any snapshot or push event whose `(accountId, workspaceId)` does
 *   not match the active scope, while preserving globally monotonic revisions.
 * - Clears main-process visible-chat tracking whenever Studio leaves the screen
 *   so background streaming does not push full chat pages off-screen.
 */

export type StudioSidebarTab = "chats" | "files";

export type { StudioOpenFileInConversationInput, StudioPreviewTarget, StudioRevealTarget };

export interface StudioController {
  readonly enabled: boolean;
  readonly snapshot: StudioSnapshot | null;
  readonly chatPage: StudioChatPage | null;
  readonly selectedChatId: string | null;
  readonly sidebarTab: StudioSidebarTab;
  readonly previewTarget: StudioPreviewTarget | null;
  readonly revealTarget: StudioRevealTarget | null;
  readonly focusComposerToken: number;
  readonly attachmentsByChat: Readonly<Record<string, ReadonlyArray<StudioAttachmentRef>>>;
  readonly target: RunTarget;
  readonly favorites: ReadonlyArray<string>;
  readonly stickyEfforts: Readonly<Record<string, StudioReasoningEffort>>;
  readonly notice: string | null;
  readonly busyAction: boolean;
  readonly setSidebarTab: (tab: StudioSidebarTab) => void;
  readonly selectChat: (chatId: string | null) => void;
  readonly createNewChat: () => Promise<void>;
  readonly archiveChat: (chatId: string) => Promise<void>;
  readonly deleteChat: (chatId: string) => Promise<void>;
  readonly saveDraft: (chatId: string, draftText: string) => void;
  readonly setChatAttachments: (
    chatId: string,
    attachments: ReadonlyArray<StudioAttachmentRef>,
  ) => void;
  readonly setTarget: (next: RunTarget) => void;
  readonly toggleFavorite: (provider: StudioProvider, model: string) => void;
  readonly pickAttachments: () => Promise<StudioPickedAttachments>;
  readonly sendPrompt: (
    prompt: string,
    attachments?: ReadonlyArray<StudioAttachmentRef>,
  ) => Promise<boolean>;
  readonly cancelRun: (runId: string) => Promise<void>;
  readonly decideApproval: (
    runId: string,
    approvalId: string,
    decision: StudioApprovalDecision,
    decisionNote?: string | null,
  ) => Promise<void>;
  readonly recoverRun: (chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>;
  readonly triggerProviderAction: (
    provider: StudioProvider,
    action: StudioProviderActionKind,
    authUrl?: string | null,
  ) => Promise<StudioProviderActionResult | null>;
  readonly restoreArtifactVersion: (artifactId: string, versionNumber: number) => Promise<boolean>;
  readonly saveArtifactCopy: (artifactId: string, versionNumber: number) => Promise<void>;
  readonly revealArtifact: (artifactId: string, versionNumber: number) => Promise<void>;
  readonly openArtifactExternal: (artifactId: string, versionNumber: number) => Promise<void>;
  readonly openArtifactPreview: (artifactId: string, versionNumber: number) => void;
  readonly closeArtifactPreview: () => void;
  readonly readArtifactPreview: (
    artifactId: string,
    versionNumber: number,
  ) => Promise<StudioAnswer<StudioArtifactPreviewPayload>>;
  readonly searchFiles: (
    query: string,
    filter: StudioPrivateFileFilter,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioPrivateFileEntry>>>;
  readonly openFileInConversation: (input: StudioOpenFileInConversationInput) => void;
  readonly clearRevealTarget: (token?: number) => void;
}

const sameScope = (a: StudioScope | null | undefined, b: StudioScope | null | undefined): boolean =>
  a !== null &&
  a !== undefined &&
  b !== null &&
  b !== undefined &&
  a.accountId === b.accountId &&
  a.workspaceId === b.workspaceId;

const makeClientRequestId = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

const clearScopeFromSnapshot = (prev: StudioSnapshot | null): StudioSnapshot | null =>
  prev === null
    ? null
    : {
        ...prev,
        scope: null,
        chats: [],
        activeRunIds: [],
        pendingApprovalCount: 0,
        notice: null,
      };

export function useStudio(
  activeScope: StudioScope | null,
  isStudioVisible = true,
): StudioController {
  const [snapshot, setSnapshot] = useState<StudioSnapshot | null>(null);
  const [chatPage, setChatPage] = useState<StudioChatPage | null>(null);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [sidebarTab, setSidebarTabState] = useState<StudioSidebarTab>("chats");
  const [favorites, setFavorites] = useState<ReadonlyArray<string>>(() => readStudioFavorites());
  const [stickyEfforts, setStickyEfforts] = useState<
    Readonly<Record<string, StudioReasoningEffort>>
  >(() => readStickyEfforts());
  const [target, setTargetState] = useState<RunTarget>(() =>
    defaultRunTarget([], readStickyEfforts()),
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [busyCount, setBusyCount] = useState(0);
  const busyAction = busyCount > 0;

  const lastRevisionRef = useRef(0);
  const hydratedScopeKeyRef = useRef<string | null>(null);
  const selectedChatIdRef = useRef<string | null>(null);
  const scopeRef = useRef<StudioScope | null>(activeScope);
  const scopeGenRef = useRef(0);
  const visibleRef = useRef(isStudioVisible);
  const sidebarTabRef = useRef<StudioSidebarTab>("chats");
  const capabilitiesRef = useRef<ReadonlyArray<RunnerProviderCapability>>([]);
  const targetUserEditedRef = useRef(false);
  const targetLiveReconciledRef = useRef(false);
  const draftSaveSeqByChatRef = useRef(new Map<string, number>());

  const reconcileTargetFromCapabilities = useCallback(
    (incoming: ReadonlyArray<RunnerProviderCapability>) => {
      capabilitiesRef.current = incoming;
      if (targetUserEditedRef.current || targetLiveReconciledRef.current || incoming.length === 0) {
        return;
      }
      if (hasLiveReadyModels(incoming)) {
        targetLiveReconciledRef.current = true;
      }
      const sticky = readStickyEfforts();
      setTargetState((prev) => reconcileInitialTarget(prev, incoming, sticky));
    },
    [],
  );

  const scopeAccountId = activeScope?.accountId ?? null;
  const scopeWorkspaceId = activeScope?.workspaceId ?? null;
  const scopeKey =
    scopeAccountId !== null && scopeWorkspaceId !== null
      ? `${scopeAccountId}:${scopeWorkspaceId}`
      : null;

  const runScopedAction = useCallback(
    async <T>(
      run: (scope: StudioScope) => Promise<StudioAnswer<T>>,
      fallbackError: string,
      onSuccess?: (data: T, scope: StudioScope) => void,
    ): Promise<T | null> => {
      const scope = scopeRef.current;
      if (scope === null) {
        return null;
      }
      const startGen = scopeGenRef.current;
      setBusyCount((count) => count + 1);
      try {
        const answer = await run(scope);
        if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
          return null;
        }
        if (!answer.ok) {
          setNotice(answer.message);
          return null;
        }
        onSuccess?.(answer.data, scope);
        return answer.data;
      } catch {
        if (scopeGenRef.current === startGen && sameScope(scopeRef.current, scope)) {
          setNotice(fallbackError);
        }
        return null;
      } finally {
        setBusyCount((count) => Math.max(0, count - 1));
      }
    },
    [],
  );

  const files = useStudioFiles({ scopeRef, selectedChatIdRef, runScopedAction });
  const {
    setPreviewTarget,
    setRevealTarget,
    requestComposerFocus,
    clearComposerFocus,
    setChatAttachments,
  } = files;
  const revealTokenRef = useRef(0);

  const setSidebarTab = useCallback(
    (tab: StudioSidebarTab) => {
      sidebarTabRef.current = tab;
      setSidebarTabState(tab);
      if (tab === "files") {
        clearComposerFocus();
      }
    },
    [clearComposerFocus],
  );

  // Synchronously clear all scope-bound state during render on Zeke account/workspace
  // switch so zero stale chats, drafts, or approval counts from the prior scope flash.
  const [trackedScopeKey, setTrackedScopeKey] = useState<string | null>(scopeKey);
  if (trackedScopeKey !== scopeKey) {
    setTrackedScopeKey(scopeKey);
    setSelectedChatId(null);
    setChatPage(null);
    files.resetForScopeChange();
    setNotice(null);
    setSnapshot(clearScopeFromSnapshot);
  }

  // Update scope refs synchronously pre-paint so IPC callbacks and actions never
  // observe a prior scope between render and passive effect execution.
  useLayoutEffect(() => {
    scopeGenRef.current += 1;
    scopeRef.current =
      scopeAccountId !== null && scopeWorkspaceId !== null
        ? { accountId: scopeAccountId, workspaceId: scopeWorkspaceId }
        : null;
    selectedChatIdRef.current = null;
    hydratedScopeKeyRef.current = null;
    draftSaveSeqByChatRef.current.clear();
  }, [scopeAccountId, scopeWorkspaceId]);

  useEffect(() => {
    selectedChatIdRef.current = selectedChatId;
  }, [selectedChatId]);

  const loadChatPage = useCallback(
    async (
      accountId: string,
      workspaceId: string,
      chatId: string,
      options?: { readonly restoreTarget?: boolean },
    ) => {
      try {
        const answer = await window.zeke.getStudioChatPage(accountId, workspaceId, chatId);
        if (
          scopeRef.current?.accountId !== accountId ||
          scopeRef.current?.workspaceId !== workspaceId ||
          selectedChatIdRef.current !== chatId
        ) {
          return;
        }
        if (answer.ok) {
          setChatPage((prev) => {
            if (
              prev !== null &&
              prev.chat.chatId === answer.data.chat.chatId &&
              answer.data.revision < prev.revision
            ) {
              return prev;
            }
            return answer.data;
          });
          if (options?.restoreTarget === true && answer.data.chat.lastTarget !== null) {
            targetUserEditedRef.current = true;
            setTargetState(answer.data.chat.lastTarget);
          }
        } else if (answer.error === "not_found") {
          setSelectedChatId(null);
          selectedChatIdRef.current = null;
          setChatPage(null);
        } else if (answer.error !== "scope_mismatch") {
          setNotice(answer.message);
        }
      } catch {
        if (
          scopeRef.current?.accountId === accountId &&
          scopeRef.current?.workspaceId === workspaceId &&
          selectedChatIdRef.current === chatId
        ) {
          setNotice("Studio could not load that conversation.");
        }
      }
    },
    [],
  );

  const refreshSnapshot = useCallback(async () => {
    const startGen = scopeGenRef.current;
    try {
      const next = await window.zeke.getStudioSnapshot();
      if (scopeGenRef.current !== startGen) {
        return;
      }
      const liveScope = scopeRef.current;

      // When no workspace is active, never hydrate scope-bound chats from a stale snapshot.
      if (liveScope === null) {
        hydratedScopeKeyRef.current = null;
        if (next.revision >= lastRevisionRef.current) {
          lastRevisionRef.current = next.revision;
        }
        setSnapshot(next.scope === null ? next : clearScopeFromSnapshot(next));
        return;
      }

      // Always drop snapshots belonging to a different scope when an active scope is selected.
      if (next.scope !== null && !sameScope(next.scope, liveScope)) {
        return;
      }

      const nextScopeKey =
        next.scope !== null ? `${next.scope.accountId}:${next.scope.workspaceId}` : null;
      const alreadyHydratedForScope =
        nextScopeKey !== null && hydratedScopeKeyRef.current === nextScopeKey;

      // Prevent cold-startup hydration deadlock: never discard an initial snapshot for an
      // unhydrated scope even if a `runnerPhase` push bumped `lastRevisionRef` first.
      if (alreadyHydratedForScope && next.revision < lastRevisionRef.current) {
        return;
      }

      const sawNewerPushBeforeHydration =
        !alreadyHydratedForScope && next.revision < lastRevisionRef.current;
      lastRevisionRef.current = Math.max(lastRevisionRef.current, next.revision);
      hydratedScopeKeyRef.current = nextScopeKey;
      setSnapshot(next);
      reconcileTargetFromCapabilities(next.capabilities);

      const activeChatId = selectedChatIdRef.current;
      if (next.scope !== null && activeChatId !== null) {
        await loadChatPage(next.scope.accountId, next.scope.workspaceId, activeChatId, {
          restoreTarget: false,
        });
      }

      if (sawNewerPushBeforeHydration && scopeGenRef.current === startGen) {
        // Reconcile any delta that raced ahead of the initial snapshot.
        void window.zeke
          .getStudioSnapshot()
          .then((latest) => {
            if (scopeGenRef.current !== startGen) {
              return;
            }
            const currentScope = scopeRef.current;
            if (currentScope === null) {
              if (latest.revision >= lastRevisionRef.current) {
                lastRevisionRef.current = latest.revision;
                setSnapshot(latest.scope === null ? latest : clearScopeFromSnapshot(latest));
              }
              return;
            }
            if (latest.scope !== null && !sameScope(latest.scope, currentScope)) {
              return;
            }
            if (latest.revision >= lastRevisionRef.current) {
              lastRevisionRef.current = latest.revision;
              setSnapshot(latest);
              reconcileTargetFromCapabilities(latest.capabilities);
            }
          })
          .catch(() => undefined);
      }
    } catch {
      if (scopeGenRef.current === startGen) {
        setNotice("Studio could not refresh right now.");
      }
    }
  }, [loadChatPage, reconcileTargetFromCapabilities]);

  // Register IPC listeners ONCE (subscribe-before-snapshot).
  useEffect(() => {
    let alive = true;
    const unsubChanged = window.zeke.onStudioChanged((event) => {
      if (!alive) {
        return;
      }
      if (!sameScope(event.scope, scopeRef.current)) {
        return;
      }
      if (event.revision < lastRevisionRef.current) {
        return;
      }
      lastRevisionRef.current = event.revision;
      setSnapshot((prev) => {
        if (prev === null || !sameScope(prev.scope, event.scope)) {
          return prev;
        }
        return {
          ...prev,
          revision: event.revision,
          ...(event.chats !== undefined ? { chats: event.chats } : {}),
          ...(event.capabilities !== undefined ? { capabilities: event.capabilities } : {}),
          ...(event.activeRunIds !== undefined ? { activeRunIds: event.activeRunIds } : {}),
          ...(event.pendingApprovalCount !== undefined
            ? { pendingApprovalCount: event.pendingApprovalCount }
            : {}),
          ...(event.runnerPhase !== undefined ? { runnerPhase: event.runnerPhase } : {}),
        };
      });
      if (event.capabilities !== undefined) {
        reconcileTargetFromCapabilities(event.capabilities);
      }
      if (
        event.chatPage !== undefined &&
        event.chatPage.chat.chatId === selectedChatIdRef.current
      ) {
        const nextPage = event.chatPage;
        setChatPage((prev) =>
          prev !== null &&
          prev.chat.chatId === nextPage.chat.chatId &&
          nextPage.revision < prev.revision
            ? prev
            : nextPage,
        );
      }
    });

    const unsubInvalidated = window.zeke.onStudioInvalidated((event) => {
      if (!alive) {
        return;
      }
      if (event.reason === "scope_changed" || event.reason === "account_signed_out") {
        lastRevisionRef.current = Math.max(lastRevisionRef.current, event.revision);
        hydratedScopeKeyRef.current = null;
        selectedChatIdRef.current = null;
        setSelectedChatId(null);
        setChatPage(null);
        setSnapshot(clearScopeFromSnapshot);
        void refreshSnapshot();
        return;
      }
      if (event.scope !== null && !sameScope(event.scope, scopeRef.current)) {
        return;
      }
      void refreshSnapshot();
    });

    return () => {
      alive = false;
      unsubChanged();
      unsubInvalidated();
    };
  }, [reconcileTargetFromCapabilities, refreshSnapshot]);

  // Single scope-keyed hydration effect (fires once on mount and on every scope switch).
  useEffect(() => {
    let cancelled = false;
    const expectedKey = scopeKey;
    void Promise.resolve().then(() => {
      if (!cancelled && (expectedKey === null || hydratedScopeKeyRef.current !== expectedKey)) {
        return refreshSnapshot();
      }
      return undefined;
    });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, refreshSnapshot]);

  // Keep main-process visible-chat tracking in sync with whether a Studio chat is
  // on screen so leaving Studio or browsing Private Files stops off-screen streaming pushes.
  useEffect(() => {
    visibleRef.current = isStudioVisible;
    sidebarTabRef.current = sidebarTab;
    if (scopeAccountId === null || scopeWorkspaceId === null) {
      return;
    }
    const visibleChat =
      isStudioVisible && sidebarTab === "chats" ? selectedChatIdRef.current : null;
    void window.zeke
      .setStudioVisibleChat(scopeAccountId, scopeWorkspaceId, visibleChat)
      .catch(() => undefined);
  }, [isStudioVisible, sidebarTab, scopeAccountId, scopeWorkspaceId]);

  const selectChat = useCallback(
    (chatId: string | null) => {
      const changed = selectedChatIdRef.current !== chatId;
      setSelectedChatId(chatId);
      selectedChatIdRef.current = chatId;
      sidebarTabRef.current = "chats";
      setSidebarTabState("chats");
      clearComposerFocus();
      if (changed) {
        // Clear previous chat immediately so its draft, messages, and split preview never flash into the next chat.
        setChatPage(null);
        setPreviewTarget(null);
        setRevealTarget(null);
      }
      const scope = scopeRef.current;
      if (scope === null) {
        setChatPage(null);
        return;
      }
      void window.zeke
        .setStudioVisibleChat(
          scope.accountId,
          scope.workspaceId,
          visibleRef.current ? chatId : null,
        )
        .catch(() => undefined);
      if (chatId === null) {
        setChatPage(null);
        return;
      }
      void loadChatPage(scope.accountId, scope.workspaceId, chatId, { restoreTarget: true });
    },
    [clearComposerFocus, loadChatPage, setPreviewTarget, setRevealTarget],
  );

  const openFileInConversation = useCallback(
    (input: StudioOpenFileInConversationInput) => {
      const changed = selectedChatIdRef.current !== input.chatId;
      setSelectedChatId(input.chatId);
      selectedChatIdRef.current = input.chatId;
      sidebarTabRef.current = "chats";
      setSidebarTabState("chats");
      setPreviewTarget({
        chatId: input.chatId,
        artifactId: input.artifactId,
        versionNumber: input.versionNumber,
      });
      revealTokenRef.current += 1;
      setRevealTarget({
        chatId: input.chatId,
        artifactId: input.artifactId,
        runId: input.runId,
        token: revealTokenRef.current,
      });
      requestComposerFocus();
      if (changed) {
        setChatPage(null);
      }
      const scope = scopeRef.current;
      if (scope === null) {
        setChatPage(null);
        return;
      }
      void window.zeke
        .setStudioVisibleChat(
          scope.accountId,
          scope.workspaceId,
          visibleRef.current ? input.chatId : null,
        )
        .catch(() => undefined);
      void loadChatPage(scope.accountId, scope.workspaceId, input.chatId, { restoreTarget: true });
    },
    [loadChatPage, requestComposerFocus, setPreviewTarget, setRevealTarget],
  );

  const createNewChat = useCallback(async () => {
    await runScopedAction(
      (scope) =>
        window.zeke.createStudioChat({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          lastTarget: target,
        }),
      "Studio could not create a new conversation.",
      (data) => selectChat(data.chatId),
    );
  }, [runScopedAction, selectChat, target]);

  const archiveChat = useCallback(
    async (chatId: string) => {
      await runScopedAction(
        (scope) => window.zeke.archiveStudioChat(scope.accountId, scope.workspaceId, chatId),
        "Studio could not archive that conversation.",
        () => {
          setChatAttachments(chatId, []);
          if (selectedChatIdRef.current === chatId) {
            setSelectedChatId(null);
            selectedChatIdRef.current = null;
            setChatPage(null);
          }
        },
      );
    },
    [runScopedAction, setChatAttachments],
  );

  const deleteChat = useCallback(
    async (chatId: string) => {
      await runScopedAction(
        (scope) => window.zeke.deleteStudioChat(scope.accountId, scope.workspaceId, chatId),
        "Studio could not move that conversation to Trash.",
        () => {
          setChatAttachments(chatId, []);
          if (selectedChatIdRef.current === chatId) {
            setSelectedChatId(null);
            selectedChatIdRef.current = null;
            setChatPage(null);
          }
        },
      );
    },
    [runScopedAction, setChatAttachments],
  );

  const saveDraft = useCallback(
    (chatId: string, draftText: string) => {
      if (scopeAccountId === null || scopeWorkspaceId === null) {
        return;
      }
      draftSaveSeqByChatRef.current.set(
        chatId,
        (draftSaveSeqByChatRef.current.get(chatId) ?? 0) + 1,
      );
      // Keep the loaded chatPage draft in sync optimistically so switching
      // `Chats -> Files -> Open conversation` on the same chat preserves the draft immediately.
      setChatPage((prev) =>
        prev !== null &&
        prev.chat.chatId === chatId &&
        prev.scope.accountId === scopeAccountId &&
        prev.scope.workspaceId === scopeWorkspaceId
          ? { ...prev, chat: { ...prev.chat, draftText } }
          : prev,
      );
      void window.zeke
        .updateStudioDraft({
          accountId: scopeAccountId,
          workspaceId: scopeWorkspaceId,
          chatId,
          draftText,
        })
        .catch(() => undefined);
    },
    [scopeAccountId, scopeWorkspaceId],
  );

  const setTarget = useCallback((next: RunTarget) => {
    targetUserEditedRef.current = true;
    setTargetState(next);
    const effort = next.options.reasoningEffort;
    if (effort !== undefined) {
      const key = studioModelKey(next.provider, next.model);
      setStickyEfforts((prev) => {
        if (prev[key] === effort) {
          return prev;
        }
        const updated = { ...prev, [key]: effort };
        writeStickyEfforts(updated);
        return updated;
      });
    }
  }, []);

  const toggleFavorite = useCallback((provider: StudioProvider, model: string) => {
    const key = studioModelKey(provider, model);
    setFavorites((prev) => {
      const exists = prev.includes(key);
      const updated = exists ? prev.filter((item) => item !== key) : [...prev, key];
      writeStudioFavorites(updated);
      return updated;
    });
  }, []);

  const pickAttachments = useCallback(async (): Promise<StudioPickedAttachments> => {
    const scope = scopeRef.current;
    if (scope === null) {
      return { chatId: null, attachments: [] };
    }
    const startGen = scopeGenRef.current;
    const startingChatId = selectedChatIdRef.current;
    setBusyCount((count) => count + 1);
    try {
      const picked = await window.zeke.pickStudioAttachments(
        scope.accountId,
        scope.workspaceId,
        startingChatId,
        target,
      );
      if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
        return { chatId: null, attachments: [] };
      }
      if (!picked.ok) {
        setNotice(picked.message);
        return { chatId: null, attachments: [] };
      }
      if (picked.data.attachments.length === 0) {
        return { chatId: picked.data.chatId, attachments: [] };
      }
      if (selectedChatIdRef.current !== startingChatId) {
        return { chatId: null, attachments: [] };
      }
      if (startingChatId === null && picked.data.chatId !== null) {
        const createdChatId = picked.data.chatId;
        setSelectedChatId(createdChatId);
        selectedChatIdRef.current = createdChatId;
        void window.zeke
          .setStudioVisibleChat(
            scope.accountId,
            scope.workspaceId,
            visibleRef.current && sidebarTabRef.current === "chats" ? createdChatId : null,
          )
          .catch(() => undefined);
      }
      return picked.data;
    } catch {
      if (scopeGenRef.current === startGen && sameScope(scopeRef.current, scope)) {
        setNotice("Studio could not attach those files.");
      }
      return { chatId: null, attachments: [] };
    } finally {
      setBusyCount((count) => Math.max(0, count - 1));
    }
  }, [target]);

  const sendPrompt = useCallback(
    async (prompt: string, attachments?: ReadonlyArray<StudioAttachmentRef>): Promise<boolean> => {
      const scope = scopeRef.current;
      const trimmed = prompt.trim();
      if (scope === null || trimmed.length === 0) {
        return false;
      }
      const startGen = scopeGenRef.current;
      setBusyCount((count) => count + 1);
      setNotice(null);
      let targetChatId: string | null = null;
      let draftSeqAtSend = 0;
      const persistFailedSendDraft = () => {
        if (
          targetChatId === null ||
          (draftSaveSeqByChatRef.current.get(targetChatId) ?? 0) !== draftSeqAtSend
        ) {
          return;
        }
        const chatIdToSave = targetChatId;
        draftSaveSeqByChatRef.current.set(chatIdToSave, draftSeqAtSend + 1);
        setChatPage((prev) =>
          prev !== null &&
          prev.chat.chatId === chatIdToSave &&
          prev.scope.accountId === scope.accountId &&
          prev.scope.workspaceId === scope.workspaceId
            ? { ...prev, chat: { ...prev.chat, draftText: trimmed } }
            : prev,
        );
        void window.zeke
          .updateStudioDraft({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            chatId: chatIdToSave,
            draftText: trimmed,
          })
          .catch(() => undefined);
      };
      try {
        const effectiveTarget = normalizeTargetEffort(target, capabilitiesRef.current);
        let chatId = selectedChatIdRef.current;
        if (chatId === null) {
          const created = await window.zeke.createStudioChat({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            lastTarget: effectiveTarget,
          });
          if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
            return false;
          }
          if (!created.ok) {
            setNotice(created.message);
            return false;
          }
          chatId = created.data.chatId;
          if (selectedChatIdRef.current === null) {
            setSelectedChatId(chatId);
            selectedChatIdRef.current = chatId;
            void window.zeke
              .setStudioVisibleChat(
                scope.accountId,
                scope.workspaceId,
                visibleRef.current && sidebarTabRef.current === "chats" ? chatId : null,
              )
              .catch(() => undefined);
          }
        }
        targetChatId = chatId;
        draftSeqAtSend = draftSaveSeqByChatRef.current.get(chatId) ?? 0;

        const started = await window.zeke.startStudioRun({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          chatId,
          clientRequestId: makeClientRequestId(),
          prompt: trimmed,
          target: effectiveTarget,
          ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
        });
        if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
          return false;
        }
        if (!started.ok) {
          persistFailedSendDraft();
          setNotice(started.message);
          return false;
        }
        // Clear persisted composer attachments on confirmed run start even if the user
        // switched tabs or chats while `startStudioRun` was in flight.
        setChatAttachments(chatId, []);
        await loadChatPage(scope.accountId, scope.workspaceId, chatId, { restoreTarget: false });
        return true;
      } catch {
        if (scopeGenRef.current === startGen && sameScope(scopeRef.current, scope)) {
          persistFailedSendDraft();
          setNotice("Studio could not send that message.");
        }
        return false;
      } finally {
        setBusyCount((count) => Math.max(0, count - 1));
      }
    },
    [loadChatPage, setChatAttachments, target],
  );

  const cancelRun = useCallback(
    async (runId: string) => {
      await runScopedAction(
        (scope) =>
          window.zeke.cancelStudioRun({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            runId,
          }),
        "Studio could not stop that task.",
      );
    },
    [runScopedAction],
  );

  const decideApproval = useCallback(
    async (
      runId: string,
      approvalId: string,
      decision: StudioApprovalDecision,
      decisionNote?: string | null,
    ) => {
      await runScopedAction(
        (scope) =>
          window.zeke.decideStudioApproval({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            runId,
            approvalId,
            decision,
            ...(decisionNote !== undefined ? { decisionNote } : {}),
          }),
        "Studio could not submit your approval decision.",
      );
    },
    [runScopedAction],
  );

  const recoverRun = useCallback(
    async (chatId: string, runId: string, mode: StudioRecoverMode) => {
      await runScopedAction(
        (scope) =>
          window.zeke.recoverStudioRun({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            chatId,
            runId,
            mode,
            clientRequestId: makeClientRequestId(),
          }),
        "Studio could not recover that task.",
      );
    },
    [runScopedAction],
  );

  const triggerProviderAction = useCallback(
    (
      provider: StudioProvider,
      action: StudioProviderActionKind,
      authUrl?: string | null,
    ): Promise<StudioProviderActionResult | null> =>
      runScopedAction(
        (scope) =>
          window.zeke.triggerProviderAction({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            provider,
            action,
            ...(authUrl !== undefined ? { authUrl } : {}),
          }),
        "Studio could not complete that provider action.",
      ),
    [runScopedAction],
  );

  const scopedSnapshot =
    snapshot !== null && snapshot.scope !== null && !sameScope(snapshot.scope, activeScope)
      ? clearScopeFromSnapshot(snapshot)
      : snapshot;

  const activePreviewTarget =
    files.previewTarget !== null && files.previewTarget.chatId === selectedChatId
      ? files.previewTarget
      : null;

  const activeRevealTarget =
    files.revealTarget !== null && files.revealTarget.chatId === selectedChatId
      ? files.revealTarget
      : null;

  return {
    // Default false until hydrated so `ZEKE_STUDIO_ENABLED=0` never flashes the Studio icon.
    enabled: scopedSnapshot?.enabled ?? false,
    snapshot: scopedSnapshot,
    chatPage,
    selectedChatId,
    sidebarTab,
    previewTarget: activePreviewTarget,
    revealTarget: activeRevealTarget,
    focusComposerToken: files.focusComposerToken,
    attachmentsByChat: files.attachmentsByChat,
    target,
    favorites,
    stickyEfforts,
    notice,
    busyAction,
    setSidebarTab,
    selectChat,
    createNewChat,
    archiveChat,
    deleteChat,
    saveDraft,
    setChatAttachments: files.setChatAttachments,
    setTarget,
    toggleFavorite,
    pickAttachments,
    sendPrompt,
    cancelRun,
    decideApproval,
    recoverRun,
    triggerProviderAction,
    restoreArtifactVersion: files.restoreArtifactVersion,
    saveArtifactCopy: files.saveArtifactCopy,
    revealArtifact: files.revealArtifact,
    openArtifactExternal: files.openArtifactExternal,
    openArtifactPreview: files.openArtifactPreview,
    closeArtifactPreview: files.closeArtifactPreview,
    readArtifactPreview: files.readArtifactPreview,
    searchFiles: files.searchFiles,
    openFileInConversation,
    clearRevealTarget: files.clearRevealTarget,
  };
}
