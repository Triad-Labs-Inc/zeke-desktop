// @vitest-environment jsdom
import type { RunnerProviderCapability, RunTarget, StudioMessage, StudioRun } from "@zeke/shared";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import type { StudioController } from "../src/renderer/lib/useStudio.ts";
import { installDialogShims } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
});

const liveCapabilities: ReadonlyArray<RunnerProviderCapability> = [
  {
    provider: "claude-code",
    status: "ready",
    binaryPath: "/Users/test/.local/bin/claude",
    version: "2.1.346",
    minimumVersion: "2.0.0",
    configDir: null,
    models: ["claude-sonnet-5-5", "claude-opus-5-5"],
    modelInfos: [
      {
        id: "claude-sonnet-5-5",
        label: "Sonnet 5.5",
        isDefault: true,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high"],
      },
      {
        id: "claude-opus-5-5",
        label: "Opus 5.5",
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high", "max"],
      },
    ],
    installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
    authCommand: "claude auth login",
    detail: "Signed in.",
  },
  {
    provider: "codex",
    status: "ready",
    binaryPath: "/usr/local/bin/codex",
    version: "0.177.4",
    minimumVersion: "0.100.0",
    configDir: null,
    models: ["gpt-6.3-astra"],
    modelInfos: [{ id: "gpt-6.3-astra", label: "GPT-6.3-Astra", isDefault: true }],
    installCommand: "npm install -g @openai/codex",
    authCommand: "codex login",
    detail: "Signed in.",
  },
  {
    provider: "antigravity",
    status: "ready",
    binaryPath: "/usr/local/bin/agy",
    version: "1.6.0",
    minimumVersion: "1.5.1",
    configDir: null,
    models: ["gemini-4-neon"],
    modelInfos: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true }],
    installCommand: "Download Antigravity",
    authCommand: "agy login",
    detail: "Signed in.",
  },
];

const makeTimelineRun = (
  runId: string,
  target: RunTarget,
  overrides: Partial<StudioRun> = {},
): StudioRun => ({
  runId,
  chatId: "chat-1",
  userMessageId: `u-${runId}`,
  assistantMessageId: `a-${runId}`,
  clientRequestId: `req-${runId}`,
  target,
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status: "completed",
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:01.000Z",
  finishedAt: "2026-01-01T00:00:02.000Z",
  suspendedAt: null,
  ...overrides,
});

