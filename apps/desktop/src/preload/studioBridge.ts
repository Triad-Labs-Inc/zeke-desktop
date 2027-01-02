import type { IpcRenderer, IpcRendererEvent } from "electron";
import {
  type StudioChangedEvent,
  type StudioInvalidatedEvent,
  StudioIpcChannel,
  type StudioZekeApi,
} from "../studioIpc.ts";
import { StudioPublishIpcChannel, type StudioPublishZekeApi } from "../studioPublishIpc.ts";
import {
  StudioPrivateCopyIpcChannel,
  type StudioPrivateCopyZekeApi,
} from "../studioPrivateCopyIpc.ts";
import {
  StudioMachineLoadIpcChannel,
  type StudioMachineLoadZekeApi,
  type StudioMachineWarning,
} from "../studioMachineLoadIpc.ts";

const maxDroppedFilesPerImport = 32;

/**
 * Sandboxed preload bindings for Agentic Studio (`window.zeke` Studio methods).
 *
 * `pathOfFile` resolves local paths strictly from Electron `webUtils.getPathForFile`
 * so the renderer can never request arbitrary host file paths.
 */
export interface StudioPreloadIpc {
  readonly invoke: IpcRenderer["invoke"];
  readonly on: (channel: string, listener: Parameters<IpcRenderer["on"]>[1]) => unknown;
  readonly off: (channel: string, listener: Parameters<IpcRenderer["off"]>[1]) => unknown;
}

