import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { JoinListener } from "./Join.ts";
import { encodeJoinView } from "./joinIpc.ts";

/**
 * The Electron implementation of the join listener. It reaches Electron
 * only through `sendToAppWindows`, like the workspaces' listener; tests
 * provide their own listener instead.
 */

/** Sends every new join view to the app's windows. */
export const electronJoinListener = (appPageUrl: string) =>
  Layer.succeed(
    JoinListener,
    JoinListener.of({
      changed: (view) => sendToAppWindows(appPageUrl, IpcChannel.joinChanged, encodeJoinView(view)),
    }),
  );
