/**
 * The timings a room's connection keeps, shared by every connection that
 * reconnects with a growing pause: the desktop app's live connection and
 * each open doc's, and the iPhone app's live connection. How long a socket
 * may take to open, how long after a ping something must arrive, when a
 * connection counts as stable, and the pause before the next try. Imports
 * nothing, so the iPhone app bundles it without Effect.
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