export const createStudioPreloadApi = (
  ipcRenderer: StudioPreloadIpc,
  pathOfFile: (file: File) => string = () => "",
): StudioZekeApi => ({
  getStudioSnapshot: () => ipcRenderer.invoke(StudioIpcChannel.getStudioSnapshot),
  getStudioChatPage: (chatId, expectedScope) =>
    ipcRenderer.invoke(StudioIpcChannel.getStudioChatPage, {
      chatId,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
    }),
  createStudioChat: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.createStudioChat, request ?? {}),
  updateStudioDraft: (request) => ipcRenderer.invoke(StudioIpcChannel.updateStudioDraft, request),
  archiveStudioChat: (chatId, expectedScope) =>
    ipcRenderer.invoke(StudioIpcChannel.archiveStudioChat, {
      chatId,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
    }),
  deleteStudioChat: (chatId, expectedScope, options) =>
    ipcRenderer.invoke(StudioIpcChannel.deleteStudioChat, {
      chatId,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
      ...(options?.removeWorktree === true ? { removeWorktree: true } : {}),
    }),
  setStudioVisibleChat: (chatId, expectedScope) =>
    ipcRenderer.invoke(StudioIpcChannel.setStudioVisibleChat, {
      chatId,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
    }),
  previewStudioHandoff: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.previewStudioHandoff, request),
  startStudioRun: (request) => ipcRenderer.invoke(StudioIpcChannel.startStudioRun, request),
  tryHeldStudioRunNow: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.tryHeldStudioRunNow, request),
  cancelStudioRun: (request) => ipcRenderer.invoke(StudioIpcChannel.cancelStudioRun, request),
  stopStudioThread: (request) => ipcRenderer.invoke(StudioIpcChannel.stopStudioThread, request),
  moveStudioThread: (request) => ipcRenderer.invoke(StudioIpcChannel.moveStudioThread, request),
  decideStudioApproval: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.decideStudioApproval, request),
  getStudioThreadConnections: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.getStudioThreadConnections, request),
  setStudioThreadConnection: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.setStudioThreadConnection, request),
  addStudioConnectionToProject: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.addStudioConnectionToProject, request),
  allowStudioConnectionTool: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.allowStudioConnectionTool, request),
  letStudioFullAccessUseApps: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.letStudioFullAccessUseApps, request),
  answerStudioQuestion: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.answerStudioQuestion, request),
  answerStudioSend: (request) => ipcRenderer.invoke(StudioIpcChannel.answerStudioSend, request),
  sendStudioPassage: (request) => ipcRenderer.invoke(StudioIpcChannel.sendStudioPassage, request),
  answerStudioSpaceEdit: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.answerStudioSpaceEdit, request),
  decideStudioTalk: (request) => ipcRenderer.invoke(StudioIpcChannel.decideStudioTalk, request),
  continueStudioChatWithMail: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.continueStudioChatWithMail, request),
  recoverStudioRun: (request) => ipcRenderer.invoke(StudioIpcChannel.recoverStudioRun, request),
  getStudioCapabilities: (refresh) =>
    ipcRenderer.invoke(
      StudioIpcChannel.getStudioCapabilities,
      refresh === undefined ? {} : { refresh },
    ),
  triggerStudioProviderAction: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.triggerStudioProviderAction, request),
  hasStudioAccountData: (accountId) =>
    ipcRenderer.invoke(StudioIpcChannel.hasStudioAccountData, { accountId }),
  deleteStudioAccountData: (accountId) =>
    ipcRenderer.invoke(StudioIpcChannel.deleteStudioAccountData, { accountId }),
  pickStudioAttachments: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.pickStudioAttachments, request),
  importStudioAttachments: (request) => {
    const filePaths: Array<string> = [];
    for (const file of request.files.slice(0, maxDroppedFilesPerImport)) {
      const resolved = pathOfFile(file);
      if (resolved.length > 0) {
        filePaths.push(resolved);
      }
    }
    if (filePaths.length === 0) {
      return Promise.resolve({
        ok: false as const,
        error: "invalid_request" as const,
        message: "Only local files dropped from your computer can be attached to Studio.",
      });
    }
    return ipcRenderer.invoke(StudioIpcChannel.importStudioAttachments, {
      chatId: request.chatId,
      filePaths,
      ...(request.expectedScope !== undefined ? { expectedScope: request.expectedScope } : {}),
    });
  },
  importStudioSlidesImage: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.importStudioSlidesImage, request),
  readStudioDocImage: (request) => ipcRenderer.invoke(StudioIpcChannel.readStudioDocImage, request),
  importStudioDocImage: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.importStudioDocImage, request),
  listStudioLibraryFiles: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.listStudioLibraryFiles, request ?? {}),
  searchStudioLibraryFiles: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.searchStudioLibraryFiles, request),
  startNewStudioChatWithFile: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.startNewStudioChatWithFile, request),
  listStudioLibraryFileVersions: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.listStudioLibraryFileVersions, request),
  restoreStudioLibraryFileVersion: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.restoreStudioLibraryFileVersion, request),
  openStudioLibraryFile: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.openStudioLibraryFile, request),
  readStudioLibraryFilePreview: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.readStudioLibraryFilePreview, request),
  revealStudioLibraryFile: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.revealStudioLibraryFile, request),
  saveStudioLibraryFileCopy: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.saveStudioLibraryFileCopy, request),
  createStudioDocument: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.createStudioDocument, request),
  readStudioDocument: (request) => ipcRenderer.invoke(StudioIpcChannel.readStudioDocument, request),
  listStudioBoardRuns: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.listStudioBoardRuns, request),
  settleStudioBoardRun: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.settleStudioBoardRun, request),
  stopStudioBoardRuns: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.stopStudioBoardRuns, request),
  listStudioDocRuns: (request) => ipcRenderer.invoke(StudioIpcChannel.listStudioDocRuns, request),
  undoStudioDocRun: (request) => ipcRenderer.invoke(StudioIpcChannel.undoStudioDocRun, request),
  closeStudioDocRun: (request) => ipcRenderer.invoke(StudioIpcChannel.closeStudioDocRun, request),
  patchStudioDocument: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.patchStudioDocument, request),
  exportStudioDocument: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.exportStudioDocument, request),
  saveStudioDocumentExport: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.saveStudioDocumentExport, request),
  editStudioMarkdownFile: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.editStudioMarkdownFile, request),
  importStudioSpreadsheetCopy: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.importStudioSpreadsheetCopy, request),
  saveStudioDocumentExportToDownloads: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.saveStudioDocumentExportToDownloads, request),
  showStudioDocumentExport: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.showStudioDocumentExport, request),
  createStudioProject: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.createStudioProject, request),
  updateStudioProject: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.updateStudioProject, request),
  archiveStudioProject: (projectId, expectedScope) =>
    ipcRenderer.invoke(StudioIpcChannel.archiveStudioProject, {
      projectId,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
    }),
  findStudioChat: (chatId, expectedScope) =>
    ipcRenderer.invoke(StudioIpcChannel.findStudioChat, {
      chatId,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
    }),
  renameStudioChat: (request) => ipcRenderer.invoke(StudioIpcChannel.renameStudioChat, request),
  reopenStudioChat: (chatId, expectedScope) =>
    ipcRenderer.invoke(StudioIpcChannel.reopenStudioChat, {
      chatId,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
    }),
  listArchivedStudioChats: (expectedScope, view) =>
    ipcRenderer.invoke(StudioIpcChannel.listArchivedStudioChats, {
      ...view,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
    }),
  countArchivedStudioChats: (projectId, expectedScope) =>
    ipcRenderer.invoke(StudioIpcChannel.countArchivedStudioChats, {
      projectId,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
    }),
  moveStudioChatToProject: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.moveStudioChatToProject, request),
  moveStudioFileToProject: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.moveStudioFileToProject, request),
  deleteStudioLibraryFile: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.deleteStudioLibraryFile, request),
  pickStudioCodebaseFolder: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.pickStudioCodebaseFolder, request ?? {}),
  attachStudioProjectCodebase: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.attachStudioProjectCodebase, request),
  updateStudioProjectCodebase: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.updateStudioProjectCodebase, request),
  moveStudioCodebaseToProject: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.moveStudioCodebaseToProject, request),
  detachStudioProjectCodebase: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.detachStudioProjectCodebase, request),
  inspectStudioCodebaseRemoval: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.inspectStudioCodebaseRemoval, request),
  removeStudioManagedCodebase: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.removeStudioManagedCodebase, request),
  revealStudioCodebaseFolder: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.revealStudioCodebaseFolder, request),
  openStudioCodebaseInTerminal: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.openStudioCodebaseInTerminal, request),
  pickStudioCodebaseStorageFolder: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.pickStudioCodebaseStorageFolder, request ?? {}),
  getStudioCodebaseStorageUsage: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.getStudioCodebaseStorageUsage, request ?? {}),
  getNewStudioRepositoryOptions: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.getNewStudioRepositoryOptions, request ?? {}),
  pickNewStudioRepositoryPlace: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.pickNewStudioRepositoryPlace, request ?? {}),
  createStudioRepository: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.createStudioRepository, request),
  findStudioPrivateFiles: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.findStudioPrivateFiles, request),
  setStudioChatExecutionTarget: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.setStudioChatExecutionTarget, request),
  inspectStudioChatWorktree: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.inspectStudioChatWorktree, request),
  openStudioChatInTerminal: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.openStudioChatInTerminal, request),
  openStudioChatInEditor: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.openStudioChatInEditor, request),
  revealStudioChatFolder: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.revealStudioChatFolder, request),
  getStudioChatDiffSummary: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.getStudioChatDiffSummary, request),
  getStudioChatFileDiff: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.getStudioChatFileDiff, request),
  getStudioChatPrStatus: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.getStudioChatPrStatus, request),
  commitStudioChatChanges: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.commitStudioChatChanges, request),
  pushStudioChatBranch: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.pushStudioChatBranch, request),
  createStudioChatPr: (request) => ipcRenderer.invoke(StudioIpcChannel.createStudioChatPr, request),
  mergeStudioChatPr: (request) => ipcRenderer.invoke(StudioIpcChannel.mergeStudioChatPr, request),
  listStudioChatTurnSnapshots: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.listStudioChatTurnSnapshots, request),
  undoStudioChatTurn: (request) => ipcRenderer.invoke(StudioIpcChannel.undoStudioChatTurn, request),
  getStudioSettings: (expectedScope) =>
    ipcRenderer.invoke(
      StudioIpcChannel.getStudioSettings,
      expectedScope !== undefined ? { expectedScope } : {},
    ),
  updateStudioSettings: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.updateStudioSettings, request),
  onStudioChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, event: StudioChangedEvent) => listener(event);
    ipcRenderer.on(StudioIpcChannel.studioChanged, handler);
    return () => {
      ipcRenderer.off(StudioIpcChannel.studioChanged, handler);
    };
  },
  onStudioInvalidated: (listener) => {
    const handler = (_event: IpcRendererEvent, event: StudioInvalidatedEvent) => listener(event);
    ipcRenderer.on(StudioIpcChannel.studioInvalidated, handler);
    return () => {
      ipcRenderer.off(StudioIpcChannel.studioInvalidated, handler);
    };
  },
});

