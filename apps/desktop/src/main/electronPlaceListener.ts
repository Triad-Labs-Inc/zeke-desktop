import { OpenedPlace } from "@zeke/shared";
import { Effect, Layer, Schema } from "effect";
import { IpcChannel } from "../ipc.ts";
import { sendToAppWindows } from "./appWindows.ts";
import { PlaceListener } from "./PlaceListener.ts";

const encodeOpenedPlace = Schema.encodeSync(OpenedPlace);

export const electronPlaceListener = (appPageUrl: string) =>
  Layer.succeed(
    PlaceListener,
    PlaceListener.of({
      opened: (place) =>
        Effect.suspend(() =>
          sendToAppWindows(appPageUrl, IpcChannel.placeOpened, encodeOpenedPlace(place)),
        ),
    }),
  );
