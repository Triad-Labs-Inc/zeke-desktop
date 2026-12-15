// @vitest-environment jsdom
import type {
  RunnerProviderCapability,
  RunTarget,
  StudioApprovalDecision,
  StudioAttachmentRef,
  StudioProvider,
} from "@zeke/shared";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioFilesView } from "../src/renderer/components/studio/studio-files-view.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import {
  type StudioController,
  type StudioOpenFileInConversationInput,
  type StudioPreviewTarget,
  type StudioRevealTarget,
  type StudioSidebarTab,
  useStudio,
} from "../src/renderer/lib/useStudio.ts";
import {
  type StudioAnswer,
  type StudioArtifactActionRequest,
  type StudioArtifactPreviewPayload,
  type StudioChatPage,
  type StudioPickedAttachments,
  type StudioPrivateFileEntry,
  type StudioPrivateFileFilter,
  type StudioProviderActionKind,
  type StudioProviderActionResult,
  type StudioRecoverMode,
  type StudioSearchFilesRequest,
  type StudioUpdateDraftRequest,
  studioSnippetCloseSentinel,
  studioSnippetOpenSentinel,
} from "../src/studioIpc.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const baseTarget: RunTarget = {
  providerInstanceId: "claude-code:local",
  provider: "claude-code",
  model: "claude-sonnet-4-6",
  options: { permissionMode: "supervised", reasoningEffort: "high" },
};

const readyCapabilities: ReadonlyArray<RunnerProviderCapability> = [
  {
    provider: "claude-code",
    status: "ready",
    binaryPath: "/usr/local/bin/claude",
    version: "1.0.30",
    minimumVersion: "1.0.0",
    configDir: null,
    models: ["claude-sonnet-4-6"],
    installCommand: null,
    authCommand: null,
    detail: null,
  },
];

const mdV2 = new TextEncoder().encode("# Q4 Board Summary\n\nUpdated cohort retention analysis.\n");
const mdV1 = new TextEncoder().encode("# Q4 Board Summary\n\nInitial draft.\n");

const sampleAttachment: StudioAttachmentRef = {
  relativePath: "inputs/source-brief.pdf",
  name: "source-brief.pdf",
  mimeType: "application/pdf",
  sizeBytes: 42_000,
};

const sampleEntries: ReadonlyArray<StudioPrivateFileEntry> = [
  {
    artifact: {
      artifactId: "art-summary",
      chatId: "chat-q4",
      relativePath: "summary.md",
      displayName: "summary.md",
      mimeType: "text/markdown",
      sizeBytes: mdV2.byteLength,
      latestVersionId: "art-summary-v2",
      createdAt: "2026-03-10T10:00:00.000Z",
      updatedAt: "2026-03-15T12:00:00.000Z",
      deletedAt: null,
    },
    versions: [
      {
        versionId: "art-summary-v2",
        artifactId: "art-summary",
        versionNumber: 2,
        runId: "run-q4",
        snapshotPath: "/studio/versions/art-summary/v2.md",
        sha256: "hash-v2",
        sizeBytes: mdV2.byteLength,
        pinned: false,
        createdAt: "2026-03-15T12:00:00.000Z",
      },
      {
        versionId: "art-summary-v1",
        artifactId: "art-summary",
        versionNumber: 1,
        runId: "run-q4",
        snapshotPath: "/studio/versions/art-summary/v1.md",
        sha256: "hash-v1",
        sizeBytes: mdV1.byteLength,
        pinned: true,
        createdAt: "2026-03-10T10:00:00.000Z",
      },
    ],
    latestVersion: {
      versionId: "art-summary-v2",
      artifactId: "art-summary",
      versionNumber: 2,
      runId: "run-q4",
      snapshotPath: "/studio/versions/art-summary/v2.md",
      sha256: "hash-v2",
      sizeBytes: mdV2.byteLength,
      pinned: false,
      createdAt: "2026-03-15T12:00:00.000Z",
    },
    chatId: "chat-q4",
    chatTitle: "Q4 Financial Review",
    chatStatus: "active",
    producingRunId: "run-q4",
    kind: "markdown",
    snippet: `...[Q4] Updated ${studioSnippetOpenSentinel}cohort${studioSnippetCloseSentinel} retention analysis...`,
  },
  {
    artifact: {
      artifactId: "art-sheet",
      chatId: "chat-other",
      relativePath: "forecast.xlsx",
      displayName: "forecast.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sizeBytes: 8_192,
      latestVersionId: "art-sheet-v1",
      createdAt: "2026-03-12T10:00:00.000Z",
      updatedAt: "2026-03-14T10:00:00.000Z",
      deletedAt: null,
    },
    versions: [
      {
        versionId: "art-sheet-v1",
        artifactId: "art-sheet",
        versionNumber: 1,
        runId: "run-other",
        snapshotPath: "/studio/versions/art-sheet/v1.xlsx",
        sha256: "hash-sheet",
        sizeBytes: 8_192,
        pinned: true,
        createdAt: "2026-03-12T10:00:00.000Z",
      },
    ],
    latestVersion: {
      versionId: "art-sheet-v1",
      artifactId: "art-sheet",
      versionNumber: 1,
      runId: "run-other",
      snapshotPath: "/studio/versions/art-sheet/v1.xlsx",
      sha256: "hash-sheet",
      sizeBytes: 8_192,
      pinned: true,
      createdAt: "2026-03-12T10:00:00.000Z",
    },
    chatId: "chat-other",
    chatTitle: "FY27 Budget",
    chatStatus: "active",
    producingRunId: "run-other",
    kind: "spreadsheet",
    snippet: null,
  },
];

