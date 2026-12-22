import type { IpcRenderer } from "electron";
import { StudioSavesIpcChannel, type StudioSavesZekeApi } from "../studioSavesIpc.ts";

/** Answers main at once while no editor has asked to be saved, so nothing waits for a page without one. */
export const createStudioSavesPreloadApi = (
  ipcRenderer: Pick<IpcRenderer, "on" | "send">,
): StudioSavesZekeApi => {
  let saveEdits: (() => Promise<unknown>) | null = null;
  ipcRenderer.on(StudioSavesIpcChannel.saveStudioEdits, (_event, id: unknown) => {
    const done = () => ipcRenderer.send(StudioSavesIpcChannel.studioEditsSaved, id);
    if (saveEdits === null) done();
    else void saveEdits().then(done, done);
  });
  return {
    onSaveStudioEdits: (save) => {
      saveEdits = save;
      return () => {
        if (saveEdits === save) saveEdits = null;
      };
    },
  };
};
