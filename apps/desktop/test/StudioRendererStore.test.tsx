import type {
  RunnerProviderCapability,
  StudioChat,
  StudioMessage,
  StudioProvider,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { describe, expect, it, vi } from "vitest";
import { applyScopePatches, withPatchedPageChats } from "../src/renderer/lib/studioPatches.ts";
import { initialStudioStoreState } from "../src/renderer/lib/studioStoreTypes.ts";
import { createStudioStore, draftKeyOf } from "../src/renderer/lib/studioStore.ts";
import {
  type StudioAnswer,
  type StudioChangedEvent,
  type StudioChatPage,
  studioChatStream,
  type StudioChatSummary,
  type StudioSnapshot,
  type StudioZekeApi,
} from "../src/studioIpc.ts";
import { emptyStudioSnapshot, fakeStudioApi } from "./fakeStudio.ts";

const scopeA: StudioScope = { accountId: "acct-ada", workspaceId: "w-engine" };
const scopeB: StudioScope = { accountId: "acct-ada", workspaceId: "w-second" };
const now = "2026-01-01T00:00:00.000Z";

const makeReadyCap = (
  provider: StudioProvider,
  models: ReadonlyArray<string>,
): RunnerProviderCapability => ({
  provider,
  status: "ready",
  binaryPath: `/usr/local/bin/${provider}`,
  version: "1.0.0",
  minimumVersion: null,
  configDir: null,
  models,
  authCommand: null,
  installCommand: null,
  detail: null,
});

const makeChat = (
  chatId: string,
  title = "Private Chat",
  overrides: Partial<StudioChat> = {},
): StudioChat => ({
  chatId,
  title,
  titleSource: "auto",
  ...topLevelStudioChatPlace,
  projectId: null,
  codebaseId: null,
  executionMode: "project_only" as const,
  worktreePath: null,
  worktreeBranch: null,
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
  startedAt: null,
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
  handoffReceipts: {},
  ...overrides,
});

describe("Studio Zustand store revisioning, scope isolation & draft/capability lifecycle", () => {
  it("starts with enabled=false until getStudioSnapshot confirms Studio is enabled", async () => {
    let resolveSnap: ((snap: StudioSnapshot) => void) | undefined;
    const fake = fakeStudioApi({
      studioHandlers: {
        getStudioSnapshot: () =>
          new Promise<StudioSnapshot>((resolve) => {
            resolveSnap = resolve;
          }),
      },
    });
    const store = createStudioStore(() => fake.api);
    expect(store.getState().enabled).toBe(false);

    store.getState().actions.setScope(scopeA);
    expect(store.getState().enabled).toBe(false);

    resolveSnap?.({ ...emptyStudioSnapshot(scopeA), enabled: false });
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));
    expect(store.getState().enabled).toBe(false);

    const fakeEnabled = fakeStudioApi({
      studioSnapshot: { ...emptyStudioSnapshot(scopeA), enabled: true },
    });
    const enabledStore = createStudioStore(() => fakeEnabled.api);
    expect(enabledStore.getState().enabled).toBe(false);
    enabledStore.getState().actions.setScope(scopeA);
    await vi.waitFor(() => expect(enabledStore.getState().enabled).toBe(true));
  });

  it("drops out-of-order/wrong-scope updates and coalesces revision gaps into ONE resync per stream", async () => {
    const chat1 = makeChat("chat-1", "Alpha");
    let snapshotCount = 0;
    let chatPageCount = 0;

    let resolveSnapshotGap: ((snap: StudioSnapshot) => void) | undefined;
    let resolveChatGap: ((page: StudioChatPage) => void) | undefined;

    const fake = fakeStudioApi({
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

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await vi.waitFor(() => expect(store.getState().scopeRevision).toBe(2));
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

    // 3. Burst of 3 gapped scope events triggers EXACTLY ONE coalesced snapshot resync.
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
    await vi.waitFor(() => expect(store.getState().scopeRevision).toBe(8));
    expect(snapshotCount).toBe(2);

    // 4. Burst of 3 gapped chat events triggers EXACTLY ONE coalesced chat page resync.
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
    await vi.waitFor(() => expect(store.getState().chatRevisions["chat-1"]).toBe(13));
    expect(chatPageCount).toBe(2);
  });

  it("resets immediately and discards stale async snapshot when switching workspaces mid-load", async () => {
    const chatA = makeChat("chat-a", "Secret WS A chat");
    const chatB = makeChat("chat-b", "WS B chat");
    let resolveA: ((snap: StudioSnapshot) => void) | undefined;
    let call = 0;

    const fake = fakeStudioApi({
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

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    expect(store.getState().loadingSnapshot).toBe(true);

    // Switch to scope B while scope A's snapshot is still pending.
    store.getState().actions.setScope(scopeB);
    expect(store.getState().chats).toHaveLength(0);
    await vi.waitFor(() => expect(store.getState().chats).toHaveLength(1));
    expect(store.getState().chats[0]!.chat.chatId).toBe("chat-b");

    // Now resolve the stale scope A fetch — MUST be discarded completely.
    resolveA?.({
      ...emptyStudioSnapshot(scopeA),
      scopeRevision: 9,
      chats: [makeSummary(chatA)],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(store.getState().chats.map((c) => c.chat.chatId)).toEqual(["chat-b"]);
    expect(store.getState().scopeRevision).toBe(1);
  });

  it("preserves permission mode and draft across late capability/model discovery, and starts new chats in the sticky default mode", async () => {
    const chat1 = makeChat("chat-1", "Work");
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [makeSummary(chat1)],
      },
    });

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    expect(store.getState().selectedPermissionMode).toBe("supervised");

    store.getState().actions.setPermissionMode("allow_edits");
    store.getState().actions.setDraft(null, "Keep my draft intact");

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

    expect(store.getState().selectedProvider).toBe("codex");
    expect(store.getState().selectedModel).toBe("gpt-5.4");
    expect(store.getState().selectedPermissionMode).toBe("allow_edits");
    expect(store.getState().draftsByChat["__new__"]).toBe("Keep my draft intact");

    // The pill's choice is the sticky default, so the next new chat starts in it.
    store.getState().actions.startNewChat();
    expect(store.getState().selectedPermissionMode).toBe("allow_edits");
    expect(store.getState().defaultPermissionMode).toBe("allow_edits");
  });

  it("does not read hidden chats on background invalidation and fetches ONCE when opened", async () => {
    const chatA = makeChat("chat-a", "Visible");
    const chatB = makeChat("chat-b", "Hidden");
    const pageReads: Array<string> = [];

    const fake = fakeStudioApi({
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

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));
    await store.getState().actions.selectChat("chat-a");
    expect(pageReads).toEqual(["chat-a"]);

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

    await store.getState().actions.selectChat("chat-b");
    expect(pageReads).toEqual(["chat-a", "chat-b"]);
    expect(store.getState().dirtyChats["chat-b"]).toBeUndefined();
  });

  it("never loops infinitely on cross-stream runner_crashed invalidation with divergent revisions or failed resync", async () => {
    const chat1 = makeChat("chat-1", "Divergent");
    let snapshotCalls = 0;
    let chatPageCalls = 0;
    let failResync = false;

    const fake = fakeStudioApi({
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

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await vi.waitFor(() => expect(store.getState().scopeRevision).toBe(50));
    await store.getState().actions.selectChat("chat-1");
    expect(store.getState().chatRevisions["chat-1"]).toBe(2);
    expect(snapshotCalls).toBe(1);
    expect(chatPageCalls).toBe(1);

    // 1. Cross-stream `runner_crashed` with scopeRevision=50 while chatRevision=2 triggers EXACTLY 1 resync each.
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

    // 2. Failed resyncs NEVER re-loop infinitely (EXACTLY 1 attempt each).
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

  it("resets selectedPermissionMode to supervised when deleting the open chat even if chat_deleted arrives before IPC reply, and keeps one that is archived", async () => {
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
      | ((val: {
          ok: true;
          data: { deleted: boolean; trashedFolder: boolean; removedWorktree: boolean };
        }) => void)
      | undefined;

    const fake = fakeStudioApi({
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

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.acknowledgeFullAccess();
    store.getState().actions.setVisible(true);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    await store.getState().actions.selectChat("chat-1");
    expect(store.getState().selectedPermissionMode).toBe("full_access");
    store.getState().actions.setDraft("chat-1", "Unsent draft");

    const deletePromise = store.getState().actions.deleteChat("chat-1");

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

    resolveDelete?.({
      ok: true,
      data: { deleted: true, trashedFolder: true, removedWorktree: false },
    });
    await deletePromise;
    expect(store.getState().selectedPermissionMode).toBe("supervised");

    await store.getState().actions.selectChat("chat-2");
    expect(store.getState().selectedPermissionMode).toBe("full_access");
    store.getState().actions.setDraft("chat-2", "Archive draft");
    await store.getState().actions.archiveChat("chat-2");
    // A settled one stays open to read, with what was typed, but leaves the list.
    expect(store.getState().selectedChatId).toBe("chat-2");
    expect(store.getState().draftsByChat["chat-2"]).toBe("Archive draft");
    expect(store.getState().chatPages["chat-2"]?.chat.status).toBe("archived");
    expect(store.getState().chats).toEqual([]);
  });

  it("automatically discovers installed provider capabilities when snapshot returns empty capabilities", async () => {
    const codexOnly: ReadonlyArray<RunnerProviderCapability> = [
      makeReadyCap("codex", ["gpt-5.3-codex"]),
    ];
    const getStudioCapabilities = vi.fn<
      (force?: boolean) => Promise<ReadonlyArray<RunnerProviderCapability>>
    >(async () => codexOnly);
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: [],
      },
      studioHandlers: {
        getStudioCapabilities,
      },
    });

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    await vi.waitFor(() => {
      expect(getStudioCapabilities).toHaveBeenCalledTimes(1);
      expect(store.getState().selectedProvider).toBe("codex");
      expect(store.getState().selectedModel).toBe("gpt-5.3-codex");
    });
  });

  it("restores submitted draft onto newly created chat on failed send and preserves text typed during pending send", async () => {
    const pendingResolvers: Array<
      (answer: StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>) => void
    > = [];
    const createdChat = makeChat("chat-created", "");
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: [makeReadyCap("claude-code", ["claude-sonnet-4-6"])],
      },
      studioHandlers: {
        getStudioChatPage: async () => ({ ok: true, data: makeChatPage(createdChat, 1) }),
        createStudioChat: async () => ({ ok: true, data: createdChat }),
        startStudioRun: () =>
          new Promise((resolve) => {
            pendingResolvers.push(resolve);
          }),
      },
    });

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    // 1. Failed send on a newly created chat restores the submitted draft to the new chat key (not hidden in __new__).
    store.getState().actions.setDraft(null, "Draft that fails");
    const failedSend = store.getState().actions.sendPrompt("Draft that fails");
    await vi.waitFor(() => expect(pendingResolvers.length).toBe(1));
    expect(store.getState().selectedChatId).toBe("chat-created");
    pendingResolvers.shift()?.({ ok: false, error: "storage_error", message: "Disk busy" });
    expect(await failedSend).toBe(false);
    expect(store.getState().draftsByChat["chat-created"]).toBe("Draft that fails");
    expect(store.getState().draftsByChat[draftKeyOf(null, null)] ?? "").toBe("");

    // 2. Typing new text while startStudioRun is pending must NOT be wiped when send succeeds.
    const okSend = store.getState().actions.sendPrompt("Draft that fails");
    await vi.waitFor(() => expect(pendingResolvers.length).toBe(1));
    expect(store.getState().draftsByChat["chat-created"]).toBe("");
    store.getState().actions.setDraft("chat-created", "Follow-up typed while sending");
    pendingResolvers.shift()?.({
      ok: true,
      data: { run: makeRun("run-draft-1", "chat-created", "queued"), replayed: false },
    });
    expect(await okSend).toBe(true);
    expect(store.getState().draftsByChat["chat-created"]).toBe("Follow-up typed while sending");
  });

  it("marks non-visible cached chats dirty on scope/chat invalidations and clears chat revisions on scope_changed", async () => {
    const chat1 = makeChat("chat-1", "Background chat");
    const chat2 = makeChat("chat-2", "Foreground chat");
    let chat1Fetches = 0;
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 2,
        chats: [makeSummary(chat1), makeSummary(chat2)],
        capabilities: [makeReadyCap("claude-code", ["claude-sonnet-4-6"])],
      },
      studioHandlers: {
        getStudioChatPage: async (chatId) => {
          if (chatId === "chat-1") {
            chat1Fetches += 1;
            return {
              ok: true,
              data: makeChatPage(chat1, chat1Fetches === 1 ? 5 : chat1Fetches === 2 ? 6 : 1),
            };
          }
          return { ok: true, data: makeChatPage(chat2, 3) };
        },
      },
    });

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    // Cache both chat-1 and chat-2, then leave chat-2 selected.
    await store.getState().actions.selectChat("chat-1");
    await vi.waitFor(() => expect(store.getState().chatPages["chat-1"]).toBeDefined());
    await store.getState().actions.selectChat("chat-2");
    await vi.waitFor(() => expect(store.getState().chatPages["chat-2"]).toBeDefined());
    expect(chat1Fetches).toBe(1);

    // Scope invalidation (e.g. runner_stopped) marks cached non-selected chat-1 dirty.
    store.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 2,
      nextRevision: 3,
      reason: "runner_stopped",
      chatId: null,
    });
    expect(store.getState().dirtyChats["chat-1"]).toBe(true);

    // Selecting chat-1 triggers a single refetch and clears its dirty flag.
    await store.getState().actions.selectChat("chat-1");
    await vi.waitFor(() => {
      expect(chat1Fetches).toBe(2);
      expect(store.getState().dirtyChats["chat-1"]).toBeUndefined();
    });

    // Non-visible chat-stream invalidation (e.g. runner_crashed) marks chat-2 dirty instead of dropping.
    store.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "chat:chat-2",
      baseRevision: 3,
      nextRevision: 4,
      reason: "runner_crashed",
      chatId: "chat-2",
    });
    expect(store.getState().dirtyChats["chat-2"]).toBe(true);

    // `scope_changed` for the same scope clears cached chatPages & chatRevisions so reset revisions apply cleanly.
    store.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 0,
      nextRevision: 0,
      reason: "scope_changed",
      chatId: null,
    });
    await vi.waitFor(() => expect(chat1Fetches).toBe(3));
    expect(store.getState().chatPages["chat-2"]).toBeUndefined();
    expect(store.getState().chatRevisions["chat-2"]).toBeUndefined();
    expect(store.getState().chatRevisions["chat-1"]).toBe(1);
  });

  it("never rewinds a newer applied chat revision on scope invalidation and captures low scope patches during scope_changed resync", async () => {
    const chat1 = makeChat("chat-1", "Live chat");
    const pendingPages: Array<(ans: StudioAnswer<StudioChatPage>) => void> = [];
    const pendingSnaps: Array<(snap: ReturnType<typeof emptyStudioSnapshot>) => void> = [];
    let snapCall = 0;

    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 10,
        chats: [makeSummary(chat1)],
        capabilities: [makeReadyCap("claude-code", ["claude-sonnet-4-6"])],
      },
      studioHandlers: {
        getStudioSnapshot: () => {
          snapCall += 1;
          if (snapCall === 1) {
            return Promise.resolve({
              ...emptyStudioSnapshot(scopeA),
              scopeRevision: 10,
              chats: [makeSummary(chat1)],
              capabilities: [makeReadyCap("claude-code", ["claude-sonnet-4-6"])],
            });
          }
          return new Promise((resolve) => {
            pendingSnaps.push(resolve);
          });
        },
        getStudioChatPage: () =>
          new Promise((resolve) => {
            pendingPages.push(resolve);
          }),
      },
    });

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    // Load chat-1 at rev 5.
    const load1 = store.getState().actions.selectChat("chat-1");
    await vi.waitFor(() => expect(pendingPages.length).toBe(1));
    pendingPages.shift()?.({ ok: true, data: makeChatPage(chat1, 5) });
    await load1;

    // Scope invalidation (runner_stopped) starts a chat resync while a newer fast-path patch (5 -> 6) applies first.
    store.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 10,
      nextRevision: 11,
      reason: "runner_stopped",
      chatId: null,
    });
    await vi.waitFor(() => expect(pendingPages.length).toBe(1));

    store.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "chat:chat-1",
      baseRevision: 5,
      nextRevision: 6,
      patches: [
        {
          kind: "text_delta",
          chatId: "chat-1",
          runId: "run-1",
          messageId: "msg-1",
          delta: "Fresh rev 6",
          createdAt: "2026-01-01T00:00:05.000Z",
        },
      ],
    });
    expect(store.getState().chatRevisions["chat-1"]).toBe(6);

    // Resolving the stale rev-5 page MUST NOT rewind rev 6 back to rev 5.
    pendingPages.shift()?.({ ok: true, data: makeChatPage(chat1, 5) });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().chatRevisions["chat-1"]).toBe(6);
    expect(store.getState().chatPages["chat-1"]?.messages[0]?.content).toBe("Fresh rev 6");

    // Settle the pending scope snapshot from runner_stopped, then trigger same-scope `scope_changed`.
    pendingSnaps.shift()?.({
      ...emptyStudioSnapshot(scopeA),
      scopeRevision: 11,
      chats: [makeSummary(chat1)],
      capabilities: [makeReadyCap("claude-code", ["claude-sonnet-4-6"])],
    });
    await vi.waitFor(() => expect(store.getState().scopeRevision).toBe(11));

    store.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 0,
      nextRevision: 0,
      reason: "scope_changed",
      chatId: null,
    });
    expect(store.getState().snapshotLoaded).toBe(false);
    expect(store.getState().scopeRevision).toBe(0);

    // Post-reset scope change (0 -> 1) arriving mid-resync MUST trigger a follow-up resync once rev 0 lands.
    store.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 0,
      nextRevision: 1,
      patches: [],
    });
    await vi.waitFor(() => expect(pendingSnaps.length).toBe(1));
    pendingSnaps.shift()?.({
      ...emptyStudioSnapshot(scopeA),
      scopeRevision: 0,
      chats: [makeSummary(chat1)],
      capabilities: [makeReadyCap("claude-code", ["claude-sonnet-4-6"])],
    });
    await vi.waitFor(() => expect(pendingSnaps.length).toBe(1));
    pendingSnaps.shift()?.({
      ...emptyStudioSnapshot(scopeA),
      scopeRevision: 1,
      chats: [makeSummary(chat1)],
      capabilities: [makeReadyCap("claude-code", ["claude-sonnet-4-6"])],
    });
    await vi.waitFor(() => expect(store.getState().scopeRevision).toBe(1));
  });

  it("automatically retries initial snapshot load after a startup failure so Studio is not permanently hidden", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const fake = fakeStudioApi({
        studioHandlers: {
          getStudioSnapshot: async () => {
            attempts += 1;
            if (attempts === 1) {
              throw new Error("IPC not ready");
            }
            return {
              ...emptyStudioSnapshot(scopeA),
              enabled: true,
              scopeRevision: 1,
              capabilities: [makeReadyCap("claude-code", ["claude-sonnet-4-6"])],
            };
          },
        },
      });

      const store = createStudioStore(() => fake.api);
      store.getState().actions.setScope(scopeA);

      // Flush the failed initial load microtasks.
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      expect(store.getState().enabled).toBe(false);
      expect(store.getState().snapshotLoaded).toBe(false);
      expect(store.getState().snapshotError).not.toBeNull();

      // Advance past the first retry backoff (500ms); Studio recovers and becomes enabled.
      await vi.advanceTimersByTimeAsync(500);
      expect(attempts).toBe(2);
      expect(store.getState().enabled).toBe(true);
      expect(store.getState().snapshotLoaded).toBe(true);
      expect(store.getState().snapshotError).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads an existing chat's permission mode without overwriting defaultPermissionMode, and restores the clamped default after delete/archive", async () => {
    const chatSupervised = makeChat("chat-sup", "Supervised chat", {
      lastTarget: {
        providerInstanceId: "pi:default",
        provider: "pi",
        model: "claude-sonnet-4-6",
        options: { permissionMode: "supervised" },
      },
    });
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: [
          makeReadyCap("codex", ["gpt-5.4"]),
          makeReadyCap("pi", ["claude-sonnet-4-6"]),
        ],
        chats: [makeSummary(chatSupervised)],
      },
      studioHandlers: {
        getStudioChatPage: async () => ({
          ok: true as const,
          data: makeChatPage(chatSupervised, 1),
        }),
        deleteStudioChat: async () => ({
          ok: true as const,
          data: { deleted: true, trashedFolder: true, removedWorktree: false },
        }),
      },
    });

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    // Set sticky default to `"auto"` on Codex.
    store.getState().actions.setModelSelection("codex", "gpt-5.4");
    store.getState().actions.setPermissionMode("auto");
    expect(store.getState().defaultPermissionMode).toBe("auto");
    expect(store.getState().selectedPermissionMode).toBe("auto");

    // Selecting an existing chat adopts its lastTarget ("supervised" on Pi)
    // WITHOUT overwriting `defaultPermissionMode`.
    await store.getState().actions.selectChat(chatSupervised.chatId);
    expect(store.getState().selectedProvider).toBe("pi");
    expect(store.getState().selectedPermissionMode).toBe("supervised");
    expect(store.getState().defaultPermissionMode).toBe("auto");

    // Deleting the selected chat resets to a new draft inheriting `defaultPermissionMode`,
    // clamped to the active provider (`pi` clamps `"auto"` -> `"allow_edits"`).
    await store.getState().actions.deleteChat(chatSupervised.chatId);
    expect(store.getState().selectedChatId).toBeNull();
    expect(store.getState().defaultPermissionMode).toBe("auto");
    expect(store.getState().selectedPermissionMode).toBe("allow_edits");
  });

  it("scopes Full access selected in the composer to the current thread without overwriting defaultPermissionMode", async () => {
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: [
          makeReadyCap("claude-code", ["claude-sonnet-4-6", "claude-opus-4-6"]),
          makeReadyCap("codex", ["gpt-5.4"]),
        ],
      },
    });

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    expect(store.getState().defaultPermissionMode).toBe("supervised");
    expect(store.getState().selectedPermissionMode).toBe("supervised");

    // Switching to Full access in the composer keeps `defaultPermissionMode` unchanged.
    store.getState().actions.setPermissionMode("full_access");
    expect(store.getState().selectedPermissionMode).toBe("full_access");
    expect(store.getState().defaultPermissionMode).toBe("supervised");

    // Picking a different model or late capability switching default provider on the same new-thread draft
    // preserves the thread-scoped Full access choice without touching `defaultPermissionMode`.
    store.getState().actions.setModelSelection("claude-code", "claude-opus-4-6");
    expect(store.getState().selectedPermissionMode).toBe("full_access");
    expect(store.getState().defaultPermissionMode).toBe("supervised");

    store.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 1,
      nextRevision: 2,
      patches: [
        {
          kind: "capabilities_updated",
          capabilities: [
            {
              ...makeReadyCap("claude-code", []),
              status: "not_installed",
              binaryPath: null,
              models: [],
              modelInfos: [],
            },
            makeReadyCap("codex", ["gpt-5.4"]),
          ],
        },
      ],
    });
    expect(store.getState().selectedPermissionMode).toBe("full_access");
    expect(store.getState().defaultPermissionMode).toBe("supervised");

    // Starting a new chat returns to the sticky default (`supervised`), never leaking Full access.
    store.getState().actions.startNewChat();
    expect(store.getState().selectedPermissionMode).toBe("supervised");
    expect(store.getState().defaultPermissionMode).toBe("supervised");

    // Setting Full access explicitly in Settings › Studio (`setDefaultPermissionMode`) with `.v2`
    // acknowledgment persists Full access for new threads across reloads.
    const backing = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
    });
    try {
      store.getState().actions.acknowledgeFullAccess();
      store.getState().actions.setDefaultPermissionMode("full_access");
      expect(store.getState().defaultPermissionMode).toBe("full_access");
      expect(store.getState().selectedPermissionMode).toBe("full_access");
      store.getState().actions.startNewChat();
      expect(store.getState().selectedPermissionMode).toBe("full_access");

      const reloadedConfirmed = createStudioStore(() => fake.api);
      reloadedConfirmed.getState().actions.setScope(scopeA);
      expect(reloadedConfirmed.getState().fullAccessAcknowledged).toBe(true);
      expect(reloadedConfirmed.getState().defaultPermissionMode).toBe("full_access");
      expect(reloadedConfirmed.getState().selectedPermissionMode).toBe("full_access");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("tells main that the person agreed to Full access, and again when it could not be told", async () => {
    const backing = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
    });
    try {
      let isBroken = true;
      const updateStudioSettings = vi.fn<StudioZekeApi["updateStudioSettings"]>(() =>
        isBroken
          ? Promise.reject(new Error("Main is gone"))
          : Promise.resolve({
              ok: true,
              data: {
                titleModel: "auto" as const,
                fullAccessMaySend: true,
                fullAccessMayEditSpaces: true,
                fullAccessMayEditPersonal: true,
              },
            }),
      );
      const fake = fakeStudioApi({
        studioSnapshot: emptyStudioSnapshot(scopeA),
        studioHandlers: { updateStudioSettings },
      });
      const store = createStudioStore(() => fake.api);
      const { actions } = store.getState();
      actions.setScope(scopeA);
      actions.setVisible(true);
      await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));
      expect(updateStudioSettings).not.toHaveBeenCalled();

      actions.acknowledgeFullAccess();
      expect(updateStudioSettings.mock.calls).toEqual([
        [
          {
            fullAccessMaySend: true,
            fullAccessMayEditSpaces: true,
            fullAccessMayEditPersonal: true,
            expectedScope: scopeA,
          },
        ],
      ]);
      isBroken = false;
      await actions.loadSnapshot();
      await vi.waitFor(() => expect(store.getState().studioSettings.fullAccessMaySend).toBe(true));
      expect(updateStudioSettings).toHaveBeenCalledTimes(2);
      expect(store.getState().actionError).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("downgrades legacy v1 Full access defaults to supervised until the current disclosure is acknowledged", () => {
    const scopeKey = `${scopeA.accountId}:${scopeA.workspaceId}`;
    const backing = new Map<string, string>([
      [`zeke.studio.defaultPermissionMode.v1:${scopeKey}`, JSON.stringify("full_access")],
      [`zeke.studio.fullAccessAcknowledged.v1:${scopeKey}`, JSON.stringify(true)],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
    });
    try {
      const fake = fakeStudioApi({ studioSnapshot: emptyStudioSnapshot(scopeA) });
      const store = createStudioStore(() => fake.api);
      store.getState().actions.setScope(scopeA);

      expect(store.getState().fullAccessAcknowledged).toBe(false);
      expect(store.getState().defaultPermissionMode).toBe("supervised");
      expect(store.getState().selectedPermissionMode).toBe("supervised");

      // Confirming Full access for ONE thread in the composer writes the acknowledgment
      // ONLY — it must NEVER resurrect the legacy `.v1` `"full_access"` default on reload!
      store.getState().actions.acknowledgeFullAccess();
      store.getState().actions.setPermissionMode("full_access");
      expect(store.getState().selectedPermissionMode).toBe("full_access");
      expect(store.getState().defaultPermissionMode).toBe("supervised");

      const afterThreadOnlyReload = createStudioStore(() => fake.api);
      afterThreadOnlyReload.getState().actions.setScope(scopeA);
      expect(afterThreadOnlyReload.getState().fullAccessAcknowledged).toBe(true);
      expect(afterThreadOnlyReload.getState().defaultPermissionMode).toBe("supervised");
      expect(afterThreadOnlyReload.getState().selectedPermissionMode).toBe("supervised");

      // Non-Full-access legacy defaults (`allow_edits`) still restore without a fresh consent.
      backing.set(
        `zeke.studio.defaultPermissionMode.v1:${scopeKey}`,
        JSON.stringify("allow_edits"),
      );
      const storeAllowEdits = createStudioStore(() => fake.api);
      storeAllowEdits.getState().actions.setScope(scopeA);
      expect(storeAllowEdits.getState().defaultPermissionMode).toBe("allow_edits");
      expect(storeAllowEdits.getState().selectedPermissionMode).toBe("allow_edits");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["v2", "v3", "v4", "v5"])(
    "downgrades %s Full access defaults and saved Full access threads to supervised until what it allows now is acknowledged",
    async (prior) => {
      const scopeKey = `${scopeA.accountId}:${scopeA.workspaceId}`;
      const backing = new Map<string, string>([
        [`zeke.studio.defaultPermissionMode.${prior}:${scopeKey}`, JSON.stringify("full_access")],
        [`zeke.studio.fullAccessAcknowledged.${prior}:${scopeKey}`, JSON.stringify(true)],
      ]);
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => {
          backing.set(key, value);
        },
      });
      try {
        const priorFullAccessChat = makeChat("chat-prior-full", "Pre-upgrade Full access chat", {
          lastTarget: {
            providerInstanceId: "codex:default",
            provider: "codex",
            model: "gpt-5.4",
            options: { permissionMode: "full_access" },
          },
        });
        const fake = fakeStudioApi({
          studioSnapshot: {
            ...emptyStudioSnapshot(scopeA),
            chats: [makeSummary(priorFullAccessChat)],
          },
          studioHandlers: {
            getStudioChatPage: async () => ({
              ok: true as const,
              data: makeChatPage(priorFullAccessChat, 1),
            }),
          },
        });
        const store = createStudioStore(() => fake.api);
        store.getState().actions.setScope(scopeA);

        expect(store.getState().fullAccessAcknowledged).toBe(false);
        expect(store.getState().defaultPermissionMode).toBe("supervised");
        expect(store.getState().selectedPermissionMode).toBe("supervised");

        await store.getState().actions.selectChat(priorFullAccessChat.chatId);
        expect(store.getState().selectedPermissionMode).toBe("supervised");

        // Thread-only confirmation writes the acknowledgment without resurrecting the older default.
        store.getState().actions.acknowledgeFullAccess();
        store.getState().actions.setPermissionMode("full_access");
        const afterThreadOnlyReload = createStudioStore(() => fake.api);
        afterThreadOnlyReload.getState().actions.setScope(scopeA);
        expect(afterThreadOnlyReload.getState().fullAccessAcknowledged).toBe(true);
        expect(afterThreadOnlyReload.getState().defaultPermissionMode).toBe("supervised");
        expect(afterThreadOnlyReload.getState().selectedPermissionMode).toBe("supervised");

        // Older defaults that are not Full access (`allow_edits`) still carry forward cleanly.
        backing.set(
          `zeke.studio.defaultPermissionMode.${prior}:${scopeKey}`,
          JSON.stringify("allow_edits"),
        );
        const storeAllowEdits = createStudioStore(() => fake.api);
        storeAllowEdits.getState().actions.setScope(scopeA);
        expect(storeAllowEdits.getState().defaultPermissionMode).toBe("allow_edits");
        expect(storeAllowEdits.getState().selectedPermissionMode).toBe("allow_edits");
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
});

const project = (projectId: string, name: string, archivedAt: string | null = null) => ({
  projectId,
  name,
  tintIndex: 0,
  instructions: "",
  createdAt: now,
  updatedAt: now,
  archivedAt,
});

const scopeEvent = (baseRevision: number, patches: StudioChangedEvent["patches"]) => ({
  accountId: scopeA.accountId,
  workspaceId: scopeA.workspaceId,
  stream: "scope" as const,
  baseRevision,
  nextRevision: baseRevision + 1,
  patches,
});

const chatInside = (id: string, minute: number, parentChatId: string | null) =>
  makeChat(id, id, {
    parentChatId,
    rootChatId: parentChatId,
    updatedAt: `2026-01-01T00:0${minute}:00.000Z`,
  });

describe("Studio store: one event about many threads", () => {
  it("takes the deleted thread out, puts the rest in order, and updates their open pages", () => {
    const before = [
      chatInside("main", 9, null),
      chatInside("b", 5, "main"),
      chatInside("a", 5, "main"),
    ];
    const kept = makeSummary(chatInside("kept", 3, null));
    const current = {
      ...initialStudioStoreState(),
      chats: [...before.map((entry) => makeSummary(entry)), kept],
    };
    const patches = [
      { kind: "chat_deleted" as const, chatId: "main" },
      ...[chatInside("a", 5, null), chatInside("b", 5, null), chatInside("c", 7, null)].map(
        (moved) => ({
          kind: "chat_upserted" as const,
          summary: makeSummary(moved),
        }),
      ),
    ];
    const { next, deletedChatIds } = applyScopePatches(current, patches);
    expect(next.chats.map((summary) => summary.chat.chatId)).toEqual(["c", "a", "b", "kept"]);
    expect(next.chats.at(-1)).toBe(kept);
    expect(deletedChatIds).toEqual(["main"]);
    expect(applyScopePatches(current, []).next.chats).toBe(current.chats);

    const pages = {
      a: makeChatPage(chatInside("a", 5, "main"), 1),
      kept: makeChatPage(kept.chat, 1),
    };
    const patched = withPatchedPageChats(pages, patches);
    expect(patched["a"]?.chat.parentChatId).toBeNull();
    expect(patched["kept"]).toBe(pages.kept);
    expect(withPatchedPageChats({ kept: pages.kept }, patches)).toEqual({ kept: pages.kept });
  });

  it("updates the pages it holds from the whole list too, when the event was missed", async () => {
    const inside = chatInside("inside", 5, "main");
    const snapshots = [
      { scopeRevision: 2, chats: [chatInside("main", 9, null), inside] },
      { scopeRevision: 8, chats: [chatInside("inside", 5, null)] },
    ];
    const page = makeChatPage(inside, 3, {
      messages: [makeMessage("m-1", "inside", "user", "Hi")],
    });
    const fake = fakeStudioApi({
      studioHandlers: {
        getStudioSnapshot: () => {
          const { scopeRevision, chats } = snapshots.shift()!;
          return Promise.resolve({
            ...emptyStudioSnapshot(scopeA),
            scopeRevision,
            chats: chats.map((chat) => makeSummary(chat)),
          });
        },
        getStudioChatPage: () => Promise.resolve({ ok: true, data: page }),
      },
    });
    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await vi.waitFor(() => expect(store.getState().scopeRevision).toBe(2));
    await store.getState().actions.selectChat("inside");
    expect(store.getState().chatPages["inside"]?.chat.parentChatId).toBe("main");

    store.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 7,
      nextRevision: 8,
      patches: [{ kind: "chat_deleted", chatId: "main" }],
    });
    await vi.waitFor(() => expect(store.getState().scopeRevision).toBe(8));
    const updated = store.getState().chatPages["inside"];
    expect(updated?.chat.parentChatId).toBeNull();
    expect(updated?.messages).toBe(page.messages);
  });
});

