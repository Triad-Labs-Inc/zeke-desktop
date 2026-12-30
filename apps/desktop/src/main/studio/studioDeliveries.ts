import { Deferred, Effect, Exit, type Scope } from "effect";

/**
 * What an agent's call hands to the server once, however often the call is made: a second one
 * waits for the first, and the work goes on, and is written down, when its agent has stopped
 * waiting.
 */
export const makeStudioDeliveries = <Told, E>(serviceScope: Scope.Scope) => {
  /** What is on its way now. */
  const onTheirWay = new Map<string, Deferred.Deferred<Told, E>>();

  return <Done extends { readonly told: Told }>(
    key: string,
    work: Effect.Effect<Done, E>,
    /** Writes down what became of it. Its agent has its answer by then. */
    record: (done: Done) => Effect.Effect<void, E>,
  ): Effect.Effect<Told, E> =>
    Effect.gen(function* () {
      const running = onTheirWay.get(key);
      if (running !== undefined) return yield* Deferred.await(running);
      const answered = yield* Deferred.make<Told, E>();
      onTheirWay.set(key, answered);
      yield* work.pipe(
        // Before `record`: whoever deletes the thread holds the scope's lock until this call has
        // its answer.
        Effect.onExit((exit) =>
          Deferred.done(
            answered,
            Exit.map(exit, ({ told }) => told),
          ),
        ),
        Effect.flatMap(record),
        Effect.catchCause((cause) =>
          Effect.logError("Zeke could not record what became of an agent's call.", cause),
        ),
        Effect.ensuring(Effect.sync(() => onTheirWay.delete(key))),
        Effect.forkIn(serviceScope),
      );
      return yield* Deferred.await(answered);
    });
};
