// @vitest-environment jsdom
import type {
  RunnerProviderCapability,
  StudioProject,
  RunTarget,
  StudioAttachmentRef,
  StudioChat,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioLibrarySearchMatch,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import {
  studioSnippetCloseSentinel,
  studioSnippetOpenSentinel,
  topLevelStudioChatPlace,
} from "@zeke/shared/studioState";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import type { FakeStudioOptions } from "./fakeStudio.ts";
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
  ...topLevelStudioChatPlace,
  projectId: null,
  codebaseId: null,
  executionMode: "project_only" as const,
  worktreePath: null,
  worktreeBranch: null,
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

const allFilesTab = () =>
  within(screen.getByRole("navigation", { name: "Studio views" })).getByRole("button", {
    name: /^Files/,
  });

describe("Studio M1 PR 12 · File cards, split preview, private search & preserved drafts UI", () => {
  it("renders file cards, handles deleted source chats calmly, shows rename ambiguity banner with restore, and shows no version chrome in split preview", async () => {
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
      codebases: [],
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
    await user.click(allFilesTab());
    await waitFor(() => {
      expect(screen.getByLabelText("File: summary.md")).toBeTruthy();
    });

    // Deleted source chat renders calm "Its thread was deleted" while remaining previewable.
    expect(screen.getByText("Its thread was deleted")).toBeTruthy();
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

    // Preview summary.md: its header shows no revision number and no version picker.
    const summaryCard = screen.getByLabelText("File: summary.md");
    const summaryButton = summaryCard.querySelector("button[type='button']");
    expect(summaryButton).not.toBeNull();
    if (summaryButton !== null) {
      await user.click(summaryButton);
    }
    await waitFor(() => {
      expect(screen.getByText("Latest executive report.")).toBeTruthy();
    });
    const preview = screen.getByRole("complementary", { name: "Preview of summary.md" });
    expect(preview.textContent).not.toMatch(/\bv\d/);
    expect(within(preview).queryByRole("button", { name: /Version history/ })).toBeNull();
    expect(within(preview).queryByRole("button", { name: /^Restore v/ })).toBeNull();

    // The rename banner puts the latest saved copy back where the file was.
    await user.click(within(summaryCard).getByRole("button", { name: "Restore saved copy" }));
    await waitFor(() => {
      expect(restoreMock).toHaveBeenCalledWith({
        fileId: "file-summary",
        versionNumber: summaryVersions[0]!.versionNumber,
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
        codebases: [],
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
    await user.click(allFilesTab());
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
        codebases: [],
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

    // Switch to Files, open preview, then click "Open its thread" -> lands in chat-source.
    await user.click(allFilesTab());
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Open its thread" })).toBeTruthy();
    });
    await user.click(screen.getByRole("button", { name: "Open its thread" }));

    await waitFor(() => {
      expect(studioStore.getState().selectedChatId).toBe("chat-source");
      expect(studioStore.getState().activeView).toBe("chats");
      expect(screen.getByRole("heading", { level: 1, name: "Keep My Draft" })).toBeTruthy();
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
        codebases: [],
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

const q3Project: StudioProject = {
  projectId: "proj-q3",
  name: "Q3 Board Prep",
  tintIndex: 2,
  instructions: "",
  createdAt: "2026-04-01T00:00:00.000Z",
  updatedAt: "2026-04-01T00:00:00.000Z",
  archivedAt: null,
};

const nativeFile = (
  fileId: string,
  relativePath: string,
  overrides: Partial<StudioLibraryFile> = {},
): StudioLibraryFile => ({
  fileId,
  sourceChatId: "chat-source",
  projectId: null,
  sourceChatTitle: "Q4 Planning",
  origin: "generated",
  relativePath,
  storagePath: `library/${fileId}/current/${relativePath}`,
  originalPath: null,
  displayName: relativePath,
  mimeType: "application/json",
  sizeBytes: 2048,
  latestVersionId: `${fileId}-v1`,
  createdAt: "2026-04-01T10:00:00.000Z",
  updatedAt: "2026-04-02T10:00:00.000Z",
  deletedAt: null,
  ...overrides,
});

const deckFile = nativeFile("file-deck", "q3-board-deck.slides.json", { projectId: "proj-q3" });
const modelFile = nativeFile("file-model", "enterprise_variance_model.sheets.json");
const briefFile = nativeFile("file-brief", "launch-brief.doc.json", {
  displayName: "Launch brief.doc.json",
});
const reportPdf = nativeFile("file-report", "reports/q3-report.pdf", {
  displayName: "q3-report.pdf",
  mimeType: "application/pdf",
});

const nativeSuffixes = [".slides.json", ".sheets.json", ".doc.json"];
const expectNoNativeSuffix = (text: string | null) => {
  for (const suffix of nativeSuffixes) {
    expect(text ?? "").not.toContain(suffix);
  }
};

const snapshotWithFiles = (
  libraryFiles: ReadonlyArray<StudioLibraryFile>,
  options: {
    readonly chats?: ReadonlyArray<StudioChat>;
    readonly activeRuns?: ReadonlyArray<StudioRun>;
  } = {},
): StudioSnapshot => ({
  enabled: true,
  scope: scopeA,
  scopeRevision: 1,
  chats: (options.chats ?? []).map((chat) => ({
    chat,
    activeRunStatus: options.activeRuns?.find((run) => run.chatId === chat.chatId)?.status ?? null,
    pendingApprovalCount: 0,
    hasInterruptedRun: false,
  })),
  activeRuns: options.activeRuns ?? [],
  pendingApprovals: [],
  capabilities: readyCapabilities,
  runnerPhase: "ready",
  notice: null,
  projects: [q3Project],
  codebases: [],
  archivedChatCount: 0,
  settings: { titleModel: "auto" },
  libraryFiles,
});

const makeRun = (runId: string, chatId: string, status: StudioRun["status"]): StudioRun => ({
  runId,
  chatId,
  userMessageId: `msg-u-${runId}`,
  assistantMessageId: `msg-${chatId}`,
  clientRequestId: `req-${runId}`,
  requestHash: `hash-${runId}`,
  target: baseTarget,
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status,
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: "2026-04-01T10:00:00.000Z",
  startedAt: "2026-04-01T10:00:01.000Z",
  finishedAt: status === "running" ? null : "2026-04-01T10:02:00.000Z",
  suspendedAt: null,
});

const markdownPreview = (
  fileId: string,
  displayName: string,
  body: string,
): StudioAnswer<StudioLibraryFilePreviewPayload> => ({
  ok: true,
  data: {
    fileId,
    versionId: `${fileId}-v1`,
    versionNumber: 1,
    isLatest: true,
    displayName,
    relativePath: displayName,
    mimeType: "text/markdown",
    sizeBytes: body.length,
    bytes: utf8(body),
  },
});

const modKey = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)
  ? { metaKey: true }
  : { ctrlKey: true };

const mountStudio = async (
  snapshot: StudioSnapshot,
  handlers: FakeStudioOptions["studioHandlers"] = {},
) => {
  const zeke = stubZeke({ studioSnapshot: snapshot, studioHandlers: handlers });
  studioStore.getState().actions.setScope(scopeA);
  studioStore.getState().actions.setVisible(true);
  await studioStore.getState().actions.loadSnapshot();
  const user = userEvent.setup();
  render(
    <div className="flex h-[700px] w-[1200px]">
      <StudioSidebar />
      <StudioPage />
    </div>,
  );
  return { zeke, user };
};

describe("Studio PR 4 · native names, All files rows, inline artifacts and focus mode", () => {
  it("lists every file as a scannable row with human titles, never a .slides.json, .sheets.json or .doc.json name", async () => {
    const { user } = await mountStudio(
      snapshotWithFiles([deckFile, modelFile, briefFile, reportPdf]),
    );
    await user.click(allFilesTab());
    const list = await screen.findByRole("list", { name: "Private files list" });

    const deckRow = within(list).getByRole("article", { name: "File: Q3 Board Deck" });
    expect(
      within(list).getByRole("article", { name: "File: Enterprise Variance Model" }),
    ).toBeTruthy();
    expect(within(list).getByRole("article", { name: "File: Launch brief" })).toBeTruthy();
    // Other files keep their own names.
    expect(within(list).getByRole("article", { name: "File: q3-report.pdf" })).toBeTruthy();
    // Neither titles nor the suppressed relative paths leak a Studio suffix.
    expectNoNativeSuffix(list.textContent);

    // Kind, project badge and source chat on the deck's row.
    expect(deckRow.textContent).toContain("Slides");
    expect(deckRow.querySelector("[data-studio-file-project]")?.textContent).toContain(
      "Q3 Board Prep",
    );
    expect(within(deckRow).getByRole("button", { name: "Open its thread" })).toBeTruthy();
    expect(
      within(deckRow).getByRole("button", { name: "New thread with Q3 Board Deck" }),
    ).toBeTruthy();
  });

  it.each([
    ["q3.slides.json", ["PowerPoint.pptx", "PDF.pdf"]],
    ["q3.sheets.json", ["Excel.xlsx", "CSV.csvOne sheet, values only"]],
    ["q3.doc.json", ["Word.docx", "PDF.pdf", "Markdown.mdPictures become their descriptions"]],
    ["q3.board.json", ["Picture.png", "PDF.pdf"]],
  ])(
    "offers %s in its own formats only, in its row and where it cannot be shown",
    async (name, formats) => {
      const { zeke, user } = await mountStudio(snapshotWithFiles([nativeFile("file-own", name)]), {
        readStudioLibraryFilePreview: async () => ({
          ok: false,
          error: "invalid_state",
          message: "This file could not be read.",
        }),
        saveStudioDocumentExport: async () => ({
          ok: true,
          data: { saved: true, fileName: "Q3.pdf", warnings: ["1 picture is missing."] },
        }),
      });
      await user.click(allFilesTab());
      await user.click(await screen.findByRole("button", { name: "Actions for Q3" }));
      expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
        ...formats,
        "Move to project",
        "Delete",
      ]);
      await user.click(
        screen.getByRole("menuitem", { name: new RegExp(`^${formats[0]!.split(".")[0]}`) }),
      );
      await waitFor(() =>
        expect(
          zeke.studioCalls.find((call) => call.name === "saveStudioDocumentExport")?.args[0],
        ).toEqual({
          fileId: "file-own",
          format: formats[0]!.split(".")[1],
          expectedScope: scopeA,
        }),
      );
      expect(await screen.findByText(/1 picture is missing\./)).toBeTruthy();

      await user.click(screen.getByRole("button", { name: "Q3" }));
      const preview = await screen.findByRole("complementary", { name: "Preview of Q3" });
      await within(preview).findByText("This file could not be read.");
      expect(
        within(preview).queryByRole("button", { name: /Open in app|Show in Finder|Save/ }),
      ).toBeNull();
      for (const button of within(preview).getAllByRole("button", { name: "Download" })) {
        await user.click(button);
        expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(
          formats,
        );
        await user.keyboard("{Escape}");
      }
      expectNoNativeSuffix(document.body.textContent);
    },
  );

  it("offers open, show and save for a file that is not Zeke's own", async () => {
    const { user } = await mountStudio(snapshotWithFiles([reportPdf]));
    await user.click(allFilesTab());
    await user.click(await screen.findByRole("button", { name: "Actions for q3-report.pdf" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Open in app",
      "Show in Finder",
      "Save a copy",
      "Move to project",
      "Delete",
    ]);
  });

  it("offers download, move and delete in a row's ··· menu, and no version history", async () => {
    const { zeke, user } = await mountStudio(snapshotWithFiles([deckFile, modelFile]), {
      listStudioLibraryFileVersions: async (req) => ({
        ok: true,
        data: [
          {
            versionId: `${req.fileId}-v1`,
            fileId: req.fileId,
            versionNumber: 2,
            runId: null,
            snapshotPath: "v2",
            sha256: "sha-2",
            sizeBytes: 2048,
            pinned: false,
            createdAt: "2026-04-02T10:00:00.000Z",
          },
          {
            versionId: `${req.fileId}-v0`,
            fileId: req.fileId,
            versionNumber: 1,
            runId: null,
            snapshotPath: "v1",
            sha256: "sha-1",
            sizeBytes: 1024,
            pinned: true,
            createdAt: "2026-04-01T10:00:00.000Z",
          },
        ],
      }),
    });
    await user.click(allFilesTab());

    await user.click(
      await screen.findByRole("button", { name: "Actions for Enterprise Variance Model" }),
    );
    for (const name of [/^Excel/, /^CSV/, "Delete"]) {
      expect(await screen.findByRole("menuitem", { name })).toBeTruthy();
    }
    // No version history: earlier states are silent checkpoints an agent brings back.
    expect(screen.queryByRole("menuitem", { name: "Version history" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /^v\d/ })).toBeNull();
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Actions for Enterprise Variance Model" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to project" }));
    await user.click(await screen.findByRole("menuitem", { name: "Q3 Board Prep" }));
    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "moveStudioFileToProject")?.args[0],
      ).toMatchObject({ fileId: "file-model", projectId: "proj-q3" }),
    );

    await user.click(screen.getByRole("button", { name: "Actions for Q3 Board Deck" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Delete “Q3 Board Deck”?" });
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "deleteStudioLibraryFile")?.args[0],
      ).toMatchObject({ fileId: "file-deck" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("article", { name: "File: Q3 Board Deck" })).toBeNull(),
    );
  });

  it("filters by project, imports into the library only, and starts a new doc, deck or sheet", async () => {
    const created: Array<string> = [];
    const { zeke, user } = await mountStudio(snapshotWithFiles([deckFile, modelFile, reportPdf]), {
      createStudioDocument: async (req) => {
        created.push(req.kind);
        return { ok: false, error: "storage_error", message: "Not in this test." };
      },
    });
    await user.click(allFilesTab());
    const list = await screen.findByRole("list", { name: "Private files list" });
    expect(within(list).getAllByRole("article")).toHaveLength(3);

    await user.click(screen.getByRole("button", { name: "Show files from: All projects" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Q3 Board Prep" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Private files list" }))
          .getAllByRole("article")
          .map((row) => row.getAttribute("aria-label")),
      ).toEqual(["File: Q3 Board Deck"]),
    );

    await user.click(screen.getByRole("button", { name: "Show files from: Q3 Board Prep" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "No project" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Private files list" }))
          .getAllByRole("article")
          .map((row) => row.getAttribute("aria-label") ?? "")
          .toSorted((a, b) => a.localeCompare(b)),
      ).toEqual(["File: Enterprise Variance Model", "File: q3-report.pdf"]),
    );

    // Import goes to the library alone: no chat, no message draft.
    await user.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() =>
      expect(
        zeke.studioCalls.find((c) => c.name === "pickStudioAttachments")?.args[0],
      ).toMatchObject({ chatId: null }),
    );
    expect(studioStore.getState().pendingAttachmentsByChat).toEqual({});

    await user.click(screen.getByRole("button", { name: "New doc" }));
    await user.click(screen.getByRole("button", { name: "More new files" }));
    await user.click(await screen.findByRole("menuitem", { name: "New slides deck" }));
    await user.click(screen.getByRole("button", { name: "More new files" }));
    await user.click(await screen.findByRole("menuitem", { name: "New sheet" }));
    await waitFor(() => expect(created).toEqual(["doc", "slides", "sheets"]));
  });

  it("shows the files a run made as cards in its turn, and adds one the moment the run makes it", async () => {
    const chat = makeChat("chat-source", "Q4 Planning");
    const run = makeRun("run-1", chat.chatId, "completed");
    const { user } = await mountStudio(
      snapshotWithFiles([deckFile, modelFile], { chats: [chat] }),
      {
        getStudioChatPage: async () => ({
          ok: true,
          data: {
            ...makeChatPage(chat, { runs: [run], libraryFiles: [deckFile, modelFile] }),
            filesByRun: { [run.runId]: [deckFile] },
          },
        }),
        readStudioLibraryFilePreview: async (req) =>
          markdownPreview(req.fileId, "deck.md", "# Deck"),
      },
    );
    await user.click(screen.getByRole("button", { name: "Q4 Planning" }));

    const turn = await screen.findByRole("article", { name: "Studio response" });
    const cards = await within(turn).findByRole("list", { name: "Files from this turn" });
    const deckCard = within(cards).getByRole("button", { name: "Open slides, Q3 Board Deck" });
    expect(deckCard.textContent).toContain("Slides");
    // A Studio document reads as its kind and when it was updated: no size, no revision.
    expect(deckCard.textContent).toContain("Updated");
    expect(deckCard.textContent).not.toContain("KB");
    expect(deckCard.textContent).not.toMatch(/\bv\d/);
    expectNoNativeSuffix(turn.textContent);
    // A 1px card: no coloured left stripe.
    expect(deckCard.className).not.toMatch(/border-l-(?!0)/);

    // A version the run commits shows up live, without a reload.
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: `chat:${chat.chatId}`,
        baseRevision: 1,
        nextRevision: 2,
        patches: [{ kind: "library_file_upserted", file: modelFile, runId: run.runId }],
      });
    });
    expect(
      await within(turn).findByRole("button", { name: "Open sheet, Enterprise Variance Model" }),
    ).toBeTruthy();

    await user.click(deckCard);
    await waitFor(() =>
      expect(studioStore.getState().previewTarget).toEqual({
        fileId: "file-deck",
        versionNumber: null,
      }),
    );
  });

  it("expands a preview over the chat, keeps the run going with its scanner, and comes back with Escape, ⌘\\ or Ask Studio", async () => {
    const chat = makeChat("chat-source", "Q4 Planning");
    const run = makeRun("run-live", chat.chatId, "running");
    const summary = nativeFile("file-notes", "notes.md", { mimeType: "text/markdown" });
    const { user } = await mountStudio(
      snapshotWithFiles([summary], { chats: [chat], activeRuns: [run] }),
      {
        getStudioChatPage: async () => ({
          ok: true,
          data: makeChatPage(chat, { runs: [run], libraryFiles: [summary] }),
        }),
        readStudioLibraryFilePreview: async () =>
          markdownPreview("file-notes", "notes.md", "# Notes\nFocus body."),
      },
    );
    await user.click(screen.getByRole("button", { name: /^Q4 Planning/ }));
    await screen.findByRole("article", { name: "Studio response" });
    await act(async () => {
      await studioStore.getState().actions.openFilePreview("file-notes", null);
    });
    const aside = await screen.findByRole("complementary", { name: "Preview of notes.md" });
    await screen.findByText("Focus body.");
    const mainColumn = document.querySelector<HTMLElement>("[data-studio-main-column]");
    expect(mainColumn?.getAttribute("data-studio-main-column")).toBe("open");

    await user.click(screen.getByRole("button", { name: "Expand preview" }));
    expect(aside.getAttribute("data-preview-expanded")).toBe("true");
    // The chat stays mounted, folded and inert, while its run keeps working.
    expect(mainColumn?.getAttribute("data-studio-main-column")).toBe("folded");
    expect(mainColumn?.hasAttribute("inert")).toBe(true);
    expect(screen.getByLabelText("Message Studio")).toBeTruthy();
    const back = screen.getByRole("button", { name: "Back to thread, Studio is working" });
    expect(back.querySelector("[data-working-scanner]")).not.toBeNull();
    expect(back.textContent).toContain("Working");

    // Escape goes back to the split view, and leaves the preview open.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(aside.hasAttribute("data-preview-expanded")).toBe(false));
    expect(studioStore.getState().previewTarget?.fileId).toBe("file-notes");

    // ⌘\ toggles expand and back.
    fireEvent.keyDown(document.body, { key: "\\", ...modKey });
    await waitFor(() => expect(aside.getAttribute("data-preview-expanded")).toBe("true"));
    fireEvent.keyDown(document.body, { key: "\\", ...modKey });
    await waitFor(() => expect(aside.hasAttribute("data-preview-expanded")).toBe(false));

    // Ask Studio folds back and puts the caret in the message box; ⌘J does too.
    await user.click(screen.getByRole("button", { name: "Expand preview" }));
    await user.click(screen.getByRole("button", { name: /^Ask Studio…/ }));
    await waitFor(() => expect(aside.hasAttribute("data-preview-expanded")).toBe(false));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Message Studio")),
    );
    await user.click(screen.getByRole("button", { name: "Expand preview" }));
    fireEvent.keyDown(document.body, { key: "j", ...modKey });
    await waitFor(() => expect(aside.hasAttribute("data-preview-expanded")).toBe(false));

    // A new thread is never started behind it.
    await user.click(screen.getByRole("button", { name: "Expand preview" }));
    fireEvent.keyDown(document.body, { key: "n", ...modKey });
    await waitFor(() => expect(mainColumn?.hasAttribute("inert")).toBe(false));
    expect(studioStore.getState().selectedChatId).toBeNull();
  });
});

