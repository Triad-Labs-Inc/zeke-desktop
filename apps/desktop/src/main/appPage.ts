import path from "node:path";
import { fileURLToPath } from "node:url";
import { boardPreviewPageName } from "../studioBoardPreviewPage.ts";

/**
 * Which page and which frame the main process trusts with its window calls.
 * Plain functions, without Electron, so tests can call them; `appWindows.ts`
 * reads the real frames.
 */

/** What `ipcSenderOf` (in `appWindows.ts`) reports about the frame that sent an IPC call. */
export interface IpcSender {
  /** The call came from the main frame of one of the app's windows. */
  readonly isAppWindowMainFrame: boolean;
  /** That frame's address; `undefined` when the frame is gone. */
  readonly frameUrl: string | undefined;
}

/**
 * Presenter view's page and the one that draws whiteboards for agents,
 * served beside the app's page by the dev server too: never the app's
 * page, so their windows get no app calls or news.
 */
const otherPagePaths: ReadonlySet<string> = new Set(["/present.html", `/${boardPreviewPageName}`]);

/**
 * Whether a frame at `frameUrl` shows the app's own page, `appPageUrl`: the
 * dev server's address in development, the packaged `file:` page otherwise.
 * A `file:` page is compared as a file path, because Chromium and Node
 * write file URLs differently (a Windows drive letter's case, escaping).
 */
export const isAppPage = (
  frameUrl: string,
  appPageUrl: string,
  platform: NodeJS.Platform = process.platform,
) => {
  try {
    const frame = new URL(frameUrl);
    const app = new URL(appPageUrl);
    if (app.protocol !== "file:") {
      return frame.origin === app.origin && !otherPagePaths.has(frame.pathname);
    }
    if (frame.protocol !== "file:") {
      return false;
    }
    const windows = platform === "win32";
    const paths = windows ? path.win32 : path.posix;
    const filePath = (url: URL) => paths.resolve(fileURLToPath(url, { windows }));
    return windows
      ? filePath(frame).toLowerCase() === filePath(app).toLowerCase()
      : filePath(frame) === filePath(app);
  } catch {
    return false;
  }
};

/**
 * Whether a call from the window may be answered. Only our own page, in the
 * main frame of our own window, may ask: should anything else ever load in a
 * window or a frame (a bug, or a page that slips past the navigation
 * guard), it gets no account or workspace actions.
 */
export const isAppSender = (
  sender: IpcSender,
  appPageUrl: string,
  platform: NodeJS.Platform = process.platform,
) =>
  sender.isAppWindowMainFrame &&
  sender.frameUrl !== undefined &&
  isAppPage(sender.frameUrl, appPageUrl, platform);
