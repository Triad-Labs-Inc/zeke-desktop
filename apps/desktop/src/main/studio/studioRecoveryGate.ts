import type { StudioScope } from "@zeke/shared";
import { Cause, Deferred, Effect, Fiber, type Scope } from "effect";
import { scopeKeyOf } from "./studioProjection.ts";

/**
 * `ready` once `whenRecovered` has run too, which hands the scope to whatever
 * works on its own: held runs, mail between threads, the search index.
 */
export type ScopeRecoveryPhase = "recovering" | "recovered" | "ready" | "failed";

interface ScopeRecovery {
  phase: ScopeRecoveryPhase;
  /** Done when the pass over the scope's files ended, or was stopped. */
  readonly over: Deferred.Deferred<void>;
  fiber: Fiber.Fiber<void> | undefined;
  finish: Effect.Effect<void>;
}

/**
 * Crash recovery reads and hashes a scope's whole file library, so it runs
 * beside the app's other work. Whatever writes to that library or starts work
 * by itself has to wait for it, per scope, and this is where it does.
 */
export const makeStudioRecoveryGate = (deps: {
  readonly serviceScope: Scope.Scope;
  readonly withScopeLock: <A>(work: Effect.Effect<A>) => Effect.Effect<A>;
  readonly onFailed: (scope: StudioScope) => Effect.Effect<void>;
}) => {
  const recoveries = new Map<string, ScopeRecovery>();

  /** Call it holding the scope lock. The first call after recovery takes the scope into use. */
  const finishLocked = (scope: StudioScope): Effect.Effect<void> =>
    Effect.suspend(() => {
      const recovery = recoveries.get(scopeKeyOf(scope));
      if (recovery?.phase !== "recovered") return Effect.void;
      recovery.phase = "ready";
      return recovery.finish;
    });

  return {
    phaseOf: (scopeKey: string): ScopeRecoveryPhase | undefined => recoveries.get(scopeKey)?.phase,
    /** Whether a recovery that began is not over, or failed. A scope being closed has none left. */
    isHeldUp: (scopeKey: string): boolean => {
      const phase = recoveries.get(scopeKey)?.phase;
      return phase !== undefined && phase !== "ready";
    },
    finishLocked,

    /** `whenRecovered` runs once, holding the scope lock. */
    start: <A>(
      scope: StudioScope,
      recover: Effect.Effect<A>,
      whenRecovered: (report: A) => Effect.Effect<void>,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const recovery: ScopeRecovery = {
          phase: "recovering",
          over: Deferred.makeUnsafe<void>(),
          fiber: undefined,
          finish: Effect.void,
        };
        recoveries.set(scopeKeyOf(scope), recovery);
        recovery.fiber = yield* recover.pipe(
          Effect.map((report) => {
            recovery.finish = whenRecovered(report);
            recovery.phase = "recovered";
            Deferred.doneUnsafe(recovery.over, Effect.void);
          }),
          Effect.andThen(deps.withScopeLock(finishLocked(scope))),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void;
            const isFileWork = recovery.phase === "recovering";
            if (isFileWork) recovery.phase = "failed";
            return (isFileWork ? deps.onFailed(scope) : Effect.void).pipe(
              Effect.andThen(Effect.logError("Studio could not recover its files", cause)),
            );
          }),
          Effect.forkIn(deps.serviceScope),
        );
        // However it ends: one stopped before its first step runs no finalizer of its own.
        recovery.fiber.addObserver(() => {
          if (recovery.phase === "recovering") recovery.phase = "failed";
          Deferred.doneUnsafe(recovery.over, Effect.void);
        });
      }),

    /** Never needs the scope lock to be free, so it can be awaited while holding it. */
    awaitFiles: (scope: StudioScope): Effect.Effect<void> =>
      Effect.suspend(() => {
        const recovery = recoveries.get(scopeKeyOf(scope));
        return recovery?.phase === "recovering" ? Deferred.await(recovery.over) : Effect.void;
      }),

    /** Returns once nothing of it touches the scope any more. A later opening starts over. */
    stop: (scopeKey: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        const recovery = recoveries.get(scopeKey);
        recoveries.delete(scopeKey);
        return recovery?.fiber === undefined ? Effect.void : Fiber.interrupt(recovery.fiber);
      }),
  };
};
