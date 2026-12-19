// @vitest-environment jsdom
import type {
  RunnerProviderCapability,
  RunTarget,
  StudioAttachmentRef,
  StudioChat,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioLibrarySearchMatch,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import { studioSnippetCloseSentinel, studioSnippetOpenSentinel } from "@zeke/shared/studioState";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FilePreviewShell } from "../src/renderer/components/file-preview/file-preview-shell.tsx";
import type {
  FilePreviewActions,
  FilePreviewSource,
} from "../src/renderer/components/file-preview/file-preview-types.ts";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioAnswer,
  StudioChatPage,
  StudioLibraryFilePreviewPayload,
  StudioRestoreLibraryFileVersionRequest,
  StudioRestoreLibraryFileVersionResult,
  StudioSnapshot,
} from "../src/studioIpc.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

const scopeA: StudioScope = { accountId: "acct-a", workspaceId: "ws-a" };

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

const baseTarget: RunTarget = {
  providerInstanceId: "claude-code:local",
  provider: "claude-code",
  model: "claude-sonnet-4-6",
  options: { permissionMode: "supervised", reasoningEffort: "medium" },
};

const makeChat = (chatId: string, title: string): StudioChat => ({
  chatId,
  title,
  titleSource: "auto",
  projectId: null,
  status: "active",
  workDir: null,
  draftText: "",
  lastTarget: baseTarget,
  createdAt: "2026-04-01T10:00:00.000Z",
  updatedAt: "2026-04-01T10:05:00.000Z",
  deletedAt: null,
});

const makeChatPage = (
  chat: StudioChat,
  options?: {
    readonly runs?: ReadonlyArray<StudioRun>;
    readonly libraryFiles?: ReadonlyArray<StudioLibraryFile>;
  },
): StudioChatPage => ({
  scope: scopeA,
  chatId: chat.chatId,
  chatRevision: 1,
  chat,
  messages: [
    {
      messageId: `msg-${chat.chatId}`,
      chatId: chat.chatId,
      runId: options?.runs?.[0]?.runId ?? null,
      role: "assistant",
      content: `Reply in ${chat.title}`,
      attachments: [],
      finalized: options?.runs?.[0]?.status !== "running",
      createdAt: "2026-04-01T10:01:00.000Z",
      updatedAt: "2026-04-01T10:01:00.000Z",
    },
  ],
  runs: options?.runs ?? [],
  approvals: [],
  activities: {},
  handoffReceipts: {},
  ...(options?.libraryFiles !== undefined ? { libraryFiles: options.libraryFiles } : {}),
});

const fileSummaryMd: StudioLibraryFile = {
  fileId: "file-summary",
  sourceChatId: "chat-source",
  projectId: null,
  sourceChatTitle: "Q4 Planning",
  origin: "generated",
  relativePath: "summary.md",
  storagePath: "library/file-summary/current/summary.md",
  originalPath: "library/file-summary/original/summary.md",
  displayName: "summary.md",
  mimeType: "text/markdown",
  sizeBytes: 240,
  latestVersionId: "ver-summary-2",
  createdAt: "2026-04-01T10:00:00.000Z",
  updatedAt: "2026-04-02T12:00:00.000Z",
  deletedAt: null,
};

const fileDetachedCsv: StudioLibraryFile = {
  fileId: "file-detached",
  sourceChatId: null,
  projectId: null,
  sourceChatTitle: "Deleted Budget Chat",
  origin: "generated",
  relativePath: "budget.csv",
  storagePath: "library/file-detached/current/budget.csv",
  originalPath: "library/file-detached/original/budget.csv",
  displayName: "budget.csv",
  mimeType: "text/csv",
  sizeBytes: 120,
  latestVersionId: "ver-detached-1",
  createdAt: "2026-04-01T08:00:00.000Z",
  updatedAt: "2026-04-01T09:00:00.000Z",
  deletedAt: null,
};

