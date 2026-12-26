import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { DraftsListener } from "./Drafts.ts";

/** Sends every change of a draft to the app's windows, the one it was typed in too. */
export const electronDraftsListener = (appPageUrl: string) =>
  Layer.succeed(
    DraftsListener,
    DraftsListener.of({
      changed: (change) => sendToAppWindows(appPageUrl, IpcChannel.draftsChanged, change),
    }),
  );
