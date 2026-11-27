import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { WorkspacesListener } from "./Workspaces.ts";
import { encodeWorkspacesView } from "./workspacesIpc.ts";

/**
 * The Electron implementation of the workspaces services. It is the only
 * workspaces module that reaches Electron, through `sendToAppWindows` in
 * `appWindows.ts`; the selection file needs only Node (`SelectionFile.ts`).
 */

/** Sends every new workspaces view to the app's windows. */
export const electronWorkspacesListener = (appPageUrl: string) =>
  Layer.succeed(
    WorkspacesListener,
    WorkspacesListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.workspacesChanged, encodeWorkspacesView(view)),
    }),
  );
