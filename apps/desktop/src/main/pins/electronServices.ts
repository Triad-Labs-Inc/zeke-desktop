import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { PinsListener } from "./Pins.ts";

/** Sends every change of a channel's pins to the app's windows. */
export const electronPinsListener = (appPageUrl: string) =>
  Layer.succeed(
    PinsListener,
    PinsListener.of({
      changed: (change) => sendToAppWindows(appPageUrl, IpcChannel.pinsChanged, change),
    }),
  );
