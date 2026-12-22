import type { IpcMain, WebContents } from "electron";
import { StudioSavesIpcChannel } from "../../studioSavesIpc.ts";

/** How long a closing window gets to save: a page that hangs never keeps the app open. */
export const studioSaveWithinMillis = 2_500;

export type StudioSaveTarget = Pick<WebContents, "id" | "send" | "isDestroyed">;

/**
 * Has windows save their open Studio editors (`studioSavesIpc.ts`): the
 * answer resolves, and never rejects, once each has answered, is gone, or
 * took too long. `ipc` is Electron's `ipcMain`.
 */
export const makeStudioEditorSaves = (
  ipc: Pick<IpcMain, "on">,
  withinMillis = studioSaveWithinMillis,
): ((windows: ReadonlyArray<StudioSaveTarget>) => Promise<void>) => {
  const waiting = new Map<number, { readonly windowId: number; readonly done: () => void }>();
  let lastId = 0;
  ipc.on(StudioSavesIpcChannel.studioEditsSaved, (event, id: unknown) => {
    const asked = typeof id === "number" ? waiting.get(id) : undefined;
    if (asked?.windowId === event.sender.id) asked.done();
  });
  const saveIn = (window: StudioSaveTarget) =>
    new Promise<void>((resolve) => {
      if (window.isDestroyed()) {
        resolve();
        return;
      }
      lastId += 1;
      const id = lastId;
      const done = () => {
        clearTimeout(timer);
        waiting.delete(id);
        resolve();
      };
      const timer = setTimeout(done, withinMillis);
      waiting.set(id, { windowId: window.id, done });
      window.send(StudioSavesIpcChannel.saveStudioEdits, id);
    });
  return async (windows) => {
    await Promise.all(windows.map(saveIn));
  };
};
