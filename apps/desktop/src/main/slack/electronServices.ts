import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { SlackListener } from "./Slack.ts";
import { encodeSlackView } from "./slackIpc.ts";

/**
 * The Electron side of the Slack page: every new view goes to the app's
 * windows, through `appWindows.ts`. The system browser is the accounts'
 * (`electronSystemBrowser`). Tests provide their own listener.
 */
export const electronSlackListener = (appPageUrl: string) =>
  Layer.succeed(
    SlackListener,
    SlackListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.slackChanged, encodeSlackView(view)),
    }),
  );
