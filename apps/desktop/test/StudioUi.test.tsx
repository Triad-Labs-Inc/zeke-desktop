// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  RunnerProviderCapability,
  StudioApproval,
  StudioChat,
  StudioMessage,
  StudioRun,
  StudioScope,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { StudioComposer } from "../src/renderer/components/studio/studio-composer.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { createStudioStore, studioStore } from "../src/renderer/lib/studioStore.ts";
import {
  type StudioChatPage,
  studioChatStream,
  type StudioChatSummary,
  type StudioSnapshot,
} from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import {
  adaAccount,
  adaInEngine,
  emptyView,
  installDialogShims,
  openAccountsSettings,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scopeA: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const scopeB: StudioScope = { accountId: adaAccount.id, workspaceId: "w-second" };
const now = "2026-01-01T00:00:00.000Z";

const makeChat = (
  chatId: string,
  title = "Private Chat",
  overrides: Partial<StudioChat> = {},
): StudioChat => ({
  chatId,
  title,
  status: "active",
  workDir: `/tmp/studio/${chatId}/work`,
  draftText: "",
  lastTarget: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  ...overrides,
});

const makeSummary = (
  chat: StudioChat,
  overrides: Partial<StudioChatSummary> = {},
): StudioChatSummary => ({
  chat,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
  ...overrides,
});

const makeRun = (
  runId: string,
  chatId: string,
  status: StudioRun["status"],
  overrides: Partial<StudioRun> = {},
): StudioRun => ({
  runId,
  chatId,
  userMessageId: `u-${runId}`,
  assistantMessageId: null,
  clientRequestId: `req-${runId}`,
  requestHash: "hash",
  target: {
    providerInstanceId: "claude-code:default",
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    options: { permissionMode: "supervised", reasoningEffort: "medium" },
  },
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status,
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: now,
  startedAt: now,
  finishedAt: null,
  suspendedAt: null,
  ...overrides,
});

const makeMessage = (
  messageId: string,
  chatId: string,
  role: StudioMessage["role"],
  content: string,
  overrides: Partial<StudioMessage> = {},
): StudioMessage => ({
  messageId,
  chatId,
  runId: null,
  role,
  content,
  attachments: [],
  finalized: true,
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const makeApproval = (
  approvalId: string,
  runId: string,
  chatId: string,
  overrides: Partial<StudioApproval> = {},
): StudioApproval => ({
  approvalId,
  runId,
  chatId,
  kind: "command",
  title: "Run check command",
  plainSummary: "Run tests in this conversation's folder.",
  technicalDetails: { command: "pnpm test" },
  targetPath: "package.json",
  status: "pending",
  decision: null,
  decisionNote: null,
  requestedAt: now,
  decidedAt: null,
  settledAt: null,
  ...overrides,
});

const makeChatPage = (
  chat: StudioChat,
  chatRevision: number,
  overrides: Partial<StudioChatPage> = {},
): StudioChatPage => ({
  scope: scopeA,
  chatId: chat.chatId,
  chatRevision,
  chat,
  messages: [],
  runs: [],
  approvals: [],
  activities: {},
  ...overrides,
});

describe("Studio Zustand store revisioning, scope isolation & model/permission separation", () => {
  it("drops out-of-order/wrong-scope updates and coalesces revision gaps into ONE resync per stream", async () => {
    const chat1 = makeChat("chat-1", "Alpha");
    let snapshotCount = 0;
    let chatPageCount = 0;

    let resolveSnapshotGap: ((snap: StudioSnapshot) => void) | undefined;
    let resolveChatGap: ((page: StudioChatPage) => void) | undefined;

    const fakeApi = stubZeke({
      studioHandlers: {
        getStudioSnapshot: () => {
          snapshotCount += 1;
          if (snapshotCount === 1) {
            return Promise.resolve({
              ...emptyStudioSnapshot(scopeA),
              scopeRevision: 2,
              chats: [makeSummary(chat1)],
            });
          }
          return new Promise<StudioSnapshot>((resolve) => {
            resolveSnapshotGap = resolve;
          });
        },
        getStudioChatPage: (chatId) => {
          chatPageCount += 1;
          if (chatPageCount === 1) {
            return Promise.resolve({
              ok: true,
              data: makeChatPage(chat1, 3, {
                messages: [makeMessage("m-1", chatId, "user", "Hi")],
              }),
            });
          }
          return new Promise((resolve) => {
            resolveChatGap = (page) => resolve({ ok: true, data: page });
          });
        },
      },
    });

    const store = createStudioStore(() => window.zeke);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await waitFor(() => expect(store.getState().scopeRevision).toBe(2));
    await store.getState().actions.selectChat("chat-1");
    expect(store.getState().chatRevisions["chat-1"]).toBe(3);

    // 1. Out-of-order & duplicate events are dropped silently (zero resyncs).
    store.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 0,
      nextRevision: 1,
      patches: [{ kind: "chat_deleted", chatId: "chat-1" }],
    });
    store.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 1,
      nextRevision: 2,
      patches: [{ kind: "chat_deleted", chatId: "chat-1" }],
    });
    expect(store.getState().chats).toHaveLength(1);
    expect(snapshotCount).toBe(1);

    // 2. Wrong-scope events are dropped silently.
    store.getState().actions.applyChangedEvent({
      accountId: scopeB.accountId,
      workspaceId: scopeB.workspaceId,
      stream: "scope",
      baseRevision: 2,
      nextRevision: 3,
      patches: [{ kind: "chat_deleted", chatId: "chat-1" }],
    });
    expect(store.getState().chats).toHaveLength(1);
    expect(snapshotCount).toBe(1);

    // 3. Burst of 3 gapped scope events triggers EXACTLY ONE coalesced snapshot resync!
    for (const [base, next] of [
      [5, 6],
      [6, 7],
      [7, 8],
    ] as const) {
      store.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: base,
        nextRevision: next,
        patches: [],
      });
    }
    expect(snapshotCount).toBe(2);
    resolveSnapshotGap?.({
      ...emptyStudioSnapshot(scopeA),
      scopeRevision: 8,
      chats: [makeSummary(chat1)],
    });
    await waitFor(() => expect(store.getState().scopeRevision).toBe(8));
    expect(snapshotCount).toBe(2);

    // 4. Burst of 3 gapped chat events triggers EXACTLY ONE coalesced chat page resync!
    for (const [base, next] of [
      [10, 11],
      [11, 12],
      [12, 13],
    ] as const) {
      store.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: studioChatStream("chat-1"),
        baseRevision: base,
        nextRevision: next,
        patches: [],
      });
    }
    expect(chatPageCount).toBe(2);
    resolveChatGap?.(
      makeChatPage(chat1, 13, {
        messages: [
          makeMessage("m-1", "chat-1", "user", "Hi"),
          makeMessage("m-2", "chat-1", "assistant", "Resynced answer"),
        ],
      }),
    );
    await waitFor(() => expect(store.getState().chatRevisions["chat-1"]).toBe(13));
    expect(chatPageCount).toBe(2);
    void fakeApi;
  });

  it("resets immediately and discards stale async snapshot when switching workspaces mid-load", async () => {
    const chatA = makeChat("chat-a", "Secret WS A chat");
    const chatB = makeChat("chat-b", "WS B chat");
    let resolveA: ((snap: StudioSnapshot) => void) | undefined;
    let call = 0;

    stubZeke({
      studioHandlers: {
        getStudioSnapshot: () => {
          call += 1;
          if (call === 1) {
            return new Promise<StudioSnapshot>((resolve) => {
              resolveA = resolve;
            });
          }
          return Promise.resolve({
            ...emptyStudioSnapshot(scopeB),
            scopeRevision: 1,
            chats: [makeSummary(chatB)],
          });
        },
      },
    });

    const store = createStudioStore(() => window.zeke);
    store.getState().actions.setScope(scopeA);
    expect(store.getState().loadingSnapshot).toBe(true);

    // Switch to scope B while scope A's snapshot is still pending.
    store.getState().actions.setScope(scopeB);
    expect(store.getState().chats).toHaveLength(0);
    await waitFor(() => expect(store.getState().chats).toHaveLength(1));
    expect(store.getState().chats[0]!.chat.chatId).toBe("chat-b");

    // Now resolve the stale scope A fetch — MUST be discarded completely!
    resolveA?.({
      ...emptyStudioSnapshot(scopeA),
      scopeRevision: 9,
      chats: [makeSummary(chatA)],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(store.getState().chats.map((c) => c.chat.chatId)).toEqual(["chat-b"]);
    expect(store.getState().scopeRevision).toBe(1);
  });

  it("preserves permission mode and draft across late capability/model discovery, and starts new chats Supervised", async () => {
    const chat1 = makeChat("chat-1", "Work");
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [makeSummary(chat1)],
      },
    });

    const store = createStudioStore(() => window.zeke);
    store.getState().actions.setScope(scopeA);
    await waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    // New chats always start Supervised.
    expect(store.getState().selectedPermissionMode).toBe("supervised");

    // User switches permission mode to allow_edits and writes a draft BEFORE capabilities arrive.
    store.getState().actions.setPermissionMode("allow_edits");
    store.getState().actions.setDraft(null, "Keep my draft intact");

    // Late capabilities arrive with Codex ready and Claude not installed.
    const lateCapabilities: ReadonlyArray<RunnerProviderCapability> = [
      {
        provider: "claude-code",
        status: "not_installed",
        binaryPath: null,
        version: null,
        minimumVersion: null,
        configDir: null,
        models: [],
        authCommand: null,
        installCommand: null,
        detail: null,
      },
      {
        provider: "codex",
        status: "ready",
        binaryPath: "/usr/local/bin/codex",
        version: "1.0.0",
        minimumVersion: "1.0.0",
        configDir: null,
        models: ["gpt-5.4"],
        modelInfos: [
          {
            id: "gpt-5.4",
            label: "GPT-5.4",
            description: null,
            isDefault: true,
            supportsEffort: true,
            supportedEfforts: ["low", "medium", "high"],
          },
        ],
        authCommand: null,
        installCommand: null,
        detail: null,
      },
    ];
    store.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 1,
      nextRevision: 2,
      patches: [{ kind: "capabilities_updated", capabilities: lateCapabilities }],
    });

    // Valid ready model was restored WITHOUT overwriting permission mode or draft!
    expect(store.getState().selectedProvider).toBe("codex");
    expect(store.getState().selectedModel).toBe("gpt-5.4");
    expect(store.getState().selectedPermissionMode).toBe("allow_edits");
    expect(store.getState().draftsByChat["__new__"]).toBe("Keep my draft intact");

    // Starting a new chat resets permission mode back to Supervised.
    store.getState().actions.startNewChat();
    expect(store.getState().selectedPermissionMode).toBe("supervised");
  });

  it("does not read hidden chats on background invalidation and fetches ONCE when opened", async () => {
    const chatA = makeChat("chat-a", "Visible");
    const chatB = makeChat("chat-b", "Hidden");
    const pageReads: Array<string> = [];

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [makeSummary(chatA), makeSummary(chatB)],
      },
      studioHandlers: {
        getStudioChatPage: (chatId) => {
          pageReads.push(chatId);
          return Promise.resolve({
            ok: true,
            data: makeChatPage(chatId === "chat-a" ? chatA : chatB, 1),
          });
        },
      },
    });

    const store = createStudioStore(() => window.zeke);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));
    await store.getState().actions.selectChat("chat-a");
    expect(pageReads).toEqual(["chat-a"]);

    // Multiple background invalidations for hidden chat-b trigger ZERO reads!
    for (let i = 1; i <= 5; i += 1) {
      store.getState().actions.applyInvalidatedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: studioChatStream("chat-b"),
        baseRevision: i - 1,
        nextRevision: i,
        reason: "background_chat_changed",
        chatId: "chat-b",
      });
    }
    expect(pageReads).toEqual(["chat-a"]);
    expect(store.getState().dirtyChats["chat-b"]).toBe(true);

    // Selecting chat-b reads it ONCE and clears dirty bit.
    await store.getState().actions.selectChat("chat-b");
    expect(pageReads).toEqual(["chat-a", "chat-b"]);
    expect(store.getState().dirtyChats["chat-b"]).toBeUndefined();
  });

  it("never loops infinitely on cross-stream runner_crashed invalidation with divergent revisions or failed resync", async () => {
    const chat1 = makeChat("chat-1", "Divergent");
    let snapshotCalls = 0;
    let chatPageCalls = 0;
    let failResync = false;

    stubZeke({
      studioHandlers: {
        getStudioSnapshot: () => {
          snapshotCalls += 1;
          if (failResync) {
            return Promise.reject(new Error("transient failure"));
          }
          return Promise.resolve({
            ...emptyStudioSnapshot(scopeA),
            scopeRevision: 50,
            chats: [makeSummary(chat1)],
          });
        },
        getStudioChatPage: () => {
          chatPageCalls += 1;
          if (failResync) {
            return Promise.resolve({
              ok: false as const,
              error: "storage_error" as const,
              message: "Failed to read page.",
            });
          }
          return Promise.resolve({
            ok: true as const,
            data: makeChatPage(chat1, 2),
          });
        },
      },
    });

    const store = createStudioStore(() => window.zeke);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await waitFor(() => expect(store.getState().scopeRevision).toBe(50));
    await store.getState().actions.selectChat("chat-1");
    expect(store.getState().chatRevisions["chat-1"]).toBe(2);
    expect(snapshotCalls).toBe(1);
    expect(chatPageCalls).toBe(1);

    // 1. Cross-stream `runner_crashed` with scopeRevision=50 while chatRevision=2 triggers EXACTLY 1 resync each!
    store.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 49,
      nextRevision: 50,
      reason: "runner_crashed",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(snapshotCalls).toBe(2);
    expect(chatPageCalls).toBe(2);

    // 2. Failed resyncs NEVER re-loop infinitely (EXACTLY 1 attempt each!).
    failResync = true;
    store.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 50,
      nextRevision: 51,
      reason: "runner_crashed",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(snapshotCalls).toBe(3);
    expect(chatPageCalls).toBe(3);

    // 3. Sign-out `scope_changed` with accountId: null does NOT trigger a stale snapshot fetch.
    store.getState().actions.applyInvalidatedEvent({
      accountId: null,
      workspaceId: null,
      stream: "scope",
      baseRevision: 0,
      nextRevision: 0,
      reason: "scope_changed",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(snapshotCalls).toBe(3);
  });

  it("resets selectedPermissionMode to supervised when deleting or archiving active chat even if chat_deleted arrives before IPC reply", async () => {
    const chat1 = makeChat("chat-1", "Full access chat", {
      lastTarget: {
        providerInstanceId: "claude-code:default",
        provider: "claude-code",
        model: "claude-sonnet-4-6",
        options: { permissionMode: "full_access", reasoningEffort: "medium" },
      },
    });
    const chat2 = makeChat("chat-2", "Archive full access chat", {
      lastTarget: {
        providerInstanceId: "claude-code:default",
        provider: "claude-code",
        model: "claude-sonnet-4-6",
        options: { permissionMode: "full_access", reasoningEffort: "medium" },
      },
    });

    let resolveDelete:
      ((val: { ok: true; data: { deleted: boolean; trashedFolder: boolean } }) => void) | undefined;

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [makeSummary(chat1), makeSummary(chat2)],
      },
      studioHandlers: {
        getStudioChatPage: (chatId) =>
          Promise.resolve({
            ok: true as const,
            data: makeChatPage(chatId === "chat-1" ? chat1 : chat2, 1),
          }),
        deleteStudioChat: () =>
          new Promise((resolve) => {
            resolveDelete = resolve;
          }),
        archiveStudioChat: (chatId) =>
          Promise.resolve({
            ok: true as const,
            data: { ...(chatId === "chat-1" ? chat1 : chat2), status: "archived" as const },
          }),
      },
    });

    const store = createStudioStore(() => window.zeke);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    // Open chat-1 (full_access), type a draft, then start deleting it.
    await store.getState().actions.selectChat("chat-1");
    expect(store.getState().selectedPermissionMode).toBe("full_access");
    store.getState().actions.setDraft("chat-1", "Unsent draft");

    const deletePromise = store.getState().actions.deleteChat("chat-1");

    // Push `chat_deleted` BEFORE the deleteStudioChat IPC reply resolves!
    store.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 1,
      nextRevision: 2,
      patches: [{ kind: "chat_deleted", chatId: "chat-1" }],
    });

    expect(store.getState().selectedChatId).toBeNull();
    expect(store.getState().selectedPermissionMode).toBe("supervised");
    expect(store.getState().draftsByChat["chat-1"]).toBeUndefined();
    expect(store.getState().chatPages["chat-1"]).toBeUndefined();

    resolveDelete?.({ ok: true, data: { deleted: true, trashedFolder: true } });
    await deletePromise;
    expect(store.getState().selectedPermissionMode).toBe("supervised");

    // Open chat-2 (full_access) and archive it -> MUST also reset to supervised & clear draft/caches!
    await store.getState().actions.selectChat("chat-2");
    expect(store.getState().selectedPermissionMode).toBe("full_access");
    store.getState().actions.setDraft("chat-2", "Archive draft");
    await store.getState().actions.archiveChat("chat-2");
    expect(store.getState().selectedChatId).toBeNull();
    expect(store.getState().selectedPermissionMode).toBe("supervised");
    expect(store.getState().draftsByChat["chat-2"]).toBeUndefined();
    expect(store.getState().chatPages["chat-2"]).toBeUndefined();
  });
});

