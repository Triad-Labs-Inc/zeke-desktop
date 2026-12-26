import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeShutdownCoordinator } from "../src/main/studio/ShutdownCoordinator.ts";
import { isAppPage } from "../src/main/appPage.ts";
import {
  makeCloseAfterSaving,
  makeStudioEditorSaves,
  type StudioSaveTarget,
  studioSaveWithinMillis,
} from "../src/main/studio/studioEditorSaves.ts";
import { createStudioSavesPreloadApi } from "../src/preload/studioSavesBridge.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const appPage = "http://localhost:5173/";

/** Main and the preload of each window, joined as Electron joins them. */
const joined = () => {
  type Listener = (event: { readonly sender: { readonly id: number } }, id: unknown) => void;
  const inMain = new Set<Listener>();
  const saveIn = makeStudioEditorSaves(
    { on: (_channel, listener) => inMain.add(listener) },
    (url) => isAppPage(url, appPage),
  );
  const answer = (windowId: number, id: unknown) => {
    for (const listener of inMain) listener({ sender: { id: windowId } }, id);
  };
  const openWindow = (windowId: number, url = appPage) => {
    const inWindow = new Set<Listener>();
    const api = createStudioSavesPreloadApi({
      on: (_channel, listener) => inWindow.add(listener),
      send: (_channel, id) => answer(windowId, id),
    });
    const events = new EventEmitter();
    const target: StudioSaveTarget = Object.assign(events, {
      id: windowId,
      mainFrame: { url },
      isDestroyed: () => false,
      isCrashed: () => false,
      send: (_channel: string, id: unknown) => {
        for (const listener of inWindow) listener({ sender: { id: 0 } }, id);
      },
    });
    return { api, target, events };
  };
  return { saveIn, openWindow, answer };
};

/** Whether `promise` has settled once what is due now has run. */
const isDone = async (promise: Promise<unknown>) => {
  let done = false;
  void promise.then(() => (done = true));
  await vi.advanceTimersByTimeAsync(0);
  return done;
};

describe("a window asked to save before it closes", () => {
  it("is waited for until its editors saved", async () => {
    const { saveIn, openWindow } = joined();
    const { api, target } = openWindow(1);
    const save = Promise.withResolvers<void>();
    api.onSaveStudioEdits(() => save.promise);
    const saved = saveIn([target]);
    expect(await isDone(saved)).toBe(false);
    save.resolve();
    expect(await isDone(saved)).toBe(true);
  });

  it("answers at once with no editor open, or once a save failed", async () => {
    const { saveIn, openWindow } = joined();
    const { api, target } = openWindow(1);
    expect(await isDone(saveIn([target]))).toBe(true);
    const stop = api.onSaveStudioEdits(() => Promise.reject(new Error("disk full")));
    expect(await isDone(saveIn([target]))).toBe(true);
    stop();
    expect(await isDone(saveIn([target]))).toBe(true);
  });

  it("is waited for until everything that asked is saved, also what is not an editor", async () => {
    const { saveIn, openWindow } = joined();
    const { api, target } = openWindow(1);
    const [editor, drafts] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    api.onSaveStudioEdits(() => drafts.promise);
    const stop = api.onSaveStudioEdits(() => editor.promise);
    const saved = saveIn([target]);
    editor.reject(new Error("disk full"));
    expect(await isDone(saved)).toBe(false);
    drafts.resolve();
    expect(await isDone(saved)).toBe(true);
    stop();
    expect(await isDone(saveIn([target]))).toBe(true);
  });

  it("is not waited for when it hangs or is gone, and answers for itself only", async () => {
    const { saveIn, openWindow, answer } = joined();
    const { api, target } = openWindow(1);
    api.onSaveStudioEdits(() => new Promise(() => undefined));
    const saved = saveIn([target]);
    answer(2, 1);
    expect(await isDone(saved)).toBe(false);
    await vi.advanceTimersByTimeAsync(studioSaveWithinMillis);
    expect(await isDone(saved)).toBe(true);
    expect(await isDone(saveIn([Object.assign(target, { isDestroyed: () => true })]))).toBe(true);
  });

  it.each(["destroyed", "render-process-gone"])("is let go once it is %s", async (event) => {
    const { saveIn, openWindow } = joined();
    const { api, target, events } = openWindow(1);
    api.onSaveStudioEdits(() => new Promise(() => undefined));
    const saved = saveIn([target]);
    expect(await isDone(saved)).toBe(false);
    events.emit(event);
    expect(await isDone(saved)).toBe(true);
    expect(events.eventNames()).toEqual([]);
  });

  it("is not asked while it presents, has not loaded or has crashed", async () => {
    const { saveIn, openWindow } = joined();
    const silent = [
      openWindow(1, "http://localhost:5173/present.html"),
      openWindow(2, ""),
      openWindow(3),
    ];
    for (const { api } of silent) api.onSaveStudioEdits(() => new Promise(() => undefined));
    Object.assign(silent[2]!.target, { isCrashed: () => true });
    expect(await isDone(saveIn(silent.map(({ target }) => target)))).toBe(true);
  });

  it("saves once however often its close button is pressed, then closes", async () => {
    const save = Promise.withResolvers<void>();
    const saves = vi.fn<() => Promise<void>>(() => save.promise);
    const closes: Array<boolean> = [];
    const mayCloseNow = makeCloseAfterSaving(saves, () => closes.push(mayCloseNow()));
    expect([mayCloseNow(), mayCloseNow()]).toEqual([false, false]);
    save.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toHaveBeenCalledTimes(1);
    expect(closes).toEqual([true]);
  });
});

describe("quitting", () => {
  it("waits for the open editors before the store is checkpointed and the app goes", async () => {
    const order: Array<string> = [];
    const save = Promise.withResolvers<void>();
    const coordinator = makeShutdownCoordinator({
      getActiveRunCount: () => 0,
      needsDocSave: () => false,
      confirmActiveRuns: () => Promise.resolve(true),
      saveDocSync: () => Promise.resolve(),
      saveStudioEditors: () => save.promise.then(() => void order.push("saved")),
      shutdownRunner: () => Promise.resolve(),
      checkpointStudio: async () => void order.push("checkpoint"),
      quit: () => order.push("quit"),
      onQuittingChanged: () => undefined,
      withinMillis: 4_000,
    });
    coordinator.onBeforeQuit({ preventDefault: () => undefined });
    await vi.advanceTimersByTimeAsync(100);
    expect(order).toEqual([]);
    save.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(["saved", "checkpoint", "quit"]);
  });
});