const source = (overrides: Partial<FilePreviewSource> = {}): FilePreviewSource => ({
  id: "file-1",
  displayName: "Q3 Board Deck",
  subtitlePath: "q3-board-deck.slides.json",
  mimeType: "application/json",
  sizeBytes: 2048,
  loaded: { status: "loading" },
  ...overrides,
});

const withResizeObserver = (run: (resize: (width: number) => void) => void) => {
  let callback: ((entries: ReadonlyArray<{ contentRect: { width: number } }>) => void) | null =
    null;
  const Original = globalThis.ResizeObserver;
  class FakeResizeObserver {
    constructor(cb: (entries: ReadonlyArray<{ contentRect: { width: number } }>) => void) {
      callback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  try {
    run((width) => act(() => callback?.([{ contentRect: { width } }])));
  } finally {
    vi.stubGlobal("ResizeObserver", Original);
  }
};

describe("FilePreviewShell · kind-aware widths, expand and hidden columns", () => {
  it("opens decks and sheets at 60% and other files at 50% of the row, and never leaks a Studio path", () => {
    withResizeObserver((resize) => {
      const actions: FilePreviewActions = { onClose: vi.fn<() => void>() };
      const { rerender } = render(
        <div className="relative flex">
          <FilePreviewShell source={source()} actions={actions} defaultWidthRatio={0.6} />
        </div>,
      );
      const aside = screen.getByRole("complementary", { name: "Preview of Q3 Board Deck" });
      resize(1000);
      expect(aside.style.width).toBe("600px");
      expect(screen.getByRole("heading", { name: "Q3 Board Deck" })).toBeTruthy();
      expectNoNativeSuffix(aside.textContent);

      rerender(
        <div className="relative flex">
          <FilePreviewShell
            source={source({ displayName: "q3-report.pdf", subtitlePath: "reports/q3-report.pdf" })}
            actions={actions}
            defaultWidthRatio={0.5}
          />
        </div>,
      );
      expect(aside.style.width).toBe("500px");
      // Other files still say where they are.
      expect(aside.textContent).toContain("reports/q3-report.pdf");
    });
  });

  it("keeps its last width when its column is hidden and measures 0, expanded or not", () => {
    withResizeObserver((resize) => {
      const actions: FilePreviewActions = { onClose: vi.fn<() => void>() };
      const onToggleExpand = vi.fn<() => void>();
      const { rerender } = render(
        <div className="relative flex">
          <FilePreviewShell source={source()} actions={actions} defaultWidthRatio={0.6} />
        </div>,
      );
      const aside = screen.getByRole("complementary", { name: "Preview of Q3 Board Deck" });
      resize(0);
      // Never measured: the default width, never 0 or NaN.
      expect(aside.style.width).toBe("520px");
      resize(1000);
      expect(aside.style.width).toBe("600px");
      resize(0);
      expect(aside.style.width).toBe("600px");
      expect(aside.getAttribute("data-preview-layout")).toBe("split");

      rerender(
        <div className="relative flex">
          <FilePreviewShell
            source={source()}
            actions={actions}
            defaultWidthRatio={0.6}
            expanded
            onToggleExpand={onToggleExpand}
            focusBanner={<div data-testid="focus-banner">Back to chat</div>}
          />
        </div>,
      );
      expect(aside.getAttribute("data-preview-expanded")).toBe("true");
      expect(aside.style.width).toBe("1000px");
      expect(screen.getByTestId("focus-banner")).toBeTruthy();
      expect(screen.queryByRole("separator", { name: "Resize file preview" })).toBeNull();
      // Escape folds an expanded pane instead of closing it.
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onToggleExpand).toHaveBeenCalledTimes(1);
      expect(actions.onClose).not.toHaveBeenCalled();
    });
  });

  it("fills the row without a width when expanded before its column was ever measured", () => {
    withResizeObserver((resize) => {
      render(
        <div className="relative flex">
          <FilePreviewShell
            source={source()}
            actions={{ onClose: vi.fn<() => void>() }}
            expanded
            onToggleExpand={vi.fn<() => void>()}
          />
        </div>,
      );
      resize(0);
      const aside = screen.getByRole("complementary", { name: "Preview of Q3 Board Deck" });
      expect(aside.style.width).toBe("");
      expect(aside.className).toContain("flex-1");
    });
  });

  it("does not swallow Escape when hidden under Settings, gates Focus shortcuts on coveredBySettings, resets expanded on close/reopen, and propagates scope rename/delete to chat filesByRun", async () => {
    const actions: FilePreviewActions = { onClose: vi.fn<() => void>() };
    const onToggleExpand = vi.fn<() => void>();
    const { unmount } = render(
      <div hidden>
        <FilePreviewShell
          source={source()}
          actions={actions}
          expanded
          onToggleExpand={onToggleExpand}
        />
      </div>,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onToggleExpand).not.toHaveBeenCalled();
    expect(actions.onClose).not.toHaveBeenCalled();
    unmount();

    // Verify StudioPage suppresses ⌘\ when coveredBySettings=true, resets expanded when closed/reopened,
    // and propagates scope-only rename/delete patches into cached chatPages[*].filesByRun.
    const syncedDeckFile: StudioLibraryFile = {
      ...fileSummaryMd,
      fileId: "file-deck-sync",
      sourceChatId: null,
      displayName: "q3-board-deck.slides.json",
      relativePath: "q3-board-deck.slides.json",
      mimeType: "application/vnd.zeke.slides+json",
    };
    const chat: StudioChat = {
      chatId: "chat-sync-art",
      title: "Board deck",
      status: "active",
      workDir: null,
      draftText: "",
      lastTarget: null,
      projectId: null,
      codebaseId: null,
      executionMode: "project_only",
      worktreePath: null,
      worktreeBranch: null,
      titleSource: "user",
      ...topLevelStudioChatPlace,
      createdAt: "2026-04-02T09:00:00.000Z",
      updatedAt: "2026-04-02T09:00:00.000Z",
      deletedAt: null,
    };
    const run: StudioRun = {
      runId: "run-sync-art",
      chatId: chat.chatId,
      userMessageId: "u-sync-1",
      assistantMessageId: "a-sync-1",
      clientRequestId: "req-sync-1",
      requestHash: "hash-sync-1",
      target: {
        providerInstanceId: "claude-code:default",
        provider: "claude-code",
        model: "claude-sonnet-4-6",
        options: { permissionMode: "supervised" },
      },
      origin: "studio",
      parentRunId: null,
      recoveryOfRunId: null,
      providerSessionId: null,
      status: "completed",
      plan: null,
      errorCode: null,
      errorMessage: null,
      createdAt: "2026-04-02T09:00:00.000Z",
      startedAt: "2026-04-02T09:00:00.000Z",
      finishedAt: "2026-04-02T09:00:05.000Z",
      suspendedAt: null,
    };
    stubZeke({
      studioSnapshot: {
        enabled: true,
        scope: scopeA,
        scopeRevision: 1,
        chats: [
          {
            chat,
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
        codebases: [],
        archivedChatCount: 0,
        settings: { titleModel: "auto" },
        libraryFiles: [syncedDeckFile],
      },
      studioHandlers: {
        getStudioChatPage: async () => ({
          ok: true,
          data: {
            scope: scopeA,
            chatId: chat.chatId,
            chat,
            chatRevision: 1,
            messages: [
              {
                messageId: "u-sync-1",
                chatId: chat.chatId,
                runId: run.runId,
                role: "user",
                content: "Make a deck",
                attachments: [],
                finalized: true,
                createdAt: "2026-04-02T09:00:00.000Z",
                updatedAt: "2026-04-02T09:00:00.000Z",
              },
              {
                messageId: "a-sync-1",
                chatId: chat.chatId,
                runId: run.runId,
                role: "assistant",
                content: "Done.",
                attachments: [],
                finalized: true,
                createdAt: "2026-04-02T09:00:01.000Z",
                updatedAt: "2026-04-02T09:00:05.000Z",
              },
            ],
            runs: [run],
            approvals: [],
            activities: {},
            handoffReceipts: {},
            filesByRun: { [run.runId]: [syncedDeckFile] },
            libraryFiles: [syncedDeckFile],
          },
        }),
        readStudioLibraryFilePreview: async () => ({
          ok: true,
          data: {
            fileId: syncedDeckFile.fileId,
            versionId: "v-1",
            versionNumber: 1,
            isLatest: true,
            displayName: syncedDeckFile.displayName,
            relativePath: syncedDeckFile.relativePath,
            mimeType: "text/markdown",
            sizeBytes: 5,
            bytes: utf8("# Deck"),
          },
        }),
      },
    });

    const user = userEvent.setup();
    const { rerender } = render(<StudioPage coveredBySettings />);
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await act(async () => {
      await studioStore.getState().actions.loadSnapshot();
      await studioStore.getState().actions.selectChat(chat.chatId);
      await studioStore.getState().actions.openFilePreview(syncedDeckFile.fileId, null);
    });

    const shortcutMod = navigator.platform.toLowerCase().includes("mac") ? "Meta" : "Control";
    // Covered by Settings: ⌘\ must NOT expand the preview.
    await user.keyboard(`{${shortcutMod}>}\\{/${shortcutMod}}`);
    expect(screen.getByRole("complementary").getAttribute("data-preview-expanded")).toBeNull();

    // Uncover Settings: ⌘\ expands; closing & reopening the same file returns to split view.
    rerender(<StudioPage coveredBySettings={false} />);
    await user.keyboard(`{${shortcutMod}>}\\{/${shortcutMod}}`);
    expect(screen.getByRole("complementary").getAttribute("data-preview-expanded")).toBe("true");
    act(() => {
      studioStore.getState().actions.closeFilePreview();
    });
    await act(async () => {
      await studioStore.getState().actions.openFilePreview(syncedDeckFile.fileId, null);
    });
    expect(screen.getByRole("complementary").getAttribute("data-preview-expanded")).toBeNull();

    // Scope-only rename updates cached chat page filesByRun + libraryFiles immediately.
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: 1,
        nextRevision: 2,
        patches: [
          {
            kind: "library_file_upserted",
            file: { ...syncedDeckFile, displayName: "Board Strategy.slides.json" },
          },
        ],
      });
    });
    expect(
      studioStore.getState().chatPages[chat.chatId]?.filesByRun?.[run.runId]?.[0]?.displayName,
    ).toBe("Board Strategy.slides.json");

    // Scope-only soft-delete removes the file (even with sourceChatId === null) from cached filesByRun.
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: 2,
        nextRevision: 3,
        patches: [
          {
            kind: "library_file_upserted",
            file: { ...syncedDeckFile, deletedAt: "2026-04-02T10:00:00.000Z" },
          },
        ],
      });
    });
    expect(studioStore.getState().chatPages[chat.chatId]?.filesByRun?.[run.runId]).toEqual([]);
  });
});
