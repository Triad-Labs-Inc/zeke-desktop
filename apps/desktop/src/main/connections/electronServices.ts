import { Layer } from "effect";
import { connectionsNoticeChannel } from "../../connectionsIpc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { ConnectionsListener } from "./ConnectionsService.ts";

/** Sends what happens to the connections to the app's windows. */
export const electronConnectionsListener = (appPageUrl: string) =>
  Layer.succeed(
    ConnectionsListener,
    ConnectionsListener.of({
      notify: (event) => sendToAppWindows(appPageUrl, connectionsNoticeChannel, event),
    }),
  );
