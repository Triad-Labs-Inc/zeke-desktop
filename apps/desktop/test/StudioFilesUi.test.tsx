// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  RunnerProviderCapability,
  RunTarget,
  StudioApprovalDecision,
  StudioAttachmentRef,
  StudioProvider,
  StudioRun,
} from "@zeke/shared";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SignOutConfirmContent } from "../src/renderer/components/sign-out-confirm.tsx";
import { StudioComposer } from "../src/renderer/components/studio/studio-composer.tsx";
import { StudioFileCard } from "../src/renderer/components/studio/studio-file-card.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { AlertDialog } from "../src/renderer/components/ui/alert-dialog.tsx";
import type { StudioController, StudioSidebarTab } from "../src/renderer/lib/useStudio.ts";
import type {
  StudioArtifactWithVersions,
  StudioPickedAttachments,
  StudioProviderActionKind,
  StudioProviderActionResult,
  StudioRecoverMode,
} from "../src/studioIpc.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
});

const readyCapabilities: ReadonlyArray<RunnerProviderCapability> = [
  {
    provider: "claude-code",
    status: "ready",
    binaryPath: "/usr/local/bin/claude",
    version: "1.0.10",
    minimumVersion: "1.0.0",
    configDir: null,
    models: ["claude-sonnet-4-6"],
    installCommand: null,
    authCommand: null,
    detail: null,
  },
];

const baseTarget: RunTarget = {
  provider: "claude-code",
  providerInstanceId: "default",
  model: "claude-sonnet-4-6",
  options: { reasoningEffort: "medium", permissionMode: "supervised" },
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
  status: "completed",
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:01:00.000Z",
  suspendedAt: null,
  ...overrides,
});