const fileCodeTs: StudioLibraryFile = {
  fileId: "file-code",
  sourceChatId: "chat-source",
  projectId: null,
  sourceChatTitle: "Q4 Planning",
  origin: "imported",
  relativePath: "config.json",
  storagePath: "library/file-code/current/config.json",
  originalPath: null,
  displayName: "config.json",
  mimeType: "application/json",
  sizeBytes: 90,
  latestVersionId: "ver-code-1",
  createdAt: "2026-04-01T07:00:00.000Z",
  updatedAt: "2026-04-01T07:30:00.000Z",
  deletedAt: null,
};

const fileBinaryZip: StudioLibraryFile = {
  fileId: "file-zip",
  sourceChatId: "chat-source",
  projectId: null,
  sourceChatTitle: "Q4 Planning",
  origin: "attachment",
  relativePath: "archive.zip",
  storagePath: "library/file-zip/current/archive.zip",
  originalPath: null,
  displayName: "archive.zip",
  mimeType: "application/zip",
  sizeBytes: 5120,
  latestVersionId: "ver-zip-1",
  createdAt: "2026-04-01T06:00:00.000Z",
  updatedAt: "2026-04-01T06:00:00.000Z",
  deletedAt: null,
};

const summaryVersions: ReadonlyArray<StudioLibraryFileVersion> = [
  {
    versionId: "ver-summary-2",
    fileId: "file-summary",
    versionNumber: 2,
    runId: "run-2",
    snapshotPath: "library/file-summary/versions/v2.md",
    sha256: "sha-2",
    sizeBytes: 240,
    pinned: false,
    createdAt: "2026-04-02T12:00:00.000Z",
  },
  {
    versionId: "ver-summary-1",
    fileId: "file-summary",
    versionNumber: 1,
    runId: "run-1",
    snapshotPath: "library/file-summary/versions/v1.md",
    sha256: "sha-1",
    sizeBytes: 180,
    pinned: true,
    createdAt: "2026-04-01T10:00:00.000Z",
  },
];

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  vi.restoreAllMocks();
});

