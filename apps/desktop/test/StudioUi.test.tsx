// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  RunnerProviderCapability,
  RunTarget,
  StudioActivityItem,
  StudioApproval,
  StudioApprovalDecision,
  StudioAttachmentRef,
  StudioPlan,
  StudioProvider,
  StudioReasoningEffort,
  StudioRun,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  StudioProviderActionKind,
  StudioProviderActionResult,
  StudioRecoverMode,
} from "../src/studioIpc.ts";
import { StudioActivityAndPlan } from "../src/renderer/components/studio/studio-activity-and-plan.tsx";
import {
  StudioApprovalCard,
  StudioInterruptedBanner,
} from "../src/renderer/components/studio/studio-approval-card.tsx";
import { StudioComposer } from "../src/renderer/components/studio/studio-composer.tsx";
import { StudioModelPicker } from "../src/renderer/components/studio/studio-model-picker.tsx";
import { StudioProviderSetupCard } from "../src/renderer/components/studio/studio-provider-setup.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioModelKey } from "../src/renderer/lib/studioModels.ts";
import type { StudioController } from "../src/renderer/lib/useStudio.ts";
import { installDialogShims } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const readyCapabilities: ReadonlyArray<RunnerProviderCapability> = [
  {
    provider: "claude-code",
    status: "ready",
    binaryPath: "/usr/local/bin/claude",
    version: "2.1.346",
    minimumVersion: "2.0.0",
    configDir: null,
    models: ["claude-sonnet-4-6", "claude-opus-4-6"],
    installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
    authCommand: "claude auth login",
    detail: null,
  },
  {
    provider: "codex",
    status: "ready",
    binaryPath: "/usr/local/bin/codex",
    version: "0.177.4",
    minimumVersion: "0.100.0",
    configDir: null,
    models: ["gpt-5.4"],
    installCommand: "npm install -g @openai/codex",
    authCommand: "codex login",
    detail: null,
  },
  {
    provider: "antigravity",
    status: "not_installed",
    binaryPath: null,
    version: null,
    minimumVersion: "1.5.1",
    configDir: null,
    models: ["gemini-4-neon"],
    installCommand: "Download Antigravity (>= 1.5.1) from https://antigravity.google/download",
    authCommand: "agy login",
    detail: "Install Antigravity to continue.",
  },
];

const baseTarget: RunTarget = {
  provider: "claude-code",
  providerInstanceId: "default",
  model: "claude-sonnet-4-6",
  options: {
    reasoningEffort: "medium",
    permissionMode: "supervised",
  },
};

const makeRun = (overrides: Partial<StudioRun> = {}): StudioRun => ({
  runId: "run-1",
  chatId: "chat-1",
  userMessageId: "msg-u1",
  assistantMessageId: "msg-a1",
  clientRequestId: "req-1",
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  target: baseTarget,
  providerSessionId: null,
  status: "running",
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: null,
  suspendedAt: null,
  ...overrides,
});