const makeController = (overrides: Partial<StudioController> = {}): StudioController => ({
  enabled: true,
  snapshot: {
    enabled: true,
    revision: 1,
    scope: { accountId: "acct-1", workspaceId: "ws-1" },
    chats: [],
    capabilities: readyCapabilities,
    activeRunIds: [],
    pendingApprovalCount: 0,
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
  setSidebarTab: vi.fn<(tab: StudioSidebarTab) => void>(),
  selectChat: vi.fn<(chatId: string | null) => void>(),
  createNewChat: vi.fn<() => Promise<void>>(async () => undefined),
  archiveChat: vi.fn<(chatId: string) => Promise<void>>(async () => undefined),
  deleteChat: vi.fn<(chatId: string) => Promise<void>>(async () => undefined),
  saveDraft: vi.fn<(chatId: string, draftText: string) => void>(),
  setChatAttachments: vi.fn<StudioController["setChatAttachments"]>(),
  setTarget: vi.fn<(next: RunTarget) => void>(),
  toggleFavorite: vi.fn<(provider: StudioProvider, model: string) => void>(),
  pickAttachments: vi.fn<() => Promise<StudioPickedAttachments>>(async () => ({
    chatId: null,
    attachments: [],
  })),
  sendPrompt: vi.fn<
    (prompt: string, attachments?: ReadonlyArray<StudioAttachmentRef>) => Promise<boolean>
  >(async () => true),
  cancelRun: vi.fn<(runId: string) => Promise<void>>(async () => undefined),
  decideApproval: vi.fn<
    (
      runId: string,
      approvalId: string,
      decision: StudioApprovalDecision,
      decisionNote?: string | null,
    ) => Promise<void>
  >(async () => undefined),
  recoverRun: vi.fn<(chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>>(
    async () => undefined,
  ),
  triggerProviderAction: vi.fn<
    (
      provider: StudioProvider,
      action: StudioProviderActionKind,
      authUrl?: string | null,
    ) => Promise<StudioProviderActionResult | null>
  >(async () => null),
  refreshCapabilities: vi.fn<(force?: boolean) => Promise<void>>(async () => undefined),
  restoreArtifactVersion: vi.fn<(artifactId: string, versionNumber: number) => Promise<boolean>>(
    async () => true,
  ),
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
  ...overrides,
});

describe("Studio files, versions, attachments, and Trash deletion UI", () => {
  it("renders generated file cards with Save a copy, Reveal in Finder, Open externally, radio version picker, and retry-safe Restore", async () => {
    const user = userEvent.setup();
    const onSaveCopy = vi.fn<(artifactId: string, versionNumber: number) => Promise<void>>(
      async () => undefined,
    );
    const onReveal = vi.fn<(artifactId: string, versionNumber: number) => Promise<void>>(
      async () => undefined,
    );
    const onOpenExternal = vi.fn<(artifactId: string, versionNumber: number) => Promise<void>>(
      async () => undefined,
    );
    const onRestoreVersion = vi.fn<(artifactId: string, versionNumber: number) => Promise<boolean>>(
      async () => false,
    );

    const item: StudioArtifactWithVersions = {
      artifact: {
        artifactId: "art-1",
        chatId: "chat-1",
        relativePath: "reports/q4-revenue.xlsx",
        displayName: "q4-revenue.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        sizeBytes: 24_500,
        latestVersionId: "ver-2",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:05:00.000Z",
        deletedAt: null,
      },
      versions: [
        {
          versionId: "ver-2",
          artifactId: "art-1",
          versionNumber: 2,
          runId: "run-2",
          snapshotPath: "/tmp/.zeke-versions/art-1/v2.xlsx",
          sha256: "b".repeat(64),
          sizeBytes: 24_500,
          pinned: false,
          createdAt: "2026-01-01T00:05:00.000Z",
        },
        {
          versionId: "ver-1",
          artifactId: "art-1",
          versionNumber: 1,
          runId: "run-1",
          snapshotPath: "/tmp/.zeke-versions/art-1/v1.xlsx",
          sha256: "a".repeat(64),
          sizeBytes: 18_200,
          pinned: true,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };

    render(
      <StudioFileCard
        item={item}
        busy={false}
        onSaveCopy={onSaveCopy}
        onReveal={onReveal}
        onOpenExternal={onOpenExternal}
        onRestoreVersion={onRestoreVersion}
      />,
    );

    expect(screen.getByText("q4-revenue.xlsx")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save a copy" }));
    expect(onSaveCopy).toHaveBeenCalledWith("art-1", 2);

    await user.click(screen.getByRole("button", { name: "Reveal in Finder" }));
    expect(onReveal).toHaveBeenCalledWith("art-1", 2);

    await user.click(screen.getByRole("button", { name: "Open externally" }));
    expect(onOpenExternal).toHaveBeenCalledWith("art-1", 2);

    await user.click(screen.getByRole("button", { name: "Versions for q4-revenue.xlsx" }));
    await user.click(screen.getByRole("menuitemradio", { name: /v1/i }));
    await user.click(screen.getByRole("button", { name: "Restore v1" }));
    expect(onRestoreVersion).toHaveBeenCalledWith("art-1", 1);
    expect(screen.getByRole("button", { name: "Restore v1" })).toBeTruthy();

    onRestoreVersion.mockResolvedValueOnce(true);
    await user.click(screen.getByRole("button", { name: "Restore v1" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Restore v1" })).toBeNull();
    });
  });

  it("confirms moving a Studio conversation to Trash from StudioSidebar", async () => {
    const user = userEvent.setup();
    const deleteChat = vi.fn<(chatId: string) => Promise<void>>(async () => undefined);
    const controller = makeController({
      deleteChat,
      snapshot: {
        enabled: true,
        revision: 1,
        scope: { accountId: "acct-1", workspaceId: "ws-1" },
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
            activeRunStatus: null,
            pendingApprovalCount: 0,
            hasInterruptedRun: false,
          },
        ],
        capabilities: readyCapabilities,
        activeRunIds: [],
        pendingApprovalCount: 0,
        runnerPhase: "ready",
        notice: null,
      },
    });

    render(<StudioSidebar studio={controller} />);
    await user.click(screen.getByRole("button", { name: "Delete Q4 Revenue Deck" }));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Move to Trash" }));
    await waitFor(() => {
      expect(deleteChat).toHaveBeenCalledWith("chat-1");
    });
  });

  it("renders each multi-run artifact card once on StudioPage and shows sent user attachment chips", () => {
    const sharedArtifact: StudioArtifactWithVersions = {
      artifact: {
        artifactId: "art-deck",
        chatId: "chat-1",
        relativePath: "deck.md",
        displayName: "deck.md",
        mimeType: "text/markdown",
        sizeBytes: 256,
        latestVersionId: "ver-2",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:05:00.000Z",
        deletedAt: null,
      },
      versions: [
        {
          versionId: "ver-2",
          artifactId: "art-deck",
          versionNumber: 2,
          runId: "run-2",
          snapshotPath: "/tmp/v2.md",
          sha256: "b".repeat(64),
          sizeBytes: 256,
          pinned: false,
          createdAt: "2026-01-01T00:05:00.000Z",
        },
        {
          versionId: "ver-1",
          artifactId: "art-deck",
          versionNumber: 1,
          runId: "run-1",
          snapshotPath: "/tmp/v1.md",
          sha256: "a".repeat(64),
          sizeBytes: 128,
          pinned: true,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    const controller = makeController({
      chatPage: {
        revision: 2,
        scope: { accountId: "acct-1", workspaceId: "ws-1" },
        chat: {
          chatId: "chat-1",
          title: "Deck Review",
          status: "active",
          workDir: "/tmp/work",
          draftText: "",
          lastTarget: baseTarget,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:05:00.000Z",
          deletedAt: null,
        },
        messages: [
          {
            messageId: "m-u1",
            chatId: "chat-1",
            runId: "run-1",
            role: "user",
            content: "Build the deck",
            attachments: [
              {
                name: "inputs.csv",
                relativePath: "inputs/inputs.csv",
                mimeType: "text/csv",
                sizeBytes: 512,
              },
            ],
            finalized: true,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            messageId: "m-a1",
            chatId: "chat-1",
            runId: "run-1",
            role: "assistant",
            content: "Created v1",
            attachments: [],
            finalized: true,
            createdAt: "2026-01-01T00:01:00.000Z",
            updatedAt: "2026-01-01T00:01:00.000Z",
          },
          {
            messageId: "m-a2",
            chatId: "chat-1",
            runId: "run-2",
            role: "assistant",
            content: "Updated to v2",
            attachments: [],
            finalized: true,
            createdAt: "2026-01-01T00:05:00.000Z",
            updatedAt: "2026-01-01T00:05:00.000Z",
          },
        ],
        runs: [makeRun({ runId: "run-1" }), makeRun({ runId: "run-2" })],
        approvals: [],
        activitiesByRun: {},
        artifacts: [sharedArtifact],
        providerSessions: [],
      },
    });

    render(<StudioPage studio={controller} />);
    expect(screen.getAllByRole("article", { name: "File: deck.md" })).toHaveLength(1);
    expect(screen.getByText("inputs.csv")).toBeTruthy();
  });

  it("attaches picked files in StudioComposer and sends them with the prompt", async () => {
    const user = userEvent.setup();
    const pickedFile: StudioAttachmentRef = {
      name: "budget.csv",
      relativePath: "inputs/budget.csv",
      mimeType: "text/csv",
      sizeBytes: 1_200,
    };
    const onPickAttachments = vi.fn<() => Promise<StudioPickedAttachments>>(async () => ({
      chatId: "chat-1",
      attachments: [pickedFile],
    }));
    const onSend = vi.fn<
      (prompt: string, attachments?: ReadonlyArray<StudioAttachmentRef>) => Promise<boolean>
    >(async () => true);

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
        onDraftChange={vi.fn<(chatId: string, draftText: string) => void>()}
        onChangeTarget={vi.fn<(next: RunTarget) => void>()}
        onToggleFavorite={vi.fn<(provider: StudioProvider, model: string) => void>()}
        onPickAttachments={onPickAttachments}
        onSend={onSend}
        onStop={vi.fn<(runId: string) => Promise<void>>(async () => undefined)}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Attach files" }));
    expect(screen.getByText("budget.csv")).toBeTruthy();

    await user.type(screen.getByLabelText("Message Studio"), "Analyze budget");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("Analyze budget", [pickedFile]);
  });

  it("preserves typed prompt and picked attachments when lazily creating a new chat from chatId=null", async () => {
    const user = userEvent.setup();
    const pickedFile: StudioAttachmentRef = {
      name: "q4-model.csv",
      relativePath: "inputs/q4-model.csv",
      mimeType: "text/csv",
      sizeBytes: 2_400,
    };
    const onSend = vi.fn<
      (prompt: string, attachments?: ReadonlyArray<StudioAttachmentRef>) => Promise<boolean>
    >(async () => true);

    const Harness = () => {
      const [chatId, setChatId] = useState<string | null>(null);
      return (
        <StudioComposer
          chatId={chatId}
          initialDraft=""
          draftLoaded={chatId !== null}
          target={baseTarget}
          capabilities={readyCapabilities}
          favorites={[]}
          stickyEfforts={{}}
          activeRunId={null}
          providerReady={true}
          busyAction={false}
          onDraftChange={vi.fn<(chatId: string, draftText: string) => void>()}
          onChangeTarget={vi.fn<(next: RunTarget) => void>()}
          onToggleFavorite={vi.fn<(provider: StudioProvider, model: string) => void>()}
          onPickAttachments={async () => {
            setChatId("chat-new");
            return { chatId: "chat-new", attachments: [pickedFile] };
          }}
          onSend={onSend}
          onStop={vi.fn<(runId: string) => Promise<void>>(async () => undefined)}
        />
      );
    };

    render(<Harness />);
    const textarea = screen.getByLabelText<HTMLTextAreaElement>("Message Studio");
    await user.type(textarea, "Draft prompt before attach");
    await user.click(screen.getByRole("button", { name: "Attach files" }));

    await waitFor(() => {
      expect(screen.getByText("q4-model.csv")).toBeTruthy();
      expect(textarea.value).toBe("Draft prompt before attach");
    });

    await user.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("Draft prompt before attach", [pickedFile]);
  });

  it("offers opt-in local Studio file Trash removal ONLY when a signed-out account has Studio data", async () => {
    const user = userEvent.setup();
    stubZeke();
    const deleteSpy = vi
      .spyOn(window.zeke, "deleteStudioAccountData")
      .mockResolvedValue({ ok: true, data: { trashedAccount: true } });
    const onConfirm = vi.fn<() => Promise<unknown>>(async () => undefined);

    const { rerender } = render(
      <AlertDialog open={true} onOpenChange={() => undefined}>
        <SignOutConfirmContent
          account={{
            id: "acct-old",
            name: "Old User",
            email: "old@test.invalid",
            status: "signed-out",
          }}
          unsent={1}
          unchecked={false}
          hasStudioData={false}
          onConfirm={onConfirm}
        />
      </AlertDialog>,
    );
    expect(screen.queryByRole("checkbox")).toBeNull();

    rerender(
      <AlertDialog open={true} onOpenChange={() => undefined}>
        <SignOutConfirmContent
          account={{
            id: "acct-old",
            name: "Old User",
            email: "old@test.invalid",
            status: "signed-out",
          }}
          unsent={0}
          unchecked={false}
          hasStudioData={true}
          onConfirm={onConfirm}
        />
      </AlertDialog>,
    );

    const checkbox = screen.getByRole("checkbox");
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    await user.click(checkbox);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith("acct-old");
      expect(onConfirm).toHaveBeenCalled();
    });
  });
});
