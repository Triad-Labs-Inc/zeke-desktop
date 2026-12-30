import { Layer } from "effect";
import { IpcChannel } from "../ipc.ts";
import { sendToAppWindows } from "./appWindows.ts";
import { PlaceListener } from "./PlaceListener.ts";

export const electronPlaceListener = (appPageUrl: string) =>
  Layer.succeed(
    PlaceListener,
    PlaceListener.of({
      opened: (place) => sendToAppWindows(appPageUrl, IpcChannel.placeOpened, place),
    }),
  );
