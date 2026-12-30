import { powerMonitor } from "electron";
import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { LiveListener } from "./Live.ts";
import { encodeLiveView } from "./liveIpc.ts";

/**
 * The Electron implementation of the live services. It is the only live
 * module that reaches Electron, itself or through `sendToAppWindows` in
 * `appWindows.ts`. The socket itself is Node's (`LiveSocket.ts`).
 */

/** Sends every new live view to the app's windows. */
export const electronLiveListener = (appPageUrl: string) =>
  Layer.succeed(
    LiveListener,
    LiveListener.of({
      changed: (view) => sendToAppWindows(appPageUrl, IpcChannel.liveChanged, encodeLiveView(view)),
    }),
  );

/**
 * Runs `listener` when the computer wakes: its sockets are often dead then,
 * and a short sleep may end with no `online` event in the window.
 */
export const followResume = (listener: () => void) => {
  powerMonitor.on("resume", listener);
};
