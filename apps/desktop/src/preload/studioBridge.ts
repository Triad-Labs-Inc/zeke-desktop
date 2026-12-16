import type { IpcRenderer, IpcRendererEvent } from "electron";
import {
  type StudioChangedEvent,
  type StudioInvalidatedEvent,
  StudioIpcChannel,
  type StudioZekeApi,
} from "../studioIpc.ts";

/**
 * Sandboxed preload bindings for Agentic Studio (`window.zeke` Studio methods).
 */
export const createStudioPreloadApi = (ipcRenderer: IpcRenderer): StudioZekeApi => ({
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
  deleteStudioChat: (chatId, expectedScope) =>
    ipcRenderer.invoke(StudioIpcChannel.deleteStudioChat, {
      chatId,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
    }),
  setStudioVisibleChat: (chatId, expectedScope) =>
    ipcRenderer.invoke(StudioIpcChannel.setStudioVisibleChat, {
      chatId,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
    }),
  previewStudioHandoff: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.previewStudioHandoff, request),
  startStudioRun: (request) => ipcRenderer.invoke(StudioIpcChannel.startStudioRun, request),
  cancelStudioRun: (request) => ipcRenderer.invoke(StudioIpcChannel.cancelStudioRun, request),
  decideStudioApproval: (request) =>
    ipcRenderer.invoke(StudioIpcChannel.decideStudioApproval, request),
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
