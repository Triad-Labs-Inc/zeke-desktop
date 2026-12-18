import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";
import { AudienceWindowChannel } from "../audienceWindowIpc.ts";
import type { AudienceSlide, AudienceWindowApi } from "../slidesPresenterIpc.ts";

// The audience window is sandboxed and isolated: this object is all it can
// reach. It asks only for the slide on screen, which comes without its notes.
const api: AudienceWindowApi = {
  load: () => ipcRenderer.invoke(AudienceWindowChannel.load),
  onSlideChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, slide: AudienceSlide) => listener(slide);
    ipcRenderer.on(AudienceWindowChannel.slideChanged, handler);
    return () => {
      ipcRenderer.off(AudienceWindowChannel.slideChanged, handler);
    };
  },
  step: (delta) => ipcRenderer.send(AudienceWindowChannel.step, { delta }),
  jump: (to) => ipcRenderer.send(AudienceWindowChannel.jump, { to }),
  end: () => ipcRenderer.send(AudienceWindowChannel.end),
};

contextBridge.exposeInMainWorld("zekeAudience", api);
