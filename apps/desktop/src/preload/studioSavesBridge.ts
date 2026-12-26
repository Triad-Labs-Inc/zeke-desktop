import { StudioSavesIpcChannel, type StudioSavesZekeApi } from "../studioSavesIpc.ts";

/** The part of Electron's `ipcRenderer` this needs. */
export interface StudioSavesIpcRenderer {
  on(channel: string, listener: (event: unknown, id: unknown) => void): unknown;
  send(channel: string, id: unknown): void;
}

/** Answers main at once while nothing has asked to be saved, so nothing waits for a page without edits. */
export const createStudioSavesPreloadApi = (
  ipcRenderer: StudioSavesIpcRenderer,
): StudioSavesZekeApi => {
  const saves = new Set<() => Promise<unknown>>();
  ipcRenderer.on(StudioSavesIpcChannel.saveStudioEdits, (_event, id) => {
    const done = () => ipcRenderer.send(StudioSavesIpcChannel.studioEditsSaved, id);
    if (saves.size === 0) done();
    else void Promise.allSettled([...saves].map((save) => save())).then(done);
  });
  return {
    onSaveStudioEdits: (save) => {
      saves.add(save);
      return () => {
        saves.delete(save);
      };
    },
  };
};