const makeTimelineMessage = (
  messageId: string,
  runId: string,
  role: "user" | "assistant",
  content: string,
): StudioMessage => ({
  messageId,
  chatId: "chat-1",
  runId,
  role,
  content,
  attachments: [],
  finalized: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const makeTimelineController = (
  runs: ReadonlyArray<StudioRun>,
  messages: ReadonlyArray<StudioMessage>,
  target: RunTarget,
): StudioController => ({
  enabled: true,
  snapshot: {
    enabled: true,
    revision: 1,
    scope: { accountId: "acct-1", workspaceId: "ws-1" },
    chats: [],
    capabilities: liveCapabilities,
    activeRunIds: [],
    pendingApprovalCount: 0,
    runnerPhase: "ready",
    notice: null,
  },
  chatPage: {
    revision: 1,
    scope: { accountId: "acct-1", workspaceId: "ws-1" },
    chat: {
      chatId: "chat-1",
      title: "Hye",
      status: "active",
      workDir: "/tmp/work",
      draftText: "",
      lastTarget: target,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:05:00.000Z",
      deletedAt: null,
    },
    messages,
    runs,
    approvals: [],
    activitiesByRun: {},
    artifacts: [],
    providerSessions: [],
  },
  selectedChatId: "chat-1",
  sidebarTab: "chats",
  previewTarget: null,
  revealTarget: null,
  focusComposerToken: 0,
  attachmentsByChat: {},
  target,
  favorites: [],
  stickyEfforts: {},
  notice: null,
  busyAction: false,
  setSidebarTab: () => undefined,
  selectChat: () => undefined,
  createNewChat: async () => undefined,
  archiveChat: async () => undefined,
  deleteChat: async () => undefined,
  saveDraft: () => undefined,
  setChatAttachments: () => undefined,
  setTarget: () => undefined,
  toggleFavorite: () => undefined,
  pickAttachments: async () => ({ chatId: "chat-1", attachments: [] }),
  sendPrompt: async () => true,
  cancelRun: async () => undefined,
  decideApproval: async () => undefined,
  recoverRun: async () => undefined,
  triggerProviderAction: async () => null,
  refreshCapabilities: async () => undefined,
  restoreArtifactVersion: async () => false,
  saveArtifactCopy: async () => undefined,
  revealArtifact: async () => undefined,
  openArtifactExternal: async () => undefined,
  openArtifactPreview: () => undefined,
  closeArtifactPreview: () => undefined,
  readArtifactPreview: async () => ({
    ok: false as const,
    error: "not_found" as const,
    message: "Not found",
  }),
  searchFiles: async () => ({ ok: true as const, data: [] }),
  openFileInConversation: () => undefined,
  clearRevealTarget: () => undefined,
});

describe("StudioPage model-switch and context-handoff timeline indicators", () => {
  const sonnetMedium: RunTarget = {
    provider: "claude-code",
    providerInstanceId: "default",
    model: "claude-sonnet-5-5",
    options: { reasoningEffort: "medium", permissionMode: "supervised" },
  };
  const sonnetHigh: RunTarget = {
    ...sonnetMedium,
    options: { reasoningEffort: "high", permissionMode: "supervised" },
  };
  const opusMedium: RunTarget = {
    provider: "claude-code",
    providerInstanceId: "default",
    model: "claude-opus-5-5",
    options: { reasoningEffort: "medium", permissionMode: "supervised" },
  };
  const opusHigh: RunTarget = {
    ...opusMedium,
    options: { reasoningEffort: "high", permissionMode: "supervised" },
  };
  const astraTarget: RunTarget = {
    provider: "codex",
    providerInstanceId: "default",
    model: "gpt-6.3-astra",
    options: { reasoningEffort: "low", permissionMode: "supervised" },
  };

  it("shows compact right-aligned notes for same-provider model/effort switches and no pending handoff divider", () => {
    const runs = [
      makeTimelineRun("r1", sonnetMedium),
      makeTimelineRun("r2", sonnetHigh),
      makeTimelineRun("r3", opusHigh),
      makeTimelineRun("r4", sonnetMedium),
    ];
    const messages = [
      makeTimelineMessage("u1", "r1", "user", "Turn 1"),
      makeTimelineMessage("a1", "r1", "assistant", "Reply 1"),
      makeTimelineMessage("u2", "r2", "user", "Turn 2"),
      makeTimelineMessage("a2", "r2", "assistant", "Reply 2"),
      makeTimelineMessage("u3", "r3", "user", "Turn 3"),
      makeTimelineMessage("a3", "r3", "assistant", "Reply 3"),
      makeTimelineMessage("u4", "r4", "user", "Turn 4"),
      makeTimelineMessage("a4", "r4", "assistant", "Reply 4"),
    ];

    // Switching to another model on the SAME provider (Opus High) must NOT show a pending handoff divider.
    const { container, rerender } = render(
      <StudioPage studio={makeTimelineController(runs, messages, opusHigh)} />,
    );
    expect(container.querySelectorAll("[data-studio-handoff]")).toHaveLength(0);

    const sameProviderNotes = Array.from(
      container.querySelectorAll('[data-studio-same-provider-switch="true"]'),
      (el) => el.textContent,
    );
    expect(sameProviderNotes).toEqual([
      "Medium → High",
      "Sonnet 5.5 → Opus 5.5",
      "Opus 5.5 High → Sonnet 5.5 Medium",
    ]);

    // Switching composer to a DIFFERENT provider (Codex Astra) shows `Context handoff pending · From → To`.
    rerender(<StudioPage studio={makeTimelineController(runs, messages, astraTarget)} />);
    const pending = container.querySelector('[data-studio-handoff="pending"]');
    expect(pending).toBeTruthy();
    expect(pending?.textContent).toBe(
      "Context handoff pending · Claude Code · Sonnet 5.5 → Codex · GPT-6.3-Astra",
    );
  });

  it("renders Context handoff divider on cross-provider switches and ignores failed/cancelled/queued runs in baseline", () => {
    const runs = [
      makeTimelineRun("r1", opusHigh),
      makeTimelineRun("r2", astraTarget, {
        status: "failed",
        assistantMessageId: null,
      }),
      makeTimelineRun("r3", astraTarget, {
        status: "cancelled",
        assistantMessageId: null,
      }),
      makeTimelineRun("r4", astraTarget),
      makeTimelineRun("r5", sonnetMedium, {
        status: "queued",
        assistantMessageId: null,
        startedAt: null,
        finishedAt: null,
      }),
    ];
    const messages = [
      makeTimelineMessage("u1", "r1", "user", "Yo! What is 2+2?"),
      makeTimelineMessage("a1", "r1", "assistant", "2 + 2 = 4."),
      makeTimelineMessage("u2", "r2", "user", "failed before response"),
      makeTimelineMessage("u3", "r3", "user", "stopped before first token"),
      makeTimelineMessage("u4", "r4", "user", "subtract 3"),
      makeTimelineMessage("a4", "r4", "assistant", "1"),
      makeTimelineMessage("u5", "r5", "user", "queued next turn"),
    ];

    const { container } = render(
      <StudioPage studio={makeTimelineController(runs, messages, astraTarget)} />,
    );

    // Failed r2, cancelled r3, and queued r5 do not break or duplicate the handoff chain.
    const committed = container.querySelectorAll('[data-studio-handoff="committed"]');
    expect(committed).toHaveLength(1);
    expect(committed[0]?.textContent).toBe(
      "Context handoff · Claude Code · Opus 5.5 → Codex · GPT-6.3-Astra",
    );
    expect(container.querySelector('[data-studio-handoff="pending"]')).toBeNull();
    expect(container.querySelectorAll('[data-studio-same-provider-switch="true"]')).toHaveLength(0);

    // Only runs with visible assistant/activity content render attribution — never silent cancelled r3.
    const attributions = Array.from(
      container.querySelectorAll("[data-studio-run-model]"),
      (el) => el.textContent,
    );
    expect(attributions).toEqual([
      "Claude Code · Opus 5.5",
      "Codex · GPT-6.3-Astra",
      "Codex · GPT-6.3-Astra", // failed r2 renders its error banner via StudioRunContext
      "Claude Code · Sonnet 5.5", // queued r5 renders its working indicator via StudioRunContext
    ]);
  });
});
