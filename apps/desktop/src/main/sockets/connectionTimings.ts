import { pongWithinMillis } from "@zeke/shared/reconnectTimings";
import { Clock, Effect, Ref } from "effect";
import type { ScopedSocket } from "./scopedSocket.ts";

/**
 * Sends `ping` every `intervalMillis`, and ends as `lost` when nothing
 * arrives within {@link pongWithinMillis} after it (`heard` holds when
 * anything last did): a sleeping laptop or a dead network closes nothing,
 * and a close the server starts can reach the app late. The live
 * connection (`live/liveConnection.ts`) and a doc's
 * (`docs/docConnection.ts`) both run it; the other timings they keep are
 * in `@zeke/shared/reconnectTimings`.
 *
 * The wait for the answer is part of the interval, not added to it, so a
 * ping goes out exactly every `intervalMillis`: a room counts its silence
 * from the last ping.
 */
export const heartbeat = (
  socket: ScopedSocket,
  heard: Ref.Ref<number>,
  ping: string,
  intervalMillis: number,
): Effect.Effect<{ readonly kind: "lost" }> =>
  Effect.gen(function* () {
    yield* Effect.sleep(intervalMillis);
    for (;;) {
      const pingedAt = yield* Clock.currentTimeMillis;
      yield* socket.sendText(ping);
      yield* Effect.sleep(pongWithinMillis);
      if ((yield* Ref.get(heard)) < pingedAt) {
        return { kind: "lost" } as const;
      }
      yield* Effect.sleep(intervalMillis - pongWithinMillis);
    }
  });
