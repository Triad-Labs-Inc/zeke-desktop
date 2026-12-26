// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  StudioApproval,
  StudioChat,
  StudioMessage,
  StudioRun,
  StudioScope,
  StudioThreadMessage,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { summarizeChatFromRows } from "../src/main/studio/studioProjection.ts";
import { StudioComposer } from "../src/renderer/components/studio/studio-composer.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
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

const pageHeaderRenderSpy = vi.hoisted(() => ({ count: 0 }));

vi.mock("../src/renderer/components/page-header.tsx", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/renderer/components/page-header.tsx")>();
  return {
    ...actual,
    PageHeader: (props: Parameters<typeof actual.PageHeader>[0]) => {
      pageHeaderRenderSpy.count += 1;
      return actual.PageHeader(props);
    },
  };
});

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  pageHeaderRenderSpy.count = 0;
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scopeA: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T00:00:00.000Z";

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
  plainSummary: "Run tests in this thread's folder.",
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
  handoffReceipts: {},
  ...overrides,
});

/** Studio with one open thread, whose task is in this state (`null`: none has run). */
const mountThread = async (
  status: StudioRun["status"] | null,
  options: Parameters<typeof stubZeke>[0] = {},
) => {
  const chat1 = makeChat("chat-1", "Daily brief");
  const run = status === null ? null : makeRun("run-1", "chat-1", status);
  const zeke = stubZeke({
    studioSnapshot: {
      ...emptyStudioSnapshot(scopeA),
      scopeRevision: 1,
      chats: [makeSummary(chat1, { activeRunStatus: status })],
      activeRuns: run === null ? [] : [run],
    },
    studioHandlers: {
      getStudioChatPage: () =>
        Promise.resolve({
          ok: true,
          data: makeChatPage(chat1, 1, {
            messages: [makeMessage("m-1", "chat-1", "user", "Go", { runId: run?.runId ?? null })],
            runs: run === null ? [] : [run],
          }),
        }),
      ...options.studioHandlers,
    },
  });
  render(<StudioPage />);
  act(() => {
    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  await act(async () => {
    await studioStore.getState().actions.selectChat("chat-1");
  });
  await screen.findByText("Go");
  return zeke;
};

/** The thread's tasks as Main reports them, one event each. */
const reportRuns = (revision: number, ...runs: ReadonlyArray<StudioRun>) =>
  act(() => {
    studioStore.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: revision,
      nextRevision: revision + 1,
      patches: runs.map((run) => ({ kind: "run_upserted" as const, run })),
    });
  });

/** Lets fake time pass. */
const wait = (millis: number) =>
  act(() => {
    vi.advanceTimersByTime(millis);
  });

