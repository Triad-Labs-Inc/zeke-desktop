// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  RunnerProviderCapability,
  StudioAttachmentRef,
  StudioChat,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioMessage,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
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

const scopeA: StudioScope = { accountId: adaAccount.id, workspaceId: "w-studio-files" };
const now = "2026-12-16T09:00:00.000Z";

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
];

const makeChat = (chatId: string, title: string): StudioChat => ({
  chatId,
  title,
  titleSource: "auto",
  projectId: null,
  codebaseId: null,
  executionMode: "project_only" as const,
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: null,
  draftText: "",
  lastTarget: {
    providerInstanceId: "claude-code:default",
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    options: { permissionMode: "allow_edits" },
  },
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
});

const makeLibraryFile = (overrides?: Partial<StudioLibraryFile>): StudioLibraryFile => ({
  fileId: "file-report-1",
  sourceChatId: "chat-1",
  projectId: null,
  sourceChatTitle: "Quarterly Analysis",
  origin: "generated",
  relativePath: "q4-summary.md",
  storagePath: "library/file-report-1/current/q4-summary.md",
  originalPath: "library/file-report-1/original/q4-summary.md",
  displayName: "q4-summary.md",
  mimeType: "text/markdown",
  sizeBytes: 2_048,
  latestVersionId: "ver-1",
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  ...overrides,
});

const makeChatPage = (
  chat: StudioChat,
  messages: ReadonlyArray<StudioMessage>,
  libraryFiles: ReadonlyArray<StudioLibraryFile>,
): StudioChatPage => ({
  scope: scopeA,
  chatId: chat.chatId,
  chatRevision: 1,
  chat,
  messages,
  runs: [],
  approvals: [],
  activities: {},
  handoffReceipts: {},
  libraryFiles,
});

const makeAttachmentBatch = (offset: number, count: number): ReadonlyArray<StudioAttachmentRef> =>
  Array.from({ length: count }, (_, idx) => {
    const num = offset + idx + 1;
    return {
      fileId: `file-batch-${num}`,
      name: `doc-${num}.txt`,
      relativePath: `imports/file-batch-${num}/doc-${num}.txt`,
      mimeType: "text/plain",
      sizeBytes: 128,
    };
  });

/** Stands in for layout: the conversation is as tall as its file chips. */
const contentHeight = () => screen.queryAllByRole("button", { name: /^Preview / }).length * 100;

