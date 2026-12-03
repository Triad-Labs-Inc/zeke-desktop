import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { WorkspaceStorageListener } from "./WorkspaceStorage.ts";
import { encodeWorkspaceStorageView } from "./workspaceStorageIpc.ts";

/**
 * The Electron implementation of the storage's listener, through
 * `appWindows.ts`; tests provide their own.
 */

/** Sends every new storage view to the app's windows. */
export const electronWorkspaceStorageListener = (appPageUrl: string) =>
  Layer.succeed(
    WorkspaceStorageListener,
    WorkspaceStorageListener.of({
      changed: (view) =>
        sendToAppWindows(
          appPageUrl,
          IpcChannel.workspaceStorageChanged,
          encodeWorkspaceStorageView(view),
        ),
    }),
  );
