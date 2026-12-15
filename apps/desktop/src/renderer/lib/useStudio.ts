import type {
  RunTarget,
  StudioApprovalDecision,
  StudioProvider,
  StudioReasoningEffort,
  StudioScope,
} from "@zeke/shared";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  StudioChatPage,
  StudioProviderActionKind,
  StudioProviderActionResult,
  StudioRecoverMode,
  StudioSnapshot,
} from "../../studioIpc.ts";
import {
  defaultRunTarget,
  readStickyEfforts,
  readStudioFavorites,
  studioModelKey,
  writeStickyEfforts,
  writeStudioFavorites,
} from "./studioModels.ts";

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

export interface StudioController {
  readonly enabled: boolean;
  readonly snapshot: StudioSnapshot | null;
  readonly chatPage: StudioChatPage | null;
  readonly selectedChatId: string | null;
  readonly sidebarTab: StudioSidebarTab;
  readonly target: RunTarget;
  readonly favorites: ReadonlyArray<string>;
  readonly stickyEfforts: Readonly<Record<string, StudioReasoningEffort>>;
  readonly notice: string | null;
  readonly busyAction: boolean;
  readonly setSidebarTab: (tab: StudioSidebarTab) => void;
  readonly selectChat: (chatId: string | null) => void;
  readonly createNewChat: () => Promise<void>;
  readonly archiveChat: (chatId: string) => Promise<void>;
  readonly saveDraft: (chatId: string, draftText: string) => void;
  readonly setTarget: (next: RunTarget) => void;
  readonly toggleFavorite: (provider: StudioProvider, model: string) => void;
  readonly sendPrompt: (prompt: string) => Promise<boolean>;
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
  const [sidebarTab, setSidebarTab] = useState<StudioSidebarTab>("chats");
  const [favorites, setFavorites] = useState<ReadonlyArray<string>>(() => readStudioFavorites());
  const [stickyEfforts, setStickyEfforts] = useState<
    Readonly<Record<string, StudioReasoningEffort>>
  >(() => readStickyEfforts());
  const [target, setTargetState] = useState<RunTarget>(() =>
    defaultRunTarget([], readStickyEfforts()),
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const lastRevisionRef = useRef(0);
  const hydratedScopeKeyRef = useRef<string | null>(null);
  const selectedChatIdRef = useRef<string | null>(null);
  const scopeRef = useRef<StudioScope | null>(activeScope);
  const scopeGenRef = useRef(0);
  const visibleRef = useRef(isStudioVisible);
  const targetInitializedRef = useRef(false);

  const scopeAccountId = activeScope?.accountId ?? null;
  const scopeWorkspaceId = activeScope?.workspaceId ?? null;
  const scopeKey =
    scopeAccountId !== null && scopeWorkspaceId !== null
      ? `${scopeAccountId}:${scopeWorkspaceId}`
      : null;

  // Synchronously clear all scope-bound state during render on Zeke account/workspace
  // switch so zero stale chats, drafts, or approval counts from the prior scope flash.
  const [trackedScopeKey, setTrackedScopeKey] = useState<string | null>(scopeKey);
  if (trackedScopeKey !== scopeKey) {
    setTrackedScopeKey(scopeKey);
    setSelectedChatId(null);
    setChatPage(null);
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
            setTargetState(answer.data.chat.lastTarget);
          }
        } else if (answer.error === "not_found") {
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

      if (!targetInitializedRef.current && next.capabilities.length > 0) {
        targetInitializedRef.current = true;
        setTargetState((prev) => {
          const cap = next.capabilities.find((c) => c.provider === prev.provider);
          if (cap?.status === "ready") {
            return prev;
          }
          return defaultRunTarget(next.capabilities, readStickyEfforts());
        });
      }

      const activeChatId = selectedChatIdRef.current;
      if (next.scope !== null && activeChatId !== null) {
        const stillExists = next.chats.some((c) => c.chat.chatId === activeChatId);
        if (stillExists) {
          await loadChatPage(next.scope.accountId, next.scope.workspaceId, activeChatId, {
            restoreTarget: false,
          });
        } else {
          setSelectedChatId(null);
          selectedChatIdRef.current = null;
          setChatPage(null);
        }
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
            }
          })
          .catch(() => undefined);
      }
    } catch {
      if (scopeGenRef.current === startGen) {
        setNotice("Studio could not refresh right now.");
      }
    }
  }, [loadChatPage]);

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
      if (event.capabilities !== undefined && !targetInitializedRef.current) {
        targetInitializedRef.current = true;
        setTargetState((prev) => {
          const cap = event.capabilities?.find((c) => c.provider === prev.provider);
          if (cap?.status === "ready") {
            return prev;
          }
          return defaultRunTarget(event.capabilities ?? [], readStickyEfforts());
        });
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
  }, [refreshSnapshot]);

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

  // Keep main-process visible-chat tracking in sync with whether Studio is on screen so
  // leaving Studio stops full-page streaming pushes until the user returns.
  useEffect(() => {
    visibleRef.current = isStudioVisible;
    if (scopeAccountId === null || scopeWorkspaceId === null) {
      return;
    }
    const visibleChat = isStudioVisible ? selectedChatIdRef.current : null;
    void window.zeke
      .setStudioVisibleChat(scopeAccountId, scopeWorkspaceId, visibleChat)
      .catch(() => undefined);
  }, [isStudioVisible, scopeAccountId, scopeWorkspaceId]);

  const selectChat = useCallback(
    (chatId: string | null) => {
      const changed = selectedChatIdRef.current !== chatId;
      setSelectedChatId(chatId);
      selectedChatIdRef.current = chatId;
      setSidebarTab("chats");
      if (changed) {
        // Clear previous chat immediately so its draft and messages never flash into the next chat.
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
          visibleRef.current ? chatId : null,
        )
        .catch(() => undefined);
      if (chatId === null) {
        setChatPage(null);
        return;
      }
      void loadChatPage(scope.accountId, scope.workspaceId, chatId, { restoreTarget: true });
    },
    [loadChatPage],
  );

  const createNewChat = useCallback(async () => {
    const scope = scopeRef.current;
    if (scope === null) {
      return;
    }
    const startGen = scopeGenRef.current;
    setBusyAction(true);
    try {
      const answer = await window.zeke.createStudioChat({
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        lastTarget: target,
      });
      if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
        return;
      }
      if (!answer.ok) {
        setNotice(answer.message);
        return;
      }
      selectChat(answer.data.chatId);
    } catch {
      if (scopeGenRef.current === startGen && sameScope(scopeRef.current, scope)) {
        setNotice("Studio could not create a new conversation.");
      }
    } finally {
      setBusyAction(false);
    }
  }, [selectChat, target]);

  const archiveChat = useCallback(async (chatId: string) => {
    const scope = scopeRef.current;
    if (scope === null) {
      return;
    }
    const startGen = scopeGenRef.current;
    setBusyAction(true);
    try {
      const answer = await window.zeke.archiveStudioChat(
        scope.accountId,
        scope.workspaceId,
        chatId,
      );
      if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
        return;
      }
      if (!answer.ok) {
        setNotice(answer.message);
        return;
      }
      if (selectedChatIdRef.current === chatId) {
        setSelectedChatId(null);
        selectedChatIdRef.current = null;
        setChatPage(null);
      }
    } catch {
      if (scopeGenRef.current === startGen && sameScope(scopeRef.current, scope)) {
        setNotice("Studio could not archive that conversation.");
      }
    } finally {
      setBusyAction(false);
    }
  }, []);

  const saveDraft = useCallback(
    (chatId: string, draftText: string) => {
      if (scopeAccountId === null || scopeWorkspaceId === null) {
        return;
      }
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

  const sendPrompt = useCallback(
    async (prompt: string): Promise<boolean> => {
      const scope = scopeRef.current;
      const trimmed = prompt.trim();
      if (scope === null || trimmed.length === 0) {
        return false;
      }
      const startGen = scopeGenRef.current;
      setBusyAction(true);
      setNotice(null);
      let newlyCreatedChatId: string | null = null;
      const persistFailedNewChatDraft = () => {
        if (newlyCreatedChatId === null) {
          return;
        }
        void window.zeke
          .updateStudioDraft({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            chatId: newlyCreatedChatId,
            draftText: trimmed,
          })
          .catch(() => undefined);
      };
      try {
        let chatId = selectedChatIdRef.current;
        if (chatId === null) {
          const created = await window.zeke.createStudioChat({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            lastTarget: target,
          });
          if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
            return false;
          }
          if (!created.ok) {
            setNotice(created.message);
            return false;
          }
          chatId = created.data.chatId;
          newlyCreatedChatId = chatId;
          if (selectedChatIdRef.current === null) {
            setSelectedChatId(chatId);
            selectedChatIdRef.current = chatId;
            void window.zeke
              .setStudioVisibleChat(
                scope.accountId,
                scope.workspaceId,
                visibleRef.current ? chatId : null,
              )
              .catch(() => undefined);
          }
        }

        const started = await window.zeke.startStudioRun({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          chatId,
          clientRequestId: makeClientRequestId(),
          prompt: trimmed,
          target,
        });
        if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
          return false;
        }
        if (!started.ok) {
          persistFailedNewChatDraft();
          setNotice(started.message);
          return false;
        }
        await loadChatPage(scope.accountId, scope.workspaceId, chatId, { restoreTarget: false });
        return true;
      } catch {
        if (scopeGenRef.current === startGen && sameScope(scopeRef.current, scope)) {
          persistFailedNewChatDraft();
          setNotice("Studio could not send that message.");
        }
        return false;
      } finally {
        setBusyAction(false);
      }
    },
    [loadChatPage, target],
  );

  const cancelRun = useCallback(async (runId: string) => {
    const scope = scopeRef.current;
    if (scope === null) {
      return;
    }
    const startGen = scopeGenRef.current;
    setBusyAction(true);
    try {
      const answer = await window.zeke.cancelStudioRun({
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        runId,
      });
      if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
        return;
      }
      if (!answer.ok) {
        setNotice(answer.message);
      }
    } catch {
      if (scopeGenRef.current === startGen && sameScope(scopeRef.current, scope)) {
        setNotice("Studio could not stop that task.");
      }
    } finally {
      setBusyAction(false);
    }
  }, []);

  const decideApproval = useCallback(
    async (
      runId: string,
      approvalId: string,
      decision: StudioApprovalDecision,
      decisionNote?: string | null,
    ) => {
      const scope = scopeRef.current;
      if (scope === null) {
        return;
      }
      const startGen = scopeGenRef.current;
      setBusyAction(true);
      try {
        const answer = await window.zeke.decideStudioApproval({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          runId,
          approvalId,
          decision,
          ...(decisionNote !== undefined ? { decisionNote } : {}),
        });
        if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
          return;
        }
        if (!answer.ok) {
          setNotice(answer.message);
        }
      } catch {
        if (scopeGenRef.current === startGen && sameScope(scopeRef.current, scope)) {
          setNotice("Studio could not submit your approval decision.");
        }
      } finally {
        setBusyAction(false);
      }
    },
    [],
  );

  const recoverRun = useCallback(async (chatId: string, runId: string, mode: StudioRecoverMode) => {
    const scope = scopeRef.current;
    if (scope === null) {
      return;
    }
    const startGen = scopeGenRef.current;
    setBusyAction(true);
    try {
      const answer = await window.zeke.recoverStudioRun({
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        chatId,
        runId,
        mode,
        clientRequestId: makeClientRequestId(),
      });
      if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
        return;
      }
      if (!answer.ok) {
        setNotice(answer.message);
      }
    } catch {
      if (scopeGenRef.current === startGen && sameScope(scopeRef.current, scope)) {
        setNotice("Studio could not recover that task.");
      }
    } finally {
      setBusyAction(false);
    }
  }, []);

  const triggerProviderAction = useCallback(
    async (
      provider: StudioProvider,
      action: StudioProviderActionKind,
      authUrl?: string | null,
    ): Promise<StudioProviderActionResult | null> => {
      const scope = scopeRef.current;
      if (scope === null) {
        return null;
      }
      const startGen = scopeGenRef.current;
      setBusyAction(true);
      try {
        const answer = await window.zeke.triggerProviderAction({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          provider,
          action,
          ...(authUrl !== undefined ? { authUrl } : {}),
        });
        if (scopeGenRef.current !== startGen || !sameScope(scopeRef.current, scope)) {
          return null;
        }
        if (!answer.ok) {
          setNotice(answer.message);
          return null;
        }
        return answer.data;
      } catch {
        if (scopeGenRef.current === startGen && sameScope(scopeRef.current, scope)) {
          setNotice("Studio could not complete that provider action.");
        }
        return null;
      } finally {
        setBusyAction(false);
      }
    },
    [],
  );

  const scopedSnapshot =
    snapshot !== null && snapshot.scope !== null && !sameScope(snapshot.scope, activeScope)
      ? clearScopeFromSnapshot(snapshot)
      : snapshot;

  return {
    // Default false until hydrated so `ZEKE_STUDIO_ENABLED=0` never flashes the Studio icon.
    enabled: scopedSnapshot?.enabled ?? false,
    snapshot: scopedSnapshot,
    chatPage,
    selectedChatId,
    sidebarTab,
    target,
    favorites,
    stickyEfforts,
    notice,
    busyAction,
    setSidebarTab,
    selectChat,
    createNewChat,
    archiveChat,
    saveDraft,
    setTarget,
    toggleFavorite,
    sendPrompt,
    cancelRun,
    decideApproval,
    recoverRun,
    triggerProviderAction,
  };
}
