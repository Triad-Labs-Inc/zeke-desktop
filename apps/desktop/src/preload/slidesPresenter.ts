import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";
import { PresenterWindowChannel } from "../presenterWindowIpc.ts";
import type { PresenterWindowApi } from "../slidesPresenterIpc.ts";

// The presenter window is sandboxed and isolated: this object is all it can reach.
const api: PresenterWindowApi = {
  load: () => ipcRenderer.invoke(PresenterWindowChannel.load),
  onSlideChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, index: number) => listener(index);
    ipcRenderer.on(PresenterWindowChannel.slideChanged, handler);
    return () => {
      ipcRenderer.off(PresenterWindowChannel.slideChanged, handler);
    };
  },
  step: (delta) => ipcRenderer.send(PresenterWindowChannel.step, { delta }),
  goTo: (index) => ipcRenderer.send(PresenterWindowChannel.goTo, { index }),
  swapScreens: () => ipcRenderer.send(PresenterWindowChannel.swapScreens),
  end: () => ipcRenderer.send(PresenterWindowChannel.end),
};

contextBridge.exposeInMainWorld("zekePresenter", api);