describe("Studio private chat UI", () => {
  it("supports keyboard send, double-send protection, streaming text deltas without wiping drafts, cancel, approval, and interrupted recovery", async () => {
    const chat1 = makeChat("chat-1", "Daily brief");
    const activeRun = makeRun("run-1", "chat-1", "running");
    const interruptedRun = makeRun("run-int", "chat-1", "interrupted", {
      errorMessage: "Studio stopped unexpectedly.",
    });
    const pendingApproval = makeApproval("appr-1", "run-1", "chat-1");

    let resolveStart:
      ((value: { ok: true; data: { run: StudioRun; replayed: boolean } }) => void) | undefined;
    let startCalls = 0;

    const zeke = stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [makeSummary(chat1)],
      },
      studioHandlers: {
        getStudioChatPage: (chatId) =>
          Promise.resolve({
            ok: true,
            data: makeChatPage(chat1, 1, {
              messages: [makeMessage("m-0", chatId, "user", "Initial prompt", { runId: "run-0" })],
              runs: [makeRun("run-0", chatId, "completed")],
            }),
          }),
        startStudioRun: () => {
          startCalls += 1;
          return new Promise((resolve) => {
            resolveStart = resolve;
          });
        },
      },
    });

    const user = userEvent.setup();
    render(
      <div className="flex w-[420px]">
        <StudioSidebar />
        <StudioPage />
      </div>,
    );

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });

    // Click chat in sidebar to open it.
    await user.click(await screen.findByRole("button", { name: "Daily brief" }));
    await screen.findByText("Initial prompt");

    // Composer has NO billing / local-machine / folder picker controls.
    expect(screen.queryByRole("button", { name: /folder|billing|machine|directory/i })).toBeNull();
    // Default permission mode is Supervised.
    expect(screen.getByRole("combobox", { name: "Permission mode" }).textContent).toContain(
      "Supervised",
    );

    // Shift+Enter inserts newline; Enter submits; rapid double-Enter only sends ONCE.
    const box = screen.getByRole("textbox", { name: "Message Studio" });
    if (!(box instanceof HTMLTextAreaElement)) {
      throw new Error("Expected textarea composer.");
    }
    await user.type(box, "Line 1{Shift>}{Enter}{/Shift}Line 2");
    expect(box.value).toBe("Line 1\nLine 2");

    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");
    expect(startCalls).toBe(1);

    resolveStart?.({ ok: true, data: { run: activeRun, replayed: false } });
    await waitFor(() => expect(box.value).toBe(""));

    // Push active run + streaming text deltas + approval incrementally.
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: 1,
        nextRevision: 2,
        patches: [{ kind: "run_upserted", run: activeRun }],
      });
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: studioChatStream("chat-1"),
        baseRevision: 1,
        nextRevision: 2,
        patches: [
          { kind: "run_upserted", run: activeRun },
          {
            kind: "text_delta",
            chatId: "chat-1",
            runId: "run-1",
            messageId: "m-stream",
            delta: "Hello ",
            createdAt: now,
          },
        ],
      });
    });

    await screen.findByText("Hello");

    // Type a follow-up draft while streaming; next token delta must NOT clobber the draft!
    await user.type(box, "Next question");
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: studioChatStream("chat-1"),
        baseRevision: 2,
        nextRevision: 3,
        patches: [
          {
            kind: "text_delta",
            chatId: "chat-1",
            runId: "run-1",
            messageId: "m-stream",
            delta: "world!",
            createdAt: now,
          },
          { kind: "approval_upserted", approval: pendingApproval },
        ],
      });
    });

    await screen.findByText("Hello world!");
    expect(box.value).toBe("Next question");

    // Approval card renders with Allow / Decline and collapsible Technical details.
    const approvalCard = screen.getByRole("region", { name: "Approval: Run check command" });
    expect(approvalCard.className).not.toContain("border-l-");
    await user.click(within(approvalCard).getByRole("button", { name: "Technical details" }));
    expect(within(approvalCard).getByText(/pnpm test/)).toBeTruthy();

    await user.click(within(approvalCard).getByRole("button", { name: "Allow" }));
    expect(zeke.studioCalls.some((c) => c.name === "decideStudioApproval")).toBe(true);

    // Stop button cancels active run.
    await user.click(screen.getByRole("button", { name: "Stop task" }));
    expect(zeke.studioCalls.some((c) => c.name === "cancelStudioRun")).toBe(true);

    // Interrupted task recovery banner lets user click Continue or Retry.
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: studioChatStream("chat-1"),
        baseRevision: 3,
        nextRevision: 4,
        patches: [{ kind: "run_upserted", run: interruptedRun }],
      });
    });

    const recoveryBanner = await screen.findByRole("region", {
      name: "Interrupted task recovery",
    });
    await user.click(within(recoveryBanner).getByRole("button", { name: "Continue" }));
    expect(zeke.studioCalls.some((c) => c.name === "recoverStudioRun")).toBe(true);
  });

  it("shows loading and error states with Retry, and integrates Studio place into App shell + sign-out dialog", async () => {
    let shouldFail = true;
    const workspaces: WorkspacesViewEncoded = adaInEngine;
    const signedOutAccount = {
      id: "signed-out-1",
      name: "Grace Hopper",
      email: "grace@test.invalid",
      status: "signed-out",
    } as const;

    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, signedOutAccount] },
      workspaces,
      studioAccountData: [signedOutAccount.id],
      studioHandlers: {
        getStudioSnapshot: () => {
          if (shouldFail) {
            return Promise.reject(new Error("boom"));
          }
          return Promise.resolve(emptyStudioSnapshot(scopeA));
        },
      },
    });

    const user = userEvent.setup();
    render(<App />);

    // Open Studio from the rail.
    const studioButton = await screen.findByRole("button", { name: "Studio" });
    await user.click(studioButton);

    // Load failed -> shows error alert with Retry button; clicking Retry recovers to empty state.
    await screen.findByRole("alert");
    shouldFail = false;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Private Studio");

    // Sign-out / Remove dialog for signed-out account with Studio data shows opt-in Trash checkbox.
    const accountsMain = await openAccountsSettings(user);
    await user.click(
      within(accountsMain).getByRole("button", { name: "Remove grace@test.invalid" }),
    );
    const checkbox = await screen.findByRole("checkbox", {
      name: /Also move this account's local Studio files to Trash/i,
    });
    await user.click(checkbox);
    const dialog = screen.getByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(zeke.studioCalls.some((c) => c.name === "deleteStudioAccountData")).toBe(true),
    );
  });

  it("does not re-render StudioSidebar when streaming text_delta patches arrive and shows loading state", async () => {
    const chat1 = makeChat("chat-1", "Streaming Perf");
    let resolvePage:
      ((value: { readonly ok: true; readonly data: StudioChatPage }) => void) | undefined;

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [makeSummary(chat1)],
      },
      studioHandlers: {
        getStudioChatPage: () =>
          new Promise((resolve) => {
            resolvePage = resolve;
          }),
      },
    });

    let sidebarCommits = 0;
    let pageShellCommits = 0;

    const user = userEvent.setup();
    render(
      <div className="flex">
        <Profiler
          id="studio-sidebar"
          onRender={() => {
            sidebarCommits += 1;
          }}
        >
          <StudioSidebar />
        </Profiler>
        <StudioPage
          notices={
            <Profiler
              id="studio-page-shell"
              onRender={() => {
                pageShellCommits += 1;
              }}
            >
              <span />
            </Profiler>
          }
        />
      </div>,
    );

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });

    const chatBtn = await screen.findByRole("button", { name: "Streaming Perf" });
    await user.click(chatBtn);
    await screen.findByText("Loading conversation…");

    act(() => {
      resolvePage?.({
        ok: true,
        data: makeChatPage(chat1, 1, {
          messages: [makeMessage("m-u", "chat-1", "user", "Go", { runId: "r-1" })],
          runs: [makeRun("r-1", "chat-1", "running")],
        }),
      });
    });
    await screen.findByText("Go");

    const sidebarBeforeStreaming = sidebarCommits;
    const pageShellBeforeStreaming = pageShellCommits;
    act(() => {
      for (let i = 1; i <= 5; i += 1) {
        studioStore.getState().actions.applyChangedEvent({
          accountId: scopeA.accountId,
          workspaceId: scopeA.workspaceId,
          stream: studioChatStream("chat-1"),
          baseRevision: i,
          nextRevision: i + 1,
          patches: [
            {
              kind: "text_delta",
              chatId: "chat-1",
              runId: "r-1",
              messageId: "m-a",
              delta: `t${i} `,
              createdAt: now,
            },
          ],
        });
      }
    });

    await screen.findByText("t1 t2 t3 t4 t5");
    expect(sidebarCommits).toBe(sidebarBeforeStreaming);
    expect(pageShellCommits).toBe(pageShellBeforeStreaming);
    // Also verify StudioComposer's own internal selectors do not commit on text_delta.
    let composerCommits = 0;
    render(
      <Profiler
        id="studio-composer"
        onRender={() => {
          composerCommits += 1;
        }}
      >
        <StudioComposer />
      </Profiler>,
    );
    const composerBeforeDelta = composerCommits;
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: studioChatStream("chat-1"),
        baseRevision: 6,
        nextRevision: 7,
        patches: [
          {
            kind: "text_delta",
            chatId: "chat-1",
            runId: "r-1",
            messageId: "m-a",
            delta: "t6",
            createdAt: now,
          },
        ],
      });
    });
    await screen.findByText("t1 t2 t3 t4 t5 t6");
    expect(composerCommits).toBe(composerBeforeDelta);
  });
});
