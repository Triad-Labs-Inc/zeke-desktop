import type { StudioChat, StudioScope } from "@zeke/shared";
import { describe, expect, it, vi } from "vitest";
import { createStudioStore } from "../src/renderer/lib/studioStore.ts";
import { type StudioChatPage, studioChatStream, type StudioChatSummary } from "../src/studioIpc.ts";
import { emptyStudioSnapshot, fakeStudioApi } from "./fakeStudio.ts";

const scopeA: StudioScope = { accountId: "acct-ada", workspaceId: "w-engine" };
const now = "2026-12-16T08:01:00.000Z";

const makeChat = (chatId: string, title: string): StudioChat => ({
  chatId,
  title,
  titleSource: "auto",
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
});

const makeSummary = (chat: StudioChat): StudioChatSummary => ({
  chat,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
});

const makePage = (chat: StudioChat, rev: number): StudioChatPage => ({
  scope: scopeA,
  chatId: chat.chatId,
  chatRevision: rev,
  chat,
  messages: [],
  runs: [],
  approvals: [],
  activities: {},
  handoffReceipts: {},
});

describe("Stage B Renderer Sync Hardening (Greptile #3 + Astra P2-1)", () => {
  it("stale resyncStream fetch still catches up gapped updates, and hidden invalidation during in-flight fetch refreshes on return", async () => {
    const chatA = makeChat("chat-a", "Chat A");
    const chatB = makeChat("chat-b", "Chat B");
    const chatC = makeChat("chat-c", "Chat C");

    let resolveChatARev10!: (page: StudioChatPage) => void;
    let chatACalls = 0;
    let resolveChatBRev1!: (page: StudioChatPage) => void;
    let chatBCalls = 0;
    let resolveChatCRev1!: (page: StudioChatPage) => void;
    let chatCCalls = 0;

    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [makeSummary(chatA), makeSummary(chatB), makeSummary(chatC)],
      },
      studioHandlers: {
        getStudioChatPage: (chatId) => {
          if (chatId === "chat-a") {
            chatACalls += 1;
            if (chatACalls === 1) {
              return Promise.resolve({ ok: true, data: makePage(chatA, 10) });
            }
            if (chatACalls === 2) {
              return new Promise((resolve) => {
                resolveChatARev10 = (page) => resolve({ ok: true, data: page });
              });
            }
            return Promise.resolve({ ok: true, data: makePage(chatA, 13) });
          }
          if (chatId === "chat-b") {
            chatBCalls += 1;
            if (chatBCalls === 1) {
              return new Promise((resolve) => {
                resolveChatBRev1 = (page) => resolve({ ok: true, data: page });
              });
            }
            return Promise.resolve({ ok: true, data: makePage(chatB, 2) });
          }
          chatCCalls += 1;
          if (chatCCalls === 1) {
            return new Promise((resolve) => {
              resolveChatCRev1 = (page) => resolve({ ok: true, data: page });
            });
          }
          return Promise.resolve({ ok: true, data: makePage(chatC, 2) });
        },
      },
    });

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));
    await store.getState().actions.selectChat("chat-a");
    expect(store.getState().chatRevisions["chat-a"]).toBe(10);

    // Part A (Greptile #3): trigger a resync through `applyInvalidatedEvent` so `resyncInFlight`
    // is active (call #2, resolves with stale rev 10). While in flight, contiguous 10->11 advances
    // revision to 11, then gapped 12->13 queues `pendingChatHighestRev = 13`.
    store.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: studioChatStream("chat-a"),
      baseRevision: 10,
      nextRevision: 11,
      reason: "background_chat_changed",
      chatId: "chat-a",
    });
    expect(chatACalls).toBe(2);
    store.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: studioChatStream("chat-a"),
      baseRevision: 10,
      nextRevision: 11,
      patches: [],
    });
    store.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: studioChatStream("chat-a"),
      baseRevision: 12,
      nextRevision: 13,
      patches: [],
    });

    resolveChatARev10(makePage(chatA, 10));
    await vi.waitFor(() => expect(store.getState().chatRevisions["chat-a"]).toBe(13));
    expect(chatACalls).toBe(3);

    // Part B (Astra P2-1): switch to chat-b (rev 1 fetch in flight), switch back to chat-a,
    // receive hidden invalidation at rev 2 for chat-b, THEN rev 1 resolves -> dirtyChats["chat-b"] MUST stay true!
    const selectChatB = store.getState().actions.selectChat("chat-b");
    await store.getState().actions.selectChat("chat-a");
    store.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: studioChatStream("chat-b"),
      baseRevision: 1,
      nextRevision: 2,
      reason: "background_chat_changed",
      chatId: "chat-b",
    });
    resolveChatBRev1(makePage(chatB, 1));
    await selectChatB;

    expect(store.getState().dirtyChats["chat-b"]).toBe(true);

    // Selecting chat-b again must refetch rev 2 and clear dirtyChats.
    await store.getState().actions.selectChat("chat-b");
    expect(chatBCalls).toBe(2);
    expect(store.getState().chatRevisions["chat-b"]).toBe(2);
    expect(store.getState().dirtyChats["chat-b"]).toBeUndefined();

    // Part C (return-before-settle): switch to chat-c (rev 1 in flight), switch away, receive
    // hidden rev-2 invalidation, switch BACK to chat-c BEFORE rev 1 settles -> settling rev 1
    // must automatically schedule a follow-up refetch to rev 2!
    const selectChatC = store.getState().actions.selectChat("chat-c");
    await store.getState().actions.selectChat("chat-a");
    store.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: studioChatStream("chat-c"),
      baseRevision: 1,
      nextRevision: 2,
      reason: "background_chat_changed",
      chatId: "chat-c",
    });
    await store.getState().actions.selectChat("chat-c");
    resolveChatCRev1(makePage(chatC, 1));
    await selectChatC;

    await vi.waitFor(() => expect(store.getState().chatRevisions["chat-c"]).toBe(2));
    expect(chatCCalls).toBe(2);
    expect(store.getState().dirtyChats["chat-c"]).toBeUndefined();
  });

  it("P2-1 stale response after hidden invalidation still triggers catch-up fetch on return", async () => {
    const chatA = makeChat("chat-a", "Chat A");
    const chatD = makeChat("chat-d", "Chat D");
    let resolveStaleRev10!: (page: StudioChatPage) => void;
    let chatDCalls = 0;

    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [makeSummary(chatA), makeSummary(chatD)],
      },
      studioHandlers: {
        getStudioChatPage: (chatId) => {
          if (chatId === "chat-a") {
            return Promise.resolve({ ok: true, data: makePage(chatA, 1) });
          }
          chatDCalls += 1;
          if (chatDCalls === 1) {
            return Promise.resolve({ ok: true, data: makePage(chatD, 10) });
          }
          if (chatDCalls === 2) {
            return new Promise((resolve) => {
              resolveStaleRev10 = (page) => resolve({ ok: true, data: page });
            });
          }
          return Promise.resolve({ ok: true, data: makePage(chatD, 12) });
        },
      },
    });

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    store.getState().actions.setVisible(true);
    await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));
    await store.getState().actions.selectChat("chat-d");
    expect(store.getState().chatRevisions["chat-d"]).toBe(10);

    // Start a reload (call #2, will return stale rev 10), advance chat-d to rev 11 via contiguous
    // patch, switch away, receive hidden invalidation at rev 12, then switch back BEFORE rev 10 resolves.
    const staleLoad = store.getState().actions.loadChatPage("chat-d");
    store.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: studioChatStream("chat-d"),
      baseRevision: 10,
      nextRevision: 11,
      patches: [],
    });
    await store.getState().actions.selectChat("chat-a");
    store.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: studioChatStream("chat-d"),
      baseRevision: 11,
      nextRevision: 12,
      reason: "background_chat_changed",
      chatId: "chat-d",
    });
    await store.getState().actions.selectChat("chat-d");

    resolveStaleRev10(makePage(chatD, 10));
    await staleLoad;

    await vi.waitFor(() => expect(store.getState().chatRevisions["chat-d"]).toBe(12));
    expect(chatDCalls).toBe(3);
    expect(store.getState().dirtyChats["chat-d"]).toBeUndefined();
  });
});
