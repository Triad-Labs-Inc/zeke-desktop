import { app, BrowserWindow } from "electron";
import path from "node:path";
import { findSignInLink, readSignInLink, type SignInCodeContents } from "./signInCode.ts";

/**
 * Makes the operating system hand `<scheme>://auth/callback#token=<code>`
 * links to this app. Call it before the app is ready: macOS can send
 * `open-url` while the app is still starting. Codes that arrive before
 * {@link SignInLinks.deliverTo} is called wait for it.
 *
 * How the link arrives differs per system:
 *
 * - macOS sends `open-url` to the running app. macOS only lets an app claim
 *   schemes in its `Info.plist`, which a packaged build gets from its
 *   packager settings. A development run registers the running Electron
 *   bundle for `zeke-desktop-dev` (proven on macOS); if the link still
 *   does not arrive, the sign-in page shows a code to paste.
 * - Windows and Linux start a second copy of the app with the link as an
 *   argument. The single-instance lock makes that copy quit, and this copy
 *   gets its command line through `second-instance`. When the app was not
 *   running at all, the link is in this copy's own `process.argv`; it has
 *   no pending sign-in then, and says so.
 *
 * Anything that is not a valid sign-in link is ignored, and nothing about a
 * link is logged.
 */
export interface SignInLinks {
  /** `false` when another copy of the app already runs; quit then. */
  readonly isOnlyCopy: boolean;
  /** Passes each code, including any that arrived earlier, to `onCode`. */
  deliverTo(onCode: (code: SignInCodeContents) => void): void;
}

/** Brings the app's window to the front when a link arrives. */
const focusWindow = () => {
  const window = BrowserWindow.getAllWindows()[0];
  if (window === undefined) {
    return;
  }
  if (window.isMinimized()) {
    window.restore();
  }
  window.focus();
};

export const claimSignInLinks = (scheme: string): SignInLinks => {
  if (!app.requestSingleInstanceLock()) {
    return { isOnlyCopy: false, deliverTo: () => {} };
  }

  const waiting: Array<SignInCodeContents> = [];
  let deliver: ((code: SignInCodeContents) => void) | undefined;
  const receive = (code: SignInCodeContents | undefined) => {
    if (code === undefined) {
      return;
    }
    if (deliver === undefined) {
      waiting.push(code);
    } else {
      deliver(code);
    }
  };

  // In development the executable is Electron itself, so the operating
  // system must start it with this app's folder as its first argument
  // (electron-vite runs `electron .`). Windows uses `path` and `args`.
  // macOS ignores them and registers the running app bundle. Linux ignores
  // them too and looks for a desktop entry that claims the scheme, which a
  // development run does not install: there the link may not reach the app,
  // and the code pasted from the sign-in page is the way in.
  const appFolder = process.argv[1];
  const registered =
    process.defaultApp && appFolder !== undefined
      ? app.setAsDefaultProtocolClient(scheme, process.execPath, [path.resolve(appFolder)])
      : app.setAsDefaultProtocolClient(scheme);
  if (!registered) {
    console.warn(`Could not register ${scheme}:// links with the operating system.`);
  }

  app.on("open-url", (event, link) => {
    event.preventDefault();
    focusWindow();
    receive(readSignInLink(link, scheme));
  });

  app.on("second-instance", (_event, commandLine) => {
    focusWindow();
    receive(findSignInLink(commandLine, scheme));
  });

  receive(findSignInLink(process.argv, scheme));

  return {
    isOnlyCopy: true,
    deliverTo: (onCode) => {
      deliver = onCode;
      for (const code of waiting.splice(0)) {
        onCode(code);
      }
    },
  };
};
