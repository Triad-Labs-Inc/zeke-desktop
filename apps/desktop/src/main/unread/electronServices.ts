import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { UnreadListener } from "./Unread.ts";
import { encodeUnreadView } from "./unreadIpc.ts";

/**
 * The Electron implementation of the unread services. It is the only
 * unread module that reaches Electron, through `sendToAppWindows` in
 * `appWindows.ts`. The window's focus reaches `Unread` from `index.ts`,
 * through `followAppWindowFocus` there too.
 */

/** Sends every new unread view to the app's windows. */
export const electronUnreadListener = (appPageUrl: string) =>
  Layer.succeed(
    UnreadListener,
    UnreadListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.unreadChanged, encodeUnreadView(view)),
    }),
  );
