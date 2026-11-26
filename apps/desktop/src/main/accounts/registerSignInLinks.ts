import { app, BrowserWindow } from "electron";
import path from "node:path";
import { findSignInCode, readSignInCode } from "./signInLink.ts";

/** Bring the app's window to the front when a link arrives. */
const focusWindow = () => {
  const window = BrowserWindow.getAllWindows()[0];
  if (window === undefined) return;
  if (window.isMinimized()) window.restore();
  window.focus();
};

/**
 * FIRST-DAYS CHECK (check 9). Makes the operating system hand
 * `<scheme>://auth/callback#token=...` links to this app, and calls
 * `onCode` with the code from each one. Call it before the app is ready:
 * macOS can send `open-url` while the app is still starting.
 *
 * How the link arrives differs per system:
 *
 * - macOS sends `open-url` to the running app. Electron's docs say macOS
 *   only lets an app claim schemes listed in its `Info.plist`. An installed
 *   build gets that from its packager config. A development run is the stock
 *   `Electron.app` from `node_modules`, whose `Info.plist` lists no schemes,
 *   so the link may never arrive there; the sign-in page then shows a code
 *   to paste into the app (`completeSignIn`).
 * - Windows and Linux start a second copy of the app with the link as an
 *   argument. The single-instance lock makes that copy quit, and this copy
 *   gets the link through `second-instance`. When the app was not running,
 *   the link is in this copy's own `process.argv`, but then the PKCE
 *   verifier from `requestAuth()` is gone and the exchange fails; sign in
 *   again.
 *
 * Returns `false` when another copy of the app already runs; the caller
 * then quits.
 */
export const registerSignInLinks = (scheme: string, onCode: (code: string) => void): boolean => {
  if (!app.requestSingleInstanceLock()) return false;

  // In development `process.defaultApp` is true and the executable is
  // Electron itself, so the OS must start it with this app's folder as the
  // first argument (electron-vite starts `electron .`). On Windows that is
  // what `path` and `args` are for; macOS ignores them and registers the
  // running app bundle.
  const firstArgument = process.argv[1];
  const registered =
    process.defaultApp && firstArgument !== undefined
      ? app.setAsDefaultProtocolClient(scheme, process.execPath, [path.resolve(firstArgument)])
      : app.setAsDefaultProtocolClient(scheme);
  if (!registered) {
    console.warn(`Could not register ${scheme}:// with the operating system.`);
  }

  app.on("open-url", (event, link) => {
    event.preventDefault();
    const code = readSignInCode(link, scheme);
    if (code !== undefined) {
      focusWindow();
      onCode(code);
    }
  });

  app.on("second-instance", (_event, commandLine) => {
    focusWindow();
    const code = findSignInCode(commandLine, scheme);
    if (code !== undefined) onCode(code);
  });

  const launchCode = findSignInCode(process.argv, scheme);
  if (launchCode !== undefined) {
    void app.whenReady().then(() => onCode(launchCode));
  }
  return true;
};
