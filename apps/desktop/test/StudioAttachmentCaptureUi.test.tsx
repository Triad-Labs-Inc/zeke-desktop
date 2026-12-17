// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  RunnerProviderCapability,
  StudioAttachmentRef,
  StudioChat,
  StudioLibraryFile,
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
});
