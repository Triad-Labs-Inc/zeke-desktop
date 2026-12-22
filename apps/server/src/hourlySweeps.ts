import { type Cause, Effect } from "effect";

/**
 * Runs the hourly sweeps (the message files', the Slack attempts') one
 * after another, each on its own: a sweep that fails, or dies, is logged
 * as a fixed sentence and never skips the next one. Each sweep already
 * logs its own details. When `onCause` is given, it runs before the error
 * is swallowed so error tracking sees failures and defects of each sweep
 * without stopping the rest.
 */
export const runSweepsApart = (
  sweeps: ReadonlyArray<Effect.Effect<unknown, unknown>>,
  onCause?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>,
) =>
  Effect.forEach(
    sweeps,
    (sweep) =>
      sweep.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("An hourly sweep failed; the next run tries again.").pipe(
            Effect.andThen(
              onCause === undefined
                ? Effect.void
                : onCause(cause).pipe(Effect.catchCause(() => Effect.void)),
            ),
          ),
        ),
      ),
    { discard: true },
  );
