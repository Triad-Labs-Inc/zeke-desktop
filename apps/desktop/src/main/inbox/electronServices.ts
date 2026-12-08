import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { InboxListener } from "./Inbox.ts";
import { encodeInboxView } from "./inboxIpc.ts";

/** Sends every new Inbox view to the app's windows. */
export const electronInboxListener = (appPageUrl: string) =>
  Layer.succeed(
    InboxListener,
    InboxListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.inboxChanged, encodeInboxView(view)),
    }),
  );
