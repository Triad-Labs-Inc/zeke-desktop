// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  RunnerProviderCapability,
  StudioActivityItem,
  StudioApproval,
  StudioChat,
  StudioHandoffPreview,
  StudioHandoffReceipt,
  StudioMessage,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { type StudioChatPage, studioChatStream, type StudioChatSummary } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scopeA: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-12-16T08:00:00.000Z";

const capabilities: ReadonlyArray<RunnerProviderCapability> = [
  {
    provider: "claude-code",
    status: "ready",
    binaryPath: "/usr/local/bin/claude",
    version: "2.1.0",
    minimumVersion: "2.0.0",
    configDir: null,
    models: ["claude-sonnet-4-6"],
    modelInfos: [
      {
        id: "claude-sonnet-4-6",
        label: "Sonnet 4.6",
        description: null,
        isDefault: true,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high"],
      },
    ],
    authCommand: "claude auth login",
    installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
    detail: "Signed in to Claude Code.",
  },
  {
    provider: "codex",
    status: "ready",
    binaryPath: "/usr/local/bin/codex",
    version: "0.120.0",
    minimumVersion: "0.100.0",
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
    authCommand: "codex login",
    installCommand: "npm install -g @openai/codex",
    detail: "Signed in to Codex.",
  },
];

const makeChat = (
  chatId: string,
  title: string,
  overrides: Partial<StudioChat> = {},
): StudioChat => ({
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
  lastTarget: {
    providerInstanceId: "claude-code:default",
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    options: { permissionMode: "supervised", reasoningEffort: "medium" },
  },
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
  assistantMessageId: `a-${runId}`,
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
  finishedAt: status === "completed" ? "2026-12-16T08:00:05.000Z" : null,
  suspendedAt: null,
  ...overrides,
});

