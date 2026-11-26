import type { AccountsViewEncoded } from "@zeke/shared";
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
};

contextBridge.exposeInMainWorld("zeke", api);