describe("Studio private chat UI", () => {
  it.each([
    ["Send message", null, "running"],
    ["Queue message", "running", "queued"],
  ] as const)(
    "a double-click on %s sends once and never stops the task",
    async (name, before, after) => {
      const started = makeRun("run-2", "chat-1", after);
      const zeke = await mountThread(before, {
        studioHandlers: {
          startStudioRun: () =>
            Promise.resolve({ ok: true, data: { run: started, replayed: false } }),
        },
      });
      const user = userEvent.setup();
      await user.type(screen.getByRole("textbox", { name: "Message Studio" }), "And then this");
      const button = screen.getByRole("button", { name });
      await user.click(button);
      act(() => {
        studioStore.getState().actions.applyChangedEvent({
          accountId: scopeA.accountId,
          workspaceId: scopeA.workspaceId,
          stream: "scope",
          baseRevision: 1,
          nextRevision: 2,
          patches: [{ kind: "run_upserted", run: started }],
        });
      });
      const stop = await screen.findByRole("button", { name: "Stop task" });

      // The same element is still where the pointer is, off, with Stop before it.
      expect(button.isConnected).toBe(true);
      expect(button.getAttribute("aria-label")).toBe("Queue message");
      expect(stop.nextElementSibling).toBe(button);
      await user.click(button);
      const calls = zeke.studioCalls.map((call) => call.name);
      expect(calls.filter((call) => call === "startStudioRun")).toHaveLength(1);
      expect(calls).not.toContain("stopStudioThread");

      await user.click(stop);
      expect(zeke.studioCalls.map((call) => call.name)).toContain("stopStudioThread");
    },
  );

  it("a second Stop, by press or Escape, never cancels the queued message", async () => {
    const zeke = await mountThread("running");
    const stops = () => zeke.studioCalls.filter((call) => call.name === "stopStudioThread").length;
    reportRuns(1, makeRun("run-2", "chat-1", "queued", { createdAt: "2026-01-01T00:00:01.000Z" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const box = screen.getByRole("textbox", { name: "Message Studio" });
      const stop = screen.getByRole("button", { name: "Stop task" });
      fireEvent.click(stop);
      fireEvent.click(stop);
      // The task takes longer to stop than the guard after the press lasts.
      wait(600);
      reportRuns(2, makeRun("run-1", "chat-1", "cancelled"));
      expect(screen.getByRole("button", { name: "Stop task" })).toBe(stop);
      fireEvent.click(stop);
      fireEvent.keyDown(box, { key: "Escape" });
      expect(stops()).toBe(1);

      // Later it stops the message that was queued.
      wait(600);
      fireEvent.click(stop);
      expect(stops()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Stop keeps its place for a moment after the task, without holding up Send", async () => {
    await mountThread("running");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stop = screen.getByRole("button", { name: "Stop task" });
      fireEvent.input(screen.getByRole("textbox", { name: "Message Studio" }), {
        target: { value: "And then this" },
      });
      reportRuns(1, makeRun("run-1", "chat-1", "completed"));
      expect(stop.isConnected).toBe(true);
      expect(stop.hasAttribute("disabled")).toBe(true);
      const send = screen.getByRole("button", { name: "Send message" });
      expect(stop.nextElementSibling).toBe(send);
      expect(send.hasAttribute("disabled")).toBe(false);
      wait(600);
      expect(stop.isConnected).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a growing message box keeps the end in view, and leaves whoever reads further up alone", async () => {
    const callbacks = new Set<() => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly #callback: () => void;
        constructor(callback: (entries: ReadonlyArray<never>) => void) {
          this.#callback = () => callback([]);
        }
        observe() {
          callbacks.add(this.#callback);
        }
        unobserve() {}
        disconnect() {
          callbacks.delete(this.#callback);
        }
      },
    );
    await mountThread(null);
    const viewport = document.querySelector<HTMLElement>("[data-studio-scroll-viewport]")!;
    Object.defineProperty(viewport, "scrollHeight", { value: 2000 });
    const showAt = (height: number) => {
      Object.defineProperty(viewport, "clientHeight", { value: height, configurable: true });
      act(() => {
        for (const callback of callbacks) callback();
      });
    };
    const scrollTo = (top: number) => {
      viewport.scrollTop = top;
      fireEvent.scroll(viewport);
    };

    showAt(400);
    scrollTo(1600);
    showAt(250);
    expect(viewport.scrollTop).toBe(1750);

    // Settings hides the page, which then measures nothing.
    showAt(0);
    showAt(250);
    expect(viewport.scrollTop).toBe(1750);

    scrollTo(900);
    showAt(100);
    expect(viewport.scrollTop).toBe(900);
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeTruthy();

    // More room brings the end near, but not into view: that is no wish to follow it.
    scrollTo(1550);
    showAt(250);
    expect(viewport.scrollTop).toBe(1550);
    showAt(380);
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeTruthy();
    showAt(450);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("focuses the text from the message box's empty space, but not from its controls", async () => {
    await mountThread(null);
    const user = userEvent.setup();
    const box = screen.getByRole("textbox", { name: "Message Studio" });
    await user.click(box.parentElement!);
    expect(document.activeElement).toBe(box);
    await user.click(screen.getByRole("button", { name: "Permissions: Supervised" }));
    expect(document.activeElement).not.toBe(box);
  });

  it.each([
    ["waiting_approval", "Waiting for your approval", false],
    ["queued", "Queued…", false],
    ["running", "Thinking…", true],
  ] as const)(
    "the scrolled-up pill of a %s task says so, turning only while it works",
    async (status, words, turns) => {
      await mountThread(status);
      const viewport = document.querySelector("[data-studio-scroll-viewport]")!;
      Object.defineProperty(viewport, "clientHeight", { value: 400 });
      Object.defineProperty(viewport, "scrollHeight", { value: 2000 });
      act(() => {
        viewport.dispatchEvent(new Event("scroll"));
      });
      const pill = document.querySelector<HTMLElement>("[data-studio-live-pill]")!;
      expect(within(pill).getByText(words)).toBeTruthy();
      expect(pill.querySelector("[data-studio-working-mark]") !== null).toBe(turns);
    },
  );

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
    // Default permission mode is Supervised in the composer's labeled permissions dropdown.
    expect(screen.getByRole("button", { name: /Claude Sonnet 4\.6/i })).toBeTruthy();
    const permissions = screen.getByRole("button", { name: "Permissions: Supervised" });
    expect(permissions.getAttribute("data-permission-mode")).toBe("supervised");
    expect(permissions.getAttribute("data-full-access")).toBe("false");
    expect(permissions.textContent).toContain("Supervised");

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
            delta: "Hello.\n\nAnd ",
            createdAt: now,
          },
        ],
      });
    });

    await screen.findByText("Hello.");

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
            delta: "world, so",
            createdAt: now,
          },
          { kind: "run_upserted", run: { ...activeRun, status: "waiting_approval" } },
          { kind: "approval_upserted", approval: pendingApproval },
        ],
      });
    });

    // All that is written shows at a stop, also half a sentence.
    await screen.findByText("And world, so");
    expect(box.value).toBe("Next question");

    // Approval card renders with Allow / Decline and collapsible Technical details.
    const approvalCard = screen.getByRole("region", { name: "Approval: Run check command" });
    expect(approvalCard.className).not.toContain("border-l-");
    await user.click(within(approvalCard).getByRole("button", { name: "Technical details" }));
    expect(within(approvalCard).getByText(/pnpm test/)).toBeTruthy();

    await user.click(within(approvalCard).getByRole("button", { name: "Allow" }));
    expect(zeke.studioCalls.some((c) => c.name === "decideStudioApproval")).toBe(true);

    // Stop button stops the thread.
    await user.click(screen.getByRole("button", { name: "Stop task" }));
    expect(zeke.studioCalls.some((c) => c.name === "stopStudioThread")).toBe(true);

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

  const cutOff = { origin: "delegation", errorCode: "provider_limit" } as const;
  it.each([
    [
      "a Stop kept from going on after a usage limit",
      cutOff,
      { ...cutOff, status: "cancelled", errorCode: "kept_by_stop", clientRequestId: "limit:cut" },
    ],
    ["a usage limit cut off, though a message there failed since", cutOff, { status: "failed" }],
    [
      "the app's end cut off, though a message was taken back since",
      { errorCode: "app_shutdown" },
      { status: "cancelled", errorCode: "user_stop" },
    ],
  ] as const)("offers to go on with work %s", async (_, first, next) => {
    const chat = makeChat("chat-paused", "Paused thread");
    const runs = [
      makeRun("cut", chat.chatId, "interrupted", { ...first, finishedAt: now }),
      makeRun("next", chat.chatId, next.status, { startedAt: null, finishedAt: now, ...next }),
    ];
    const zeke = stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [summarizeChatFromRows(chat, runs, [])],
      },
      studioHandlers: {
        getStudioChatPage: () =>
          Promise.resolve({
            ok: true,
            data: makeChatPage(chat, 1, {
              messages: runs.map(({ runId }) =>
                makeMessage(`m-${runId}`, chat.chatId, "user", "", { runId }),
              ),
              runs,
            }),
          }),
      },
    });
    const user = userEvent.setup();
    render(<StudioPage />);
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await act(() => studioStore.getState().actions.selectChat(chat.chatId));
    // The sidebar says that it needs them, so the thread must say what for.
    expect(studioStore.getState().chats[0]?.hasInterruptedRun).toBe(true);
    const banner = await screen.findByRole("region", { name: "Interrupted task recovery" });
    await user.click(within(banner).getByRole("button", { name: "Continue" }));
    const recovered = zeke.studioCalls.find(({ name }) => name === "recoverStudioRun");
    expect(recovered?.args[0]).toMatchObject({ runId: "cut" });
  });

  it("shows what other threads sent as theirs, never as the person's words", async () => {
    const chat = makeChat("chat-mail", "Child thread");
    const mail = (
      id: string,
      deliveredRunId: string,
      fields: Partial<StudioThreadMessage>,
    ): StudioThreadMessage => ({
      id,
      fromChatId: "chat-parent",
      fromLabel: "Fix the login",
      fromRunId: null,
      toChatId: chat.chatId,
      kind: "report",
      body: "",
      payload: null,
      inReplyTo: null,
      state: "delivered",
      createdAt: now,
      deliveredRunId,
      deliveredAt: now,
      ...fields,
    });
    const wake = { origin: "delegation" as const };
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [makeSummary(chat)],
        activeRuns: [
          makeRun("run-mine", chat.chatId, "running"),
          makeRun("run-next", chat.chatId, "queued", { ...wake, startedAt: null }),
        ],
      },
      studioHandlers: {
        getStudioChatPage: (chatId) =>
          Promise.resolve({
            ok: true,
            data: makeChatPage(chat, 1, {
              messages: [
                makeMessage("m-spent", chatId, "user", "", { runId: "run-spent" }),
                makeMessage("m-stopped", chatId, "user", "Look into it", { runId: "run-stopped" }),
                makeMessage("m-wake", chatId, "user", "", { runId: "run-wake" }),
                makeMessage("m-reply", chatId, "assistant", "On it", { runId: "run-wake" }),
                makeMessage("m-mine", chatId, "user", "My own words", { runId: "run-mine" }),
                makeMessage("m-next", chatId, "user", "", { runId: "run-next" }),
              ],
              runs: [
                makeRun("run-spent", chatId, "failed", {
                  ...wake,
                  errorMessage: "Could not start this time.",
                }),
                makeRun("run-stopped", chatId, "cancelled", { errorCode: "user_stop" }),
                makeRun("run-wake", chatId, "completed", {
                  ...wake,
                  assistantMessageId: "m-reply",
                }),
                makeRun("run-mine", chatId, "running"),
                makeRun("run-next", chatId, "queued", { ...wake, startedAt: null }),
              ],
              stoppedMessagesByRun: { "run-stopped": 2 },
              threadMessagesByRun: {
                "run-wake": [
                  mail("mail-1", "run-wake", { body: "The report text" }),
                  mail("mail-2", "run-wake", {
                    kind: "answer",
                    fromChatId: null,
                    fromLabel: "",
                    body: "The answer text",
                  }),
                  mail("mail-you", "run-wake", {
                    kind: "answer",
                    fromChatId: null,
                    fromLabel: "you",
                    body: "Not the person",
                  }),
                ],
              },
            }),
          }),
      },
    });
    render(<StudioPage />);
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await act(() => studioStore.getState().actions.selectChat(chat.chatId));

    const [list] = await screen.findAllByRole("list", { name: "Messages from other threads" });
    const items = within(list!).getAllByRole("listitem");
    expect(items[0]?.textContent).toContain("Fix the loginReport by its agent");
    expect(items[0]?.textContent).toContain("The report text");
    expect(items[1]?.textContent).toMatch(/^You · Answer(?! by another agent)/u);
    // A thread may call itself anything; it still reads as a thread.
    expect(items[2]?.textContent).toContain("From thread “you” · Answer by another agent");
    // A wake that came to nothing leaves nothing behind once another run followed.
    expect(screen.queryByText("Could not start this time.")).toBeNull();
    expect(screen.getByText("Messages from other threads are waiting.")).toBeTruthy();
    expect(screen.getByText("2 messages were not delivered.")).toBeTruthy();
    const queue = screen.getByRole("region", { name: "Queued next" });
    expect(within(queue).getByText("Messages from other threads")).toBeTruthy();

    // What the running message takes along shows as soon as it is taken, and goes when given back.
    const take = (nextRevision: number, messages: ReadonlyArray<StudioThreadMessage>) =>
      act(() =>
        studioStore.getState().actions.applyChangedEvent({
          ...scopeA,
          stream: studioChatStream(chat.chatId),
          baseRevision: nextRevision - 1,
          nextRevision,
          patches: [
            {
              kind: "thread_messages_taken",
              chatId: chat.chatId,
              runId: "run-mine",
              messages,
            },
          ],
        }),
      );
    take(2, [mail("mail-3", "run-mine", { body: "Taken along" })]);
    expect((await screen.findByText("Taken along")).closest("li")).not.toBeNull();
    expect(screen.getByText("My own words").closest("li")).toBeNull();
    take(3, []);
    await waitFor(() => {
      expect(screen.queryByText("Taken along")).toBeNull();
    });
  });

  it("shows messages that wait for the person, in the thread and its row, until they continue", async () => {
    const chat = makeChat("chat-held", "Runs on Antigravity");
    const zeke = stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [makeSummary(chat)],
        heldMailByChat: { [chat.chatId]: 2 },
      },
      studioHandlers: {
        getStudioChatPage: () => Promise.resolve({ ok: true, data: makeChatPage(chat, 1) }),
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
    await screen.findByRole("button", { name: /Runs on Antigravity.*messages waiting for you/u });
    await act(() => studioStore.getState().actions.selectChat(chat.chatId));
    const notice = await screen.findByRole("region", { name: "Messages waiting for you" });
    expect(notice.textContent).toContain("2 messages from other threads are waiting for you.");
    await user.click(within(notice).getByRole("button", { name: "Continue" }));
    expect(zeke.studioCalls.find((c) => c.name === "continueStudioChatWithMail")?.args).toEqual([
      { chatId: chat.chatId, expectedScope: scopeA },
    ]);
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        ...scopeA,
        stream: "scope",
        baseRevision: 1,
        nextRevision: 2,
        patches: [{ kind: "thread_mail_held", chatId: chat.chatId, count: 0 }],
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Messages waiting for you" })).toBeNull();
    });
  });

  it("shows loading and error states with Retry, and integrates Studio place into App shell + sign-out dialog", async () => {
    let shouldFail = false;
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

    // Open Studio from the rail once initial snapshot confirms Studio is enabled.
    const studioButton = await screen.findByRole("button", { name: "Studio" });
    await user.click(studioButton);
    // A fresh scope with no chats opens on first-run setup.
    await screen.findByRole("region", { name: "Set up Studio" });

    // Trigger a snapshot reload failure -> shows error alert with Retry; clicking Retry recovers.
    shouldFail = true;
    act(() => {
      zeke.pushStudioInvalidated({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: 0,
        nextRevision: 1,
        reason: "runner_crashed",
      });
    });
    await screen.findByRole("alert");
    shouldFail = false;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await screen.findByRole("region", { name: "Set up Studio" });

    // Sign-out / Remove dialog for signed-out account with Studio data shows opt-in Trash checkbox.
    const accountsMain = await openAccountsSettings(user);
    await user.click(
      within(accountsMain).getByRole("button", { name: "Remove grace@test.invalid" }),
    );
    const checkbox = await screen.findByRole("checkbox", {
      name: /Also permanently remove this account's local Studio threads and move its files to Trash/i,
    });
    await user.click(checkbox);
    const dialog = screen.getByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(zeke.studioCalls.some((c) => c.name === "deleteStudioAccountData")).toBe(true),
    );
  });

  it("never flashes the Studio rail entry or a blank sidebar when ZEKE_STUDIO_ENABLED=0", async () => {
    let resolveSnap: ((snap: StudioSnapshot) => void) | undefined;
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: adaInEngine,
      studioHandlers: {
        getStudioSnapshot: () =>
          new Promise<StudioSnapshot>((resolve) => {
            resolveSnap = resolve;
          }),
      },
    });

    render(<App />);
    const places = await screen.findByRole("navigation", { name: "Places" });
    // The window asks for the snapshot after it shows its places.
    await waitFor(() => expect(resolveSnap).toBeDefined());
    // Before snapshot resolves, Studio rail entry MUST NOT flash.
    expect(within(places).queryByRole("button", { name: "Studio" })).toBeNull();

    // Even if snapshot confirms enabled=false, Studio stays absent and workspace sidebar stays visible.
    act(() => {
      resolveSnap?.({ ...emptyStudioSnapshot(scopeA), enabled: false });
    });
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
    expect(within(places).queryByRole("button", { name: "Studio" })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Workspace" }).textContent).toContain(
      "Analytical Engine",
    );
  });

  it("does not re-render StudioSidebar, StudioPage shell, or StudioComposer when streaming text_delta patches arrive", async () => {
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
        <StudioPage />
      </div>,
    );

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });

    const chatBtn = await screen.findByRole("button", { name: "Streaming Perf" });
    await user.click(chatBtn);
    await screen.findByText("Loading thread…");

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
    const pageHeaderBeforeStreaming = pageHeaderRenderSpy.count;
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
              delta: `t${i}.\n\n`,
              createdAt: now,
            },
          ],
        });
      }
    });

    await screen.findByText("t5.");
    expect(sidebarCommits).toBe(sidebarBeforeStreaming);
    // PageHeader is an unmemoized direct child rendered by StudioPage; 0 extra calls proves
    // StudioPage itself did not re-render across 5 streaming text_delta patches.
    expect(pageHeaderRenderSpy.count).toBe(pageHeaderBeforeStreaming);

    // Positive control: updating a StudioPage-subscribed slice (activeRunStatus) DOES re-render PageHeader.
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: studioChatStream("chat-1"),
        baseRevision: 6,
        nextRevision: 7,
        patches: [{ kind: "run_upserted", run: makeRun("r-1", "chat-1", "waiting_approval") }],
      });
    });
    await screen.findByText("Waiting for approval");
    expect(pageHeaderRenderSpy.count).toBeGreaterThan(pageHeaderBeforeStreaming);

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
        baseRevision: 7,
        nextRevision: 8,
        patches: [
          {
            kind: "text_delta",
            chatId: "chat-1",
            runId: "r-1",
            messageId: "m-a",
            delta: "t6.\n\n",
            createdAt: now,
          },
        ],
      });
    });
    await screen.findByText("t6.");
    expect(composerCommits).toBe(composerBeforeDelta);
  });
});
