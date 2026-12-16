/**
 * What closing the window does, as pure rules without Electron;
 * `index.ts` wires them to the window's `close` event and the app's
 * `window-all-closed`.
 *
 * On macOS with "Keep Zeke running when the window is closed" on (the
 * default), a close hides the window instead: the same page keeps
 * running, with its live view, its timers and whatever the person typed,
 * and the Dock icon shows it again. Otherwise the window really closes,
 * and once the last one has closed the app quits, as it always does off
 * macOS.
 *
 * A quit under way always closes: ⌘Q, the Dock's Quit, a logout, a
 * shutdown and an update's install must never be stopped by a hidden
 * window.
 */

export interface WindowClosing {
  /** Whether the app runs on macOS. */
  readonly onMac: boolean;
  /** "Keep Zeke running when the window is closed". */
  readonly keepRunning: boolean;
  /** Whether Studio has active nonterminal runs that must survive a window close. */
  readonly hasActiveRuns?: boolean;
  /** Whether the app is quitting (`before-quit`: ⌘Q, the Dock, a logout). */
  readonly quitting: boolean;
  /** Whether an update's install is closing the windows (`before-quit-for-update`). */
  readonly installingUpdate: boolean;
}

/** What a close of the window does: hide it and keep the page, or let it close. */
export type CloseAction = "hide" | "close";

export const closeActionFor = ({
  onMac,
  keepRunning,
  hasActiveRuns = false,
  quitting,
  installingUpdate,
}: WindowClosing): CloseAction =>
  onMac && (keepRunning || hasActiveRuns) && !quitting && !installingUpdate ? "hide" : "close";

/**
 * Whether the app quits once its last window has closed. A hidden window
 * has not closed, so this runs only after one that really did. Electron
 * reports no last window closing during a quit, but it does during an
 * update's install, which quits by itself once the windows are closed: a
 * second quit then could only get in its way.
 */
export const quitsWhenLastWindowCloses = ({
  onMac,
  keepRunning,
  hasActiveRuns = false,
  installingUpdate,
}: Omit<WindowClosing, "quitting">): boolean =>
  !installingUpdate && (!onMac || (!keepRunning && !hasActiveRuns));

/** What hiding needs of a window; Electron's `BrowserWindow` has it, tests use fakes. */
export interface HideableWindow {
  isFullScreen(): boolean;
  setFullScreen(fullScreen: boolean): void;
  hide(): void;
}

/**
 * Hides windows in place of closing them. A full-screen window cannot
 * simply hide on macOS: hidden at once, it leaves a black space behind.
 * So it leaves full screen first, and is hidden when `leftFullScreen`
 * reports that done (the window's own `leave-full-screen` listener,
 * registered once when it is built, so listeners never stack).
 *
 * That hide is only pending: whatever shows the window meanwhile (a Dock
 * click during the exit animation, a link) calls `showing` first, which
 * cancels it, so the window is not hidden again right after it was
 * shown. One flag per window, in a `WeakSet`, so a closed window leaves
 * nothing behind.
 */
export const makeWindowHiding = () => {
  const hideAfterFullScreen = new WeakSet<HideableWindow>();
  return {
    hide: (window: HideableWindow) => {
      if (window.isFullScreen()) {
        hideAfterFullScreen.add(window);
        window.setFullScreen(false);
      } else {
        window.hide();
      }
    },
    leftFullScreen: (window: HideableWindow) => {
      if (hideAfterFullScreen.delete(window)) {
        window.hide();
      }
    },
    showing: (window: HideableWindow) => {
      hideAfterFullScreen.delete(window);
    },
  };
};
