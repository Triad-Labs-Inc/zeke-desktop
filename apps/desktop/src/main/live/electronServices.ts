import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { LiveListener } from "./Live.ts";
import { encodeLiveView } from "./liveIpc.ts";

/**
 * The Electron implementation of the live services. It is the only live
 * module that reaches Electron, through `sendToAppWindows` in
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
