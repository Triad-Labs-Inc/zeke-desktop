import { Clock, Effect, Ref } from "effect";
import type { ScopedSocket } from "./scopedSocket.ts";

/**
 * The timings a room's connection keeps, shared by the live connection
 * (`live/liveConnection.ts`) and a doc's (`docs/docConnection.ts`): how
 * long a socket may take to open, how long after a ping something must
 * arrive, when a connection counts as stable, and the pause before the
 * next try.
 */

/** How long a socket may take to open before the try counts as failed. */
export const openWithinMillis = 15_000;

/**
 * How long the app waits for anything after a `ping` before it counts the
 * connection as lost: a sleeping laptop or a dead network sends no close.
 * Shorter than a heartbeat's interval: the wait is part of it.
 */
export const pongWithinMillis = 10_000;

/** How long a connection must stay up for the pauses to start again from the shortest. */
export const stableAfterMillis = 30_000;

/** The shortest pause before reconnecting. */
export const reconnectBaseMillis = 1000;

/** The longest pause before reconnecting, before randomness. */
export const reconnectMaxMillis = 30_000;

/**
 * The pause before reconnecting after `attempt` failed tries in a row (0
 * for the first): one second doubling up to thirty, times a random factor
 * between a half and one and a half, so connections that dropped together
 * do not come back together. `random` is between 0 and 1.
 */
export const reconnectDelayMillis = (attempt: number, random: number) =>
  Math.round(Math.min(reconnectMaxMillis, reconnectBaseMillis * 2 ** attempt) * (0.5 + random));

/**
 * The pause before the next try: none when the room asked to come back at
 * once (`now`) and the try before did not fail too, so a room that keeps
 * asking is not hammered; else the growing pause.
 */
export const pauseBeforeReconnect = (now: boolean, attempt: number, random: number) =>
  now && attempt === 0 ? 0 : reconnectDelayMillis(attempt, random);

/**
 * Sends `ping` every `intervalMillis`, and ends as `lost` when nothing
 * arrives within {@link pongWithinMillis} after it (`heard` holds when
 * anything last did): a sleeping laptop or a dead network closes nothing,
 * and a close the server starts can reach the app late.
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
