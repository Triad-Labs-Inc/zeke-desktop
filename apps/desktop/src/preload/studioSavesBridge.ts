import { StudioSavesIpcChannel, type StudioSavesZekeApi } from "../studioSavesIpc.ts";

/** The part of Electron's `ipcRenderer` this needs. */
export interface StudioSavesIpcRenderer {
  on(channel: string, listener: (event: unknown, id: unknown) => void): unknown;
  send(channel: string, id: unknown): void;
}

/** Answers main at once while no editor has asked to be saved, so nothing waits for a page without one. */
export const createStudioSavesPreloadApi = (
  ipcRenderer: StudioSavesIpcRenderer,
): StudioSavesZekeApi => {
  let saveEdits: (() => Promise<unknown>) | null = null;
  ipcRenderer.on(StudioSavesIpcChannel.saveStudioEdits, (_event, id) => {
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
