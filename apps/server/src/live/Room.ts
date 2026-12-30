import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";

/**
 * A workspace's room: one Durable Object per workspace, named by its id.
 * Its implementation lives in `roomRuntime.ts` and is loaded dynamically on
 * wake so Cloudflare's script-startup CPU budget does not pay for live
 * routing and schema modules before a room wakes.
 */
export default class Room extends Cloudflare.DurableObject<Room>()(
  "Room",
  Effect.gen(function* () {
    const roomState = yield* Cloudflare.DurableObjectState;

    // Runs each time the object is constructed, a wake from hibernation
    // included, under the runtime's concurrency gate. Returning it unrun is
    // Alchemy's shape for a Durable Object.
    // @effect-diagnostics-next-line returnEffectInGen:off
    return Effect.promise(() => import("./roomRuntime.ts")).pipe(
      Effect.flatMap(({ makeRoom }) => makeRoom(roomState)),
    );
  }),
) {}
