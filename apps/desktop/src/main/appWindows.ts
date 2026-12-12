import { app, BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { Effect } from "effect";
import { isAppPage, type IpcSender } from "./appPage.ts";
import { makeWindowHiding } from "./macOptions/windowClosing.ts";

/**
 * The app's windows, as Electron has them: what the accounts and the
 * workspaces send to the window, and who sent a window call. The checks
 * themselves are in `appPage.ts`, which tests can run without Electron.
 */

/**
 * Sends `payload` on `channel` to the app's windows, only while a window's
 * main frame shows the app's own page (see `isAppPage`).
 */
export const sendToAppWindows = (appPageUrl: string, channel: string, payload: unknown) =>
  Effect.sync(() => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (isAppPage(window.webContents.mainFrame.url, appPageUrl)) {
        window.webContents.send(channel, payload);
      }
    }
  });

/** The app's windows hidden by a close, and the hides still pending; see `makeWindowHiding`. */
const windowHiding = makeWindowHiding();

/** Hides `window` in place of closing it, leaving full screen first. */
export const hideWindow = (window: BrowserWindow) => windowHiding.hide(window);

/** For the window's `leave-full-screen`: hides it if a close asked and nothing showed it since. */
export const hideAfterLeavingFullScreen = (window: BrowserWindow) =>
  windowHiding.leftFullScreen(window);

/**
 * For the window's `enter-full-screen`: the person went back into full
 * screen (while a close's exit was still under way, say), so a hide that
 * was pending is no longer wanted, and a later leave must not hide it.
 */
export const keepShownInFullScreen = (window: BrowserWindow) => windowHiding.showing(window);

/**
 * Brings the app's windows to the front: restored if minimized, shown if
 * hidden (a close hides it on macOS; see `macOptions/windowClosing.ts`),
 * and focused: for a menu item that answers in the window, an app link,
 * a second copy started and the Dock icon. Only a window whose main
 * frame shows the app's own page, so one still loading (hidden until it
 * paints) is left to show itself.
 */
export const showAppWindows = (appPageUrl: string) =>
  Effect.sync(() => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (isAppPage(window.webContents.mainFrame.url, appPageUrl)) {
        // A hide still waiting for full screen to end must not undo this.
        windowHiding.showing(window);
        if (window.isMinimized()) {
          window.restore();
        }
        window.show();
        window.focus();
      }
    }
  });

/**
 * Sends `payload` on `channel` to `window` alone, only while its main
 * frame shows the app's own page, as `sendToAppWindows` does: for what
 * belongs to one window, such as whether it is full screen.
 */
export const sendToAppWindow = (
  window: BrowserWindow,
  appPageUrl: string,
  channel: string,
  payload: unknown,
) => {
  if (isAppPage(window.webContents.mainFrame.url, appPageUrl)) {
    window.webContents.send(channel, payload);
  }
};

/**
 * What an IPC call says about its sender, for `isAppSender`: whether it
 * came from the main frame of one of the app's windows, and that frame's
 * address. For an `invoke` (`ipcMain.handle`) and a `send` (`ipcMain.on`)
 * alike: both are checked the same way.
 */
export const ipcSenderOf = (event: IpcMainInvokeEvent | IpcMainEvent): IpcSender => {
  const frame = event.senderFrame;
  const mainFrame = event.sender.mainFrame;
  return {
    isAppWindowMainFrame:
      frame !== null &&
      BrowserWindow.fromWebContents(event.sender) !== null &&
      frame.processId === mainFrame.processId &&
      frame.routingId === mainFrame.routingId,
    frameUrl: frame?.url,
  };
};

/**
 * Whether one of the app's windows has focus, as Electron says, and every
 * change of it after this call: for `Unread`, which marks the channel on
 * screen read only while the person can see it. From Electron's own
 * window events, never from the page, which could claim focus it does
 * not have.
 */
export const followAppWindowFocus = (listener: (focused: boolean) => void) => {
  // Focus moving from one of the app's windows to another blurs the first,
  // then focuses the second, so the last event always says how things stand.
  app.on("browser-window-focus", () => listener(true));
  app.on("browser-window-blur", () => listener(false));
  listener(BrowserWindow.getFocusedWindow() !== null);
};
