// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  RunnerProviderCapability,
  StudioChat,
  StudioMessage,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { studioModelKey } from "../src/renderer/lib/studioModels.ts";
import { createStudioStore, studioStore } from "../src/renderer/lib/studioStore.ts";
import { emptyStudioSnapshot, fakeStudioApi } from "./fakeStudio.ts";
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
const now = "2026-01-01T00:00:00.000Z";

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
  {
    provider: "antigravity",
    status: "ready",
    binaryPath: "/usr/local/bin/agy",
    version: "1.6.0",
    minimumVersion: "1.5.1",
    configDir: null,
    models: ["gemini-3.1-pro"],
    modelInfos: [
      {
        id: "gemini-3.1-pro",
        label: "Gemini 3.1 Pro",
        description: null,
        isDefault: true,
        supportsEffort: true,
        supportedEfforts: ["medium", "high"],
      },
    ],
    authCommand: "agy login",
    installCommand: "Download Antigravity",
    detail: "Signed in to Antigravity.",
  },
];

describe("Studio timeline model-switch and cross-provider handoff UI", () => {
  it("renders historical cross-provider handoff dividers and pending handoff notice when switching providers in the picker", async () => {
    const chat: StudioChat = {
      chatId: "chat-switch",
      title: "Cross-provider thread",
      titleSource: "auto",
      projectId: null,
      codebaseId: null,
      executionMode: "project_only" as const,
      worktreePath: null,
      worktreeBranch: null,
      status: "active",
      workDir: "/tmp/studio/chat-switch/work",
      draftText: "",
      lastTarget: {
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-5.4",
        options: { permissionMode: "supervised", reasoningEffort: "medium" },
      },
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    const runs: ReadonlyArray<StudioRun> = [
      {
        runId: "r-1",
        chatId: chat.chatId,
        userMessageId: "m-1",
        assistantMessageId: "m-2",
        clientRequestId: "req-1",
        requestHash: "h-1",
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
        status: "completed",
        plan: null,
        errorCode: null,
        errorMessage: null,
        createdAt: now,
        startedAt: now,
        finishedAt: now,
        suspendedAt: null,
      },
      {
        runId: "r-2",
        chatId: chat.chatId,
        userMessageId: "m-3",
        assistantMessageId: "m-4",
        clientRequestId: "req-2",
        requestHash: "h-2",
        target: {
          providerInstanceId: "codex:default",
          provider: "codex",
          model: "gpt-5.4",
          options: { permissionMode: "supervised", reasoningEffort: "medium" },
        },
        origin: "studio",
        parentRunId: null,
        recoveryOfRunId: null,
        providerSessionId: null,
        status: "completed",
        plan: null,
        errorCode: null,
        errorMessage: null,
        createdAt: now,
        startedAt: now,
        finishedAt: now,
        suspendedAt: null,
      },
    ];

    const messages: ReadonlyArray<StudioMessage> = [
      {
        messageId: "m-1",
        chatId: chat.chatId,
        runId: "r-1",
        role: "user",
        content: "Draft outline",
        attachments: [],
        finalized: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        messageId: "m-2",
        chatId: chat.chatId,
        runId: "r-1",
        role: "assistant",
        content: "Here is the outline.",
        attachments: [],
        finalized: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        messageId: "m-3",
        chatId: chat.chatId,
        runId: "r-2",
        role: "user",
        content: "Now review it with Codex",
        attachments: [],
        finalized: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        messageId: "m-4",
        chatId: chat.chatId,
        runId: "r-2",
        role: "assistant",
        content: "Looks solid.",
        attachments: [],
        finalized: true,
        createdAt: now,
        updatedAt: now,
      },
    ];

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities,
        chats: [
          {
            chat,
            activeRunStatus: null,
            pendingApprovalCount: 0,
            hasInterruptedRun: false,
          },
        ],
      },
      studioHandlers: {
        getStudioChatPage: async () => ({
          ok: true,
          data: {
            scope: scopeA,
            chatId: chat.chatId,
            chatRevision: 1,
            chat,
            messages,
            runs,
            approvals: [],
            activities: {},
            handoffReceipts: {},
          },
        }),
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

    // Historical Claude Code -> Codex switch divider renders in timeline without claiming summary handoff.
    const historicalDivider = await screen.findByRole("separator", {
      name: "Switched from Claude Code · Sonnet 4.6 to Codex · GPT-5.4",
    });
    expect(historicalDivider.textContent).not.toMatch(/summary/i);

    // Switching the combined picker to Antigravity shows the pending switch divider at the bottom.
    await user.click(screen.getByRole("button", { name: /GPT-5\.4/i }));
    const picker = await screen.findByRole("dialog");
    await user.click(within(picker).getByRole("tab", { name: /Antigravity/i }));
    await user.click(within(picker).getByRole("button", { name: "Gemini 3.1 Pro" }));

    const pendingDivider = await screen.findByRole("separator", {
      name: "Next message will switch from Codex · GPT-5.4 to Antigravity · Gemini 3.1 Pro",
    });
    expect(pendingDivider.textContent).not.toMatch(/summary/i);
  });

  it("drops stale late getStudioCapabilities replies and isolates scoped favorites and sticky efforts", async () => {
    const scopeB: StudioScope = { accountId: "acct-grace", workspaceId: "w-other" };
    const resolvers: Array<(caps: ReadonlyArray<RunnerProviderCapability>) => void> = [];
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: [],
      },
      studioHandlers: {
        getStudioCapabilities: () =>
          new Promise<ReadonlyArray<RunnerProviderCapability>>((resolve) => {
            resolvers.push(resolve);
          }),
      },
    });

    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    await vi.waitFor(() => expect(resolvers.length).toBe(1));

    // User explicitly picks Codex + High effort + Allow edits + stars GPT-5.4 BEFORE slow probe #1 resolves.
    store.getState().actions.setRunTarget({
      providerInstanceId: "codex:default",
      provider: "codex",
      model: "gpt-5.4",
      options: { permissionMode: "allow_edits", reasoningEffort: "high" },
    });
    store.getState().actions.toggleFavorite("codex", "gpt-5.4");

    // Start a second forced refresh and resolve it first with all 3 ready providers.
    const secondRefresh = store.getState().actions.refreshCapabilities(true);
    await vi.waitFor(() => expect(resolvers.length).toBe(2));
    resolvers[1]?.(capabilities);
    await secondRefresh;

    // Now resolve the older slow probe #1 with stale signed_out Codex!
    const staleCaps = capabilities.map((cap) =>
      cap.provider === "codex" ? { ...cap, status: "signed_out" as const } : cap,
    );
    resolvers[0]?.(staleCaps);
    await Promise.resolve();
    await Promise.resolve();

    // Latest user choice AND fresh capabilities MUST remain intact.
    const state = store.getState();
    expect(state.selectedProvider).toBe("codex");
    expect(state.selectedModel).toBe("gpt-5.4");
    expect(state.selectedReasoningEffort).toBe("high");
    expect(state.selectedPermissionMode).toBe("allow_edits");
    expect(state.favorites).toContain(studioModelKey("codex", "gpt-5.4"));
    expect(state.capabilities.find((c) => c.provider === "codex")?.status).toBe("ready");

    // Switching scopes isolates favorites and sticky efforts cleanly across accounts/workspaces.
    store.getState().actions.setScope(scopeB);
    expect(store.getState().favorites).toEqual([]);
    expect(store.getState().stickyEfforts).toEqual({});
  });
});