const mockSearchFiles = async (
  query: string,
  filter: StudioPrivateFileFilter,
): Promise<StudioAnswer<ReadonlyArray<StudioPrivateFileEntry>>> => {
  const q = query.trim().toLowerCase();
  const filtered = sampleEntries.filter((entry) => {
    if (filter !== "all" && entry.kind !== filter) {
      return false;
    }
    if (q.length === 0) {
      return true;
    }
    return (
      entry.artifact.displayName.toLowerCase().includes(q) ||
      (entry.snippet?.toLowerCase().includes(q) ?? false)
    );
  });
  return { ok: true, data: filtered };
};

const mockReadArtifactPreview = async (
  artifactId: string,
  versionNumber: number,
): Promise<StudioAnswer<StudioArtifactPreviewPayload>> => ({
  ok: true,
  data: {
    artifactId,
    versionNumber,
    relativePath: "summary.md",
    displayName: "summary.md",
    mimeType: "text/markdown",
    sizeBytes: versionNumber === 1 ? mdV1.byteLength : mdV2.byteLength,
    bytes: versionNumber === 1 ? mdV1 : mdV2,
  },
});

function PrivateFilesJumpHarness() {
  const [sidebarTab, setSidebarTab] = useState<StudioSidebarTab>("files");
  const [selectedChatId, setSelectedChatId] = useState<string | null>("chat-other");
  const [previewTarget, setPreviewTarget] = useState<StudioPreviewTarget | null>(null);
  const [revealTarget, setRevealTarget] = useState<StudioRevealTarget | null>(null);
  const [focusComposerToken, setFocusComposerToken] = useState(0);
  const [attachmentsByChat, setAttachmentsByChat] = useState<
    Readonly<Record<string, ReadonlyArray<StudioAttachmentRef>>>
  >({
    "chat-q4": [sampleAttachment],
  });

  const chatPage: StudioChatPage | null =
    selectedChatId === "chat-q4"
      ? {
          revision: 4,
          scope: { accountId: "acct-1", workspaceId: "ws-1" },
          chat: {
            chatId: "chat-q4",
            title: "Q4 Financial Review",
            status: "active",
            workDir: "/studio/work",
            draftText: "Follow up on EMEA churn assumptions",
            lastTarget: baseTarget,
            createdAt: "2026-03-10T10:00:00.000Z",
            updatedAt: "2026-03-15T12:00:00.000Z",
            deletedAt: null,
          },
          messages: [
            {
              messageId: "m-user",
              chatId: "chat-q4",
              runId: "run-q4",
              role: "user",
              content: "Summarize Q4 cohort retention",
              attachments: [],
              finalized: true,
              createdAt: "2026-03-15T11:59:00.000Z",
              updatedAt: "2026-03-15T11:59:00.000Z",
            },
            {
              messageId: "m-asst",
              chatId: "chat-q4",
              runId: "run-q4",
              role: "assistant",
              content: "I drafted summary.md with the updated cohort retention analysis.",
              attachments: [],
              finalized: true,
              createdAt: "2026-03-15T12:00:00.000Z",
              updatedAt: "2026-03-15T12:00:00.000Z",
            },
          ],
          runs: [
            {
              runId: "run-q4",
              chatId: "chat-q4",
              userMessageId: "m-user",
              assistantMessageId: "m-asst",
              clientRequestId: "req-q4",
              status: "completed",
              target: baseTarget,
              origin: "studio",
              parentRunId: null,
              recoveryOfRunId: null,
              providerSessionId: null,
              plan: null,
              errorCode: null,
              errorMessage: null,
              createdAt: "2026-03-15T11:59:00.000Z",
              startedAt: "2026-03-15T11:59:01.000Z",
              suspendedAt: null,
              finishedAt: "2026-03-15T12:00:00.000Z",
            },
          ],
          activitiesByRun: {},
          approvals: [],
          providerSessions: [],
          artifacts: [
            {
              artifact: sampleEntries[0]!.artifact,
              versions: sampleEntries[0]!.versions,
            },
          ],
        }
      : null;

  const openFileInConversation = (input: StudioOpenFileInConversationInput) => {
    setSelectedChatId(input.chatId);
    setSidebarTab("chats");
    setPreviewTarget({
      chatId: input.chatId,
      artifactId: input.artifactId,
      versionNumber: input.versionNumber,
    });
    setRevealTarget({
      chatId: input.chatId,
      artifactId: input.artifactId,
      runId: input.runId,
      token: 1,
    });
    setFocusComposerToken((n) => n + 1);
  };

  const controller: StudioController = {
    enabled: true,
    snapshot: {
      enabled: true,
      revision: 4,
      scope: { accountId: "acct-1", workspaceId: "ws-1" },
      chats: [],
      capabilities: readyCapabilities,
      activeRunIds: [],
      pendingApprovalCount: 0,
      runnerPhase: "ready",
      notice: null,
    },
    selectedChatId,
    chatPage,
    sidebarTab,
    previewTarget,
    revealTarget,
    focusComposerToken,
    attachmentsByChat,
    target: baseTarget,
    favorites: [],
    stickyEfforts: {},
    notice: null,
    busyAction: false,
    setSidebarTab,
    selectChat: (id) => setSelectedChatId(id),
    createNewChat: vi.fn<() => Promise<void>>(async () => undefined),
    archiveChat: vi.fn<(chatId: string) => Promise<void>>(async () => undefined),
    deleteChat: vi.fn<(chatId: string) => Promise<void>>(async () => undefined),
    saveDraft: vi.fn<(chatId: string, draftText: string) => void>(),
    setChatAttachments: (chatId, next) =>
      setAttachmentsByChat((prev) => ({ ...prev, [chatId]: next })),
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
      (runId: string, approvalId: string, decision: StudioApprovalDecision) => Promise<void>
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
    openArtifactPreview: (artifactId, versionNumber) =>
      setPreviewTarget({ chatId: selectedChatId ?? "chat-q4", artifactId, versionNumber }),
    closeArtifactPreview: () => setPreviewTarget(null),
    readArtifactPreview: mockReadArtifactPreview,
    searchFiles: mockSearchFiles,
    openFileInConversation,
    clearRevealTarget: () => setRevealTarget(null),
  };

  return <StudioPage studio={controller} />;
}

