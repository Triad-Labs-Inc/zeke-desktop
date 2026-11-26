import { contextBridge, ipcRenderer } from "electron";
import { IpcChannel, type ZekeApi } from "../ipc.ts";

// The window is sandboxed and isolated: this object is all it can reach.
const api: ZekeApi = {
  getHealthReport: () => ipcRenderer.invoke(IpcChannel.getHealthReport),
  listAccounts: () => ipcRenderer.invoke(IpcChannel.listAccounts),
  signIn: () => ipcRenderer.invoke(IpcChannel.signIn),
  pasteSignInCode: (code) => ipcRenderer.invoke(IpcChannel.pasteSignInCode, code),
  whoAmI: (userId) => ipcRenderer.invoke(IpcChannel.whoAmI, userId),
  signOut: (userId) => ipcRenderer.invoke(IpcChannel.signOut, userId),
  onAccountsChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IpcChannel.accountsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.accountsChanged, handler);
    };
  },
};

contextBridge.exposeInMainWorld("zeke", api);
