import { Effect, Ref, type Scope } from "effect";

/**
 * Makes `coalesced`, which runs work in the background in `scope`, at most
 * one run per name at a time: asked again while a run of that name is out,
 * it runs once more after it, however many times it was asked meanwhile.
 * So a burst of live notices starts at most two loads of the same thing.
 * `Live` uses it for its loads after a notice, `Unread` for its marks
 * and its reloads of the read state, and `SlackReads` for its asks of
 * reads from Slack.
 *
 * Work that ends in a defect (or an interruption from inside it) is logged
 * as a fixed sentence and counts as done: otherwise the name would stay
 * taken, and that load would never run again this run.
 */
export const makeCoalesced = (scope: Scope.Scope) =>
  Effect.gen(function* () {
    /** The names running, and whether one more run was asked for meanwhile. */
    const running = yield* Ref.make<ReadonlyMap<string, "running" | "again">>(new Map());

    // Uninterruptible from marking the name running to forking its loop:
    // interrupted between the two, the name would stay running with no
    // loop to clear it, and that load would never run again this run.
    return (name: string, work: Effect.Effect<void>): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const start = yield* Ref.modify(running, (current) =>
            current.has(name)
              ? ([false, new Map(current).set(name, "again")] as const)
              : ([true, new Map(current).set(name, "running")] as const),
          );
          if (!start) {
            return;
          }
          const loop = Effect.gen(function* () {
            for (;;) {
              yield* work.pipe(
                // A fixed sentence, never the cause: it could hold an id or a token.
                Effect.catchCause(() => Effect.logError("A coalesced load failed unexpectedly.")),
              );
              // Decided and cleared in one step, so an ask that comes in
              // meanwhile either runs here once more or starts a new loop.
              const again = yield* Ref.modify(running, (current) => {
                if (current.get(name) === "again") {
                  return [true, new Map(current).set(name, "running")] as const;
                }
                const next = new Map(current);
                next.delete(name);
                return [false, next] as const;
              });
              if (!again) {
                return;
              }
            }
          });
          // The loop itself stays interruptible, so closing `scope` stops it.
          yield* Effect.forkIn(loop, scope);
        }),
      );
  });
