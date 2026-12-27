import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The two invisible windows' whole life beside the app's window, on fakes
 * of Electron's windows. What macOS then reports is `missionControl.test.ts`'s.
 */

const electron = vi.hoisted(() => ({
  sensors: [] as Array<{
    readonly options: { readonly hiddenInMissionControl?: boolean };
    readonly emit: (event: string) => boolean;
    readonly isDestroyed: () => boolean;
    readonly destroy: () => void;
    position: ReadonlyArray<number>;
  }>,
  voiceOver: false,
  display: { id: 1, workArea: { x: 0, y: 30 } },
}));

vi.mock("electron", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  class BaseWindow extends Emitter {
    excludedFromShownWindowsMenu = false;
    position: ReadonlyArray<number> = [];
    readonly options: object;
    private destroyed = false;
    constructor(options: object) {
      super();
      this.options = options;
      electron.sensors.push(this);
    }
    private alive() {
      if (this.destroyed) throw new TypeError("Object has been destroyed");
    }
    setIgnoreMouseEvents() {}
    setVisibleOnAllWorkspaces() {}
    setAlwaysOnTop() {}
    setPosition(x: number, y: number) {
      this.alive();
      this.position = [x, y];
    }
    showInactive() {
      this.alive();
      this.emit("show");
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.alive();
      this.destroyed = true;
      this.emit("closed");
    }
  }
  class BrowserWindow extends Emitter {
    getBounds() {
      return { x: 0, y: 0, width: 800, height: 600 };
    }
  }
  const app = Object.defineProperty(new Emitter(), "accessibilitySupportEnabled", {
    get: () => electron.voiceOver,
  });
  return { app, BaseWindow, BrowserWindow, screen: { getDisplayMatching: () => electron.display } };
});

const { app, BrowserWindow } = await import("electron");
const { followMissionControl } = await import("../src/main/macOptions/missionControlSensors.ts");

const start = () => {
  const window = new BrowserWindow();
  let on = true;
  const listeners = new Set<() => void>();
  const said: Array<boolean> = [];
  followMissionControl(
    window,
    {
      isOn: () => on,
      follow: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    (open) => said.push(open),
  );
  return {
    window,
    said,
    listeners,
    set: (next: boolean) => {
      on = next;
      for (const listener of listeners) listener();
    },
  };
};

const alive = () => electron.sensors.filter((sensor) => !sensor.isDestroyed());
const transient = () => alive().find((sensor) => sensor.options.hiddenInMissionControl === true);

const openMissionControl = async () => {
  transient()?.emit("hide");
  await vi.advanceTimersByTimeAsync(1000);
};

beforeEach(() => {
  electron.sensors.length = 0;
  electron.voiceOver = false;
  electron.display = { id: 1, workArea: { x: 0, y: 30 } };
  app.removeAllListeners();
  vi.useFakeTimers();
  return () => vi.useRealTimers();
});

describe("The windows that notice Mission Control", () => {
  it("come with the app's window, tell of Mission Control, and go with the window", async () => {
    const { window, said, listeners } = start();
    expect(alive()).toHaveLength(0);
    window.emit("show");
    window.emit("show");
    expect(alive()).toHaveLength(2);

    await openMissionControl();
    expect(said).toEqual([true]);
    transient()?.emit("show");
    expect(said).toEqual([true, false]);

    // Or Electron would never say that the last window closed.
    window.emit("closed");
    expect(alive()).toHaveLength(0);
    expect(listeners.size).toBe(0);
    expect(app.listenerCount("accessibility-support-changed")).toBe(0);
  });

  it("are there only while the setting is on, and take an open scene with them", async () => {
    const { window, said, set } = start();
    window.emit("show");
    await openMissionControl();
    set(false);
    expect(alive()).toHaveLength(0);
    expect(said).toEqual([true, false]);
    set(true);
    expect(alive()).toHaveLength(2);
    set(true);
    expect(alive()).toHaveLength(2);
  });

  it("are not there with VoiceOver on, which would list them", () => {
    const { window } = start();
    window.emit("show");
    electron.voiceOver = true;
    app.emit("accessibility-support-changed");
    expect(alive()).toHaveLength(0);
    electron.voiceOver = false;
    app.emit("accessibility-support-changed");
    expect(alive()).toHaveLength(2);
  });

  it("follow the app's window to another display", () => {
    const { window } = start();
    window.emit("show");
    electron.display = { id: 2, workArea: { x: 1920, y: 25 } };
    window.emit("move");
    expect(alive().map((sensor) => sensor.position)).toEqual([
      [1920, 25],
      [1920, 25],
    ]);
  });

  it("come back after a quit that closed them was given up", async () => {
    const { window, said } = start();
    window.emit("show");
    alive()[0]?.destroy();
    expect(alive()).toHaveLength(0);
    window.emit("move");
    window.emit("show");
    expect(alive()).toHaveLength(2);
    await openMissionControl();
    expect(said).toEqual([true]);
  });
});
