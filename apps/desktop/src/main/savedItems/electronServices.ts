import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { SavedItemsListener } from "./SavedItems.ts";
import { encodeSavedItemsView } from "./savedItemsIpc.ts";

/** Sends every new view of the saved messages to the app's windows. */
export const electronSavedItemsListener = (appPageUrl: string) =>
  Layer.succeed(
    SavedItemsListener,
    SavedItemsListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.savedItemsChanged, encodeSavedItemsView(view)),
    }),
  );