describe("Studio UI components (Paper Iteration 2)", () => {
  it("renders unified Model / Reasoning / Permissions picker with persistent Full access warning", async () => {
    const user = userEvent.setup();
    let currentTarget: RunTarget = { ...baseTarget };
    const stickyEfforts: Record<string, StudioReasoningEffort> = {
      [studioModelKey("codex", "gpt-5.4")]: "high",
    };
    const onChangeTarget = vi.fn<(next: RunTarget) => void>((next) => {
      currentTarget = next;
    });
    const onToggleFavorite = vi.fn<(provider: StudioProvider, model: string) => void>();

    const { rerender } = render(
      <StudioModelPicker
        target={currentTarget}
        capabilities={readyCapabilities}
        favorites={[studioModelKey("claude-code", "claude-sonnet-4-6")]}
        stickyEfforts={stickyEfforts}
        disabled={false}
        onChangeTarget={onChangeTarget}
        onToggleFavorite={onToggleFavorite}
      />,
    );

    // Trigger has NO warning icon while permissionMode === "supervised".
    expect(screen.queryByTestId("full-access-warning")).toBeNull();

    // Open picker and verify provider tabs & sticky reasoning effort.
    await user.click(screen.getByRole("button", { name: /Claude Sonnet 4\.6/ }));
    expect(screen.getByRole("tab", { name: "Favorites" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^Claude Code/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^Codex/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^Antigravity/ })).toBeTruthy();

    // Switch to Codex tab and select GPT-5.4 -> restores its sticky "high" reasoning effort!
    await user.click(screen.getByRole("tab", { name: /^Codex/ }));
    await user.click(screen.getByRole("button", { name: "GPT-5.4" }));
    expect(onChangeTarget.mock.calls[0]?.[0]).toEqual({
      providerInstanceId: "codex:default",
      provider: "codex",
      model: "gpt-5.4",
      options: {
        permissionMode: "supervised",
        reasoningEffort: "high",
      },
    });

    // Toggling favorite star calls onToggleFavorite.
    await user.click(screen.getByRole("button", { name: "Favorite GPT-5.4" }));
    expect(onToggleFavorite).toHaveBeenCalledWith("codex", "gpt-5.4");

    // Switching permission mode to Full access triggers callback and shows persistent warning icon.
    await user.click(screen.getByText("Full access"));
    expect(onChangeTarget.mock.calls.at(-1)?.[0]?.options.permissionMode).toBe("full_access");

    rerender(
      <StudioModelPicker
        target={{
          ...currentTarget,
          options: { ...currentTarget.options, permissionMode: "full_access" },
        }}
        capabilities={readyCapabilities}
        favorites={[studioModelKey("claude-code", "claude-sonnet-4-6")]}
        stickyEfforts={stickyEfforts}
        disabled={false}
        onChangeTarget={onChangeTarget}
        onToggleFavorite={onToggleFavorite}
      />,
    );
    expect(screen.getByTestId("full-access-warning")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Full access active/ })).toBeTruthy();
  });

  it("uses a plain textarea composer with async draft hydration, failed-send preservation, and 500ms post-stop guard", async () => {
    vi.useFakeTimers();
    const onDraftChange = vi.fn<(chatId: string, draftText: string) => void>();
    const onSend = vi.fn<(prompt: string) => Promise<boolean>>(async () => false);
    const onStop = vi.fn<(runId: string) => Promise<void>>(async () => undefined);
    const noopTarget = vi.fn<(next: RunTarget) => void>();
    const noopFav = vi.fn<(provider: StudioProvider, model: string) => void>();

    const { rerender, unmount } = render(
      <StudioComposer
        chatId="chat-1"
        initialDraft=""
        draftLoaded={false}
        target={baseTarget}
        capabilities={readyCapabilities}
        favorites={[]}
        stickyEfforts={{}}
        activeRunId="run-1"
        providerReady={true}
        busyAction={false}
        onDraftChange={onDraftChange}
        onChangeTarget={noopTarget}
        onToggleFavorite={noopFav}
        onSend={onSend}
        onStop={onStop}
      />,
    );

    // Verify plain textarea (never contenteditable).
    const textarea = screen.getByRole("textbox", { name: "Message Studio" });
    expect(textarea.tagName).toBe("TEXTAREA");
    expect(textarea.getAttribute("contenteditable")).toBeNull();

    // When the selected chat's saved draft arrives asynchronously, it hydrates cleanly.
    rerender(
      <StudioComposer
        chatId="chat-1"
        initialDraft="Saved draft from SQLite"
        draftLoaded={true}
        target={baseTarget}
        capabilities={readyCapabilities}
        favorites={[]}
        stickyEfforts={{}}
        activeRunId="run-1"
        providerReady={true}
        busyAction={false}
        onDraftChange={onDraftChange}
        onChangeTarget={noopTarget}
        onToggleFavorite={noopFav}
        onSend={onSend}
        onStop={onStop}
      />,
    );
    expect(screen.getByDisplayValue("Saved draft from SQLite")).toBe(textarea);

    // Edit draft and click Stop while activeRunId is present.
    fireEvent.change(textarea, { target: { value: "Follow-up prompt" } });
    fireEvent.click(screen.getByRole("button", { name: "Stop task" }));
    expect(onStop).toHaveBeenCalledWith("run-1");

    // Immediately after run ends, Send button stays disabled during the 500ms post-stop guard!
    rerender(
      <StudioComposer
        chatId="chat-1"
        initialDraft="Saved draft from SQLite"
        draftLoaded={true}
        target={baseTarget}
        capabilities={readyCapabilities}
        favorites={[]}
        stickyEfforts={{}}
        activeRunId={null}
        providerReady={true}
        busyAction={false}
        onDraftChange={onDraftChange}
        onChangeTarget={noopTarget}
        onToggleFavorite={noopFav}
        onSend={onSend}
        onStop={onStop}
      />,
    );
    const sendButton = screen.getByRole("button", { name: "Send message" });
    expect(sendButton.hasAttribute("disabled")).toBe(true);

    // After 500ms, Send unlocks AND debounced draft flushed.
    act(() => {
      vi.advanceTimersByTime(550);
    });
    expect(onDraftChange).toHaveBeenCalledWith("chat-1", "Follow-up prompt");
    expect(sendButton.hasAttribute("disabled")).toBe(false);

    // Failed send (onSend returns false) preserves the user's prompt text!
    await act(async () => {
      fireEvent.click(sendButton);
      await Promise.resolve();
    });
    expect(onSend).toHaveBeenCalledWith("Follow-up prompt");
    expect(screen.getByDisplayValue("Follow-up prompt")).toBe(textarea);

    // Typing a new draft and unmounting immediately flushes the draft so nothing is lost.
    fireEvent.change(textarea, { target: { value: "Unsaved draft before switch" } });
    unmount();
    expect(onDraftChange).toHaveBeenLastCalledWith("chat-1", "Unsaved draft before switch");
  });

  it("renders Activity & Activity History and ONLY renders Plan when agent-emitted", async () => {
    const user = userEvent.setup();
    const activities: ReadonlyArray<StudioActivityItem> = [
      {
        id: "act-1",
        kind: "file",
        title: "Read quarterly-budget.csv",
        detail: "142 rows",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "act-2",
        kind: "command",
        title: "Run forecast script",
        detail: null,
        status: "running",
        startedAt: "2026-01-01T00:00:02.000Z",
        finishedAt: null,
      },
    ];

    const { rerender } = render(
      <StudioActivityAndPlan run={makeRun({ plan: null })} activities={activities} />,
    );

    // Live activity shown, NO synthetic plan heading when plan is null.
    expect(screen.getByText("Run forecast script")).toBeTruthy();
    expect(screen.queryByText("Plan")).toBeNull();

    // Expanding Activity history reveals earlier completed steps.
    await user.click(screen.getByRole("button", { name: /Activity history/ }));
    expect(screen.getByText("Read quarterly-budget.csv")).toBeTruthy();

    // When agent emits a genuine plan, it renders cleanly.
    const plan: StudioPlan = {
      steps: [
        { id: "s1", label: "Parse CSV totals", status: "completed" },
        { id: "s2", label: "Generate variance summary", status: "in_progress" },
      ],
      updatedAt: "2026-01-01T00:00:02.000Z",
    };
    rerender(<StudioActivityAndPlan run={makeRun({ plan })} activities={activities} />);
    expect(screen.getByText("Plan")).toBeTruthy();
    expect(screen.getByText("Parse CSV totals")).toBeTruthy();
    expect(screen.getByText("Generate variance summary")).toBeTruthy();
  });

  it("renders Private Approval card with collapsible technical details and Interrupted recovery banner", async () => {
    const user = userEvent.setup();
    const approval: StudioApproval = {
      approvalId: "appr-1",
      runId: "run-1",
      chatId: "chat-1",
      kind: "command",
      title: "Run python3 analyze.py",
      plainSummary: "Run the quarterly forecast script in your work folder.",
      technicalDetails: { command: "python3 analyze.py", cwd: "/tmp/work" },
      targetPath: null,
      status: "pending",
      decision: null,
      decisionNote: null,
      requestedAt: "2026-01-01T00:00:00.000Z",
      decidedAt: null,
      settledAt: null,
    };
    const onDecide = vi.fn<
      (runId: string, approvalId: string, decision: StudioApprovalDecision) => Promise<void>
    >(async () => undefined);
    const onRecover = vi.fn<
      (chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>
    >(async () => undefined);

    render(
      <>
        <StudioApprovalCard approval={approval} onDecide={onDecide} />
        <StudioInterruptedBanner
          run={makeRun({ runId: "run-old", status: "interrupted" })}
          busy={false}
          onRecover={onRecover}
        />
      </>,
    );

    expect(screen.getByText("Run python3 analyze.py")).toBeTruthy();
    expect(screen.getByText("Run the quarterly forecast script in your work folder.")).toBeTruthy();
    expect(screen.queryByText(/"cwd": "\/tmp\/work"/)).toBeNull();

    // Expand technical details.
    await user.click(screen.getByRole("button", { name: /Technical details/ }));
    expect(screen.getByText(/"cwd": "\/tmp\/work"/)).toBeTruthy();

    // Allow & recovery actions.
    await user.click(screen.getByRole("button", { name: "Allow" }));
    expect(onDecide).toHaveBeenCalledWith("run-1", "appr-1", "approved");

    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(onRecover).toHaveBeenCalledWith("chat-1", "run-old", "continue");

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRecover).toHaveBeenCalledWith("chat-1", "run-old", "retry");
  });

  it("renders consent-guided Provider Setup card and Studio Sidebar navigation", async () => {
    const user = userEvent.setup();
    const onAction = vi.fn<
      (
        provider: StudioProvider,
        action: StudioProviderActionKind,
        authUrl?: string | null,
      ) => Promise<StudioProviderActionResult | null>
    >(async () => ({ copiedText: "Download Antigravity" }));
    const createNewChat = vi.fn<() => Promise<void>>(async () => undefined);
    const selectChat = vi.fn<(chatId: string | null) => void>();
    const setSidebarTab = vi.fn<(tab: "chats" | "files") => void>();
    const archiveChat = vi.fn<(chatId: string) => Promise<void>>(async () => undefined);

    const mockStudio: StudioController = {
      enabled: true,
      snapshot: {
        enabled: true,
        revision: 1,
        scope: { accountId: "a1", workspaceId: "w1" },
        chats: [
          {
            chat: {
              chatId: "chat-1",
              title: "Q4 Revenue Deck",
              status: "active",
              workDir: "/tmp/work",
              draftText: "",
              lastTarget: baseTarget,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            },
            activeRunStatus: "waiting_approval",
            pendingApprovalCount: 1,
            hasInterruptedRun: false,
          },
        ],
        capabilities: readyCapabilities,
        activeRunIds: ["run-1"],
        pendingApprovalCount: 1,
        runnerPhase: "ready",
        notice: null,
      },
      selectedChatId: "chat-1",
      chatPage: null,
      sidebarTab: "chats",
      previewTarget: null,
      revealTarget: null,
      focusComposerToken: 0,
      attachmentsByChat: {},
      target: baseTarget,
      favorites: [],
      stickyEfforts: {},
      notice: null,
      busyAction: false,
      setSidebarTab,
      selectChat,
      createNewChat,
      archiveChat,
      deleteChat: vi.fn<(chatId: string) => Promise<void>>(async () => undefined),
      saveDraft: vi.fn<(chatId: string, draftText: string) => void>(),
      setChatAttachments: vi.fn<StudioController["setChatAttachments"]>(),
      setTarget: vi.fn<(next: RunTarget) => void>(),
      toggleFavorite: vi.fn<(provider: StudioProvider, model: string) => void>(),
      pickAttachments: vi.fn<
        () => Promise<{
          readonly chatId: string | null;
          readonly attachments: ReadonlyArray<StudioAttachmentRef>;
        }>
      >(async () => ({ chatId: null, attachments: [] })),
      sendPrompt: vi.fn<
        (prompt: string, attachments?: ReadonlyArray<StudioAttachmentRef>) => Promise<boolean>
      >(async () => true),
      cancelRun: vi.fn<(runId: string) => Promise<void>>(async () => undefined),
      decideApproval: vi.fn<
        (runId: string, approvalId: string, decision: StudioApprovalDecision) => Promise<void>
      >(async () => undefined),
      recoverRun: vi.fn<(chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>>(
        async () => undefined,
      ),
      triggerProviderAction: onAction,
      refreshCapabilities: vi.fn<(force?: boolean) => Promise<void>>(async () => undefined),
      restoreArtifactVersion: vi.fn<
        (artifactId: string, versionNumber: number) => Promise<boolean>
      >(async () => true),
      saveArtifactCopy: vi.fn<(artifactId: string, versionNumber: number) => Promise<void>>(
        async () => undefined,
      ),
      revealArtifact: vi.fn<(artifactId: string, versionNumber: number) => Promise<void>>(
        async () => undefined,
      ),
      openArtifactExternal: vi.fn<(artifactId: string, versionNumber: number) => Promise<void>>(
        async () => undefined,
      ),
      openArtifactPreview: vi.fn<(artifactId: string, versionNumber: number) => void>(),
      closeArtifactPreview: vi.fn<() => void>(),
      readArtifactPreview: vi.fn<StudioController["readArtifactPreview"]>(async () => ({
        ok: false,
        error: "not_found",
        message: "Not found",
      })),
      searchFiles: vi.fn<StudioController["searchFiles"]>(async () => ({ ok: true, data: [] })),
      openFileInConversation: vi.fn<StudioController["openFileInConversation"]>(),
      clearRevealTarget: vi.fn<StudioController["clearRevealTarget"]>(),
    };

    render(
      <>
        <StudioSidebar studio={mockStudio} />
        <StudioProviderSetupCard capability={readyCapabilities[2]!} onAction={onAction} />
      </>,
    );

    expect(screen.getByText("Q4 Revenue Deck")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "New conversation" }));
    expect(createNewChat).toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Files" }));
    expect(setSidebarTab).toHaveBeenCalledWith("files");

    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(onAction).toHaveBeenCalledWith("antigravity", "copy_install");

    await user.click(screen.getByRole("button", { name: "Open download page" }));
    expect(onAction).toHaveBeenCalledWith("antigravity", "open_install_url");

    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(onAction).toHaveBeenCalledWith("antigravity", "recheck");
  });

  it("does not leak unsent scratch text from New conversation when switching to an existing chat", async () => {
    const user = userEvent.setup();
    const props = {
      initialDraft: "",
      draftLoaded: false,
      target: baseTarget,
      capabilities: readyCapabilities,
      favorites: [],
      stickyEfforts: {},
      activeRunId: null,
      providerReady: true,
      busyAction: false,
      onDraftChange: vi.fn<(chatId: string, draftText: string) => void>(),
      onChangeTarget: vi.fn<(next: RunTarget) => void>(),
      onToggleFavorite: vi.fn<(provider: StudioProvider, model: string) => void>(),
      onSend: vi.fn<(prompt: string) => Promise<boolean>>(async () => true),
      onStop: vi.fn<(runId: string) => Promise<void>>(async () => undefined),
    };

    const { rerender } = render(<StudioComposer {...props} chatId={null} />);
    const textarea = screen.getByLabelText<HTMLTextAreaElement>("Message Studio");
    await user.type(textarea, "unsent scratch note");
    expect(textarea.value).toBe("unsent scratch note");

    // User clicks an existing chat before chatPage finishes loading, then chatPage hydrates.
    rerender(
      <StudioComposer {...props} chatId="chat-existing" draftLoaded={false} initialDraft="" />,
    );
    expect(textarea.value).toBe("");

    rerender(
      <StudioComposer
        {...props}
        chatId="chat-existing"
        draftLoaded={true}
        initialDraft="saved draft for existing chat"
      />,
    );
    expect(textarea.value).toBe("saved draft for existing chat");
  });

  it("preserves follow-up text typed while send is pending and flushes drafts when send fails", async () => {
    const user = userEvent.setup();
    let resolveSend!: (ok: boolean) => void;
    const onSend = vi.fn<(prompt: string) => Promise<boolean>>(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const onDraftChange = vi.fn<(chatId: string, draftText: string) => void>();

    render(
      <StudioComposer
        chatId="chat-1"
        initialDraft=""
        draftLoaded={true}
        target={baseTarget}
        capabilities={readyCapabilities}
        favorites={[]}
        stickyEfforts={{}}
        activeRunId={null}
        providerReady={true}
        busyAction={false}
        onDraftChange={onDraftChange}
        onChangeTarget={vi.fn<(next: RunTarget) => void>()}
        onToggleFavorite={vi.fn<(provider: StudioProvider, model: string) => void>()}
        onSend={onSend}
        onStop={vi.fn<(runId: string) => Promise<void>>(async () => undefined)}
      />,
    );

    const textarea = screen.getByLabelText<HTMLTextAreaElement>("Message Studio");
    await user.type(textarea, "first prompt");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("first prompt");

    // User keeps typing a follow-up while onSend is still pending; resolving true must NOT erase it.
    await user.type(textarea, " plus follow-up");
    resolveSend(true);
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send message" }).disabled).toBe(
        false,
      );
    });
    expect(textarea.value).toBe("first prompt plus follow-up");

    // Simulate a failed send within the 300ms debounce window with no newer edits: draft flushes.
    onDraftChange.mockClear();
    await user.type(textarea, "!");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    resolveSend(false);
    await waitFor(() => {
      expect(onDraftChange).toHaveBeenCalledWith("chat-1", "first prompt plus follow-up!");
    });
    expect(textarea.value).toBe("first prompt plus follow-up!");

    // If user edits text while a failed send is in flight, stale pre-send text must NOT be flushed.
    onDraftChange.mockClear();
    await user.type(textarea, " v2");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await user.type(textarea, " newer");
    resolveSend(false);
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send message" }).disabled).toBe(
        false,
      );
    });
    expect(onDraftChange).not.toHaveBeenCalledWith("chat-1", "first prompt plus follow-up! v2");
    expect(textarea.value).toBe("first prompt plus follow-up! v2 newer");
  });

  it("renders failed task errors with or without recorded activity", () => {
    const failedRun = makeRun({
      runId: "run-fail",
      clientRequestId: "req-fail",
      status: "failed",
      errorCode: "runner_unavailable",
      errorMessage: "The local Studio runner could not start.",
      finishedAt: "2026-01-01T00:00:02.000Z",
    });

    const { rerender } = render(<StudioActivityAndPlan run={failedRun} activities={[]} />);
    expect(screen.getByRole("alert").textContent).toContain(
      "The local Studio runner could not start.",
    );

    rerender(
      <StudioActivityAndPlan
        run={failedRun}
        activities={[
          {
            id: "act-1",
            kind: "command",
            title: "Running build",
            detail: null,
            status: "failed",
            startedAt: "2026-01-01T00:00:01.500Z",
          },
        ]}
      />,
    );
    expect(screen.getByText("Failed · 1 step")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "The local Studio runner could not start.",
    );

    // Blank errorMessage falls back cleanly.
    rerender(
      <StudioActivityAndPlan
        run={makeRun({ status: "failed", errorMessage: "   " })}
        activities={[]}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("This task failed before completing.");
  });
});
