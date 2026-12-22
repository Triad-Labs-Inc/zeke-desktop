import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeShutdownCoordinator } from "../src/main/studio/ShutdownCoordinator.ts";
import {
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

/** Main and the preload of each window, joined as Electron joins them. */
const joined = () => {
  type Listener = (event: { readonly sender: { readonly id: number } }, id: unknown) => void;
  const inMain = new Set<Listener>();
  const saveIn = makeStudioEditorSaves({
    on: ((_channel: string, listener: Listener) => inMain.add(listener)) as never,
  });
  const answer = (windowId: number, id: unknown) => {
    for (const listener of inMain) listener({ sender: { id: windowId } }, id);
  };
  const openWindow = (windowId: number) => {
    const inWindow = new Set<Listener>();
    const api = createStudioSavesPreloadApi({
      on: ((_channel: string, listener: Listener) => inWindow.add(listener)) as never,
      send: (_channel: string, id: unknown) => answer(windowId, id),
    });
    const target: StudioSaveTarget = {
      id: windowId,
      isDestroyed: () => false,
      send: (_channel: string, id: unknown) => {
        for (const listener of inWindow) listener({ sender: { id: 0 } }, id);
      },
    };
    return { api, target };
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

  it("is not waited for when it hangs or is gone, and answers for itself only", async () => {
    const { saveIn, openWindow, answer } = joined();
    const { api, target } = openWindow(1);
    api.onSaveStudioEdits(() => new Promise(() => undefined));
    const saved = saveIn([target]);
    answer(2, 1);
    expect(await isDone(saved)).toBe(false);
    await vi.advanceTimersByTimeAsync(studioSaveWithinMillis);
    expect(await isDone(saved)).toBe(true);
    expect(await isDone(saveIn([{ ...target, isDestroyed: () => true }]))).toBe(true);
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
