import type { SlidesPresenterZekeApi } from "../src/slidesPresenterIpc.ts";
import { fakePresenterApi } from "./fakeSlidesOutput.ts";
import type {
  RunnerProviderCapability,
  StudioApproval,
  StudioAttachmentRef,
  StudioChat,
  StudioHandoffPreview,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioLibrarySearchMatch,
  StudioProject,
  StudioRun,
  StudioScope,
  StudioSettings,
} from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import type {
  StudioAnswer,
  StudioChangedEvent,
  StudioChatPage,
  StudioChatWorktreeInfo,
  StudioInvalidatedEvent,
  StudioLibraryFilePreviewPayload,
  StudioOpenLibraryFileResult,
  StudioRestoreLibraryFileVersionResult,
  StudioRevealLibraryFileResult,
  StudioSaveLibraryFileCopyResult,
  StudioSnapshot,
  StudioStartNewChatWithFileResult,
  StudioZekeApi,
} from "../src/studioIpc.ts";
import { emptyStudioDiffSummary } from "@zeke/shared/studioDiff";
import type { StudioPrivateCopyZekeApi } from "../src/studioPrivateCopyIpc.ts";
import type {
  StudioMachineLoadZekeApi,
  StudioMachineWarning,
} from "../src/studioMachineLoadIpc.ts";
import type { StudioPublishZekeApi } from "../src/studioPublishIpc.ts";

/**
 * Stand-in for `StudioZekeApi` used by `fakeZeke.tsx` and `StudioUi.test.tsx`.
 */

export const emptyStudioSnapshot = (scope: StudioScope | null = null): StudioSnapshot => ({
  enabled: true,
  scope,
  scopeRevision: 0,
  chats: [],
  activeRuns: [],
  pendingApprovals: [],
  capabilities: [],
  runnerPhase: "ready",
  notice: null,
  projects: [],
  codebases: [],
  archivedChatCount: 0,
  settings: { titleModel: "auto" },
});

export interface FakeStudioOptions {
  readonly studioSnapshot?: StudioSnapshot;
  readonly studioHandlers?: Partial<StudioZekeApi>;
  readonly studioAccountData?: ReadonlyArray<string>;
  readonly studioPublishHandlers?: Partial<StudioPublishZekeApi>;
  readonly studioPrivateCopyHandlers?: Partial<StudioPrivateCopyZekeApi>;
  readonly studioMachineLoadHandlers?: Partial<StudioMachineLoadZekeApi>;
}

