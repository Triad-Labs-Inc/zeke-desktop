import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { MessagesListener } from "./Messages.ts";

/**
 * The Electron implementation of the messages services. It is the only
 * messages module that reaches Electron, through `sendToAppWindows` in
 * `appWindows.ts`. Links open through the accounts' `SystemBrowser`.
 */

/** Sends every new messages view to the app's windows. */
export const electronMessagesListener = (appPageUrl: string) =>
  Layer.succeed(
    MessagesListener,
    MessagesListener.of({
      changed: (view) => sendToAppWindows(appPageUrl, IpcChannel.messagesChanged, view),
    }),
  );