describe("Studio M1 PR 12 · File cards, split preview, private search & preserved drafts UI", () => {
  it("renders file cards, handles deleted source chats calmly, shows rename ambiguity banner with restore, and switches versions in split preview", async () => {
    const user = userEvent.setup();
    const chatSource = makeChat("chat-source", "Q4 Planning");
    const restoreMock = vi.fn<
      (
        req: StudioRestoreLibraryFileVersionRequest,
      ) => Promise<StudioAnswer<StudioRestoreLibraryFileVersionResult>>
    >(async () => ({
      ok: true as const,
      data: {
        file: {
          ...fileSummaryMd,
          latestVersionId: "ver-summary-3",
          updatedAt: "2026-04-03T00:00:00.000Z",
        },
        version: {
          ...summaryVersions[0]!,
          versionId: "ver-summary-3",
          versionNumber: 3,
        },
        preservedExternalEditVersion: null,
      },
    }));

    const snapshot: StudioSnapshot = {
      enabled: true,
      scope: scopeA,
      scopeRevision: 1,
      chats: [
        {
          chat: chatSource,
          activeRunStatus: null,
          pendingApprovalCount: 0,
          hasInterruptedRun: false,
        },
      ],
      activeRuns: [],
      pendingApprovals: [],
      capabilities: readyCapabilities,
      runnerPhase: "ready",
      notice: null,
      projects: [],
      archivedChatCount: 0,
      settings: { titleModel: "auto" },
      libraryFiles: [fileSummaryMd, fileDetachedCsv, fileCodeTs, fileBinaryZip],
    };

    const zeke = stubZeke({
      studioSnapshot: snapshot,
      studioHandlers: {
        getStudioChatPage: async () => ({
          ok: true,
          data: makeChatPage(chatSource, { libraryFiles: [fileSummaryMd] }),
        }),
        listStudioLibraryFileVersions: async (req) => ({
          ok: true,
          data: req.fileId === "file-summary" ? summaryVersions : [],
        }),
        restoreStudioLibraryFileVersion: restoreMock,
        readStudioLibraryFilePreview: async (req) => {
          if (req.fileId === "file-summary") {
            const isV1 = req.versionNumber === 1;
            const body = isV1
              ? "# Summary V1\nInitial draft body."
              : "# Summary V2\nLatest executive report.";
            return {
              ok: true,
              data: {
                fileId: "file-summary",
                versionId: isV1 ? "ver-summary-1" : "ver-summary-2",
                versionNumber: isV1 ? 1 : 2,
                isLatest: !isV1,
                displayName: "summary.md",
                relativePath: "summary.md",
                mimeType: "text/markdown",
                sizeBytes: body.length,
                bytes: utf8(body),
              },
            };
          }
          if (req.fileId === "file-detached") {
            const csv = "Item,Amount\nHosting,1200\nSupport,450\n";
            return {
              ok: true,
              data: {
                fileId: "file-detached",
                versionId: "ver-detached-1",
                versionNumber: 1,
                isLatest: true,
                displayName: "budget.csv",
                relativePath: "budget.csv",
                mimeType: "text/csv",
                sizeBytes: csv.length,
                bytes: utf8(csv),
              },
            };
          }
          return {
            ok: true,
            data: {
              fileId: req.fileId,
              versionId: "ver-zip-1",
              versionNumber: 1,
              isLatest: true,
              displayName: "archive.zip",
              relativePath: "archive.zip",
              mimeType: "application/octet-stream",
              sizeBytes: 5120,
              bytes: utf8("PK"),
            },
          };
        },
      },
    });

    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
    await studioStore.getState().actions.loadSnapshot();

    render(
      <div className="flex h-[700px] w-[1200px]">
        <StudioSidebar />
        <StudioPage />
      </div>,
    );

    // Switch sidebar to Files view.
    await user.click(screen.getByRole("button", { name: /^All files/i }));
    await waitFor(() => {
      expect(screen.getByLabelText("File: summary.md")).toBeTruthy();
    });

    // Deleted source chat renders calm "Source conversation deleted" while remaining previewable.
    expect(screen.getByText("Source conversation deleted")).toBeTruthy();
    const detachedCard = screen.getByLabelText("File: budget.csv");
    const detachedButton = detachedCard.querySelector("button[type='button']");
    expect(detachedButton).not.toBeNull();
    if (detachedButton !== null) {
      await user.click(detachedButton);
    }
    await waitFor(() => {
      expect(screen.getByRole("complementary", { name: "Preview of budget.csv" })).toBeTruthy();
      expect(screen.getByText("Hosting")).toBeTruthy();
      expect(screen.getByText("1200")).toBeTruthy();
    });

    // Unsupported binary renders safe fallback card with Open in app / Show in Finder / Save a copy.
    const zipCard = screen.getByLabelText("File: archive.zip");
    const zipButton = zipCard.querySelector("button[type='button']");
    expect(zipButton).not.toBeNull();
    if (zipButton !== null) {
      await user.click(zipButton);
    }
    await waitFor(() => {
      expect(screen.getByText("Preview not available")).toBeTruthy();
    });

    // Emit rename-ambiguity patch -> banner renders with safe "Restore previous version" action.
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: 1,
        nextRevision: 2,
        patches: [
          {
            kind: "library_file_rename_ambiguous",
            fileId: "file-summary",
            expectedName: "summary.md",
            candidateNames: ["summary-a.md", "summary-b.md"],
            message: "Multiple files replaced summary.md outside Zeke.",
          },
        ],
      });
    });
    expect(screen.getByText("External rename needs attention")).toBeTruthy();
    expect(screen.getByText(/summary-a\.md, summary-b\.md/)).toBeTruthy();

    // Preview summary.md -> switches to v1 historical read-only -> restores v1!
    const summaryCard = screen.getByLabelText("File: summary.md");
    const summaryButton = summaryCard.querySelector("button[type='button']");
    expect(summaryButton).not.toBeNull();
    if (summaryButton !== null) {
      await user.click(summaryButton);
    }
    await waitFor(() => {
      expect(screen.getByText("Latest executive report.")).toBeTruthy();
    });

    // Switch preview to historical v1 via store/switcher and verify non-destructive Restore v1 button.
    await act(async () => {
      await studioStore.getState().actions.openFilePreview("file-summary", 1);
    });
    await waitFor(() => {
      expect(screen.getByText("Initial draft body.")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Restore v1" })).toBeTruthy();
    });

    await user.click(screen.getByRole("button", { name: "Restore v1" }));
    await waitFor(() => {
      expect(restoreMock).toHaveBeenCalledWith({
        fileId: "file-summary",
        versionNumber: 1,
        expectedScope: scopeA,
      });
    });
    // Rename ambiguity banner clears after restore.
    expect(screen.queryByText("External rename needs attention")).toBeNull();
    expect(zeke.studioCalls.some((c) => c.name === "readStudioLibraryFilePreview")).toBe(true);
  });

  it("discards stale preview responses and stale search responses, and searches cleanly while a chat is actively streaming", async () => {
    const user = userEvent.setup();
    const chatStream = makeChat("chat-stream", "Live Run Chat");
    const activeRun: StudioRun = {
      runId: "run-live",
      chatId: chatStream.chatId,
      userMessageId: "msg-u1",
      assistantMessageId: `msg-${chatStream.chatId}`,
      clientRequestId: "req-live",
      requestHash: "hash-live",
      target: baseTarget,
      origin: "studio",
      parentRunId: null,
      recoveryOfRunId: null,
      providerSessionId: null,
      status: "running",
      plan: null,
      errorCode: null,
      errorMessage: null,
      createdAt: "2026-04-01T10:00:00.000Z",
      startedAt: "2026-04-01T10:00:01.000Z",
      finishedAt: null,
      suspendedAt: null,
    };

    const slowPreviewA = deferred<StudioAnswer<StudioLibraryFilePreviewPayload>>();
    const slowSearchAlpha = deferred<StudioAnswer<ReadonlyArray<StudioLibrarySearchMatch>>>();

    stubZeke({
      studioSnapshot: {
        enabled: true,
        scope: scopeA,
        scopeRevision: 1,
        chats: [
          {
            chat: chatStream,
            activeRunStatus: "running",
            pendingApprovalCount: 0,
            hasInterruptedRun: false,
          },
        ],
        activeRuns: [activeRun],
        pendingApprovals: [],
        capabilities: readyCapabilities,
        runnerPhase: "ready",
        notice: null,
        projects: [],
        archivedChatCount: 0,
        settings: { titleModel: "auto" },
        libraryFiles: [fileSummaryMd, fileCodeTs],
      },
      studioHandlers: {
        getStudioChatPage: async () => ({
          ok: true,
          data: makeChatPage(chatStream, { runs: [activeRun] }),
        }),
        readStudioLibraryFilePreview: (req) => {
          if (req.fileId === "file-summary") {
            return slowPreviewA.promise;
          }
          const jsonText = '{"service":"studio-fast"}';
          return Promise.resolve({
            ok: true,
            data: {
              fileId: "file-code",
              versionId: "ver-code-1",
              versionNumber: 1,
              isLatest: true,
              displayName: "config.json",
              relativePath: "config.json",
              mimeType: "application/json",
              sizeBytes: jsonText.length,
              bytes: utf8(jsonText),
            },
          });
        },
        searchStudioLibraryFiles: (req) => {
          if (req.query === "alpha") {
            return slowSearchAlpha.promise;
          }
          return Promise.resolve({
            ok: true,
            data: [
              {
                fileId: "file-code",
                sourceChatId: "chat-source",
                sourceChatTitle: "Q4 Planning",
                displayName: "config.json",
                relativePath: "config.json",
                snippet: `Matched ${studioSnippetOpenSentinel}beta${studioSnippetCloseSentinel} [literal]`,
              },
            ],
          });
        },
      },
    });

    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
    await studioStore.getState().actions.loadSnapshot();
    await studioStore.getState().actions.selectChat(chatStream.chatId);

    render(
      <div className="flex h-[700px] w-[1200px]">
        <StudioSidebar />
        <StudioPage />
      </div>,
    );

    // Switch to Files view while chatStream is actively receiving streaming text_delta patches.
    await user.click(screen.getByRole("button", { name: /^All files/i }));
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: `chat:${chatStream.chatId}`,
        baseRevision: 1,
        nextRevision: 2,
        patches: [
          {
            kind: "text_delta",
            chatId: chatStream.chatId,
            runId: activeRun.runId,
            messageId: `msg-${chatStream.chatId}`,
            delta: " + live streaming token",
            createdAt: "2026-04-01T10:02:00.000Z",
          },
        ],
      });
    });

    // Stale preview race: start slow preview for summary.md, then immediately open config.json.
    const slowOpenPromise = studioStore.getState().actions.openFilePreview("file-summary", null);
    await studioStore.getState().actions.openFilePreview("file-code", null);
    await waitFor(() => {
      expect(screen.getByText('{"service":"studio-fast"}')).toBeTruthy();
    });

    // Resolve slow preview for summary.md AFTER config.json is active -> MUST be discarded!
    slowPreviewA.resolve({
      ok: true,
      data: {
        fileId: "file-summary",
        versionId: "ver-summary-2",
        versionNumber: 2,
        isLatest: true,
        displayName: "summary.md",
        relativePath: "summary.md",
        mimeType: "text/markdown",
        sizeBytes: 18,
        bytes: utf8("STALE SUMMARY BODY"),
      },
    });
    await slowOpenPromise;
    expect(screen.getByText('{"service":"studio-fast"}')).toBeTruthy();
    expect(screen.queryByText("STALE SUMMARY BODY")).toBeNull();

    // Stale search race: start slow search "alpha", then run fast search "beta".
    studioStore.getState().actions.setFileSearchQuery("alpha");
    const slowSearch = studioStore.getState().actions.searchLibraryFiles("alpha", "all");
    studioStore.getState().actions.setFileSearchQuery("beta");
    await studioStore.getState().actions.searchLibraryFiles("beta", "all");

    await waitFor(() => {
      const mark = screen.getByText("beta");
      expect(mark.tagName).toBe("MARK");
      expect(screen.getByText(/\[literal\]/)).toBeTruthy();
    });

    // Resolve stale "alpha" search -> MUST NOT clobber "beta" results!
    slowSearchAlpha.resolve({
      ok: true,
      data: [
        {
          fileId: "file-summary",
          sourceChatId: "chat-source",
          sourceChatTitle: "Q4 Planning",
          displayName: "summary.md",
          relativePath: "summary.md",
          snippet: "STALE ALPHA HIT",
        },
      ],
    });
    await slowSearch;
    expect(screen.queryByText("STALE ALPHA HIT")).toBeNull();
    expect(screen.getByText("beta").tagName).toBe("MARK");

    // Filter chips: clicking Code shows config.json; clicking PDFs shows empty state with Clear filters.
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    await user.click(screen.getByRole("button", { name: "Code" }));
    expect(screen.getByLabelText("File: config.json")).toBeTruthy();
    expect(screen.queryByLabelText("File: summary.md")).toBeNull();

    await user.click(screen.getByRole("button", { name: "PDFs" }));
    expect(screen.getByText("No matching files")).toBeTruthy();
  });

  it("preserves per-chat drafts and pending attachments across Chats <-> Files <-> Preview <-> Open source chat navigation", async () => {
    const user = userEvent.setup();
    const chatDraft = makeChat("chat-draft", "Draft Work");
    const chatSource = makeChat("chat-source", "Q4 Planning");
    const pendingAtt: StudioAttachmentRef = {
      fileId: "file-att-1",
      name: "brief.pdf",
      relativePath: "library/file-att-1/current/brief.pdf",
      mimeType: "application/pdf",
      sizeBytes: 1024,
    };

    stubZeke({
      studioSnapshot: {
        enabled: true,
        scope: scopeA,
        scopeRevision: 1,
        chats: [
          {
            chat: chatDraft,
            activeRunStatus: null,
            pendingApprovalCount: 0,
            hasInterruptedRun: false,
          },
          {
            chat: chatSource,
            activeRunStatus: null,
            pendingApprovalCount: 0,
            hasInterruptedRun: false,
          },
        ],
        activeRuns: [],
        pendingApprovals: [],
        capabilities: readyCapabilities,
        runnerPhase: "ready",
        notice: null,
        projects: [],
        archivedChatCount: 0,
        settings: { titleModel: "auto" },
        libraryFiles: [fileSummaryMd],
      },
      studioHandlers: {
        getStudioChatPage: async (chatId) => ({
          ok: true,
          data: makeChatPage(chatId === "chat-draft" ? chatDraft : chatSource),
        }),
        pickStudioAttachments: async () => ({
          ok: true,
          data: [pendingAtt],
        }),
        readStudioLibraryFilePreview: async () => ({
          ok: true,
          data: {
            fileId: "file-summary",
            versionId: "ver-summary-2",
            versionNumber: 2,
            isLatest: true,
            displayName: "summary.md",
            relativePath: "summary.md",
            mimeType: "text/markdown",
            sizeBytes: 16,
            bytes: utf8("# Keep My Draft"),
          },
        }),
      },
    });

    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
    await studioStore.getState().actions.loadSnapshot();
    await studioStore.getState().actions.selectChat("chat-draft");

    render(
      <div className="flex h-[700px] w-[1200px]">
        <StudioSidebar />
        <StudioPage />
      </div>,
    );

    // Type draft + attach pending file in chat-draft.
    const composer = screen.getByLabelText("Message Studio");
    await user.type(composer, "Unsent important prompt");
    await act(async () => {
      await studioStore.getState().actions.pickAttachments();
    });
    expect(screen.getByText("brief.pdf")).toBeTruthy();

    // Switch to Files, open preview, then click "Open source chat" -> lands in chat-source.
    await user.click(screen.getByRole("button", { name: /^All files/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Open source chat" })).toBeTruthy();
    });
    await user.click(screen.getByRole("button", { name: "Open source chat" }));

    await waitFor(() => {
      expect(studioStore.getState().selectedChatId).toBe("chat-source");
      expect(studioStore.getState().activeView).toBe("chats");
      expect(screen.getByText("Keep My Draft")).toBeTruthy();
    });

    // Return to chat-draft -> BOTH draft text AND pending attachment survived intact!
    await user.click(screen.getByRole("button", { name: "Draft Work" }));
    await waitFor(() => {
      const restoredComposer = screen.getByLabelText<HTMLTextAreaElement>("Message Studio");
      expect(restoredComposer.value).toBe("Unsent important prompt");
      expect(screen.getByText("brief.pdf")).toBeTruthy();
    });
  });

  it("switches FilePreviewShell into compact overlay layout on narrow viewports and renders SVG safely as source text", async () => {
    let resizeCallback:
      ((entries: ReadonlyArray<{ contentRect: { width: number } }>) => void) | null = null;
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      constructor(cb: (entries: ReadonlyArray<{ contentRect: { width: number } }>) => void) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    try {
      const svgText = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
      const source: FilePreviewSource = {
        id: "svg-1",
        displayName: "diagram.svg",
        subtitlePath: "diagram.svg",
        mimeType: "application/octet-stream",
        sizeBytes: svgText.length,
        loaded: {
          status: "ready",
          bytes: utf8(svgText),
          sizeBytes: svgText.length,
          mimeType: "application/octet-stream",
        },
      };
      const actions: FilePreviewActions = {
        onClose: vi.fn<() => void>(),
      };

      const { container } = render(
        <div className="relative flex h-[600px] w-[520px]">
          <FilePreviewShell source={source} actions={actions} />
        </div>,
      );

      // SVG renders safely inside <pre><code> text, NEVER injected as executable <svg>/<script>.
      expect(screen.getByText(svgText)).toBeTruthy();
      expect(container.querySelector("script")).toBeNull();

      const aside = screen.getByRole("complementary", { name: "Preview of diagram.svg" });
      expect(aside.getAttribute("data-preview-layout")).toBe("split");

      // Narrow container (< 680px) switches to compact overlay presentation.
      act(() => {
        resizeCallback?.([{ contentRect: { width: 520 } }]);
      });
      expect(aside.getAttribute("data-preview-layout")).toBe("compact");

      // Widening back (> 680px) restores split pane presentation.
      act(() => {
        resizeCallback?.([{ contentRect: { width: 1080 } }]);
      });
      expect(aside.getAttribute("data-preview-layout")).toBe("split");

      // Escape does not close FilePreviewShell while an open menu/dialog is present.
      const fakeMenu = document.createElement("div");
      fakeMenu.setAttribute("role", "menu");
      document.body.appendChild(fakeMenu);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(actions.onClose).not.toHaveBeenCalled();
      fakeMenu.remove();

      // Escape closes FilePreviewShell once no menu/dialog is open.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(actions.onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal("ResizeObserver", OriginalResizeObserver);
    }
  });

  it("evicts preview and search state on scope_changed, auto-refreshes live preview on version advance, and closes preview/prunes search on soft-delete", async () => {
    let previewReadCount = 0;
    let versionListCalls = 0;
    const slowPreResetPreview = deferred<StudioAnswer<StudioLibraryFilePreviewPayload>>();
    const slowInitialLivePreview = deferred<StudioAnswer<StudioLibraryFilePreviewPayload>>();

    stubZeke({
      studioSnapshot: {
        enabled: true,
        scope: scopeA,
        scopeRevision: 1,
        chats: [],
        activeRuns: [],
        pendingApprovals: [],
        capabilities: readyCapabilities,
        runnerPhase: "ready",
        notice: null,
        projects: [],
        archivedChatCount: 0,
        settings: { titleModel: "auto" },
        libraryFiles: [fileSummaryMd, fileCodeTs],
      },
      studioHandlers: {
        listStudioLibraryFileVersions: async () => {
          versionListCalls += 1;
          const activeLatest =
            studioStore.getState().libraryFiles.find((f) => f.fileId === "file-summary")
              ?.latestVersionId ?? "ver-summary-2";
          const head = summaryVersions[0];
          return {
            ok: true,
            data:
              head !== undefined && head.versionId !== activeLatest
                ? [{ ...head, versionId: activeLatest, versionNumber: 4 }, ...summaryVersions]
                : summaryVersions,
          };
        },
        readStudioLibraryFilePreview: (req) => {
          previewReadCount += 1;
          if (req.fileId === "file-code") {
            return slowPreResetPreview.promise;
          }
          if (previewReadCount === 1) {
            return slowInitialLivePreview.promise;
          }
          const isHistorical = req.versionNumber === 1;
          const versionId = isHistorical ? "ver-summary-1" : "ver-summary-3";
          const body = isHistorical ? "V1 BODY" : "V3 REFRESHED BODY";
          return Promise.resolve({
            ok: true,
            data: {
              fileId: "file-summary",
              versionId,
              versionNumber: isHistorical ? 1 : 3,
              isLatest: !isHistorical,
              displayName: "summary.md",
              relativePath: "summary.md",
              mimeType: "text/markdown",
              sizeBytes: body.length,
              bytes: utf8(body),
            },
          });
        },
        searchStudioLibraryFiles: async () => ({
          ok: true,
          data: [
            {
              fileId: "file-summary",
              sourceChatId: "chat-source",
              sourceChatTitle: "Q4 Planning",
              displayName: "summary.md",
              relativePath: "summary.md",
              snippet: "Matched summary",
            },
            {
              fileId: "file-code",
              sourceChatId: "chat-source",
              sourceChatTitle: "Q4 Planning",
              displayName: "config.json",
              relativePath: "config.json",
              snippet: "Matched config",
            },
          ],
        }),
      },
    });

    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
    await studioStore.getState().actions.loadSnapshot();
    const initialLiveLoad = studioStore.getState().actions.openFilePreview("file-summary", null);
    await studioStore.getState().actions.searchLibraryFiles("Matched", "all");
    expect(studioStore.getState().fileSearchResults?.length).toBe(2);

    const emitSummaryPatch = (baseRevision: number, patch: Partial<typeof fileSummaryMd>) => {
      act(() => {
        studioStore.getState().actions.applyChangedEvent({
          accountId: scopeA.accountId,
          workspaceId: scopeA.workspaceId,
          stream: "scope",
          baseRevision,
          nextRevision: baseRevision + 1,
          patches: [{ kind: "library_file_upserted", file: { ...fileSummaryMd, ...patch } }],
        });
      });
    };

    // 1a. Version advance while live preview load is IN FLIGHT triggers automatic reload to latest.
    emitSummaryPatch(1, {
      latestVersionId: "ver-summary-3",
      updatedAt: "2026-04-03T01:00:00.000Z",
    });
    slowInitialLivePreview.resolve({
      ok: true,
      data: {
        fileId: "file-summary",
        versionId: "ver-summary-2",
        versionNumber: 2,
        isLatest: true,
        displayName: "summary.md",
        relativePath: "summary.md",
        mimeType: "text/markdown",
        sizeBytes: 7,
        bytes: utf8("V2 BODY"),
      },
    });
    await initialLiveLoad;
    await waitFor(() => {
      const ps = studioStore.getState().previewState;
      expect(ps.status === "ready" ? ps.payload.versionId : null).toBe("ver-summary-3");
    });

    // 1b. Historical preview stays on v1 on version advance and reloads cached versions so menu persists.
    await studioStore.getState().actions.openFilePreview("file-summary", 1);
    const callsBeforeAdvance = versionListCalls;
    emitSummaryPatch(2, {
      latestVersionId: "ver-summary-4",
      updatedAt: "2026-04-03T01:30:00.000Z",
    });
    await waitFor(() => {
      expect(versionListCalls).toBeGreaterThan(callsBeforeAdvance);
      expect(studioStore.getState().fileVersionsById["file-summary"]?.length).toBeGreaterThan(0);
    });

    // 2. Soft-delete patch closes preview and prunes deleted file from fileSearchResults.
    emitSummaryPatch(3, { deletedAt: "2026-04-03T02:00:00.000Z" });
    expect(studioStore.getState().previewTarget).toBeNull();
    expect(studioStore.getState().previewState.status).toBe("idle");
    expect(studioStore.getState().fileSearchResults?.map((m) => m.fileId)).toEqual(["file-code"]);

    // 3. Same-scope `scope_changed` invalidation evicts preview/search (including query) and drops stale in-flight preview.
    studioStore.getState().actions.setFileSearchQuery("Matched");
    const inflightBeforeReset = studioStore.getState().actions.openFilePreview("file-code", null);
    act(() => {
      studioStore.getState().actions.applyInvalidatedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: 0,
        nextRevision: 0,
        reason: "scope_changed",
      });
    });
    expect(studioStore.getState().previewTarget).toBeNull();
    expect(studioStore.getState().previewState.status).toBe("idle");
    expect(studioStore.getState().fileSearchQuery).toBe("");
    expect(studioStore.getState().fileSearchResults).toBeNull();

    slowPreResetPreview.resolve({
      ok: true,
      data: {
        fileId: "file-code",
        versionId: "ver-code-1",
        versionNumber: 1,
        isLatest: true,
        displayName: "config.json",
        relativePath: "config.json",
        mimeType: "application/json",
        sizeBytes: 2,
        bytes: utf8("{}"),
      },
    });
    await inflightBeforeReset;
    expect(studioStore.getState().previewTarget).toBeNull();
    expect(studioStore.getState().previewState.status).toBe("idle");
  });
});
