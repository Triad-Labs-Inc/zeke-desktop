import { Context, type Effect } from "effect";
import type { OpenedPlace } from "@zeke/shared";

/** Asks the window to show a place ({@link OpenedPlace}): `electronPlaceListener.ts` in the app. */
export class PlaceListener extends Context.Service<
  PlaceListener,
  { opened(place: OpenedPlace): Effect.Effect<void> }
>()("@zeke/desktop/PlaceListener") {}