describe("Studio attachment picker, captured files bar, and Start new chat with file UI", () => {
  it("attaches files from composer, allows removing chips, and submits attachments with startStudioRun", async () => {
    const user = userEvent.setup();
    const chat1 = makeChat("chat-1", "Budget Review");
    const pickedAttachments: ReadonlyArray<StudioAttachmentRef> = [
      {
        fileId: "file-att-1",
        name: "q4-budget.csv",
        relativePath: "imports/file-att-1/q4-budget.csv",
        mimeType: "text/csv",
        sizeBytes: 1_536,
      },
      {
        fileId: "file-att-2",
        name: "notes.md",
        relativePath: "imports/file-att-2/notes.md",
        mimeType: "text/markdown",
        sizeBytes: 512,
      },
    ];

    const summary: StudioChatSummary = {
      chat: chat1,
      activeRunStatus: null,
      pendingApprovalCount: 0,
      hasInterruptedRun: false,
    };

    const { studioCalls } = stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        chats: [summary],
        capabilities,
      },
      studioHandlers: {
        getStudioChatPage: async () => ({
          ok: true,
          data: makeChatPage(chat1, [], []),
        }),
        pickStudioAttachments: async () => ({
          ok: true,
          data: pickedAttachments,
        }),
      },
    });

    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
    await studioStore.getState().actions.selectChat(chat1.chatId);

    render(<StudioPage />);

    // Click Attach button -> shows both attachment chips.
    await user.click(screen.getByRole("button", { name: "Attach files" }));
    await waitFor(() => {
      expect(screen.getByText("q4-budget.csv")).toBeTruthy();
      expect(screen.getByText("notes.md")).toBeTruthy();
    });

    // Remove notes.md chip before sending.
    await user.click(screen.getByRole("button", { name: "Remove notes.md" }));
    expect(screen.queryByText("notes.md")).toBeNull();
    expect(screen.getByText("q4-budget.csv")).toBeTruthy();

    // Type a prompt and press Send.
    await user.type(screen.getByLabelText("Message Studio"), "Analyze this budget");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => {
      const startCall = studioCalls.find((c) => c.name === "startStudioRun");
      expect(startCall).toBeDefined();
      expect(startCall?.args[0]).toMatchObject({
        attachments: [expect.objectContaining({ fileId: "file-att-1" })],
      });
    });

    // Pending chip clears after send.
    expect(screen.queryByText("q4-budget.csv")).toBeNull();
  });

  it("renders captured files on the chat page, updates via library_file_upserted patches, and supports Start new chat with file end-to-end", async () => {
    const user = userEvent.setup();
    const chat1 = makeChat("chat-1", "Quarterly Analysis");
    const chat2: StudioChat = { ...makeChat("chat-2", "New conversation"), lastTarget: null };
    const capturedFile = makeLibraryFile();
    const seededAttachment: StudioAttachmentRef = {
      fileId: capturedFile.fileId,
      name: capturedFile.displayName,
      relativePath: capturedFile.storagePath,
      mimeType: capturedFile.mimeType,
      sizeBytes: capturedFile.sizeBytes,
    };

    const userMsg: StudioMessage = {
      messageId: "msg-1",
      chatId: chat1.chatId,
      runId: "run-1",
      role: "user",
      content: "Build the Q4 summary",
      attachments: [],
      finalized: true,
      createdAt: now,
      updatedAt: now,
    };
    const completedRun: StudioRun = {
      runId: "run-1",
      chatId: chat1.chatId,
      userMessageId: "msg-1",
      assistantMessageId: null,
      clientRequestId: "req-1",
      requestHash: "hash-1",
      target: chat1.lastTarget!,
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
    };

    const { studioCalls } = stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        chats: [
          {
            chat: chat1,
            activeRunStatus: null,
            pendingApprovalCount: 0,
            hasInterruptedRun: false,
          },
        ],
        capabilities,
        libraryFiles: [],
      },
      studioHandlers: {
        getStudioChatPage: async (chatId) => {
          if (chatId === chat1.chatId) {
            return {
              ok: true,
              data: {
                ...makeChatPage(chat1, [userMsg], []),
                runs: [completedRun],
              },
            };
          }
          return {
            ok: true,
            data: makeChatPage(chat2, [], []),
          };
        },
        startNewStudioChatWithFile: async (req) => ({
          ok: true,
          data: {
            chat: chat2,
            attachment: { ...seededAttachment, fileId: req.fileId },
          },
        }),
      },
    });

    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
    await studioStore.getState().actions.selectChat(chat1.chatId);

    render(<StudioPage />);

    // Push live library_file_upserted patches on scope and chat streams.
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: 0,
        nextRevision: 1,
        patches: [{ kind: "library_file_upserted", file: capturedFile }],
      });
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: studioChatStream(chat1.chatId),
        baseRevision: 1,
        nextRevision: 2,
        patches: [{ kind: "library_file_upserted", file: capturedFile }],
      });
    });

    // Captured file appears in the chat files bar with "Start new chat with q4-summary.md" button.
    await waitFor(() => {
      expect(screen.getByText("Saved to your library (1)")).toBeTruthy();
      expect(screen.getByText("q4-summary.md")).toBeTruthy();
    });

    // Clicking "Start new chat with file" invokes IPC, switches to chat-2, seeds the attachment chip, and resets permission mode to supervised!
    await user.click(screen.getByRole("button", { name: "Start new chat with q4-summary.md" }));

    await waitFor(() => {
      expect(studioStore.getState().selectedChatId).toBe(chat2.chatId);
      expect(studioStore.getState().selectedPermissionMode).toBe("supervised");
      expect(screen.getByLabelText("Attached files")).toBeTruthy();
      expect(screen.getByText("q4-summary.md")).toBeTruthy();
    });

    const startWithFileCall = studioCalls.find((c) => c.name === "startNewStudioChatWithFile");
    expect(startWithFileCall).toBeDefined();
    expect(startWithFileCall?.args[0]).toMatchObject({ fileId: capturedFile.fileId });

    // Deleting chat-1 detaches sourceChatId in scope libraryFiles without removing the library file!
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        accountId: scopeA.accountId,
        workspaceId: scopeA.workspaceId,
        stream: "scope",
        baseRevision: 1,
        nextRevision: 2,
        patches: [{ kind: "chat_deleted", chatId: chat1.chatId }],
      });
    });
    expect(studioStore.getState().libraryFiles).toHaveLength(1);
    expect(studioStore.getState().libraryFiles[0]?.fileId).toBe(capturedFile.fileId);
    expect(studioStore.getState().libraryFiles[0]?.sourceChatId).toBeNull();
  });

  it("supports drag-and-drop attachment import, restores pending attachments on send failure, preserves per-chat pending chips, and triggers Start new chat from message attachment chips", async () => {
    const user = userEvent.setup();
    const chat1 = makeChat("chat-1", "Alpha");
    const chat2 = makeChat("chat-2", "Beta");
    const chat3: StudioChat = { ...makeChat("chat-3", "New conversation"), lastTarget: null };
    const droppedRef: StudioAttachmentRef = {
      fileId: "file-drop-1",
      name: "roadmap.pdf",
      relativePath: "imports/file-drop-1/roadmap.pdf",
      mimeType: "application/pdf",
      sizeBytes: 4_096,
    };
    const msgAtt: StudioAttachmentRef = {
      fileId: "file-msg-1",
      name: "spec.md",
      relativePath: "imports/file-msg-1/spec.md",
      mimeType: "text/markdown",
      sizeBytes: 512,
    };
    const msgWithAtt: StudioMessage = {
      messageId: "msg-att-1",
      chatId: chat1.chatId,
      runId: null,
      role: "user",
      content: "Review spec.md",
      attachments: [msgAtt],
      finalized: true,
      createdAt: now,
      updatedAt: now,
    };

    const { studioCalls } = stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        chats: [
          { chat: chat1, activeRunStatus: null, pendingApprovalCount: 0, hasInterruptedRun: false },
          { chat: chat2, activeRunStatus: null, pendingApprovalCount: 0, hasInterruptedRun: false },
        ],
        capabilities,
      },
      studioHandlers: {
        getStudioChatPage: async (chatId) => ({
          ok: true,
          data:
            chatId === chat1.chatId
              ? makeChatPage(chat1, [msgWithAtt], [])
              : makeChatPage(chatId === chat2.chatId ? chat2 : chat3, [], []),
        }),
        importStudioAttachments: async () => ({
          ok: true,
          data: [droppedRef],
        }),
        startStudioRun: async () => ({
          ok: false,
          error: "storage_error",
          message: "Simulated send failure.",
        }),
        startNewStudioChatWithFile: async (req) => ({
          ok: true,
          data: {
            chat: chat3,
            attachment: { ...msgAtt, fileId: req.fileId },
          },
        }),
      },
    });

    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
    await studioStore.getState().actions.selectChat(chat1.chatId);

    render(<StudioPage />);

    // 1. Drop a file onto the composer -> calls importStudioAttachments({ files: [...] }) and renders chip.
    const textarea = screen.getByLabelText("Message Studio");
    const droppedFile = new File(["pdf bytes"], "roadmap.pdf", { type: "application/pdf" });
    fireEvent.drop(textarea.parentElement!, {
      dataTransfer: { files: [droppedFile], types: ["Files"] },
    });
    await waitFor(() => {
      expect(screen.getByText("roadmap.pdf")).toBeTruthy();
    });
    const importCall = studioCalls.find((c) => c.name === "importStudioAttachments");
    expect(importCall).toBeDefined();
    expect(importCall?.args[0]).toMatchObject({ chatId: chat1.chatId, files: [droppedFile] });

    // 2. Switching to chat-2 and back to chat-1 preserves chat-1's pending attachment chip.
    await act(async () => {
      await studioStore.getState().actions.selectChat(chat2.chatId);
    });
    expect(screen.queryByText("roadmap.pdf")).toBeNull();
    await act(async () => {
      await studioStore.getState().actions.selectChat(chat1.chatId);
    });
    expect(screen.getByText("roadmap.pdf")).toBeTruthy();

    // 3. Send failure restores both the draft and the pending attachment chip.
    await user.type(screen.getByLabelText("Message Studio"), "Summarize roadmap");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => {
      expect(screen.getByText("Simulated send failure.")).toBeTruthy();
      expect(screen.getByText("roadmap.pdf")).toBeTruthy();
      expect(screen.getByLabelText<HTMLTextAreaElement>("Message Studio").value).toBe(
        "Summarize roadmap",
      );
    });

    // 4. Message attachment chip "New chat" action invokes startNewStudioChatWithFile.
    await user.click(screen.getByRole("button", { name: "Start new chat with spec.md" }));
    await waitFor(() => {
      expect(studioStore.getState().selectedChatId).toBe(chat3.chatId);
    });
    const startWithMsgFile = studioCalls.find((c) => c.name === "startNewStudioChatWithFile");
    expect(startWithMsgFile?.args[0]).toMatchObject({ fileId: msgAtt.fileId });
  });

  it("caps cumulative pending attachments at 32 across repeated picks and reports skipped filenames", async () => {
    const chat1 = makeChat("chat-1", "Large Batch");
    let pickRound = 0;

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        chats: [
          { chat: chat1, activeRunStatus: null, pendingApprovalCount: 0, hasInterruptedRun: false },
        ],
        capabilities,
      },
      studioHandlers: {
        getStudioChatPage: async () => ({
          ok: true,
          data: makeChatPage(chat1, [], []),
        }),
        pickStudioAttachments: async () => {
          pickRound += 1;
          return {
            ok: true,
            data: pickRound === 1 ? makeAttachmentBatch(0, 20) : makeAttachmentBatch(20, 20),
          };
        },
      },
    });

    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
    await studioStore.getState().actions.selectChat(chat1.chatId);

    const first = await studioStore.getState().actions.pickAttachments();
    expect(first).toHaveLength(20);
    expect(studioStore.getState().actionError).toBeNull();

    const second = await studioStore.getState().actions.pickAttachments();
    expect(second).toHaveLength(12);
    expect(studioStore.getState().pendingAttachmentsByChat[chat1.chatId]).toHaveLength(32);
    expect(studioStore.getState().actionError).toContain("At most 32 files");
    expect(studioStore.getState().actionError).toContain("doc-33.txt");
  });

  it("loads file versions, tracks rename ambiguity notices, and restores versions via studioStore actions", async () => {
    const fileV2 = makeLibraryFile({ fileId: "file-ver-1", latestVersionId: "ver-2" });
    const fileV3 = makeLibraryFile({
      fileId: "file-ver-1",
      latestVersionId: "ver-3",
      updatedAt: "2026-12-16T09:05:00.000Z",
    });
    const v1: StudioLibraryFileVersion = {
      versionId: "ver-1",
      fileId: "file-ver-1",
      versionNumber: 1,
      runId: null,
      snapshotPath: "library/file-ver-1/versions/v1.md",
      sha256: "aaa",
      sizeBytes: 100,
      pinned: true,
      createdAt: now,
    };
    const v2: StudioLibraryFileVersion = {
      ...v1,
      versionId: "ver-2",
      versionNumber: 2,
      snapshotPath: "library/file-ver-1/versions/v2.md",
      sha256: "bbb",
      pinned: false,
    };
    const v3: StudioLibraryFileVersion = {
      ...v1,
      versionId: "ver-3",
      versionNumber: 3,
      snapshotPath: "library/file-ver-1/versions/v3.md",
      sha256: "aaa",
      pinned: false,
      createdAt: "2026-12-16T09:05:00.000Z",
    };

    let versions: ReadonlyArray<StudioLibraryFileVersion> = [v2, v1];
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities,
        libraryFiles: [fileV2],
      },
      studioHandlers: {
        listStudioLibraryFileVersions: async () => ({ ok: true, data: versions }),
        restoreStudioLibraryFileVersion: async () => {
          versions = [v3, v2, v1];
          return {
            ok: true,
            data: { file: fileV3, version: v3, preservedExternalEditVersion: null },
          };
        },
      },
    });

    studioStore.getState().actions.setScope(scopeA);
    await studioStore.getState().actions.loadSnapshot();

    const listed = await studioStore.getState().actions.listFileVersions("file-ver-1");
    expect(listed).toHaveLength(2);
    expect(studioStore.getState().fileVersionsById["file-ver-1"]).toHaveLength(2);

    studioStore.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 1,
      nextRevision: 2,
      patches: [
        {
          kind: "library_file_rename_ambiguous",
          fileId: "file-ver-1",
          expectedName: "q4-summary.md",
          candidateNames: ["q4-summary-copy.md"],
          message:
            'Found "q4-summary-copy.md" instead of "q4-summary.md". Your previous saved version is safe.',
        },
      ],
    });
    expect(studioStore.getState().renameAmbiguitiesByFileId["file-ver-1"]).toBeDefined();

    const restored = await studioStore.getState().actions.restoreFileVersion("file-ver-1", 1);
    expect(restored?.version.versionNumber).toBe(3);
    expect(studioStore.getState().libraryFiles[0]?.latestVersionId).toBe("ver-3");
    expect(studioStore.getState().fileVersionsById["file-ver-1"]).toHaveLength(3);
    expect(studioStore.getState().renameAmbiguitiesByFileId["file-ver-1"]).toBeUndefined();
  });

  it("evicts stale fileVersionsById and renameAmbiguitiesByFileId on version advance, soft-delete, scope_changed, and failed post-restore refresh", async () => {
    const fileV1 = makeLibraryFile({ fileId: "file-cache-1", latestVersionId: "ver-1" });
    const fileV2 = makeLibraryFile({
      fileId: "file-cache-1",
      latestVersionId: "ver-2",
      updatedAt: "2026-12-16T09:05:00.000Z",
    });
    const fileV3 = makeLibraryFile({
      fileId: "file-cache-1",
      latestVersionId: "ver-3",
      updatedAt: "2026-12-16T09:10:00.000Z",
    });
    const v1: StudioLibraryFileVersion = {
      versionId: "ver-1",
      fileId: "file-cache-1",
      versionNumber: 1,
      runId: null,
      snapshotPath: "library/file-cache-1/versions/v1.md",
      sha256: "aaa",
      sizeBytes: 100,
      pinned: true,
      createdAt: now,
    };
    const v2: StudioLibraryFileVersion = {
      ...v1,
      versionId: "ver-2",
      versionNumber: 2,
      snapshotPath: "library/file-cache-1/versions/v2.md",
      sha256: "bbb",
      pinned: false,
    };
    const v3: StudioLibraryFileVersion = {
      ...v1,
      versionId: "ver-3",
      versionNumber: 3,
      snapshotPath: "library/file-cache-1/versions/v3.md",
      sha256: "aaa",
      pinned: false,
    };

    let failVersionRefresh = false;
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities,
        libraryFiles: [fileV1],
      },
      studioHandlers: {
        listStudioLibraryFileVersions: async () =>
          failVersionRefresh
            ? { ok: false, error: "storage_error", message: "Refresh failed." }
            : { ok: true, data: [v1] },
        restoreStudioLibraryFileVersion: async () => ({
          ok: true,
          data: { file: fileV3, version: v3, preservedExternalEditVersion: null },
        }),
      },
    });

    studioStore.getState().actions.setScope(scopeA);
    await studioStore.getState().actions.loadSnapshot();
    await studioStore.getState().actions.listFileVersions("file-cache-1");
    expect(studioStore.getState().fileVersionsById["file-cache-1"]).toHaveLength(1);

    // 1. Same latestVersionId keeps fileVersionsById referentially identical.
    const versionsRefBefore = studioStore.getState().fileVersionsById;
    studioStore.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 1,
      nextRevision: 2,
      patches: [{ kind: "library_file_upserted", file: fileV1 }],
    });
    expect(studioStore.getState().fileVersionsById).toBe(versionsRefBefore);

    // 2. Version advance via library_file_upserted evicts stale cached version list.
    studioStore.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 2,
      nextRevision: 3,
      patches: [{ kind: "library_file_upserted", file: fileV2 }],
    });
    expect(studioStore.getState().fileVersionsById["file-cache-1"]).toBeUndefined();

    // 3. Re-seed cache, then fail post-restore version refresh -> restoreFileVersion still evicts stale cache immediately!
    studioStore.setState((prev) => ({
      fileVersionsById: { ...prev.fileVersionsById, "file-cache-1": [v2, v1] },
    }));
    const ambiguitiesBeforeRestore = studioStore.getState().renameAmbiguitiesByFileId;
    failVersionRefresh = true;
    const restored = await studioStore.getState().actions.restoreFileVersion("file-cache-1", 1);
    expect(restored?.version.versionNumber).toBe(3);
    expect(studioStore.getState().fileVersionsById["file-cache-1"]).toBeUndefined();
    expect(studioStore.getState().renameAmbiguitiesByFileId).toBe(ambiguitiesBeforeRestore);

    // 4. Soft-delete via library_file_upserted evicts fileVersionsById and renameAmbiguitiesByFileId.
    studioStore.setState((prev) => ({
      fileVersionsById: { ...prev.fileVersionsById, "file-cache-1": [v3, v2, v1] },
      renameAmbiguitiesByFileId: {
        ...prev.renameAmbiguitiesByFileId,
        "file-cache-1": {
          fileId: "file-cache-1",
          expectedName: "q4-summary.md",
          candidateNames: ["copy.md"],
          message: "Ambiguous",
        },
      },
    }));
    studioStore.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 3,
      nextRevision: 4,
      patches: [{ kind: "library_file_upserted", file: { ...fileV3, deletedAt: now } }],
    });
    expect(studioStore.getState().fileVersionsById["file-cache-1"]).toBeUndefined();
    expect(studioStore.getState().renameAmbiguitiesByFileId["file-cache-1"]).toBeUndefined();

    // 5. scope_changed invalidation clears both fileVersionsById and renameAmbiguitiesByFileId.
    studioStore.setState((prev) => ({
      fileVersionsById: { ...prev.fileVersionsById, "file-cache-1": [v3, v2, v1] },
      renameAmbiguitiesByFileId: {
        ...prev.renameAmbiguitiesByFileId,
        "file-cache-1": {
          fileId: "file-cache-1",
          expectedName: "q4-summary.md",
          candidateNames: ["copy.md"],
          message: "Ambiguous",
        },
      },
    }));
    studioStore.getState().actions.applyInvalidatedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 0,
      nextRevision: 0,
      reason: "scope_changed",
    });
    expect(studioStore.getState().fileVersionsById).toEqual({});
    expect(studioStore.getState().renameAmbiguitiesByFileId).toEqual({});
  });

  it("discards delayed listFileVersions and post-restore refresh replies after newer library_file_upserted or soft-delete patches", async () => {
    const fileV1 = makeLibraryFile({ fileId: "file-race-1", latestVersionId: "ver-1" });
    const fileV2 = makeLibraryFile({
      fileId: "file-race-1",
      latestVersionId: "ver-2",
      updatedAt: "2026-12-16T09:05:00.000Z",
    });
    const fileV3 = makeLibraryFile({
      fileId: "file-race-1",
      latestVersionId: "ver-3",
      updatedAt: "2026-12-16T09:10:00.000Z",
    });
    const fileV4 = makeLibraryFile({
      fileId: "file-race-1",
      latestVersionId: "ver-4",
      updatedAt: "2026-12-16T09:15:00.000Z",
    });
    const makeVer = (id: string, num: number): StudioLibraryFileVersion => ({
      versionId: id,
      fileId: "file-race-1",
      versionNumber: num,
      runId: null,
      snapshotPath: `library/file-race-1/versions/v${num}.md`,
      sha256: `sha-${num}`,
      sizeBytes: 100,
      pinned: num === 1,
      createdAt: now,
    });
    const v1 = makeVer("ver-1", 1);
    const v2 = makeVer("ver-2", 2);
    const v3 = makeVer("ver-3", 3);

    const pendingResolvers: Array<(versions: ReadonlyArray<StudioLibraryFileVersion>) => void> = [];
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities,
        libraryFiles: [fileV1],
      },
      studioHandlers: {
        listStudioLibraryFileVersions: () =>
          new Promise((resolve) => {
            pendingResolvers.push((data) => resolve({ ok: true, data }));
          }),
        restoreStudioLibraryFileVersion: async () => ({
          ok: true,
          data: { file: fileV3, version: v3, preservedExternalEditVersion: null },
        }),
      },
    });

    studioStore.getState().actions.setScope(scopeA);
    await studioStore.getState().actions.loadSnapshot();

    // 1. Delayed listFileVersions reply for v1 arrives AFTER a v2 library_file_upserted patch -> discarded!
    const listPromise = studioStore.getState().actions.listFileVersions("file-race-1");
    expect(pendingResolvers).toHaveLength(1);
    studioStore.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 1,
      nextRevision: 2,
      patches: [{ kind: "library_file_upserted", file: fileV2 }],
    });
    pendingResolvers.shift()!([v1]);
    await listPromise;
    expect(studioStore.getState().fileVersionsById["file-race-1"]).toBeUndefined();

    // 2. Delayed post-restore refresh reply ([v3, v2, v1]) arrives AFTER v4 lands -> discarded!
    const restorePromise = studioStore.getState().actions.restoreFileVersion("file-race-1", 1);
    await waitFor(() => {
      expect(pendingResolvers).toHaveLength(1);
    });
    studioStore.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 2,
      nextRevision: 3,
      patches: [{ kind: "library_file_upserted", file: fileV4 }],
    });
    pendingResolvers.shift()!([v3, v2, v1]);
    await restorePromise;
    expect(studioStore.getState().fileVersionsById["file-race-1"]).toBeUndefined();

    // 3. Soft-delete arrives while listFileVersions is pending -> delayed reply is discarded!
    const listBeforeDelete = studioStore.getState().actions.listFileVersions("file-race-1");
    expect(pendingResolvers).toHaveLength(1);
    studioStore.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 3,
      nextRevision: 4,
      patches: [{ kind: "library_file_upserted", file: { ...fileV4, deletedAt: now } }],
    });
    pendingResolvers.shift()!([makeVer("ver-4", 4), v3, v2, v1]);
    await listBeforeDelete;
    expect(studioStore.getState().fileVersionsById["file-race-1"]).toBeUndefined();
  });

  it("shows the first few of a long file list until asked for the rest", async () => {
    const user = userEvent.setup();
    const resizeCallbacks = new Set<() => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly #callback: ResizeObserverCallback;
        #notify: (() => void) | undefined;
        constructor(callback: ResizeObserverCallback) {
          this.#callback = callback;
        }
        observe(target: Element) {
          // Only the conversation's own content, which grows and shrinks with its lists.
          if (target.parentElement?.dataset["studioScrollViewport"] === undefined) {
            return;
          }
          target.getBoundingClientRect = () => new DOMRect(0, 0, 0, contentHeight());
          this.#notify = () => this.#callback([], this);
          resizeCallbacks.add(this.#notify);
        }
        unobserve() {}
        disconnect() {
          if (this.#notify !== undefined) {
            resizeCallbacks.delete(this.#notify);
          }
        }
      },
    );
    const resize = () => act(() => resizeCallbacks.forEach((notify) => notify()));
    const chat = makeChat("chat-1", "Clone and run");
    const files = Array.from({ length: 40 }, (_, index) =>
      makeLibraryFile({
        fileId: `file-${index}`,
        displayName: `part-${index}.md`,
        relativePath: `part-${index}.md`,
      }),
    );
    const run: StudioRun = {
      runId: "run-1",
      chatId: chat.chatId,
      userMessageId: "m-0",
      assistantMessageId: "m-1",
      clientRequestId: "req-1",
      requestHash: "hash",
      target: chat.lastTarget!,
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
    };
    const message: StudioMessage = {
      messageId: "m-1",
      chatId: chat.chatId,
      runId: run.runId,
      role: "assistant",
      content: "Done.",
      attachments: [],
      finalized: true,
      createdAt: now,
      updatedAt: now,
    };
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        chats: [{ chat, activeRunStatus: null, pendingApprovalCount: 0, hasInterruptedRun: false }],
        capabilities,
      },
      studioHandlers: {
        getStudioChatPage: async () => ({
          ok: true,
          data: {
            ...makeChatPage(chat, [message], files),
            runs: [run],
            filesByRun: { [run.runId]: files },
          },
        }),
      },
    });
    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
    await studioStore.getState().actions.selectChat(chat.chatId);
    const { container } = render(<StudioPage />);

    const cards = await screen.findByRole("list", { name: "Files from this turn" });
    const bar = screen.getByRole("region", { name: "Conversation files" });
    const chips = () => within(bar).getAllByRole("button", { name: /^Preview / });
    expect(within(cards).getAllByRole("listitem")).toHaveLength(6);
    expect(chips()).toHaveLength(6);

    // At the end of a conversation taller than the viewport.
    const viewport = container.querySelector<HTMLDivElement>("[data-studio-scroll-viewport]")!;
    Object.defineProperty(viewport, "clientHeight", { value: 400 });
    Object.defineProperty(viewport, "scrollHeight", { get: contentHeight });
    expect(resizeCallbacks.size).toBe(1);
    resize();
    viewport.scrollTop = 200;
    fireEvent.scroll(viewport);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();

    // Opening the list leaves the person at its start.
    await user.click(within(bar).getByRole("button", { name: "Show 34 more files" }));
    expect(chips()).toHaveLength(40);
    resize();
    expect(viewport.scrollTop).toBe(200);
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeTruthy();

    // Closing it brings the end back into view, so the conversation is followed again.
    await user.click(within(bar).getByRole("button", { name: "Show fewer files" }));
    expect(chips()).toHaveLength(6);
    resize();
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();

    await user.click(screen.getAllByRole("button", { name: "Show 34 more files" })[0]!);
    expect(within(cards).getAllByRole("listitem")).toHaveLength(40);
  });
});