const noopAsync = async () => undefined;

function RealUseStudioHarness() {
  const studio = useStudio({ accountId: "acct-1", workspaceId: "ws-1" }, true);
  return (
    <div>
      <button type="button" onClick={() => studio.selectChat("chat-q4")}>
        Load Q4
      </button>
      <button type="button" onClick={() => studio.setSidebarTab("files")}>
        Go Files
      </button>
      <button type="button" onClick={() => studio.clearRevealTarget()}>
        Expire Reveal
      </button>
      <StudioPage studio={studio} />
    </div>
  );
}

describe("Studio Private Files search, preview, and return-to-conversation with draft intact", () => {
  it("searches & filters Private Files, previews version history, and jumps back to originating chat highlighting the run while keeping draft & attachments focused", async () => {
    const user = userEvent.setup();
    render(<PrivateFilesJumpHarness />);

    // Both deliverables initially appear across chats in Private files.
    expect(await screen.findByText("summary.md")).toBeTruthy();
    expect(screen.getByText("forecast.xlsx")).toBeTruthy();

    // Filter to Spreadsheets via keyboard navigation (ArrowRight from All -> PDF -> Spreadsheets).
    const allRadio = screen.getByRole("radio", { name: "All" });
    expect(allRadio.tabIndex).toBe(0);
    allRadio.focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(screen.getByRole("radio", { name: "Spreadsheets" }).tabIndex).toBe(0);
    await waitFor(() => {
      expect(screen.queryByText("summary.md")).toBeNull();
    });
    expect(screen.getByText("forecast.xlsx")).toBeTruthy();

    // Reset filter to All via Home key and search keyword "cohort" -> finds summary.md with highlighted snippet.
    await user.keyboard("{Home}");
    expect(screen.getByRole("radio", { name: "All" }).tabIndex).toBe(0);
    const searchInput = screen.getByRole("searchbox", { name: "Search private files" });
    await user.type(searchInput, "cohort");
    await waitFor(() => {
      expect(screen.queryByText("forecast.xlsx")).toBeNull();
    });
    expect(await screen.findByText("summary.md")).toBeTruthy();
    expect(screen.getByText("cohort").tagName).toBe("MARK");
    // Literal `[Q4]` brackets in Markdown/JSON never falsely highlight as `<mark>`.
    expect(document.querySelectorAll("mark")).toHaveLength(1);

    // Click summary.md to preview directly inside Private files, then switch version v2 -> v1.
    await user.click(screen.getByText("summary.md"));
    expect(await screen.findByText("Updated cohort retention analysis.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Preview version for summary.md" }));
    await user.click(await screen.findByRole("menuitemradio", { name: /v1/i }));
    expect(await screen.findByText("Initial draft.")).toBeTruthy();

    // Click "Open conversation" in the preview shell header:
    // - Switches to originating chat "Q4 Financial Review"
    // - Highlights the producing run & artifact card
    // - Keeps v1 open in the split FilePreviewShell
    // - Preserves and focuses the chat's unsent draft_text & attachment!
    const openConvButtons = screen.getAllByRole("button", { name: "Open conversation" });
    await user.click(openConvButtons.at(-1)!);

    expect(
      await screen.findByText("I drafted summary.md with the updated cohort retention analysis."),
    ).toBeTruthy();
    expect(await screen.findByText("Initial draft.")).toBeTruthy();

    // Highlighted run & artifact card in the chat timeline.
    const highlightedArtifact = document.querySelector('[data-studio-artifact-id="art-summary"]');
    expect(highlightedArtifact?.getAttribute("data-highlighted")).toBe("true");
    const highlightedRun = document.querySelector('[data-studio-run-id="run-q4"]');
    expect(highlightedRun?.getAttribute("data-highlighted")).toBe("true");

    // Unsent composer draft & attachment preserved AND textarea focused!
    const composer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Studio" });
    expect(composer.value).toBe("Follow up on EMEA churn assumptions");
    expect(document.activeElement).toBe(composer);
    expect(screen.getByText("source-brief.pdf")).toBeTruthy();
  });

  it("preserves unsent draft on same-chat Chats -> Files -> Open conversation via real useStudio and does not auto-scroll back to bottom when highlight expires", async () => {
    const user = userEvent.setup();
    let persistedDraft = "";
    const scrollIntoViewSpy = vi.fn<(arg?: boolean | ScrollIntoViewOptions) => void>();
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      value: scrollIntoViewSpy,
      configurable: true,
      writable: true,
    });
    try {
      const q4Page = (): StudioChatPage => ({
        revision: 1,
        scope: { accountId: "acct-1", workspaceId: "ws-1" },
        chat: {
          chatId: "chat-q4",
          title: "Q4 Financial Review",
          status: "active",
          workDir: "/studio/work",
          draftText: persistedDraft,
          lastTarget: baseTarget,
          createdAt: "2026-03-10T10:00:00.000Z",
          updatedAt: "2026-03-15T12:00:00.000Z",
          deletedAt: null,
        },
        messages: [
          {
            messageId: "m-asst",
            chatId: "chat-q4",
            runId: "run-q4",
            role: "assistant",
            content: "Deliverable ready.",
            attachments: [],
            finalized: true,
            createdAt: "2026-03-15T12:00:00.000Z",
            updatedAt: "2026-03-15T12:00:00.000Z",
          },
        ],
        runs: [
          {
            runId: "run-q4",
            chatId: "chat-q4",
            userMessageId: "m-user",
            assistantMessageId: "m-asst",
            clientRequestId: "req-q4",
            status: "completed",
            target: baseTarget,
            origin: "studio",
            parentRunId: null,
            recoveryOfRunId: null,
            providerSessionId: null,
            plan: null,
            errorCode: null,
            errorMessage: null,
            createdAt: "2026-03-15T11:59:00.000Z",
            startedAt: "2026-03-15T11:59:01.000Z",
            suspendedAt: null,
            finishedAt: "2026-03-15T12:00:00.000Z",
          },
        ],
        activitiesByRun: {},
        approvals: [],
        providerSessions: [],
        artifacts: [
          {
            artifact: sampleEntries[0]!.artifact,
            versions: sampleEntries[0]!.versions,
          },
        ],
      });

      stubZeke();
      window.zeke = {
        ...window.zeke,
        getStudioSnapshot: async () => ({
          enabled: true,
          revision: 1,
          scope: { accountId: "acct-1", workspaceId: "ws-1" },
          chats: [],
          capabilities: readyCapabilities,
          activeRunIds: [],
          pendingApprovalCount: 0,
          runnerPhase: "ready",
          notice: null,
        }),
        getStudioChatPage: async () => ({ ok: true, data: q4Page() }),
        updateStudioDraft: async (req: StudioUpdateDraftRequest) => {
          persistedDraft = req.draftText;
          return { ok: true, data: q4Page().chat };
        },
        searchStudioFiles: async (req: StudioSearchFilesRequest) =>
          mockSearchFiles(req.query, req.filter),
        readStudioArtifactPreview: async (req: StudioArtifactActionRequest) =>
          mockReadArtifactPreview(req.artifactId, req.versionNumber),
      };

      render(<RealUseStudioHarness />);
      await user.click(screen.getByRole("button", { name: "Load Q4" }));
      expect(await screen.findByText("Deliverable ready.")).toBeTruthy();

      // Type an unsent draft in chat-q4 (do NOT wait 300ms — unmount flush must save it!).
      const composer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Studio" });
      await user.type(composer, "Keep this unsent draft");
      expect(composer.value).toBe("Keep this unsent draft");

      // Switch to Private Files -> click Open conversation on the SAME chat-q4.
      await user.click(screen.getByRole("button", { name: "Go Files" }));
      expect(await screen.findByText("summary.md")).toBeTruthy();
      scrollIntoViewSpy.mockClear();

      const openConvButtons = screen.getAllByRole("button", { name: "Open conversation" });
      await user.click(openConvButtons[0]!);

      // Unsent draft must remain intact & focused!
      const restoredComposer = await screen.findByRole<HTMLTextAreaElement>("textbox", {
        name: "Message Studio",
      });
      expect(restoredComposer.value).toBe("Keep this unsent draft");
      expect(document.activeElement).toBe(restoredComposer);

      // Expiring the reveal highlight must NOT scroll back to the bottom (`block: "end"`).
      scrollIntoViewSpy.mockClear();
      await user.click(screen.getByRole("button", { name: "Expire Reveal" }));
      const bottomCalls = scrollIntoViewSpy.mock.calls.filter((call) => {
        const opt = call[0];
        return typeof opt === "object" && opt !== null && opt.block === "end";
      });
      expect(bottomCalls).toHaveLength(0);
    } finally {
      if (originalScrollIntoView !== undefined) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
      }
    }
  });

  it("does not query searchFiles or flash a scope_mismatch notice when no workspace is selected", async () => {
    const searchFilesSpy = vi.fn<StudioController["searchFiles"]>(mockSearchFiles);
    const nullScopeController: StudioController = {
      enabled: true,
      snapshot: {
        enabled: true,
        revision: 1,
        scope: null,
        chats: [],
        capabilities: readyCapabilities,
        activeRunIds: [],
        pendingApprovalCount: 0,
        runnerPhase: "ready",
        notice: null,
      },
      selectedChatId: null,
      chatPage: null,
      sidebarTab: "files",
      previewTarget: null,
      revealTarget: null,
      focusComposerToken: 0,
      attachmentsByChat: {},
      target: baseTarget,
      favorites: [],
      stickyEfforts: {},
      notice: null,
      busyAction: false,
      setSidebarTab: () => undefined,
      selectChat: () => undefined,
      createNewChat: noopAsync,
      archiveChat: noopAsync,
      deleteChat: noopAsync,
      saveDraft: () => undefined,
      setChatAttachments: () => undefined,
      setTarget: () => undefined,
      toggleFavorite: () => undefined,
      pickAttachments: async () => ({ chatId: null, attachments: [] }),
      sendPrompt: async () => true,
      cancelRun: noopAsync,
      decideApproval: noopAsync,
      recoverRun: noopAsync,
      triggerProviderAction: async () => null,
      refreshCapabilities: noopAsync,
      restoreArtifactVersion: async () => true,
      saveArtifactCopy: noopAsync,
      revealArtifact: noopAsync,
      openArtifactExternal: noopAsync,
      openArtifactPreview: () => undefined,
      closeArtifactPreview: () => undefined,
      readArtifactPreview: mockReadArtifactPreview,
      searchFiles: searchFilesSpy,
      openFileInConversation: () => undefined,
      clearRevealTarget: () => undefined,
    };

    render(<StudioFilesView studio={nullScopeController} />);
    await waitFor(() => {
      expect(screen.getByText("No private files yet")).toBeTruthy();
    });
    expect(searchFilesSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(/Select a workspace/i)).toBeNull();
  });

  it("does not starve a typed search query when snapshot.revision increments rapidly", async () => {
    const user = userEvent.setup();
    const searchFilesSpy = vi.fn<StudioController["searchFiles"]>(mockSearchFiles);

    const makeController = (revision: number): StudioController => ({
      enabled: true,
      snapshot: {
        enabled: true,
        revision,
        scope: { accountId: "acct-1", workspaceId: "ws-1" },
        chats: [],
        capabilities: readyCapabilities,
        activeRunIds: [],
        pendingApprovalCount: 0,
        runnerPhase: "ready",
        notice: null,
      },
      selectedChatId: null,
      chatPage: null,
      sidebarTab: "files",
      previewTarget: null,
      revealTarget: null,
      focusComposerToken: 0,
      attachmentsByChat: {},
      target: baseTarget,
      favorites: [],
      stickyEfforts: {},
      notice: null,
      busyAction: false,
      setSidebarTab: () => undefined,
      selectChat: () => undefined,
      createNewChat: noopAsync,
      archiveChat: noopAsync,
      deleteChat: noopAsync,
      saveDraft: () => undefined,
      setChatAttachments: () => undefined,
      setTarget: () => undefined,
      toggleFavorite: () => undefined,
      pickAttachments: async () => ({ chatId: null, attachments: [] }),
      sendPrompt: async () => true,
      cancelRun: noopAsync,
      decideApproval: noopAsync,
      recoverRun: noopAsync,
      triggerProviderAction: async () => null,
      refreshCapabilities: noopAsync,
      restoreArtifactVersion: async () => true,
      saveArtifactCopy: noopAsync,
      revealArtifact: noopAsync,
      openArtifactExternal: noopAsync,
      openArtifactPreview: () => undefined,
      closeArtifactPreview: () => undefined,
      readArtifactPreview: mockReadArtifactPreview,
      searchFiles: searchFilesSpy,
      openFileInConversation: () => undefined,
      clearRevealTarget: () => undefined,
    });

    const { rerender } = render(<StudioFilesView studio={makeController(1)} />);
    expect(await screen.findByText("summary.md")).toBeTruthy();

    const searchInput = screen.getByRole("searchbox", { name: "Search private files" });
    await user.type(searchInput, "cohort");

    // Simulate frequent revision ticks (every 30ms < 90ms debounce) while debounce settles.
    for (let rev = 2; rev <= 6; rev += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      rerender(<StudioFilesView studio={makeController(rev)} />);
    }

    await waitFor(() => {
      expect(searchFilesSpy).toHaveBeenCalledWith("cohort", "all");
    });
    expect(screen.queryByText("forecast.xlsx")).toBeNull();
    expect(screen.getByText("summary.md")).toBeTruthy();
  });

  it("clears persisted composer attachments when switching to Files while sendPrompt is in flight", async () => {
    const user = userEvent.setup();
    let resolveStartRun:
      ((value: Awaited<ReturnType<typeof window.zeke.startStudioRun>>) => void) | null = null;
    const visibleChatCalls: Array<string | null> = [];

    const q4Page: StudioChatPage = {
      revision: 1,
      scope: { accountId: "acct-1", workspaceId: "ws-1" },
      chat: {
        chatId: "chat-q4",
        title: "Q4 Financial Review",
        status: "active",
        workDir: "/studio/work",
        draftText: "",
        lastTarget: baseTarget,
        createdAt: "2026-03-10T10:00:00.000Z",
        updatedAt: "2026-03-15T12:00:00.000Z",
        deletedAt: null,
      },
      messages: [],
      runs: [],
      activitiesByRun: {},
      approvals: [],
      providerSessions: [],
      artifacts: [],
    };

    stubZeke();
    window.zeke = {
      ...window.zeke,
      getStudioSnapshot: async () => ({
        enabled: true,
        revision: 1,
        scope: { accountId: "acct-1", workspaceId: "ws-1" },
        chats: [],
        capabilities: readyCapabilities,
        activeRunIds: [],
        pendingApprovalCount: 0,
        runnerPhase: "ready",
        notice: null,
      }),
      getStudioChatPage: async () => ({ ok: true, data: q4Page }),
      setStudioVisibleChat: async (_acct, _ws, chatId) => {
        visibleChatCalls.push(chatId);
      },
      pickStudioAttachments: async () => ({
        ok: true,
        data: { chatId: "chat-q4", attachments: [sampleAttachment] },
      }),
      startStudioRun: () =>
        new Promise((resolve) => {
          resolveStartRun = resolve;
        }),
      searchStudioFiles: async (req: StudioSearchFilesRequest) =>
        mockSearchFiles(req.query, req.filter),
    };

    render(<RealUseStudioHarness />);
    await user.click(screen.getByRole("button", { name: "Load Q4" }));
    const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Studio",
    });

    await user.click(screen.getByRole("button", { name: "Attach files" }));
    expect(await screen.findByText("source-brief.pdf")).toBeTruthy();

    await user.type(composer, "Analyze attached brief");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => {
      expect(resolveStartRun).not.toBeNull();
    });

    // Switch to Files while startStudioRun is still pending -> visibleChat clears to null.
    await user.click(screen.getByRole("button", { name: "Go Files" }));
    await waitFor(() => {
      expect(visibleChatCalls.at(-1)).toBeNull();
    });

    // Resolve startStudioRun while composer is unmounted.
    resolveStartRun!({
      ok: true,
      data: {
        run: {
          runId: "run-new",
          chatId: "chat-q4",
          userMessageId: "m-u",
          assistantMessageId: null,
          clientRequestId: "req-new",
          status: "queued",
          target: baseTarget,
          origin: "studio",
          parentRunId: null,
          recoveryOfRunId: null,
          providerSessionId: null,
          plan: null,
          errorCode: null,
          errorMessage: null,
          createdAt: "2026-03-15T12:00:00.000Z",
          startedAt: null,
          suspendedAt: null,
          finishedAt: null,
        },
        replayed: false,
      },
    });

    // Returning to chat-q4 must NOT show the already-sent attachment chip!
    await user.click(screen.getByRole("button", { name: "Load Q4" }));
    expect(await screen.findByRole("textbox", { name: "Message Studio" })).toBeTruthy();
    expect(screen.queryByText("source-brief.pdf")).toBeNull();
  });

  it("preserves unsaved text when a send fails after switching to Files while the request is pending", async () => {
    const user = userEvent.setup();
    let persistedDraft = "older draft";
    let resolveStartRun:
      ((value: Awaited<ReturnType<typeof window.zeke.startStudioRun>>) => void) | null = null;

    const q4Page = (): StudioChatPage => ({
      revision: 1,
      scope: { accountId: "acct-1", workspaceId: "ws-1" },
      chat: {
        chatId: "chat-q4",
        title: "Q4 Financial Review",
        status: "active",
        workDir: "/studio/work",
        draftText: persistedDraft,
        lastTarget: baseTarget,
        createdAt: "2026-03-10T10:00:00.000Z",
        updatedAt: "2026-03-15T12:00:00.000Z",
        deletedAt: null,
      },
      messages: [],
      runs: [],
      activitiesByRun: {},
      approvals: [],
      providerSessions: [],
      artifacts: [],
    });

    stubZeke();
    window.zeke = {
      ...window.zeke,
      getStudioSnapshot: async () => ({
        enabled: true,
        revision: 1,
        scope: { accountId: "acct-1", workspaceId: "ws-1" },
        chats: [],
        capabilities: readyCapabilities,
        activeRunIds: [],
        pendingApprovalCount: 0,
        runnerPhase: "ready",
        notice: null,
      }),
      getStudioChatPage: async () => ({ ok: true, data: q4Page() }),
      updateStudioDraft: async (req: StudioUpdateDraftRequest) => {
        persistedDraft = req.draftText;
        return { ok: true, data: q4Page().chat };
      },
      startStudioRun: () =>
        new Promise((resolve) => {
          resolveStartRun = resolve;
        }),
      searchStudioFiles: async (req: StudioSearchFilesRequest) =>
        mockSearchFiles(req.query, req.filter),
    };

    render(<RealUseStudioHarness />);
    await user.click(screen.getByRole("button", { name: "Load Q4" }));
    const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Studio",
    });
    expect(composer.value).toBe("older draft");

    // Edit text and immediately send within the 300ms draft-save debounce window.
    await user.clear(composer);
    await user.type(composer, "Latest prompt that fails off-tab");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => {
      expect(resolveStartRun).not.toBeNull();
    });

    // Switch to Files while `startStudioRun` is still pending (unmounting StudioComposer).
    await user.click(screen.getByRole("button", { name: "Go Files" }));
    expect(await screen.findByText("summary.md")).toBeTruthy();

    // Fail `startStudioRun` while composer is unmounted.
    resolveStartRun!({
      ok: false,
      error: "internal_error",
      message: "Runner temporarily unavailable.",
    });

    await waitFor(() => {
      expect(persistedDraft).toBe("Latest prompt that fails off-tab");
    });

    // Return to chat-q4 -> latest unsent text is preserved intact (not reverted to "older draft").
    await user.click(screen.getByRole("button", { name: "Load Q4" }));
    const restoredComposer = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Studio",
    });
    expect(restoredComposer.value).toBe("Latest prompt that fails off-tab");
  });
});
