import { app, BaseWindow, type BrowserWindow, screen } from "electron";
import { makeMissionControlWatch } from "./missionControl.ts";

/**
 * The Electron side of `missionControl.ts`: the two invisible windows, and
 * the app's own window, whose `show` and `hide` macOS sends as each comes
 * on and goes off the screen. Nothing here polls, asks for a permission or
 * needs an entitlement, and if macOS ever stops sending these, nothing
 * opens. Each is a `BaseWindow`: it has no page and so no process.
 */

const makeSensor = (
  kind: "transient" | "stationary",
  seen: (shown: boolean) => void,
): BaseWindow => {
  const sensor = new BaseWindow({
    width: 2,
    height: 2,
    title: "Zeke",
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    focusable: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    // Electron makes only a `desktop` window stationary. A `panel` alone
    // stays on screen over a full-screen app.
    ...(kind === "stationary"
      ? { type: "desktop" }
      : { type: "panel", hiddenInMissionControl: true }),
  });
  sensor.excludedFromShownWindowsMenu = true;
  sensor.setIgnoreMouseEvents(true);
  // Without `skipTransformProcessType` Zeke would lose its Dock icon.
  sensor.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  sensor.setAlwaysOnTop(true, "floating");
  sensor.on("show", () => seen(true));
  sensor.on("hide", () => seen(false));
  return sensor;
};

/** "Hide messages in Mission Control", as `MacOptions` remembers it. */
export interface MissionControlSetting {
  readonly isOn: () => boolean;
  /** Calls `listener` at each change of the Mac options; returns a function that stops it. */
  readonly follow: (listener: () => void) => () => void;
}

/**
 * Tells `changed` each time Mission Control opens or closes over `window`,
 * while `setting` is on. Call it before the window first shows.
 *
 * With VoiceOver on it stays off: the two windows would be in its list of
 * Zeke's windows, for a picture it does not read.
 */
export const followMissionControl = (
  window: BrowserWindow,
  setting: MissionControlSetting,
  changed: (open: boolean) => void,
) => {
  const watch = makeMissionControlWatch({
    after: (ms, then) => {
      const timer = setTimeout(then, ms);
      return () => clearTimeout(timer);
    },
    changed,
  });
  let sensors: ReadonlyArray<BaseWindow> = [];
  let displayId: number | undefined;
  let hasShown = false;
  let closed = false;

  // On the window's own display: with a full-screen app on another one,
  // that display's signs come late.
  const place = () => {
    const display = screen.getDisplayMatching(window.getBounds());
    if (display.id !== displayId) {
      displayId = display.id;
      const { x, y } = display.workArea;
      for (const sensor of sensors) {
        sensor.setPosition(x, y);
      }
    }
  };

  const stop = () => {
    const gone = sensors;
    sensors = [];
    for (const sensor of gone) {
      if (!sensor.isDestroyed()) {
        sensor.destroy();
      }
    }
    displayId = undefined;
    watch.see({ transientShown: false, stationaryShown: false });
  };

  const apply = () => {
    const wanted = hasShown && !closed && setting.isOn() && !app.accessibilitySupportEnabled;
    if (!wanted) {
      stop();
    } else if (sensors.length === 0) {
      sensors = [
        makeSensor("transient", (transientShown) => watch.see({ transientShown })),
        makeSensor("stationary", (stationaryShown) => watch.see({ stationaryShown })),
      ];
      place();
      for (const sensor of sensors) {
        // A quit closes them, and may then wait for the app's window or be
        // given up: the window's next `show` makes them again.
        sensor.once("closed", () => {
          if (sensors.includes(sensor)) {
            stop();
          }
        });
        sensor.showInactive();
      }
    }
  };

  window.on("show", () => {
    watch.see({ windowShown: true });
    hasShown = true;
    apply();
  });
  window.on("hide", () => watch.see({ windowShown: false }));
  window.on("enter-full-screen", () => watch.see({ windowFullScreen: true }));
  window.on("leave-full-screen", () => watch.see({ windowFullScreen: false }));
  window.on("move", () => {
    if (sensors.length > 0) {
      place();
    }
  });
  const unfollow = setting.follow(apply);
  app.on("accessibility-support-changed", apply);
  // With them open, Electron would never say that the last window closed.
  window.once("closed", () => {
    closed = true;
    unfollow();
    app.off("accessibility-support-changed", apply);
    stop();
  });
};