/** The window's calls for publishing a Studio document into a Space (`studioPublishIpc.ts`). */
export const createStudioPublishPreloadApi = (
  ipcRenderer: Pick<StudioPreloadIpc, "invoke">,
): StudioPublishZekeApi => ({
  publishStudioDocument: (request) =>
    ipcRenderer.invoke(StudioPublishIpcChannel.publishStudioDocument, request),
  cancelStudioPublish: (request) =>
    ipcRenderer.invoke(StudioPublishIpcChannel.cancelStudioPublish, request),
  listStudioPublishedCopies: (request) =>
    ipcRenderer.invoke(StudioPublishIpcChannel.listStudioPublishedCopies, request),
});

/** The window's calls for taking a private copy of a Space document into Studio (`studioPrivateCopyIpc.ts`). */
export const createStudioPrivateCopyPreloadApi = (
  ipcRenderer: Pick<StudioPreloadIpc, "invoke">,
): StudioPrivateCopyZekeApi => ({
  takeStudioPrivateCopy: (request) =>
    ipcRenderer.invoke(StudioPrivateCopyIpcChannel.takeStudioPrivateCopy, request),
  getStudioCopiedFrom: (request) =>
    ipcRenderer.invoke(StudioPrivateCopyIpcChannel.getStudioCopiedFrom, request),
  listStudioCopiedFrom: (request) =>
    ipcRenderer.invoke(StudioPrivateCopyIpcChannel.listStudioCopiedFrom, request),
});

/** The window's calls about this computer's memory and disk (`studioMachineLoadIpc.ts`). */
export const createStudioMachineLoadPreloadApi = (
  ipcRenderer: StudioPreloadIpc,
): StudioMachineLoadZekeApi => ({
  getStudioMachineWarning: () =>
    ipcRenderer.invoke(StudioMachineLoadIpcChannel.getStudioMachineWarning),
  dismissStudioMachineWarning: (appearance) =>
    ipcRenderer.invoke(StudioMachineLoadIpcChannel.dismissStudioMachineWarning, { appearance }),
  getStudioMachineUse: (request) =>
    ipcRenderer.invoke(StudioMachineLoadIpcChannel.getStudioMachineUse, request),
  onStudioMachineWarningChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, warning: StudioMachineWarning | null) =>
      listener(warning);
    ipcRenderer.on(StudioMachineLoadIpcChannel.studioMachineWarningChanged, handler);
    return () => {
      ipcRenderer.off(StudioMachineLoadIpcChannel.studioMachineWarningChanged, handler);
    };
  },
});