export function fakeStudioApi(options: FakeStudioOptions) {
  let currentSnapshot = options.studioSnapshot ?? emptyStudioSnapshot();
  const changedListeners = new Set<(event: StudioChangedEvent) => void>();
  const invalidatedListeners = new Set<(event: StudioInvalidatedEvent) => void>();
  const machineWarningListeners = new Set<(warning: StudioMachineWarning | null) => void>();
  const studioCalls: Array<{ readonly name: string; readonly args: ReadonlyArray<unknown> }> = [];
  const accountData = new Set(options.studioAccountData ?? []);
  // Chats as renames and moves left them, so a later call answers with the latest.
  const changedChats = new Map<string, StudioChat>();
  const chatNow = (chatId: string): StudioChat | undefined =>
    changedChats.get(chatId) ?? currentSnapshot.chats.find((c) => c.chat.chatId === chatId)?.chat;

  const record = (name: string, ...args: ReadonlyArray<unknown>) => {
    studioCalls.push({ name, args });
  };

  // With presenter view's calls, as the window's API has them; no second display.
  const api: StudioZekeApi &
    SlidesPresenterZekeApi &
    StudioPublishZekeApi &
    StudioPrivateCopyZekeApi &
    StudioMachineLoadZekeApi = {
    ...fakePresenterApi().api,
    getStudioSnapshot: () => {
      record("getStudioSnapshot");
      if (options.studioHandlers?.getStudioSnapshot !== undefined) {
        return options.studioHandlers.getStudioSnapshot();
      }
      return Promise.resolve(currentSnapshot);
    },
    getStudioChatPage: (chatId, expectedScope) => {
      record("getStudioChatPage", chatId, expectedScope);
      if (options.studioHandlers?.getStudioChatPage !== undefined) {
        return options.studioHandlers.getStudioChatPage(chatId, expectedScope);
      }
      return Promise.resolve<StudioAnswer<StudioChatPage>>({
        ok: false,
        error: "not_found",
        message: "This thread was not found.",
      });
    },
    createStudioChat: (request) => {
      record("createStudioChat", request);
      if (options.studioHandlers?.createStudioChat !== undefined) {
        return options.studioHandlers.createStudioChat(request);
      }
      const now = new Date().toISOString();
      const chat: StudioChat = {
        chatId: `chat-${studioCalls.length}`,
        title: request?.title ?? "Untitled thread",
        titleSource: "auto",
        ...topLevelStudioChatPlace,
        projectId: request?.projectId ?? null,
        codebaseId: request?.codebaseId ?? null,
        executionMode:
          request?.executionMode ?? (request?.codebaseId ? "worktree" : "project_only"),
        worktreePath: null,
        worktreeBranch: null,
        status: "active",
        workDir: null,
        draftText: "",
        lastTarget: request?.lastTarget ?? null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      return Promise.resolve<StudioAnswer<StudioChat>>({ ok: true, data: chat });
    },
    updateStudioDraft: (request) => {
      record("updateStudioDraft", request);
      if (options.studioHandlers?.updateStudioDraft !== undefined) {
        return options.studioHandlers.updateStudioDraft(request);
      }
      const now = new Date().toISOString();
      return Promise.resolve<StudioAnswer<StudioChat>>({
        ok: true,
        data: {
          chatId: request.chatId,
          title: "Conversation",
          titleSource: "auto",
          ...topLevelStudioChatPlace,
          projectId: null,
          codebaseId: null,
          executionMode: "project_only" as const,
          worktreePath: null,
          worktreeBranch: null,
          status: "active",
          workDir: null,
          draftText: request.draftText,
          lastTarget: request.lastTarget ?? null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      });
    },
    archiveStudioChat: (chatId, expectedScope) => {
      record("archiveStudioChat", chatId, expectedScope);
      if (options.studioHandlers?.archiveStudioChat !== undefined) {
        return options.studioHandlers.archiveStudioChat(chatId, expectedScope);
      }
      const now = new Date().toISOString();
      return Promise.resolve<StudioAnswer<StudioChat>>({
        ok: true,
        data: {
          chatId,
          title: "Archived",
          titleSource: "auto",
          ...topLevelStudioChatPlace,
          projectId: null,
          codebaseId: null,
          executionMode: "project_only" as const,
          worktreePath: null,
          worktreeBranch: null,
          status: "archived",
          workDir: null,
          draftText: "",
          lastTarget: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      });
    },
    deleteStudioChat: (chatId, expectedScope, deleteOptions) => {
      record("deleteStudioChat", chatId, expectedScope, deleteOptions);
      if (options.studioHandlers?.deleteStudioChat !== undefined) {
        return options.studioHandlers.deleteStudioChat(chatId, expectedScope, deleteOptions);
      }
      return Promise.resolve({
        ok: true,
        data: {
          deleted: true,
          trashedFolder: true,
          removedWorktree: deleteOptions?.removeWorktree === true,
        },
      });
    },
    setStudioVisibleChat: (chatId, expectedScope) => {
      record("setStudioVisibleChat", chatId, expectedScope);
      if (options.studioHandlers?.setStudioVisibleChat !== undefined) {
        return options.studioHandlers.setStudioVisibleChat(chatId, expectedScope);
      }
      return Promise.resolve();
    },
    previewStudioHandoff: (request) => {
      record("previewStudioHandoff", request);
      if (options.studioHandlers?.previewStudioHandoff !== undefined) {
        return options.studioHandlers.previewStudioHandoff(request);
      }
      const preview: StudioHandoffPreview = {
        required: false,
        fromProvider: null,
        fromModel: null,
        toProvider: request.target.provider,
        toModel: request.target.model,
        previousPermissionMode: null,
        requestedPermissionMode: request.target.options.permissionMode,
        effectivePermissionMode: request.target.options.permissionMode,
        permissionNarrowed: false,
        includedMessageCount: 0,
        totalMessageCount: 0,
        omittedMessageCount: 0,
        truncatedMessageCount: 0,
        includedCharCount: 0,
        charBudget: 24_000,
        includedActivityRunCount: 0,
        omittedDetails: [],
        summaryExcerpt: "",
      };
      return Promise.resolve<StudioAnswer<StudioHandoffPreview>>({ ok: true, data: preview });
    },
    startStudioRun: (request) => {
      record("startStudioRun", request);
      if (options.studioHandlers?.startStudioRun !== undefined) {
        return options.studioHandlers.startStudioRun(request);
      }
      const now = new Date().toISOString();
      const run: StudioRun = {
        runId: `run-${studioCalls.length}`,
        chatId: request.chatId,
        userMessageId: `msg-${studioCalls.length}`,
        assistantMessageId: null,
        clientRequestId: request.clientRequestId,
        requestHash: "hash",
        target: request.target,
        origin: "studio",
        parentRunId: null,
        recoveryOfRunId: null,
        providerSessionId: null,
        status: "queued",
        plan: null,
        errorCode: null,
        errorMessage: null,
        createdAt: now,
        startedAt: null,
        finishedAt: null,
        suspendedAt: null,
      };
      return Promise.resolve({ ok: true, data: { run, replayed: false } });
    },
    cancelStudioRun: (request) => {
      record("cancelStudioRun", request);
      if (options.studioHandlers?.cancelStudioRun !== undefined) {
        return options.studioHandlers.cancelStudioRun(request);
      }
      return Promise.resolve({ ok: true, data: { cancelled: true } });
    },
    stopStudioThread: (request) => {
      record("stopStudioThread", request);
      if (options.studioHandlers?.stopStudioThread !== undefined) {
        return options.studioHandlers.stopStudioThread(request);
      }
      return Promise.resolve({ ok: true, data: { stopped: true, stoppedInside: 0 } });
    },
    moveStudioThread: (request) => {
      record("moveStudioThread", request);
      if (options.studioHandlers?.moveStudioThread !== undefined) {
        return options.studioHandlers.moveStudioThread(request);
      }
      return Promise.resolve({ ok: true, data: { moved: true } });
    },
    decideStudioApproval: (request) => {
      record("decideStudioApproval", request);
      if (options.studioHandlers?.decideStudioApproval !== undefined) {
        return options.studioHandlers.decideStudioApproval(request);
      }
      const now = new Date().toISOString();
      const approval: StudioApproval = {
        approvalId: request.approvalId,
        runId: request.runId,
        chatId: "chat-1",
        kind: "command",
        title: "Approval",
        plainSummary: "Summary",
        technicalDetails: null,
        targetPath: null,
        status: "decided",
        decision: request.decision,
        decisionNote: request.decisionNote ?? null,
        requestedAt: now,
        decidedAt: now,
        settledAt: null,
      };
      return Promise.resolve({ ok: true, data: approval });
    },
    getStudioThreadConnections: (request) => {
      record("getStudioThreadConnections", request);
      return (
        options.studioHandlers?.getStudioThreadConnections?.(request) ??
        Promise.resolve({
          ok: false,
          error: "not_found",
          message: "There are no connected apps.",
        })
      );
    },
    setStudioThreadConnection: (request) => {
      record("setStudioThreadConnection", request);
      return (
        options.studioHandlers?.setStudioThreadConnection?.(request) ??
        Promise.resolve({
          ok: false,
          error: "not_found",
          message: "There are no connected apps.",
        })
      );
    },
    addStudioConnectionToProject: (request) => {
      record("addStudioConnectionToProject", request);
      return (
        options.studioHandlers?.addStudioConnectionToProject?.(request) ??
        Promise.resolve({
          ok: false,
          error: "not_found",
          message: "There are no connected apps.",
        })
      );
    },
    allowStudioConnectionTool: (request) => {
      record("allowStudioConnectionTool", request);
      return (
        options.studioHandlers?.allowStudioConnectionTool?.(request) ??
        Promise.resolve({
          ok: false,
          error: "not_found",
          message: "There are no connected apps.",
        })
      );
    },
    letStudioFullAccessUseApps: (request) => {
      record("letStudioFullAccessUseApps", request);
      return (
        options.studioHandlers?.letStudioFullAccessUseApps?.(request) ??
        Promise.resolve({
          ok: false,
          error: "not_found",
          message: "There are no connected apps.",
        })
      );
    },
    answerStudioQuestion: (request) => {
      record("answerStudioQuestion", request);
      if (options.studioHandlers?.answerStudioQuestion !== undefined) {
        return options.studioHandlers.answerStudioQuestion(request);
      }
      return Promise.resolve({
        ok: false,
        error: "not_found",
        message: "This question is no longer in Studio.",
      });
    },
    answerStudioSend: (request) => {
      record("answerStudioSend", request);
      return (
        options.studioHandlers?.answerStudioSend?.(request) ??
        Promise.resolve({
          ok: false,
          error: "not_found",
          message: "This message is no longer in Studio.",
        })
      );
    },
    sendStudioPassage: (request) => {
      record("sendStudioPassage", request);
      return (
        options.studioHandlers?.sendStudioPassage?.(request) ??
        Promise.resolve({
          ok: false,
          error: "not_found",
          message: "This reply is no longer in Studio.",
        })
      );
    },
    answerStudioSpaceEdit: (request) => {
      record("answerStudioSpaceEdit", request);
      return (
        options.studioHandlers?.answerStudioSpaceEdit?.(request) ??
        Promise.resolve({
          ok: false,
          error: "not_found",
          message: "This change is no longer in Studio.",
        })
      );
    },
    decideStudioTalk: (request) => {
      record("decideStudioTalk", request);
      return (
        options.studioHandlers?.decideStudioTalk?.(request) ??
        Promise.resolve({ ok: true, data: { decided: true } })
      );
    },
    tryHeldStudioRunNow: (request) => {
      record("tryHeldStudioRunNow", request);
      return Promise.resolve({ ok: true, data: { tried: true } });
    },
    continueStudioChatWithMail: (request) => {
      record("continueStudioChatWithMail", request);
      return Promise.resolve({ ok: true, data: { continued: true } });
    },
    recoverStudioRun: (request) => {
      record("recoverStudioRun", request);
      if (options.studioHandlers?.recoverStudioRun !== undefined) {
        return options.studioHandlers.recoverStudioRun(request);
      }
      return Promise.resolve({
        ok: false,
        error: "not_found",
        message: "Interrupted task was not found.",
      });
    },
    getStudioCapabilities: (refresh) => {
      record("getStudioCapabilities", refresh);
      if (options.studioHandlers?.getStudioCapabilities !== undefined) {
        return options.studioHandlers.getStudioCapabilities(refresh);
      }
      return Promise.resolve<ReadonlyArray<RunnerProviderCapability>>(currentSnapshot.capabilities);
    },
    triggerStudioProviderAction: (request) => {
      record("triggerStudioProviderAction", request);
      if (options.studioHandlers?.triggerStudioProviderAction !== undefined) {
        return options.studioHandlers.triggerStudioProviderAction(request);
      }
      return Promise.resolve({ ok: true, data: { capabilities: currentSnapshot.capabilities } });
    },
    hasStudioAccountData: (accountId) => {
      record("hasStudioAccountData", accountId);
      if (options.studioHandlers?.hasStudioAccountData !== undefined) {
        return options.studioHandlers.hasStudioAccountData(accountId);
      }
      return Promise.resolve(accountData.has(accountId));
    },
    deleteStudioAccountData: (accountId) => {
      record("deleteStudioAccountData", accountId);
      if (options.studioHandlers?.deleteStudioAccountData !== undefined) {
        return options.studioHandlers.deleteStudioAccountData(accountId);
      }
      const existed = accountData.delete(accountId);
      return Promise.resolve({ ok: true, data: { trashedAccount: existed } });
    },
    pickStudioAttachments: (request) => {
      record("pickStudioAttachments", request);
      if (options.studioHandlers?.pickStudioAttachments !== undefined) {
        return options.studioHandlers.pickStudioAttachments(request);
      }
      return Promise.resolve<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>>({
        ok: true,
        data: [],
      });
    },
    importStudioAttachments: (request) => {
      record("importStudioAttachments", request);
      if (options.studioHandlers?.importStudioAttachments !== undefined) {
        return options.studioHandlers.importStudioAttachments(request);
      }
      return Promise.resolve<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>>({
        ok: true,
        data: [],
      });
    },
    listStudioLibraryFiles: (request) => {
      record("listStudioLibraryFiles", request);
      if (options.studioHandlers?.listStudioLibraryFiles !== undefined) {
        return options.studioHandlers.listStudioLibraryFiles(request);
      }
      return Promise.resolve<StudioAnswer<ReadonlyArray<StudioLibraryFile>>>({
        ok: true,
        data: (currentSnapshot.libraryFiles ?? []).filter(
          (file) =>
            request?.sourceChatId === undefined || file.sourceChatId === request.sourceChatId,
        ),
      });
    },
    searchStudioLibraryFiles: (request) => {
      record("searchStudioLibraryFiles", request);
      if (options.studioHandlers?.searchStudioLibraryFiles !== undefined) {
        return options.studioHandlers.searchStudioLibraryFiles(request);
      }
      return Promise.resolve<StudioAnswer<ReadonlyArray<StudioLibrarySearchMatch>>>({
        ok: true,
        data: [],
      });
    },
    startNewStudioChatWithFile: (request) => {
      record("startNewStudioChatWithFile", request);
      if (options.studioHandlers?.startNewStudioChatWithFile !== undefined) {
        return options.studioHandlers.startNewStudioChatWithFile(request);
      }
      const now = new Date().toISOString();
      const chat: StudioChat = {
        chatId: `chat-file-${studioCalls.length}`,
        title: request.title ?? "Untitled thread",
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
        lastTarget: request.lastTarget ?? null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      const attachment: StudioAttachmentRef = {
        fileId: request.fileId,
        name: "file.txt",
        relativePath: `library/${request.fileId}/current/file.txt`,
        mimeType: "text/plain",
        sizeBytes: 0,
      };
      return Promise.resolve<StudioAnswer<StudioStartNewChatWithFileResult>>({
        ok: true,
        data: { chat, attachment },
      });
    },
    listStudioLibraryFileVersions: (request) => {
      record("listStudioLibraryFileVersions", request);
      if (options.studioHandlers?.listStudioLibraryFileVersions !== undefined) {
        return options.studioHandlers.listStudioLibraryFileVersions(request);
      }
      return Promise.resolve<StudioAnswer<ReadonlyArray<StudioLibraryFileVersion>>>({
        ok: true,
        data: [],
      });
    },
    restoreStudioLibraryFileVersion: (request) => {
      record("restoreStudioLibraryFileVersion", request);
      if (options.studioHandlers?.restoreStudioLibraryFileVersion !== undefined) {
        return options.studioHandlers.restoreStudioLibraryFileVersion(request);
      }
      return Promise.resolve<StudioAnswer<StudioRestoreLibraryFileVersionResult>>({
        ok: false,
        error: "not_found",
        message: "That file version was not found.",
      });
    },
    openStudioLibraryFile: (request) => {
      record("openStudioLibraryFile", request);
      if (options.studioHandlers?.openStudioLibraryFile !== undefined) {
        return options.studioHandlers.openStudioLibraryFile(request);
      }
      return Promise.resolve<StudioAnswer<StudioOpenLibraryFileResult>>({
        ok: true,
        data: { watched: true },
      });
    },
    readStudioLibraryFilePreview: (request) => {
      record("readStudioLibraryFilePreview", request);
      if (options.studioHandlers?.readStudioLibraryFilePreview !== undefined) {
        return options.studioHandlers.readStudioLibraryFilePreview(request);
      }
      return Promise.resolve<StudioAnswer<StudioLibraryFilePreviewPayload>>({
        ok: false,
        error: "not_found",
        message: "Preview unavailable.",
      });
    },
    revealStudioLibraryFile: (request) => {
      record("revealStudioLibraryFile", request);
      if (options.studioHandlers?.revealStudioLibraryFile !== undefined) {
        return options.studioHandlers.revealStudioLibraryFile(request);
      }
      return Promise.resolve<StudioAnswer<StudioRevealLibraryFileResult>>({
        ok: true,
        data: { revealed: true },
      });
    },
    saveStudioLibraryFileCopy: (request) => {
      record("saveStudioLibraryFileCopy", request);
      if (options.studioHandlers?.saveStudioLibraryFileCopy !== undefined) {
        return options.studioHandlers.saveStudioLibraryFileCopy(request);
      }
      return Promise.resolve<StudioAnswer<StudioSaveLibraryFileCopyResult>>({
        ok: true,
        data: { saved: true, fileName: "copy.txt" },
      });
    },
    createStudioDocument: (request) => {
      record("createStudioDocument", request);
      if (options.studioHandlers?.createStudioDocument !== undefined) {
        return options.studioHandlers.createStudioDocument(request);
      }
      return Promise.resolve({
        ok: false,
        error: "not_found",
        message: "Document creation not mocked.",
      });
    },
    readStudioDocument: (request) => {
      record("readStudioDocument", request);
      if (options.studioHandlers?.readStudioDocument !== undefined) {
        return options.studioHandlers.readStudioDocument(request);
      }
      return Promise.resolve({
        ok: false,
        error: "not_found",
        message: "Document read not mocked.",
      });
    },
    listStudioBoardRuns: (request) => {
      record("listStudioBoardRuns", request);
      return (
        options.studioHandlers?.listStudioBoardRuns?.(request) ??
        Promise.resolve({ ok: true, data: [] })
      );
    },
    listStudioDocRuns: (request) => {
      record("listStudioDocRuns", request);
      return (
        options.studioHandlers?.listStudioDocRuns?.(request) ??
        Promise.resolve({ ok: true, data: [] })
      );
    },
    undoStudioDocRun: (request) => {
      record("undoStudioDocRun", request);
      return (
        options.studioHandlers?.undoStudioDocRun?.(request) ??
        Promise.resolve({ ok: false, error: "not_found", message: "Undo not mocked." })
      );
    },
    closeStudioDocRun: (request) => {
      record("closeStudioDocRun", request);
      return (
        options.studioHandlers?.closeStudioDocRun?.(request) ??
        Promise.resolve({ ok: true, data: null })
      );
    },
    settleStudioBoardRun: (request) => {
      record("settleStudioBoardRun", request);
      return (
        options.studioHandlers?.settleStudioBoardRun?.(request) ??
        Promise.resolve({ ok: true, data: { kept: 0 } })
      );
    },
    stopStudioBoardRuns: (request) => {
      record("stopStudioBoardRuns", request);
      return (
        options.studioHandlers?.stopStudioBoardRuns?.(request) ??
        Promise.resolve({ ok: true, data: { left: 0 } })
      );
    },
    patchStudioDocument: (request) => {
      record("patchStudioDocument", request);
      if (options.studioHandlers?.patchStudioDocument !== undefined) {
        return options.studioHandlers.patchStudioDocument(request);
      }
      return Promise.resolve({
        ok: false,
        error: "not_found",
        message: "Document patch not mocked.",
      });
    },
    exportStudioDocument: (request) => {
      record("exportStudioDocument", request);
      if (options.studioHandlers?.exportStudioDocument !== undefined) {
        return options.studioHandlers.exportStudioDocument(request);
      }
      return Promise.resolve({
        ok: false,
        error: "not_found",
        message: "Document export not mocked.",
      });
    },
    saveStudioDocumentExport: (request) => {
      record("saveStudioDocumentExport", request);
      if (options.studioHandlers?.saveStudioDocumentExport !== undefined) {
        return options.studioHandlers.saveStudioDocumentExport(request);
      }
      return Promise.resolve<StudioAnswer<StudioSaveLibraryFileCopyResult>>({
        ok: true,
        data: { saved: true, fileName: `export.${request.format}` },
      });
    },
    saveStudioDocumentExportToDownloads: (request) => {
      record("saveStudioDocumentExportToDownloads", request);
      if (options.studioHandlers?.saveStudioDocumentExportToDownloads !== undefined) {
        return options.studioHandlers.saveStudioDocumentExportToDownloads(request);
      }
      return Promise.resolve({
        ok: true,
        data: {
          exportId: "export-1",
          fileName: `export.${request.format}`,
          folderName: "Downloads",
          versionNumber: request.versionNumber ?? 1,
          isLatestVersion: true,
        },
      });
    },
    showStudioDocumentExport: (request) => {
      record("showStudioDocumentExport", request);
      return Promise.resolve({ ok: true, data: { shown: true } });
    },
    editStudioMarkdownFile: (request) => {
      record("editStudioMarkdownFile", request);
      if (options.studioHandlers?.editStudioMarkdownFile !== undefined) {
        return options.studioHandlers.editStudioMarkdownFile(request);
      }
      return Promise.resolve({ ok: false, error: "not_found", message: "Edit not mocked." });
    },
    importStudioSpreadsheetCopy: (request) => {
      record("importStudioSpreadsheetCopy", request);
      if (options.studioHandlers?.importStudioSpreadsheetCopy !== undefined) {
        return options.studioHandlers.importStudioSpreadsheetCopy(request);
      }
      return Promise.resolve({
        ok: false,
        error: "not_found",
        message: "Spreadsheet import not mocked.",
      });
    },
    importStudioSlidesImage: (request) => {
      record("importStudioSlidesImage", request);
      if (options.studioHandlers?.importStudioSlidesImage !== undefined) {
        return options.studioHandlers.importStudioSlidesImage(request);
      }
      return Promise.resolve({
        ok: false,
        error: "not_found",
        message: "Slides image import not mocked.",
      });
    },
    readStudioDocImage: (request) => {
      record("readStudioDocImage", request);
      return (
        options.studioHandlers?.readStudioDocImage?.(request) ??
        Promise.resolve({ ok: true, data: null })
      );
    },
    importStudioDocImage: (request) => {
      record("importStudioDocImage", request);
      if (options.studioHandlers?.importStudioDocImage !== undefined) {
        return options.studioHandlers.importStudioDocImage(request);
      }
      return Promise.resolve({
        ok: false,
        error: "not_found",
        message: "Doc image import not mocked.",
      });
    },
    createStudioProject: (request) => {
      record("createStudioProject", request);
      if (options.studioHandlers?.createStudioProject !== undefined) {
        return options.studioHandlers.createStudioProject(request);
      }
      const now = new Date().toISOString();
      return Promise.resolve<StudioAnswer<StudioProject>>({
        ok: true,
        data: {
          projectId: `project-${studioCalls.length}`,
          name: request.name.trim(),
          tintIndex: request.tintIndex ?? 0,
          instructions: request.instructions ?? "",
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
        },
      });
    },
    updateStudioProject: (request) => {
      record("updateStudioProject", request);
      if (options.studioHandlers?.updateStudioProject !== undefined) {
        return options.studioHandlers.updateStudioProject(request);
      }
      const existing = currentSnapshot.projects.find((p) => p.projectId === request.projectId);
      if (existing === undefined) {
        return Promise.resolve<StudioAnswer<StudioProject>>({
          ok: false,
          error: "not_found",
          message: "Studio project was not found.",
        });
      }
      return Promise.resolve<StudioAnswer<StudioProject>>({
        ok: true,
        data: {
          ...existing,
          ...(request.name !== undefined ? { name: request.name } : {}),
          ...(request.tintIndex !== undefined ? { tintIndex: request.tintIndex } : {}),
          ...(request.instructions !== undefined ? { instructions: request.instructions } : {}),
          updatedAt: new Date().toISOString(),
        },
      });
    },
    archiveStudioProject: (projectId, expectedScope) => {
      record("archiveStudioProject", projectId, expectedScope);
      if (options.studioHandlers?.archiveStudioProject !== undefined) {
        return options.studioHandlers.archiveStudioProject(projectId, expectedScope);
      }
      const existing = currentSnapshot.projects.find((p) => p.projectId === projectId);
      const now = new Date().toISOString();
      return Promise.resolve<StudioAnswer<StudioProject>>(
        existing === undefined
          ? { ok: false, error: "not_found", message: "Studio project was not found." }
          : { ok: true, data: { ...existing, archivedAt: now, updatedAt: now } },
      );
    },
    renameStudioChat: (request) => {
      record("renameStudioChat", request);
      if (options.studioHandlers?.renameStudioChat !== undefined) {
        return options.studioHandlers.renameStudioChat(request);
      }
      const existing = chatNow(request.chatId);
      if (existing === undefined) {
        return Promise.resolve<StudioAnswer<StudioChat>>({
          ok: false,
          error: "not_found",
          message: "Studio chat was not found.",
        });
      }
      const renamed: StudioChat = { ...existing, title: request.title.trim(), titleSource: "user" };
      changedChats.set(renamed.chatId, renamed);
      return Promise.resolve<StudioAnswer<StudioChat>>({ ok: true, data: renamed });
    },
    findStudioChat: (chatId, expectedScope) => {
      record("findStudioChat", chatId, expectedScope);
      if (options.studioHandlers?.findStudioChat !== undefined) {
        return options.studioHandlers.findStudioChat(chatId, expectedScope);
      }
      return Promise.resolve<StudioAnswer<StudioChat | null>>({
        ok: true,
        data: chatNow(chatId) ?? null,
      });
    },
    reopenStudioChat: (chatId, expectedScope) => {
      record("reopenStudioChat", chatId, expectedScope);
      if (options.studioHandlers?.reopenStudioChat !== undefined) {
        return options.studioHandlers.reopenStudioChat(chatId, expectedScope);
      }
      const now = new Date().toISOString();
      return Promise.resolve<StudioAnswer<StudioChat>>({
        ok: true,
        data: {
          chatId,
          title: "Reopened",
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
          lastTarget: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      });
    },
    listArchivedStudioChats: (expectedScope, view) => {
      record("listArchivedStudioChats", expectedScope, view);
      if (options.studioHandlers?.listArchivedStudioChats !== undefined) {
        return options.studioHandlers.listArchivedStudioChats(expectedScope, view);
      }
      return Promise.resolve<StudioAnswer<ReadonlyArray<StudioChat>>>({ ok: true, data: [] });
    },
    countArchivedStudioChats: async (projectId, expectedScope) => {
      record("countArchivedStudioChats", projectId, expectedScope);
      if (options.studioHandlers?.countArchivedStudioChats !== undefined) {
        return options.studioHandlers.countArchivedStudioChats(projectId, expectedScope);
      }
      const listed = await options.studioHandlers?.listArchivedStudioChats?.(expectedScope);
      return listed?.ok === false
        ? listed
        : {
            ok: true,
            data: (listed?.data ?? []).filter((chat) => chat.projectId === projectId).length,
          };
    },
    moveStudioChatToProject: (request) => {
      record("moveStudioChatToProject", request);
      if (options.studioHandlers?.moveStudioChatToProject !== undefined) {
        return options.studioHandlers.moveStudioChatToProject(request);
      }
      const existing = chatNow(request.chatId);
      if (existing === undefined) {
        return Promise.resolve<StudioAnswer<StudioChat>>({
          ok: false,
          error: "not_found",
          message: "Studio chat was not found.",
        });
      }
      const moved: StudioChat = {
        ...existing,
        projectId: request.projectId,
        codebaseId: null,
        executionMode: "project_only",
        worktreePath: null,
        worktreeBranch: null,
      };
      changedChats.set(moved.chatId, moved);
      return Promise.resolve<StudioAnswer<StudioChat>>({ ok: true, data: moved });
    },
    pickStudioCodebaseFolder: (request) => {
      record("pickStudioCodebaseFolder", request);
      if (options.studioHandlers?.pickStudioCodebaseFolder !== undefined) {
        return options.studioHandlers.pickStudioCodebaseFolder(request);
      }
      return Promise.resolve({ ok: true as const, data: null });
    },
    attachStudioProjectCodebase: (request) => {
      record("attachStudioProjectCodebase", request);
      if (options.studioHandlers?.attachStudioProjectCodebase !== undefined) {
        return options.studioHandlers.attachStudioProjectCodebase(request);
      }
      const now = new Date().toISOString();
      const setupCommand = request.setupCommand ?? null;
      return Promise.resolve({
        ok: true as const,
        data: {
          codebaseId: `codebase-${request.rootPath.split("/").at(-1) ?? "folder"}`,
          projectId: request.projectId,
          name: request.rootPath.split("/").at(-1) ?? "folder",
          rootPath: request.rootPath,
          origin: "attached" as const,
          isGitRepo: true,
          hasRemote: false,
          defaultBranch: "main",
          gitCommonDir: `${request.rootPath}/.git`,
          defaultMode: "worktree" as const,
          setupCommand,
          setupApprovedAt: setupCommand !== null && request.setupApproved === true ? now : null,
          privateFiles: request.privateFiles ?? null,
          sourceChatId: null,
          sourceRunId: null,
          trustedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      });
    },
    updateStudioProjectCodebase: (request) => {
      record("updateStudioProjectCodebase", request);
      if (options.studioHandlers?.updateStudioProjectCodebase !== undefined) {
        return options.studioHandlers.updateStudioProjectCodebase(request);
      }
      return Promise.resolve({
        ok: false as const,
        error: "not_found" as const,
        message: "That folder is no longer linked to this project.",
      });
    },
    moveStudioCodebaseToProject: (request) => {
      record("moveStudioCodebaseToProject", request);
      if (options.studioHandlers?.moveStudioCodebaseToProject !== undefined) {
        return options.studioHandlers.moveStudioCodebaseToProject(request);
      }
      const existing = currentSnapshot.codebases.find((c) => c.codebaseId === request.codebaseId);
      if (existing === undefined) {
        return Promise.resolve({
          ok: false as const,
          error: "not_found" as const,
          message: "Repo not found.",
        });
      }
      const updated = { ...existing, projectId: request.projectId };
      currentSnapshot = {
        ...currentSnapshot,
        codebases: currentSnapshot.codebases.map((c) =>
          c.codebaseId === request.codebaseId ? updated : c,
        ),
      };
      return Promise.resolve({ ok: true as const, data: updated });
    },
    detachStudioProjectCodebase: (request) => {
      record("detachStudioProjectCodebase", request);
      if (options.studioHandlers?.detachStudioProjectCodebase !== undefined) {
        return options.studioHandlers.detachStudioProjectCodebase(request);
      }
      return Promise.resolve({ ok: true as const, data: { detached: true } });
    },
    inspectStudioCodebaseRemoval: (request) => {
      record("inspectStudioCodebaseRemoval", request);
      if (options.studioHandlers?.inspectStudioCodebaseRemoval !== undefined) {
        return options.studioHandlers.inspectStudioCodebaseRemoval(request);
      }
      const existing = currentSnapshot.codebases.find((c) => c.codebaseId === request.codebaseId);
      if (existing === undefined) {
        return Promise.resolve({
          ok: false as const,
          error: "not_found" as const,
          message: "Repo not found.",
        });
      }
      return Promise.resolve({
        ok: true as const,
        data: {
          codebaseId: existing.codebaseId,
          name: existing.name,
          rootPath: existing.rootPath,
          origin: existing.origin ?? "attached",
          isGitRepo: existing.isGitRepo,
          folderExists: true,
          modifiedCount: 0,
          unpushedCount: 0,
          activeRunCount: 0,
          linkedWorktreeCount: 0,
        },
      });
    },
    removeStudioManagedCodebase: (request) => {
      record("removeStudioManagedCodebase", request);
      if (options.studioHandlers?.removeStudioManagedCodebase !== undefined) {
        return options.studioHandlers.removeStudioManagedCodebase(request);
      }
      currentSnapshot = {
        ...currentSnapshot,
        codebases: currentSnapshot.codebases.filter((c) => c.codebaseId !== request.codebaseId),
      };
      return Promise.resolve({
        ok: true as const,
        data: { removed: true, trashedFolder: true },
      });
    },
    revealStudioCodebaseFolder: (request) => {
      record("revealStudioCodebaseFolder", request);
      if (options.studioHandlers?.revealStudioCodebaseFolder !== undefined) {
        return options.studioHandlers.revealStudioCodebaseFolder(request);
      }
      return Promise.resolve({ ok: true as const, data: { revealed: true } });
    },
    openStudioCodebaseInTerminal: (request) => {
      record("openStudioCodebaseInTerminal", request);
      if (options.studioHandlers?.openStudioCodebaseInTerminal !== undefined) {
        return options.studioHandlers.openStudioCodebaseInTerminal(request);
      }
      return Promise.resolve({ ok: true as const, data: { opened: true } });
    },
    pickStudioCodebaseStorageFolder: (request) => {
      record("pickStudioCodebaseStorageFolder", request);
      if (options.studioHandlers?.pickStudioCodebaseStorageFolder !== undefined) {
        return options.studioHandlers.pickStudioCodebaseStorageFolder(request);
      }
      return Promise.resolve({ ok: true as const, data: null });
    },
    getStudioCodebaseStorageUsage: (request) => {
      record("getStudioCodebaseStorageUsage", request);
      if (options.studioHandlers?.getStudioCodebaseStorageUsage !== undefined) {
        return options.studioHandlers.getStudioCodebaseStorageUsage(request);
      }
      const managed = currentSnapshot.codebases.filter(
        (c) => c.origin === "cloned" || c.origin === "created",
      );
      return Promise.resolve({
        ok: true as const,
        data: {
          defaultPath: "/tmp/.zeke/studio/codebases",
          managedCount: managed.length,
          totalBytes: 0,
          byCodebaseId: {},
        },
      });
    },
    getNewStudioRepositoryOptions: (request) => {
      record("getNewStudioRepositoryOptions", request);
      return (
        options.studioHandlers?.getNewStudioRepositoryOptions?.(request) ??
        Promise.resolve({ ok: true as const, data: { github: "not_authenticated" as const } })
      );
    },
    pickNewStudioRepositoryPlace: (request) => {
      record("pickNewStudioRepositoryPlace", request);
      return (
        options.studioHandlers?.pickNewStudioRepositoryPlace?.(request) ??
        Promise.resolve({ ok: true as const, data: null })
      );
    },
    createStudioRepository: (request) => {
      record("createStudioRepository", request);
      return (
        options.studioHandlers?.createStudioRepository?.(request) ??
        Promise.resolve({
          ok: false as const,
          error: "invalid_request" as const,
          message: "Choose where the repo goes first.",
        })
      );
    },
    findStudioPrivateFiles: (request) => {
      record("findStudioPrivateFiles", request);
      if (options.studioHandlers?.findStudioPrivateFiles !== undefined) {
        return options.studioHandlers.findStudioPrivateFiles(request);
      }
      return Promise.resolve({
        ok: true as const,
        data: { source: "env_files" as const, files: [], refused: [], isComplete: true },
      });
    },
    setStudioChatExecutionTarget: (request) => {
      record("setStudioChatExecutionTarget", request);
      if (options.studioHandlers?.setStudioChatExecutionTarget !== undefined) {
        return options.studioHandlers.setStudioChatExecutionTarget(request);
      }
      const existing = chatNow(request.chatId);
      if (existing === undefined) {
        return Promise.resolve<StudioAnswer<StudioChat>>({
          ok: false,
          error: "not_found",
          message: "Studio chat was not found.",
        });
      }
      const moved: StudioChat = {
        ...existing,
        codebaseId: request.codebaseId,
        executionMode: request.executionMode,
        worktreePath: null,
        worktreeBranch: null,
      };
      changedChats.set(moved.chatId, moved);
      return Promise.resolve<StudioAnswer<StudioChat>>({ ok: true, data: moved });
    },
    inspectStudioChatWorktree: (request) => {
      record("inspectStudioChatWorktree", request);
      if (options.studioHandlers?.inspectStudioChatWorktree !== undefined) {
        return options.studioHandlers.inspectStudioChatWorktree(request);
      }
      const chat = chatNow(request.chatId);
      return Promise.resolve<StudioAnswer<StudioChatWorktreeInfo>>({
        ok: true,
        data: {
          hasWorktree: chat?.worktreePath !== null && chat?.worktreePath !== undefined,
          codebaseName: null,
          branch: chat?.worktreeBranch ?? null,
          worktreePath: chat?.worktreePath ?? null,
          modifiedCount: 0,
          unpushedCount: 0,
          hasBranchlessCommits: false,
          couldNotCheck: false,
          hasClonedRepository: false,
        },
      });
    },
    openStudioChatInTerminal: (request) => {
      record("openStudioChatInTerminal", request);
      if (options.studioHandlers?.openStudioChatInTerminal !== undefined) {
        return options.studioHandlers.openStudioChatInTerminal(request);
      }
      return Promise.resolve({ ok: true, data: { opened: true } });
    },
    openStudioChatInEditor: (request) => {
      record("openStudioChatInEditor", request);
      if (options.studioHandlers?.openStudioChatInEditor !== undefined) {
        return options.studioHandlers.openStudioChatInEditor(request);
      }
      return Promise.resolve({ ok: true, data: { openedIn: "editor" as const } });
    },
    revealStudioChatFolder: (request) => {
      record("revealStudioChatFolder", request);
      if (options.studioHandlers?.revealStudioChatFolder !== undefined) {
        return options.studioHandlers.revealStudioChatFolder(request);
      }
      return Promise.resolve({ ok: true, data: { revealed: true } });
    },
    getStudioChatDiffSummary: (request) => {
      record("getStudioChatDiffSummary", request);
      if (options.studioHandlers?.getStudioChatDiffSummary !== undefined) {
        return options.studioHandlers.getStudioChatDiffSummary(request);
      }
      return Promise.resolve({
        ok: true,
        data: emptyStudioDiffSummary("2026-01-01T00:00:00.000Z"),
      });
    },
    getStudioChatFileDiff: (request) => {
      record("getStudioChatFileDiff", request);
      if (options.studioHandlers?.getStudioChatFileDiff !== undefined) {
        return options.studioHandlers.getStudioChatFileDiff(request);
      }
      return Promise.resolve({
        ok: false,
        error: "invalid_state" as const,
        message: "This file has no changes to show. Refresh to see the latest.",
      });
    },
    getStudioChatPrStatus: (request) => {
      record("getStudioChatPrStatus", request);
      if (options.studioHandlers?.getStudioChatPrStatus !== undefined) {
        return options.studioHandlers.getStudioChatPrStatus(request);
      }
      return Promise.resolve({
        ok: true,
        data: {
          available: false,
          unavailableReason: "no_git" as const,
          branch: null,
          baseBranch: null,
          hasUncommittedChanges: false,
          aheadCount: 0,
          behindCount: 0,
          hasUpstream: false,
          pr: null,
        },
      });
    },
    commitStudioChatChanges: (request) => {
      record("commitStudioChatChanges", request);
      if (options.studioHandlers?.commitStudioChatChanges !== undefined) {
        return options.studioHandlers.commitStudioChatChanges(request);
      }
      return Promise.resolve({
        ok: true,
        data: { sha: "abc1234", branch: null, leftOut: [], addedByHook: [] },
      });
    },
    pushStudioChatBranch: (request) => {
      record("pushStudioChatBranch", request);
      if (options.studioHandlers?.pushStudioChatBranch !== undefined) {
        return options.studioHandlers.pushStudioChatBranch(request);
      }
      return Promise.resolve({ ok: true, data: { branch: "feat/thread", remote: "origin" } });
    },
    createStudioChatPr: (request) => {
      record("createStudioChatPr", request);
      if (options.studioHandlers?.createStudioChatPr !== undefined) {
        return options.studioHandlers.createStudioChatPr(request);
      }
      return Promise.resolve({
        ok: true,
        data: { url: "https://github.com/example/repo/pull/1", number: 1 },
      });
    },
    mergeStudioChatPr: (request) => {
      record("mergeStudioChatPr", request);
      if (options.studioHandlers?.mergeStudioChatPr !== undefined) {
        return options.studioHandlers.mergeStudioChatPr(request);
      }
      return Promise.resolve({ ok: true, data: { merged: true as const } });
    },
    listStudioChatTurnSnapshots: (request) => {
      record("listStudioChatTurnSnapshots", request);
      if (options.studioHandlers?.listStudioChatTurnSnapshots !== undefined) {
        return options.studioHandlers.listStudioChatTurnSnapshots(request);
      }
      return Promise.resolve({ ok: true, data: [] });
    },
    undoStudioChatTurn: (request) => {
      record("undoStudioChatTurn", request);
      if (options.studioHandlers?.undoStudioChatTurn !== undefined) {
        return options.studioHandlers.undoStudioChatTurn(request);
      }
      return Promise.resolve({
        ok: true,
        data: { restored: true, needsConfirmation: false, changedFilesCount: 0 },
      });
    },
    moveStudioFileToProject: (request) => {
      record("moveStudioFileToProject", request);
      if (options.studioHandlers?.moveStudioFileToProject !== undefined) {
        return options.studioHandlers.moveStudioFileToProject(request);
      }
      const existing = (currentSnapshot.libraryFiles ?? []).find(
        (f) => f.fileId === request.fileId,
      );
      return Promise.resolve<StudioAnswer<StudioLibraryFile>>(
        existing === undefined
          ? { ok: false, error: "not_found", message: "Studio library_file was not found." }
          : { ok: true, data: { ...existing, projectId: request.projectId } },
      );
    },
    deleteStudioLibraryFile: (request) => {
      record("deleteStudioLibraryFile", request);
      if (options.studioHandlers?.deleteStudioLibraryFile !== undefined) {
        return options.studioHandlers.deleteStudioLibraryFile(request);
      }
      const existing = (currentSnapshot.libraryFiles ?? []).find(
        (f) => f.fileId === request.fileId,
      );
      return Promise.resolve<StudioAnswer<StudioLibraryFile>>(
        existing === undefined
          ? { ok: false, error: "not_found", message: "Studio library_file was not found." }
          : { ok: true, data: { ...existing, deletedAt: "2026-04-05T00:00:00.000Z" } },
      );
    },
    getStudioSettings: (expectedScope) => {
      record("getStudioSettings", expectedScope);
      if (options.studioHandlers?.getStudioSettings !== undefined) {
        return options.studioHandlers.getStudioSettings(expectedScope);
      }
      return Promise.resolve<StudioAnswer<StudioSettings>>({
        ok: true,
        data: currentSnapshot.settings,
      });
    },
    updateStudioSettings: (request) => {
      record("updateStudioSettings", request);
      if (options.studioHandlers?.updateStudioSettings !== undefined) {
        return options.studioHandlers.updateStudioSettings(request);
      }
      const settings: StudioSettings = {
        ...currentSnapshot.settings,
        ...(request.titleModel !== undefined ? { titleModel: request.titleModel } : {}),
        ...(request.codebaseStorage !== undefined
          ? { codebaseStorage: request.codebaseStorage }
          : {}),
        ...(request.autoManageClonedRepos !== undefined
          ? { autoManageClonedRepos: request.autoManageClonedRepos }
          : {}),
        ...(request.autoManageCreatedProjects !== undefined
          ? { autoManageCreatedProjects: request.autoManageCreatedProjects }
          : {}),
        ...(request.copyPrivateFiles !== undefined
          ? { copyPrivateFiles: request.copyPrivateFiles }
          : {}),
        ...(request.maxRunningThreads !== undefined
          ? { maxRunningThreads: request.maxRunningThreads }
          : {}),
        ...(request.fullAccessMaySend !== undefined
          ? { fullAccessMaySend: request.fullAccessMaySend }
          : {}),
        ...(request.fullAccessMayEditSpaces !== undefined
          ? { fullAccessMayEditSpaces: request.fullAccessMayEditSpaces }
          : {}),
        ...(request.fullAccessMayEditPersonal !== undefined
          ? { fullAccessMayEditPersonal: request.fullAccessMayEditPersonal }
          : {}),
      };
      currentSnapshot = { ...currentSnapshot, settings };
      return Promise.resolve<StudioAnswer<StudioSettings>>({ ok: true, data: settings });
    },
    onStudioChanged: (listener) => {
      changedListeners.add(listener);
      return () => {
        changedListeners.delete(listener);
      };
    },
    onStudioInvalidated: (listener) => {
      invalidatedListeners.add(listener);
      return () => {
        invalidatedListeners.delete(listener);
      };
    },
    publishStudioDocument: (request) => {
      record("publishStudioDocument", request);
      return (
        options.studioPublishHandlers?.publishStudioDocument?.(request) ??
        Promise.resolve({ status: "failed", reason: "failed", message: "Not in this test." })
      );
    },
    cancelStudioPublish: (request) => {
      record("cancelStudioPublish", request);
      return (
        options.studioPublishHandlers?.cancelStudioPublish?.(request) ?? Promise.resolve(false)
      );
    },
    listStudioPublishedCopies: (request) => {
      record("listStudioPublishedCopies", request);
      return (
        options.studioPublishHandlers?.listStudioPublishedCopies?.(request) ?? Promise.resolve([])
      );
    },
    takeStudioPrivateCopy: (request) => {
      record("takeStudioPrivateCopy", request);
      return (
        options.studioPrivateCopyHandlers?.takeStudioPrivateCopy?.(request) ??
        Promise.resolve({ status: "failed", reason: "failed", message: "Not in this test." })
      );
    },
    getStudioCopiedFrom: (request) => {
      record("getStudioCopiedFrom", request);
      return (
        options.studioPrivateCopyHandlers?.getStudioCopiedFrom?.(request) ?? Promise.resolve(null)
      );
    },
    listStudioCopiedFrom: (request) => {
      record("listStudioCopiedFrom", request);
      return (
        options.studioPrivateCopyHandlers?.listStudioCopiedFrom?.(request) ?? Promise.resolve([])
      );
    },
    getStudioMachineWarning: () => {
      record("getStudioMachineWarning");
      return (
        options.studioMachineLoadHandlers?.getStudioMachineWarning?.() ?? Promise.resolve(null)
      );
    },
    dismissStudioMachineWarning: (appearance) => {
      record("dismissStudioMachineWarning", appearance);
      return Promise.resolve();
    },
    getStudioMachineUse: (request) => {
      record("getStudioMachineUse", request);
      return (
        options.studioMachineLoadHandlers?.getStudioMachineUse?.(request) ??
        Promise.resolve({ ok: true, data: [] })
      );
    },
    onStudioMachineWarningChanged: (listener) => {
      machineWarningListeners.add(listener);
      return () => machineWarningListeners.delete(listener);
    },
  };

  return {
    api,
    studioCalls,
    setStudioSnapshot: (next: StudioSnapshot) => {
      currentSnapshot = next;
    },
    pushStudioMachineWarning: (warning: StudioMachineWarning | null) => {
      for (const listener of machineWarningListeners) {
        listener(warning);
      }
    },
    pushStudioChanged: (event: StudioChangedEvent) => {
      for (const listener of changedListeners) {
        listener(event);
      }
    },
    pushStudioInvalidated: (event: StudioInvalidatedEvent) => {
      for (const listener of invalidatedListeners) {
        listener(event);
      }
    },
  };
}
