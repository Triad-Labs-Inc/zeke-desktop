/**
 * Whether Mission Control is open over the app's window, as plain rules
 * without Electron; `missionControlSensors.ts` feeds them.
 *
 * macOS tells apps nothing about Mission Control, so two invisible windows
 * of ours stand in the same spot and macOS reports, as it does for any
 * window, when each stops being on screen. One is of the kind Mission
 * Control hides (`transient`), the other of the kind it leaves alone
 * (`stationary`). Whatever else covers or hides our windows (another app's
 * window, ⌘H, a change of Space, the lock screen) takes both, so only the
 * first one gone means Mission Control.
 */

/** What macOS shows now, by its own reports. */
export interface MissionControlSigns {
  /** The window Mission Control hides is on screen. */
  readonly transientShown: boolean;
  /** The window Mission Control leaves alone is on screen. */
  readonly stationaryShown: boolean;
  /** Any part of the app's window is on screen. */
  readonly windowShown: boolean;
  /**
   * The app's window is full screen. Mission Control then shows it only as
   * a small Space at the top, and macOS brings the transient window back
   * half a second after the app is, so a scene would stay over the app.
   */
  readonly windowFullScreen: boolean;
}

/**
 * How long the signs must agree before Mission Control counts as open, in
 * milliseconds. When something takes both windows, macOS reports them one
 * after the other, in either order, within a few milliseconds.
 */
export const missionControlSettleMs = 40;

export interface MissionControlWatchSetup {
  /** Runs `then` after `ms`; returns a function that cancels it. */
  readonly after: (ms: number, then: () => void) => () => void;
  /** Hears each time Mission Control opened or closed. */
  readonly changed: (open: boolean) => void;
}

/**
 * Follows the signs. It opens only at the moment the transient window goes,
 * with the app's window already on screen, never because the window comes
 * back later (another Space chosen in Mission Control): missing one is
 * better than a scene over an app in use. It closes at once.
 */
export const makeMissionControlWatch = ({ after, changed }: MissionControlWatchSetup) => {
  let signs: MissionControlSigns = {
    transientShown: false,
    stationaryShown: false,
    windowShown: false,
    windowFullScreen: false,
  };
  let open = false;
  let cancel: (() => void) | undefined;

  const agree = () =>
    !signs.transientShown && signs.stationaryShown && signs.windowShown && !signs.windowFullScreen;

  return {
    see: (news: Partial<MissionControlSigns>) => {
      const transientWent = signs.transientShown && news.transientShown === false;
      signs = { ...signs, ...news };
      if (signs.transientShown) {
        cancel?.();
        cancel = undefined;
      }
      if (open && !agree()) {
        open = false;
        changed(false);
      } else if (!open && transientWent) {
        cancel?.();
        cancel = after(missionControlSettleMs, () => {
          cancel = undefined;
          if (agree()) {
            open = true;
            changed(true);
          }
        });
      }
    },
  };
};
