import type { AccountsViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";
import { IpcChannel, type ZekeApi } from "../ipc.ts";

// The window is sandboxed and isolated: this object is all it can reach.
const api: ZekeApi = {
  getHealthReport: () => ipcRenderer.invoke(IpcChannel.getHealthReport),
  getAccounts: () => ipcRenderer.invoke(IpcChannel.getAccounts),
  startSignIn: () => ipcRenderer.invoke(IpcChannel.startSignIn),
  cancelSignIn: () => ipcRenderer.invoke(IpcChannel.cancelSignIn),
  pasteSignInCode: (code) => ipcRenderer.invoke(IpcChannel.pasteSignInCode, code),
  checkAccounts: () => ipcRenderer.invoke(IpcChannel.checkAccounts),
  signOut: (accountId) => ipcRenderer.invoke(IpcChannel.signOut, accountId),
  onAccountsChanged: (listener) => {
    // The main process sends the encoded AccountsView; the event itself
    // stays here, so the window cannot reach ipcRenderer through it.
    const handler = (_event: IpcRendererEvent, view: AccountsViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.accountsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.accountsChanged, handler);
    };
  },
  getWorkspaces: () => ipcRenderer.invoke(IpcChannel.getWorkspaces),
  refreshWorkspaces: () => ipcRenderer.invoke(IpcChannel.refreshWorkspaces),
  // Several arguments travel as one object, which the main process decodes.
  createWorkspace: (accountId, name) =>
    ipcRenderer.invoke(IpcChannel.createWorkspace, { accountId, name }),
  renameWorkspace: (accountId, workspaceId, name) =>
    ipcRenderer.invoke(IpcChannel.renameWorkspace, { accountId, workspaceId, name }),
  selectWorkspace: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.selectWorkspace, { accountId, workspaceId }),
  onWorkspacesChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: WorkspacesViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.workspacesChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.workspacesChanged, handler);
    };
  },
};

contextBridge.exposeInMainWorld("zeke", api);
