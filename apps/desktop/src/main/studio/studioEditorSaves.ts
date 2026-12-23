import { StudioSavesIpcChannel } from "../../studioSavesIpc.ts";

/** How long a closing window gets to save: a page that hangs never keeps the app open. */
export const studioSaveWithinMillis = 2_500;

/** The part of Electron's `ipcMain` this needs. */
export interface StudioSavesIpc {
  on(
    channel: string,
    listener: (event: { readonly sender: { readonly id: number } }, id: unknown) => void,
  ): unknown;
}

/** The part of a window's `webContents` this needs. */
export interface StudioSaveTarget {
  readonly id: number;
  readonly mainFrame: { readonly url: string };
  isDestroyed(): boolean;
  isCrashed(): boolean;
  send(channel: string, id: number): void;
  on(event: "destroyed", listener: () => void): unknown;
  on(event: "render-process-gone", listener: () => void): unknown;
  off(event: "destroyed", listener: () => void): unknown;
  off(event: "render-process-gone", listener: () => void): unknown;
}

/**
 * Has windows save their open Studio editors (`studioSavesIpc.ts`): the
 * answer resolves, and never rejects, once each has answered, is gone, or
 * took too long. Only a window that shows the app's own page is asked: a
 * presentation's windows, or one that has not loaded, would never answer.
 */
export const makeStudioEditorSaves = (
  ipc: StudioSavesIpc,
  isAppPage: (url: string) => boolean,
  withinMillis = studioSaveWithinMillis,
): ((windows: ReadonlyArray<StudioSaveTarget>) => Promise<void>) => {
  const waiting = new Map<number, { readonly windowId: number; readonly done: () => void }>();
  let lastId = 0;
  ipc.on(StudioSavesIpcChannel.studioEditsSaved, (event, id: unknown) => {
    const asked = typeof id === "number" ? waiting.get(id) : undefined;
    if (asked?.windowId === event.sender.id) asked.done();
  });
  const canAnswer = (window: StudioSaveTarget) =>
    !window.isDestroyed() && !window.isCrashed() && isAppPage(window.mainFrame.url);
  const saveIn = (window: StudioSaveTarget) =>
    new Promise<void>((resolve) => {
      lastId += 1;
      const id = lastId;
      const done = () => {
        clearTimeout(timer);
        waiting.delete(id);
        window.off("destroyed", done);
        window.off("render-process-gone", done);
        resolve();
      };
      const timer = setTimeout(done, withinMillis);
      waiting.set(id, { windowId: window.id, done });
      window.on("destroyed", done);
      window.on("render-process-gone", done);
      window.send(StudioSavesIpcChannel.saveStudioEdits, id);
    });
  return async (windows) => {
    await Promise.all(windows.filter(canAnswer).map(saveIn));
  };
};

/**
 * Has a window save once before it closes. The answer is for each of its
 * closes: whether it may close now. If not, `close` is called once `save`
 * is done, however often the person asked meanwhile.
 */
export const makeCloseAfterSaving = (
  save: () => Promise<void>,
  close: () => void,
): (() => boolean) => {
  let state: "open" | "saving" | "saved" = "open";
  return () => {
    if (state === "saved") return true;
    if (state === "open") {
      state = "saving";
      void save().then(() => {
        state = "saved";
        close();
      });
    }
    return false;
  };
};