const makeMessage = (
  messageId: string,
  chatId: string,
  role: StudioMessage["role"],
  content: string,
  runId: string | null,
): StudioMessage => ({
  messageId,
  chatId,
  runId,
  role,
  content,
  attachments: [],
  finalized: true,
  createdAt: now,
  updatedAt: now,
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

describe("Studio timeline activity, plans, handoff preview, background refresh, and scroll anchoring", () => {
  it("renders real tool events via keyboard-accessible collapsible and NEVER synthesizes a Plan unless reported by the harness", async () => {
    const chat = makeChat("chat-activity", "Tool inspection");
    const runNoPlan = makeRun("run-no-plan", chat.chatId, "completed", { plan: null });
    const runWithPlan = makeRun("run-with-plan", chat.chatId, "completed", {
      plan: {
        updatedAt: now,
        steps: [
          { id: "p-1", label: "Audit IPC schemas", status: "completed" },
          { id: "p-2", label: "Run regression tests", status: "in_progress" },
        ],
      },
    });
    const activitiesNoPlan: ReadonlyArray<StudioActivityItem> = [
      {
        id: "act-read",
        kind: "file",
        title: "Read src/studioIpc.ts",
        detail: "Read 328 lines",
        status: "completed",
        startedAt: "2026-12-16T08:00:00.000Z",
        finishedAt: "2026-12-16T08:00:02.000Z",
      },
      {
        id: "act-cmd",
        kind: "command",
        title: "Bash · pnpm typecheck",
        detail: "All 9 packages passed",
        status: "completed",
        startedAt: "2026-12-16T08:00:02.000Z",
        finishedAt: "2026-12-16T08:00:05.000Z",
      },
    ];

    const pageWithoutPlan = makeChatPage(chat, 1, {
      runs: [runNoPlan],
      messages: [
        makeMessage("u-1", chat.chatId, "user", "Check IPC contracts", runNoPlan.runId),
        makeMessage("a-1", chat.chatId, "assistant", "Contracts look clean.", runNoPlan.runId),
      ],
      activities: { [runNoPlan.runId]: activitiesNoPlan },
    });

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities,
        chats: [makeSummary(chat)],
      },
      studioHandlers: {
        getStudioChatPage: async () => ({ ok: true, data: pageWithoutPlan }),
      },
    });

    const user = userEvent.setup();
    render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await act(async () => {
      await studioStore.getState().actions.selectChat(chat.chatId);
    });

    // The finished burst is one flat receipt, and ZERO synthetic Plan card exists!
    const historyTrigger = await screen.findByRole("button", {
      name: "Worked for 5s · 2 steps",
    });
    expect(historyTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "Plan" })).toBeNull();

    // Keyboard toggle opens the steps in place and shows real tool items + durations + details.
    historyTrigger.focus();
    await user.keyboard("{Enter}");
    expect(historyTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(await screen.findByText("Read src/studioIpc.ts")).toBeTruthy();
    expect(screen.getByText("Bash · pnpm typecheck")).toBeTruthy();
    expect(screen.getByText("2s")).toBeTruthy();
    expect(screen.getByText("3s")).toBeTruthy();
    expect(screen.getByText("All 9 packages passed")).toBeTruthy();

    // Now render a run that DID report a harness plan -> Plan region appears with reported steps.
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: studioChatStream(chat.chatId),
        baseRevision: 1,
        nextRevision: 2,
        patches: [
          { kind: "run_upserted", run: runWithPlan },
          {
            kind: "message_upserted",
            message: makeMessage("u-2", chat.chatId, "user", "Plan next steps", runWithPlan.runId),
          },
          {
            kind: "message_upserted",
            message: makeMessage(
              "a-2",
              chat.chatId,
              "assistant",
              "Working on it.",
              runWithPlan.runId,
            ),
          },
        ],
      });
    });

    const planRegion = await screen.findByRole("region", { name: "Plan" });
    expect(within(planRegion).getByText("Audit IPC schemas")).toBeTruthy();
    expect(within(planRegion).getByText("Run regression tests")).toBeTruthy();
  });

  it("previews cross-provider handoff, preserves draft on Cancel with zero side effects, and renders durable receipt on Confirm", async () => {
    const chat = makeChat("chat-handoff", "Cross-provider switch");
    const run1 = makeRun("run-1", chat.chatId, "completed");
    const page1 = makeChatPage(chat, 1, {
      runs: [run1],
      messages: [
        makeMessage("u-1", chat.chatId, "user", "Outline the migration", run1.runId),
        makeMessage("a-1", chat.chatId, "assistant", "Step 1: schema.", run1.runId),
      ],
    });

    const previewData: StudioHandoffPreview = {
      required: true,
      fromProvider: "claude-code",
      fromModel: "claude-sonnet-4-6",
      toProvider: "codex",
      toModel: "gpt-5.4",
      previousPermissionMode: "supervised",
      requestedPermissionMode: "supervised",
      effectivePermissionMode: "supervised",
      permissionNarrowed: false,
      includedMessageCount: 2,
      totalMessageCount: 4,
      omittedMessageCount: 2,
      truncatedMessageCount: 0,
      includedCharCount: 420,
      charBudget: 24_000,
      includedActivityRunCount: 1,
      omittedDetails: [
        "2 earlier messages outside the 24-message transfer limit",
        "Raw tool outputs and thinking traces are not transferred",
      ],
      summaryExcerpt: "User: Outline the migration\nAssistant: Step 1: schema.",
    };

    const startCalls: Array<unknown> = [];
    const receipt: StudioHandoffReceipt = {
      receiptId: "rcpt-1",
      runId: "run-2",
      kind: "cross_provider_handoff",
      fromProvider: "claude-code",
      fromModel: "claude-sonnet-4-6",
      toProvider: "codex",
      toModel: "gpt-5.4",
      previousPermissionMode: "supervised",
      effectivePermissionMode: "supervised",
      permissionNarrowed: false,
      includedMessageCount: 2,
      omittedMessageCount: 2,
      truncatedMessageCount: 0,
      includedCharCount: 420,
      omittedDetails: previewData.omittedDetails,
      createdAt: now,
    };

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities,
        chats: [makeSummary(chat)],
      },
      studioHandlers: {
        getStudioChatPage: async () => ({ ok: true, data: page1 }),
        previewStudioHandoff: async () => ({ ok: true, data: previewData }),
        startStudioRun: async (req) => {
          startCalls.push(req);
          const run2 = makeRun("run-2", chat.chatId, "completed", { target: req.target });
          return { ok: true, data: { run: run2, replayed: false } };
        },
      },
    });

    const user = userEvent.setup();
    render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await act(async () => {
      await studioStore.getState().actions.selectChat(chat.chatId);
    });

    // Switch provider to Codex in the picker.
    await user.click(await screen.findByRole("button", { name: /Sonnet 4\.6/i }));
    const picker = await screen.findByRole("dialog");
    await user.click(within(picker).getByRole("tab", { name: /Codex/i }));
    await user.click(within(picker).getByRole("button", { name: "GPT-5.4" }));

    // Type a draft and attempt to send -> Handoff preview opens; NOTHING sent yet!
    const textarea = screen.getByLabelText("Message Studio");
    await user.type(textarea, "Review this migration with Codex");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Switch to Codex?")).toBeTruthy();
    expect(within(dialog).getByText(/2 of 4 messages/i)).toBeTruthy();
    expect(
      within(dialog).getByText(/2 earlier messages outside the 24-message transfer limit/i),
    ).toBeTruthy();
    expect(within(dialog).getByText(/Access stays Supervised/i)).toBeTruthy();
    expect(startCalls.length).toBe(0);

    // Click Cancel -> dialog closes, ZERO runs started, draft preserved untouched!
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
    expect(startCalls.length).toBe(0);
    expect(screen.getByLabelText<HTMLTextAreaElement>("Message Studio").value).toBe(
      "Review this migration with Codex",
    );

    // Send again, inspect transferred excerpt via keyboard, then confirm handoff.
    await user.click(screen.getByRole("button", { name: "Send message" }));
    const dialog2 = await screen.findByRole("alertdialog");
    const excerptTrigger = within(dialog2).getByRole("button", {
      name: /Preview transferred excerpt/i,
    });
    excerptTrigger.focus();
    await user.keyboard("{Enter}");
    expect(within(dialog2).getByText(/User: Outline the migration/i)).toBeTruthy();

    await user.click(within(dialog2).getByRole("button", { name: "Continue with Codex" }));
    await waitFor(() => {
      expect(startCalls.length).toBe(1);
    });

    // Push committed run + handoff receipt patch -> durable receipt card renders and expands via keyboard.
    const run2 = makeRun("run-2", chat.chatId, "completed", {
      target: {
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-5.4",
        options: { permissionMode: "supervised", reasoningEffort: "medium" },
      },
    });
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: studioChatStream(chat.chatId),
        baseRevision: 1,
        nextRevision: 2,
        patches: [
          { kind: "run_upserted", run: run2 },
          { kind: "handoff_receipt_recorded", chatId: chat.chatId, receipt },
          {
            kind: "message_upserted",
            message: makeMessage(
              "u-2",
              chat.chatId,
              "user",
              "Review this migration with Codex",
              run2.runId,
            ),
          },
          {
            kind: "message_upserted",
            message: makeMessage(
              "a-2",
              chat.chatId,
              "assistant",
              "Migration reviewed.",
              run2.runId,
            ),
          },
        ],
      });
    });

    expect(await screen.findByText(/2 messages transferred · Access: Supervised/i)).toBeTruthy();
    const detailsBtn = screen.getByRole("button", { name: /Details/i });
    detailsBtn.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByText(/Transferred 2 messages .* 2 omitted/i)).toBeTruthy();
  });

  it("refreshes a hidden chat ONCE on return after many background approval/streaming events and approves cleanly", async () => {
    const chatA = makeChat("chat-a", "Background task");
    const chatB = makeChat("chat-b", "Visible chat");
    const runA = makeRun("run-a", chatA.chatId, "waiting_approval");
    const pendingApproval: StudioApproval = {
      approvalId: "appr-bg-ui-1",
      runId: runA.runId,
      chatId: chatA.chatId,
      kind: "command",
      title: "Run database check",
      plainSummary: "Run read-only schema check in this folder.",
      technicalDetails: { command: "pnpm check" },
      targetPath: null,
      status: "pending",
      decision: null,
      decisionNote: null,
      requestedAt: now,
      decidedAt: null,
      settledAt: null,
    };

    const pageFetchCounts: Record<string, number> = {};
    const approvalCalls: Array<{ readonly approvalId: string; readonly decision: string }> = [];

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities,
        chats: [makeSummary(chatB), makeSummary(chatA)],
      },
      studioHandlers: {
        getStudioChatPage: async (chatId) => {
          pageFetchCounts[chatId] = (pageFetchCounts[chatId] ?? 0) + 1;
          if (chatId === chatB.chatId) {
            return { ok: true, data: makeChatPage(chatB, 1) };
          }
          return {
            ok: true,
            data: makeChatPage(chatA, 5, {
              runs: [runA],
              messages: [makeMessage("u-a", chatA.chatId, "user", "Check schema", runA.runId)],
              approvals: [pendingApproval],
            }),
          };
        },
        decideStudioApproval: async (req) => {
          approvalCalls.push({ approvalId: req.approvalId, decision: req.decision });
          return {
            ok: true,
            data: { ...pendingApproval, status: "decided", decision: req.decision, decidedAt: now },
          };
        },
      },
    });

    const user = userEvent.setup();
    render(
      <div className="flex">
        <StudioSidebar />
        <StudioPage />
      </div>,
    );

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await act(async () => {
      await studioStore.getState().actions.selectChat(chatB.chatId);
    });

    expect(pageFetchCounts[chatB.chatId]).toBe(1);
    expect(pageFetchCounts[chatA.chatId] ?? 0).toBe(0);

    // Push 10 background activity/invalidation events + scope summary badge update while Chat B is visible.
    act(() => {
      for (let i = 1; i <= 10; i += 1) {
        studioStore.getState().actions.applyInvalidatedEvent({
          accountId: scopeA.accountId,
          workspaceId: scopeA.workspaceId,
          stream: studioChatStream(chatA.chatId),
          baseRevision: i - 1,
          nextRevision: i,
          reason: "background_chat_changed",
          chatId: chatA.chatId,
        });
      }
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: 1,
        nextRevision: 2,
        patches: [
          {
            kind: "chat_upserted",
            summary: makeSummary(chatA, {
              activeRunStatus: "waiting_approval",
              pendingApprovalCount: 1,
            }),
          },
          { kind: "approval_upserted", approval: pendingApproval },
        ],
      });
    });

    // Sidebar badge reflects pending approval, and hidden Chat A was NEVER fetched!
    expect(await screen.findByText(/1 pending approval/i)).toBeTruthy();
    expect(pageFetchCounts[chatA.chatId] ?? 0).toBe(0);

    // Return to Chat A -> refreshes ONCE!
    await user.click(screen.getByRole("button", { name: /^Background task/i }));
    await waitFor(() => {
      expect(pageFetchCounts[chatA.chatId]).toBe(1);
    });

    // Approve the pending background task cleanly.
    const allowBtn = await screen.findByRole("button", { name: "Allow" });
    await user.click(allowBtn);
    await waitFor(() => {
      expect(approvalCalls).toEqual([{ approvalId: "appr-bg-ui-1", decision: "approved" }]);
    });
    expect(pageFetchCounts[chatA.chatId]).toBe(1);
  });

  it("anchors scroll position when scrolled up and reveals the live pill with Jump to live", async () => {
    const chat = makeChat("chat-scroll", "Long thread");
    const run = makeRun("run-s", chat.chatId, "running");
    const page = makeChatPage(chat, 1, {
      runs: [run],
      messages: [
        makeMessage("u-s", chat.chatId, "user", "Write a long report", run.runId),
        {
          ...makeMessage("a-s", chat.chatId, "assistant", "Initial paragraph.", run.runId),
          finalized: false,
        },
      ],
    });

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities,
        chats: [makeSummary(chat)],
      },
      studioHandlers: {
        getStudioChatPage: async () => ({ ok: true, data: page }),
      },
    });

    const user = userEvent.setup();
    const { container } = render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await act(async () => {
      await studioStore.getState().actions.selectChat(chat.chatId);
    });

    const viewport = container.querySelector<HTMLDivElement>(
      "[data-studio-scroll-viewport='true']",
    );
    expect(viewport).not.toBeNull();

    // Simulate a scrollable viewport where user scrolled far above the bottom.
    Object.defineProperty(viewport!, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(viewport!, "scrollHeight", { value: 1400, configurable: true });
    viewport!.scrollTop = 150;
    fireEvent.scroll(viewport!);

    // A running turn shows the live pill (scanner, headline, timer) instead of Jump to latest.
    const jumpButton = await screen.findByRole("button", { name: /Jump to live/i });
    const pill = container.querySelector<HTMLElement>("[data-studio-live-pill]");
    expect(pill).not.toBeNull();
    expect(within(pill!).getByText("Thinking…")).toBeTruthy();
    expect(pill!.querySelector("[data-clay-scanner]")).not.toBeNull();
    expect(pill!.querySelector("[data-studio-elapsed]")).not.toBeNull();
    expect(screen.queryByRole("button", { name: /Jump to latest/i })).toBeNull();

    // Incoming streaming text delta must NOT snap scrollTop back down while user is reading up.
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: studioChatStream(chat.chatId),
        baseRevision: 1,
        nextRevision: 2,
        patches: [
          {
            kind: "text_delta",
            chatId: chat.chatId,
            runId: run.runId,
            messageId: "a-s",
            delta: " More streaming words.",
            createdAt: now,
          },
        ],
      });
    });

    expect(viewport!.scrollTop).toBe(150);

    // Pressing Enter on Jump to live returns to bottom and hides the pill.
    jumpButton.focus();
    await user.keyboard("{Enter}");
    expect(viewport!.scrollTop).toBe(1400);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Jump to live/i })).toBeNull();
    });
    expect(container.querySelector("[data-studio-live-pill]")).toBeNull();
  });

  it("triggers handoff preview for tool-only interrupted runs and ignores stale in-flight previews after chat switch", async () => {
    const chatA = makeChat("chat-tool-only", "Tool only thread");
    const chatB = makeChat("chat-other", "Other thread");
    const cancelledRun = makeRun("run-tool-only", chatA.chatId, "cancelled");
    const pageA = makeChatPage(chatA, 1, {
      runs: [cancelledRun],
      messages: [makeMessage("u-to", chatA.chatId, "user", "Inspect files", cancelledRun.runId)],
      activities: {
        [cancelledRun.runId]: [
          {
            id: "act-to-1",
            kind: "tool",
            title: "Read README.md",
            detail: null,
            status: "completed",
            startedAt: now,
            finishedAt: now,
          },
        ],
      },
    });
    const pageB = makeChatPage(chatB, 1);

    let resolvePreview!: (answer: { ok: true; data: StudioHandoffPreview }) => void;
    let previewCalls = 0;
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities,
        chats: [makeSummary(chatA), makeSummary(chatB)],
      },
      studioHandlers: {
        getStudioChatPage: async (chatId) => ({
          ok: true,
          data: chatId === chatA.chatId ? pageA : pageB,
        }),
        previewStudioHandoff: () => {
          previewCalls += 1;
          return new Promise((resolve) => {
            resolvePreview = resolve;
          });
        },
      },
    });

    render(<StudioPage />);
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await act(async () => {
      await studioStore.getState().actions.selectChat(chatA.chatId);
    });

    // Switch to Codex on a tool-only cancelled Claude run -> must still trigger preview!
    act(() => {
      studioStore.getState().actions.setModelSelection("codex", "gpt-5.4");
    });
    const previewPromise = studioStore
      .getState()
      .actions.requestHandoffOrSend("Continue with Codex");
    await waitFor(() => {
      expect(previewCalls).toBe(1);
      expect(studioStore.getState().loadingHandoffPreview).toBe(true);
    });

    // Switching to Chat B while preview is in flight MUST immediately clear loadingHandoffPreview
    // and discard the stale preview when it later resolves.
    await act(async () => {
      await studioStore.getState().actions.selectChat(chatB.chatId);
    });
    expect(studioStore.getState().loadingHandoffPreview).toBe(false);

    resolvePreview({
      ok: true,
      data: {
        required: true,
        fromProvider: "claude-code",
        fromModel: "claude-sonnet-4-6",
        toProvider: "codex",
        toModel: "gpt-5.4",
        previousPermissionMode: "supervised",
        requestedPermissionMode: "supervised",
        effectivePermissionMode: "supervised",
        permissionNarrowed: false,
        includedMessageCount: 1,
        totalMessageCount: 1,
        omittedMessageCount: 0,
        truncatedMessageCount: 0,
        includedCharCount: 40,
        charBudget: 24_000,
        includedActivityRunCount: 1,
        omittedDetails: [],
        summaryExcerpt: "User: Inspect files",
      },
    });
    await previewPromise;

    expect(studioStore.getState().selectedChatId).toBe(chatB.chatId);
    expect(studioStore.getState().pendingHandoff).toBeNull();
    expect(studioStore.getState().loadingHandoffPreview).toBe(false);
  });
});
