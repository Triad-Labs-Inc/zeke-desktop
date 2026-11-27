import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { ChannelsListener } from "./Channels.ts";
import { encodeChannelsView } from "./channelsIpc.ts";

/**
 * The Electron implementation of the channels services. It is the only
 * channels module that reaches Electron, through `sendToAppWindows` in
 * `appWindows.ts`; the channel selection file needs only Node
 * (`ChannelSelectionFile.ts`).
 */

/** Sends every new channels view to the app's windows. */
export const electronChannelsListener = (appPageUrl: string) =>
  Layer.succeed(
    ChannelsListener,
    ChannelsListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.channelsChanged, encodeChannelsView(view)),
    }),
  );
