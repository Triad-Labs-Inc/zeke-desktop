import { Deferred, Effect, type Scope } from "effect";

/**
 * Runs one piece of work per key at a time. Whoever asks meanwhile gets the
 * same answer. The work belongs to `scope`, so nobody who stops waiting takes
 * it away from the others.
 */
export const makeSharedWork = <A, E>(scope: Scope.Scope) => {
  const running = new Map<unknown, Deferred.Deferred<A, E>>();
  return (key: unknown, work: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      const atWork = running.get(key);
      if (atWork !== undefined) {
        return Deferred.await(atWork);
      }
      const done = Deferred.makeUnsafe<A, E>();
      running.set(key, done);
      return Effect.uninterruptible(
        Effect.forkIn(
          Effect.interruptible(work).pipe(
            Effect.onExit((exit) => {
              running.delete(key);
              return Deferred.done(done, exit);
            }),
          ),
          scope,
        ),
      ).pipe(Effect.andThen(Deferred.await(done)));
    });
};
