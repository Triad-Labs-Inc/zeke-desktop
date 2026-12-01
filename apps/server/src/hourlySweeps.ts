import { Effect } from "effect";

/**
 * Runs the hourly sweeps (the message files', the Slack attempts') one
 * after another, each on its own: a sweep that fails, or dies, is logged
 * as a fixed sentence and never skips the next one. Each sweep already
 * logs its own details.
 */
export const runSweepsApart = (sweeps: ReadonlyArray<Effect.Effect<unknown, unknown>>) =>
  Effect.forEach(
    sweeps,
    (sweep) =>
      sweep.pipe(
        Effect.asVoid,
        Effect.catchCause(() =>
          Effect.logWarning("An hourly sweep failed; the next run tries again."),
        ),
      ),
    { discard: true },
  );
