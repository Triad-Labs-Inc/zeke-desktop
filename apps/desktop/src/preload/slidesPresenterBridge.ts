import type { IpcRendererEvent } from "electron";
import {
  SlidesPresenterChannel,
  type SlidesPresenterEnded,
  type SlidesPresenterZekeApi,
} from "../slidesPresenterIpc.ts";
import type { StudioPreloadIpc } from "./studioBridge.ts";

/** The app window's presenter view calls on `window.zeke`. */
export const createSlidesPresenterPreloadApi = (
  ipcRenderer: StudioPreloadIpc,
): SlidesPresenterZekeApi => ({
  isPresenterViewOffered: () => ipcRenderer.invoke(SlidesPresenterChannel.presenterViewOffered),
  onPresenterViewOfferedChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, offered: boolean) => listener(offered);
    ipcRenderer.on(SlidesPresenterChannel.presenterViewOfferedChanged, handler);
    return () => {
      ipcRenderer.off(SlidesPresenterChannel.presenterViewOfferedChanged, handler);
    };
  },
  startPresenterView: (request) =>
    ipcRenderer.invoke(SlidesPresenterChannel.startPresenterView, request),
  endPresenterView: (presentationId) =>
    ipcRenderer.invoke(SlidesPresenterChannel.endPresenterView, { presentationId }),
  onPresenterViewEnded: (listener) => {
    const handler = (_event: IpcRendererEvent, ended: SlidesPresenterEnded) => listener(ended);
    ipcRenderer.on(SlidesPresenterChannel.presenterViewEnded, handler);
    return () => {
      ipcRenderer.off(SlidesPresenterChannel.presenterViewEnded, handler);
    };
  },
});
