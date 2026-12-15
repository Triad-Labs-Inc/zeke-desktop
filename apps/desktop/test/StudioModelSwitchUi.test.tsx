// @vitest-environment jsdom
import type {
  RunnerProviderCapability,
  RunTarget,
  StudioActivityItem,
  StudioApproval,
  StudioMessage,
  StudioRun,
} from "@zeke/shared";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseLocalFileLinkTarget } from "../src/renderer/components/file-preview/markdown-content.tsx";
import { TextPreview } from "../src/renderer/components/file-preview/text-preview.tsx";
import { StudioActivityAndPlan } from "../src/renderer/components/studio/studio-activity-and-plan.tsx";
import { StudioApprovalCard } from "../src/renderer/components/studio/studio-approval-card.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import type { StudioController } from "../src/renderer/lib/useStudio.ts";
import { installDialogShims } from "./fakeZeke.tsx";

installDialogShims();

const elementFollows = (before: Element, after: Element): boolean =>
  Boolean(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING);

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
      makeTimelineRun("r1", opusHigh, { userMessageId: "u1" }),
      makeTimelineRun("r2", astraTarget, {
        status: "failed",
        userMessageId: "u2",
        assistantMessageId: null,
      }),
      makeTimelineRun("r3", astraTarget, {
        status: "cancelled",
        userMessageId: "u3",
        assistantMessageId: null,
      }),
      makeTimelineRun("r4", astraTarget, { userMessageId: "u4" }),
      makeTimelineRun("r5", sonnetMedium, {
        status: "queued",
        userMessageId: "u5",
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

    // Only runs with visible assistant/activity content render attribution — in chronological order.
    const attributions = Array.from(
      container.querySelectorAll("[data-studio-run-model]"),
      (el) => el.textContent,
    );
    expect(attributions).toEqual([
      "Claude Code · Opus 5.5",
      "Codex · GPT-6.3-Astra", // failed r2 anchored directly below u2
      "Codex · GPT-6.3-Astra", // completed r4
      "Claude Code · Sonnet 5.5", // queued r5 anchored directly below u5
    ]);
    expect(
      Array.from(container.querySelectorAll("[data-studio-run-id]"), (el) =>
        el.getAttribute("data-studio-run-id"),
      ),
    ).toEqual(["r1", "r2", "r4", "r5"]);
  });
});