describe("Studio store: projects, Settled count, and settings", () => {
  it("applies projects, the Settled count, and settings from the snapshot and scope patches", async () => {
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        projects: [project("p-z", "Zebra"), project("p-a", "alpha")],
        archivedChatCount: 3,
        settings: { titleModel: "off" },
      },
    });
    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));
    expect(store.getState().projects.map((p) => p.name)).toEqual(["alpha", "Zebra"]);
    expect(store.getState().archivedChatCount).toBe(3);
    expect(store.getState().studioSettings.titleModel).toBe("off");

    store.getState().actions.selectProject("p-z");
    expect(store.getState().selectedProjectId).toBe("p-z");
    expect(store.getState().activeView).toBe("project");
    expect(store.getState().newChatProjectId).toBe("p-z");

    store.getState().actions.applyChangedEvent(
      scopeEvent(1, [
        { kind: "project_upserted", project: project("p-m", "Middle") },
        { kind: "archived_count_changed", archivedChatCount: 4 },
        {
          kind: "settings_changed",
          settings: { titleModel: { provider: "claude-code", model: "claude-haiku-4-5" } },
        },
      ]),
    );
    expect(store.getState().projects.map((p) => p.name)).toEqual(["alpha", "Middle", "Zebra"]);
    expect(store.getState().archivedChatCount).toBe(4);
    expect(store.getState().studioSettings.titleModel).toEqual({
      provider: "claude-code",
      model: "claude-haiku-4-5",
    });

    // Archiving the selected project returns the sidebar to All projects.
    store
      .getState()
      .actions.applyChangedEvent(
        scopeEvent(2, [{ kind: "project_upserted", project: project("p-z", "Zebra", now) }]),
      );
    expect(store.getState().projects.map((p) => p.projectId)).toEqual(["p-a", "p-m"]);
    expect(store.getState().selectedProjectId).toBeNull();
    expect(store.getState().activeView).toBe("chats");
  });

  it("starts new threads in the narrowed project, or none from All projects", async () => {
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        projects: [project("p-a", "Alpha")],
      },
    });
    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    store.getState().actions.selectProject("p-a");
    store.getState().actions.startNewChat();
    expect(store.getState().newChatProjectId).toBe("p-a");
    store.getState().actions.setDraft(null, "Plan the launch");
    await store.getState().actions.sendPrompt("Plan the launch");
    expect(fake.studioCalls.find((c) => c.name === "createStudioChat")?.args[0]).toMatchObject({
      projectId: "p-a",
    });

    store.getState().actions.selectProject(null);
    store.getState().actions.startNewChat();
    expect(store.getState().newChatProjectId).toBeNull();
    store.getState().actions.startNewChat("p-a");
    expect(store.getState().newChatProjectId).toBe("p-a");
  });

  it("leaves the person where they went while a new thread was being made", async () => {
    const created = Promise.withResolvers<StudioAnswer<StudioChat>>();
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        projects: [project("p-a", "Alpha"), project("p-m", "Mid")],
      },
      studioHandlers: {
        createStudioChat: () => created.promise,
        getStudioChatPage: async () => ({
          ok: true,
          data: makeChatPage(makeChat("chat-a", "For Alpha"), 1),
        }),
      },
    });
    const store = createStudioStore(() => fake.api);
    const { actions } = store.getState();
    actions.setScope(scopeA);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    actions.startNewChat("p-a");
    actions.setDraft(null, "For Alpha");
    const sent = actions.sendPrompt("For Alpha");
    actions.startNewChat("p-m");
    actions.setDraft(null, "For Mid");
    created.resolve({ ok: true, data: makeChat("chat-a", "For Alpha") });
    expect(await sent).toBe(true);
    expect(store.getState().selectedChatId).toBeNull();
    expect(store.getState().newChatProjectId).toBe("p-m");
    expect(store.getState().draftsByChat[draftKeyOf(null, "p-m")]).toBe("For Mid");
    expect(fake.studioCalls.find((c) => c.name === "startStudioRun")?.args[0]).toMatchObject({
      chatId: "chat-a",
      prompt: "For Alpha",
    });
  });

  it("keeps a renamed or reopened thread in the sidebar and the open page", async () => {
    const chat = makeChat("chat-1", "Old title");
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        chats: [makeSummary(chat)],
      },
      studioHandlers: {
        reopenStudioChat: (chatId) =>
          Promise.resolve({ ok: true, data: makeChat(chatId, "Back again") }),
      },
    });
    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));

    expect(await store.getState().actions.renameChat("chat-1", "  New title  ")).toBe(true);
    expect(store.getState().chats[0]?.chat.title).toBe("New title");
    expect(store.getState().chats[0]?.chat.titleSource).toBe("user");
    expect(await store.getState().actions.renameChat("chat-1", "   ")).toBe(false);

    await store.getState().actions.reopenChat("chat-old");
    expect(store.getState().chats.map((entry) => entry.chat.chatId)).toEqual([
      "chat-old",
      "chat-1",
    ]);
  });
});
