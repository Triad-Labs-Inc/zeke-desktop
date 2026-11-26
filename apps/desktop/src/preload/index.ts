import { contextBridge, ipcRenderer } from "electron";
import { IpcChannel, type ZekeApi } from "../ipc.ts";

// The window is sandboxed and isolated: this object is all it can reach.
const api: ZekeApi = {
  getHealthReport: () => ipcRenderer.invoke(IpcChannel.getHealthReport),
};

contextBridge.exposeInMainWorld("zeke", api);