describe("Studio Markdown, approval card, and terminal activity rendering", () => {
  const claudeOpusHigh: RunTarget = {
    provider: "claude-code",
    providerInstanceId: "default",
    model: "claude-opus-5-5",
    options: { reasoningEffort: "high", permissionMode: "supervised" },
  };

  it("renders assistant Markdown code fences, nested bold inline code, semantic headings, and copy button", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const runs = [makeTimelineRun("r1", claudeOpusHigh)];
    const messages = [
      makeTimelineMessage("u1", "r1", "user", "Update notes"),
      makeTimelineMessage(
        "a1",
        "r1",
        "assistant",
        [
          "# Top heading",
          "## Section",
          "##### Deep heading",
          "",
          "**Updated `work/cua-test-notes.md`** (2 * 3 = 6 and 4 * 5 = 20):",
          "",
          "```",
          "Version 1 - PINEAPPLE-991",
          "Version 2 - MANGO-404",
          "```",
        ].join("\n"),
      ),
    ];

    const { container } = render(
      <StudioPage studio={makeTimelineController(runs, messages, claudeOpusHigh)} />,
    );

    expect(container.querySelector("h2")?.textContent).toBe("Top heading");
    expect(container.querySelector("h3")?.textContent).toBe("Section");
    expect(container.querySelector("h6")?.textContent).toBe("Deep heading");

    const strongCode = container.querySelector("p strong code");
    expect(strongCode?.textContent).toBe("work/cua-test-notes.md");
    const preCode = container.querySelector("pre code");
    expect(preCode?.textContent).toBe("Version 1 - PINEAPPLE-991\nVersion 2 - MANGO-404");
    expect(container.textContent).not.toContain("```");
    expect(container.querySelector("em")).toBeNull();

    const copyBtn = container.querySelector<HTMLButtonElement>('[data-code-copy=""]');
    expect(copyBtn).toBeTruthy();
    fireEvent.click(copyBtn!);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("Version 1 - PINEAPPLE-991\nVersion 2 - MANGO-404");
      expect(copyBtn?.getAttribute("aria-label")).toBe("Copied");
    });
  });

  it("preserves single line breaks in Markdown file preview and omits code copy buttons", () => {
    const bytes = new TextEncoder().encode(
      "Version 1 - PINEAPPLE-991\nVersion 2 - MANGO-404\n\n```\ncode\n```",
    );
    const { container } = render(
      <TextPreview bytes={bytes} mode="markdown" relativePath="work/cua-test-notes.md" />,
    );

    const paragraph = container.querySelector("article p");
    expect(paragraph?.className).toContain("whitespace-pre-wrap");
    expect(paragraph?.textContent).toBe("Version 1 - PINEAPPLE-991\nVersion 2 - MANGO-404");
    expect(container.querySelector('[data-code-copy=""]')).toBeNull();
  });

  it("wraps long unbroken paths inside StudioApprovalCard and never spins terminal activity or plan items", () => {
    const longPath =
      "/Users/test/.zeke/studio/account-123456/chats/chat-abcdef0123456789/work/very-long-filename-without-any-spaces.md";
    const approval: StudioApproval = {
      approvalId: "appr-1",
      runId: "r1",
      chatId: "chat-1",
      kind: "file_write",
      status: "pending",
      title: `Edit ${longPath}`,
      plainSummary: `Claude wants to write changes to ${longPath}.`,
      technicalDetails: { toolName: "Edit", input: { file_path: longPath } },
      targetPath: longPath,
      decision: null,
      decisionNote: null,
      requestedAt: "2026-12-15T10:00:00.000Z",
      decidedAt: null,
      settledAt: null,
    };

    const { container: approvalContainer } = render(
      <StudioApprovalCard approval={approval} onDecide={async () => undefined} />,
    );
    const section = approvalContainer.querySelector("section");
    expect(section?.className).toContain("min-w-0");
    expect(section?.className).toContain("overflow-hidden");
    expect(approvalContainer.querySelector("h2")?.className).toContain("wrap-anywhere");
    expect(approvalContainer.querySelector("p")?.className).toContain("wrap-anywhere");

    const completedRun = makeTimelineRun("r-done", claudeOpusHigh, {
      status: "completed",
      plan: {
        updatedAt: "2026-12-15T10:00:05.000Z",
        steps: [
          { id: "s1", label: "Completed step", status: "completed" },
          { id: "s2", label: "Leftover in-progress step", status: "in_progress" },
        ],
      },
    });
    const staleRunningActivity: StudioActivityItem = {
      id: "act-1",
      kind: "command",
      title: "Bash",
      status: "running",
      startedAt: "2026-12-15T10:00:00.000Z",
    };
    const { container: activityContainer, getByText } = render(
      <StudioActivityAndPlan run={completedRun} activities={[staleRunningActivity]} />,
    );
    fireEvent.click(getByText("Activity history"));
    expect(activityContainer.querySelector(".animate-spin")).toBeNull();
  });

  it("renders web, file://, bold, and local file links cleanly, opens Studio artifacts in preview, and keeps refused schemes as text", () => {
    const openMessageLink = vi.fn<(url: string) => Promise<unknown>>(async () => ({ ok: true }));
    const openArtifactPreview = vi.fn<(artifactId: string, versionNumber?: number) => void>();
    const previousZeke = window.zeke;
    Object.defineProperty(window, "zeke", {
      value: { ...previousZeke, openMessageLink },
      configurable: true,
    });
    try {
      const workDir = "/Users/test/.zeke-dev/studio/b1/a1/s1/chat-1/work";
      const runs = [makeTimelineRun("r1", claudeOpusHigh)];
      const messages = [
        makeTimelineMessage("u1", "r1", "user", "Share deliverables"),
        makeTimelineMessage(
          "a1",
          "r1",
          "assistant",
          [
            `Created [beta-signups.csv](file://${workDir}/q4-launch/beta-signups.csv) and read [documentation](https://example.com/guide).`,
            "",
            `1. **[q4-financial-model.xlsx](file://${workDir}/q4-launch/q4-financial-model.xlsx)** (15.9 KB)`,
            `- Draft script: [generate.py](file://${workDir}/q4-launch/generate.py) or [local](work/notes.md).`,
            `- Unsafe: [bad](javascript:alert(1)) and [bad2](javascript:123).`,
          ].join("\n"),
        ),
      ];
      const baseController = makeTimelineController(runs, messages, claudeOpusHigh);
      const studioWithArtifacts: StudioController = {
        ...baseController,
        openArtifactPreview,
        chatPage:
          baseController.chatPage !== null
            ? {
                ...baseController.chatPage,
                chat: { ...baseController.chatPage.chat, workDir },
                artifacts: [
                  {
                    artifact: {
                      artifactId: "art-csv",
                      chatId: "chat-1",
                      relativePath: "q4-launch/beta-signups.csv",
                      displayName: "beta-signups.csv",
                      mimeType: "text/csv",
                      sizeBytes: 1200,
                      latestVersionId: "v1",
                      createdAt: "2026-12-15T10:00:00.000Z",
                      updatedAt: "2026-12-15T10:00:00.000Z",
                      deletedAt: null,
                    },
                    versions: [
                      {
                        versionId: "v1",
                        artifactId: "art-csv",
                        versionNumber: 2,
                        runId: "r1",
                        snapshotPath: ".zeke-versions/art-csv/v2.csv",
                        sha256: "abc",
                        sizeBytes: 1200,
                        pinned: false,
                        createdAt: "2026-12-15T10:00:00.000Z",
                      },
                    ],
                  },
                  {
                    artifact: {
                      artifactId: "art-xlsx",
                      chatId: "chat-1",
                      relativePath: "q4-launch/q4-financial-model.xlsx",
                      displayName: "q4-financial-model.xlsx",
                      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                      sizeBytes: 15900,
                      latestVersionId: "v2",
                      createdAt: "2026-12-15T10:00:00.000Z",
                      updatedAt: "2026-12-15T10:00:00.000Z",
                      deletedAt: null,
                    },
                    versions: [
                      {
                        versionId: "v2",
                        artifactId: "art-xlsx",
                        versionNumber: 1,
                        runId: "r1",
                        snapshotPath: ".zeke-versions/art-xlsx/v1.xlsx",
                        sha256: "def",
                        sizeBytes: 15900,
                        pinned: false,
                        createdAt: "2026-12-15T10:00:00.000Z",
                      },
                    ],
                  },
                ],
              }
            : null,
      };

      const { container } = render(<StudioPage studio={studioWithArtifacts} />);

      // Safe https link opens via openMessageLink.
      const anchors = Array.from(container.querySelectorAll("a"));
      expect(anchors).toHaveLength(1);
      expect(anchors[0]?.textContent).toBe("documentation");
      expect(anchors[0]?.getAttribute("href")).toBe("https://example.com/guide");
      expect(anchors[0]?.getAttribute("title")).toBe("https://example.com/guide");
      fireEvent.click(anchors[0]!);
      expect(openMessageLink).toHaveBeenCalledWith("https://example.com/guide");

      // file:// links matching Studio artifacts render as clean buttons (including inside **bold**)
      // instead of raw `[name](file:///...)` Markdown, and open the artifact preview on click.
      expect(container.textContent).not.toContain("file:///");
      const csvButton = container.querySelector('button[title="q4-launch/beta-signups.csv"]');
      expect(csvButton?.textContent).toBe("beta-signups.csv");
      fireEvent.click(csvButton!);
      expect(openArtifactPreview).toHaveBeenCalledWith("art-csv", 2);

      const xlsxButton = container.querySelector(
        'strong > button[title="q4-launch/q4-financial-model.xlsx"]',
      );
      expect(xlsxButton?.textContent).toBe("q4-financial-model.xlsx");
      fireEvent.click(xlsxButton!);
      expect(openArtifactPreview).toHaveBeenCalledWith("art-xlsx", 1);

      // Non-artifact local file links render their clean label with relative path on hover.
      const scriptSpan = container.querySelector('span[title="q4-launch/generate.py"]');
      expect(scriptSpan?.textContent).toBe("generate.py");
      const relativeSpan = container.querySelector('span[title="work/notes.md"]');
      expect(relativeSpan?.textContent).toBe("local");

      // Refused schemes stay plain selectable text and never enter href or buttons.
      expect(container.textContent).toContain("[bad](javascript:alert(1))");
      expect(container.textContent).toContain("[bad2](javascript:123)");

      // Unit checks on local file link target parsing.
      expect(parseLocalFileLinkTarget("file:///Users/test/my%20doc.md#L10-L20")).toBe(
        "/Users/test/my doc.md",
      );
      expect(parseLocalFileLinkTarget("/abs/path/http.ts:42:10")).toBe("/abs/path/http.ts");
      expect(parseLocalFileLinkTarget("http.ts:42")).toBe("http.ts");
      expect(parseLocalFileLinkTarget("file://evil.example/share/a.txt")).toBeNull();
      expect(parseLocalFileLinkTarget("javascript:alert(1)")).toBeNull();
      expect(parseLocalFileLinkTarget("javascript:123")).toBeNull();
      expect(parseLocalFileLinkTarget("data:text/html,<script>alert(1)</script>")).toBeNull();
    } finally {
      Object.defineProperty(window, "zeke", {
        value: previousZeke,
        configurable: true,
      });
    }
  });

  it("anchors textless stopped runs directly below their originating user message in chronological order", () => {
    const r1 = makeTimelineRun("r1", claudeOpusHigh, {
      status: "cancelled",
      userMessageId: "u1",
      assistantMessageId: null,
    });
    const r2 = makeTimelineRun("r2", claudeOpusHigh, {
      status: "cancelled",
      userMessageId: "u2",
      assistantMessageId: null,
    });
    const r3 = makeTimelineRun("r3", claudeOpusHigh, {
      status: "completed",
      userMessageId: "u3",
      assistantMessageId: "a3",
    });
    const messages = [
      makeTimelineMessage("u1", "r1", "user", "Build Q4 deliverables"),
      makeTimelineMessage("u2", "r2", "user", "continue"),
      makeTimelineMessage("u3", "r3", "user", "what has happened?"),
      makeTimelineMessage("a3", "r3", "assistant", "So far I've set up tooling."),
    ];

    const controller = makeTimelineController([r1, r2, r3], messages, claudeOpusHigh);
    const enrichedController: StudioController = {
      ...controller,
      chatPage:
        controller.chatPage !== null
          ? {
              ...controller.chatPage,
              activitiesByRun: {
                r1: [
                  {
                    id: "a-r1",
                    kind: "command",
                    title: "Bash · Install openpyxl",
                    detail: "pip install openpyxl",
                    status: "running",
                    startedAt: "2026-12-15T15:50:26.000Z",
                  },
                ],
                r2: [
                  {
                    id: "a-r2",
                    kind: "command",
                    title: "Bash · Build workbook",
                    detail: "python3 build_q4.py",
                    status: "running",
                    startedAt: "2026-12-15T15:50:53.000Z",
                  },
                ],
                r3: [],
              },
            }
          : null,
    };

    const { container, getByText } = render(<StudioPage studio={enrichedController} />);
    const runIdsInDomOrder = Array.from(container.querySelectorAll("[data-studio-run-id]"), (el) =>
      el.getAttribute("data-studio-run-id"),
    );
    expect(runIdsInDomOrder).toEqual(["r1", "r2", "r3"]);

    // Verify strict interleaving in the DOM: u1 < r1 < u2 < r2 < u3 < r3 (a3).
    const u1El = getByText("Build Q4 deliverables");
    const u2El = getByText("continue");
    const u3El = getByText("what has happened?");
    const a3El = getByText("So far I've set up tooling.");
    const r1El = container.querySelector('[data-studio-run-id="r1"]')!;
    const r2El = container.querySelector('[data-studio-run-id="r2"]')!;
    const r3El = container.querySelector('[data-studio-run-id="r3"]')!;
    expect(elementFollows(u1El, r1El)).toBe(true);
    expect(elementFollows(r1El, u2El)).toBe(true);
    expect(elementFollows(u2El, r2El)).toBe(true);
    expect(elementFollows(r2El, u3El)).toBe(true);
    expect(elementFollows(u3El, r3El)).toBe(true);
    expect(elementFollows(u3El, a3El)).toBe(true);
  });

  it("shows live command detail for the active running tool and renders step detail + duration in Activity history", () => {
    const runningRun = makeTimelineRun("r-live", claudeOpusHigh, {
      status: "running",
      assistantMessageId: null,
      finishedAt: null,
    });
    const runningActivities: ReadonlyArray<StudioActivityItem> = [
      {
        id: "act-now",
        kind: "command",
        title: "Bash · Build Q4 financial model",
        detail: "python3 scripts/build_q4.py\necho complete",
        status: "running",
        startedAt: "2026-12-15T15:50:13.000Z",
      },
      {
        id: "act-done",
        kind: "command",
        title: "Bash · Install openpyxl",
        detail: "pip install openpyxl",
        status: "completed",
        startedAt: "2026-12-15T15:50:00.000Z",
        finishedAt: "2026-12-15T15:50:12.000Z",
      },
    ];

    const { container, getByText } = render(
      <StudioActivityAndPlan run={runningRun} activities={runningActivities} />,
    );

    // Live collapsed view prefers the still-running tool even when a later sibling already finished.
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Bash · Build Q4 financial model",
    );
    expect(container.querySelector('[data-studio-live-activity-detail="true"]')?.textContent).toBe(
      "python3 scripts/build_q4.py",
    );

    // Expanding Activity history displays full detail blocks and settled duration.
    fireEvent.click(getByText("Activity history"));
    expect(container.querySelector('[data-studio-live-activity-detail="true"]')).toBeNull();
    const details = Array.from(
      container.querySelectorAll('[data-studio-activity-detail="true"]'),
      (el) => el.textContent,
    );
    expect(details).toEqual(["python3 scripts/build_q4.py\necho complete", "pip install openpyxl"]);
    expect(container.textContent).toContain("12s");
  });

  it("auto-scrolls when an existing activity gains detail or timeline height grows, unless the user scrolled up", () => {
    const scrollIntoView = vi.fn<(arg?: boolean | ScrollIntoViewOptions) => void>();
    const previousScrollDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    const previousResizeObserver = globalThis.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | null = null;
    let observedTarget: Element | null = null;
    const noopObserver: ResizeObserver = {
      observe() {},
      unobserve() {},
      disconnect() {},
    };
    class FakeResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe(target: Element): void {
        observedTarget = target;
      }
      unobserve(): void {}
      disconnect(): void {
        resizeCallback = null;
        observedTarget = null;
      }
    }

    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      value: scrollIntoView,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "ResizeObserver", {
      value: FakeResizeObserver,
      configurable: true,
    });

    try {
      const runningRun = makeTimelineRun("r1", claudeOpusHigh, {
        status: "running",
        userMessageId: "u1",
        assistantMessageId: null,
        finishedAt: null,
      });
      const messages = [makeTimelineMessage("u1", "r1", "user", "Run check")];
      const withActivity = (activity: StudioActivityItem): StudioController => {
        const base = makeTimelineController([runningRun], messages, claudeOpusHigh);
        return {
          ...base,
          chatPage:
            base.chatPage !== null
              ? { ...base.chatPage, activitiesByRun: { r1: [activity] } }
              : null,
        };
      };

      const initialActivity: StudioActivityItem = {
        id: "tool-1",
        kind: "command",
        title: "Bash",
        status: "running",
        startedAt: "2026-12-15T15:50:00.000Z",
      };

      const { container, rerender } = render(<StudioPage studio={withActivity(initialActivity)} />);
      scrollIntoView.mockClear();

      // Updating an existing activity in place (count unchanged) keeps bottom pinned.
      rerender(
        <StudioPage
          studio={withActivity({
            ...initialActivity,
            title: "Bash · Run tests",
            detail: "pnpm test",
          })}
        />,
      );
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "end" });
      scrollIntoView.mockClear();

      // ResizeObserver ignores initial measurement and shrink, but scrolls on height growth.
      expect(resizeCallback).not.toBeNull();
      expect(observedTarget).not.toBeNull();
      const emitHeight = (height: number) => {
        if (resizeCallback === null || observedTarget === null) {
          return;
        }
        const rect: DOMRectReadOnly = {
          bottom: height,
          height,
          left: 0,
          right: 0,
          top: 0,
          width: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
        const entry: ResizeObserverEntry = {
          borderBoxSize: [],
          contentBoxSize: [],
          contentRect: rect,
          devicePixelContentBoxSize: [],
          target: observedTarget,
        };
        resizeCallback([entry], noopObserver);
      };
      emitHeight(200);
      expect(scrollIntoView).not.toHaveBeenCalled();
      emitHeight(180);
      expect(scrollIntoView).not.toHaveBeenCalled();
      emitHeight(320);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      scrollIntoView.mockClear();

      // Scrolling up disengages stick-to-bottom for both activity detail updates and height growth.
      const scrollContainer = container.querySelector(".overflow-y-auto")!;
      Object.defineProperty(scrollContainer, "scrollHeight", { value: 1000, configurable: true });
      Object.defineProperty(scrollContainer, "clientHeight", { value: 400, configurable: true });
      Object.defineProperty(scrollContainer, "scrollTop", { value: 100, configurable: true });
      fireEvent.scroll(scrollContainer);

      rerender(
        <StudioPage
          studio={withActivity({
            ...initialActivity,
            title: "Bash · Run tests",
            detail: "pnpm test\nError: exit code 1",
            status: "failed",
          })}
        />,
      );
      emitHeight(480);
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      if (previousScrollDescriptor !== undefined) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", previousScrollDescriptor);
      } else {
        delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
      Object.defineProperty(globalThis, "ResizeObserver", {
        value: previousResizeObserver,
        configurable: true,
      });
    }
  });
});
