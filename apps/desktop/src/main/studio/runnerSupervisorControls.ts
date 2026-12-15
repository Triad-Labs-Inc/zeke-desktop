import type { MainToRunnerMessage } from "@zeke/shared";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";

/**
 * Control-plane primitives for `RunnerSupervisor`:
 * - `ProbeChannel`: correlated request/response probes with timeout, drain, and
 *   fiber-interruption cleanup.
 * - `CrashBackoffController`: sliding-window crash tracker with bounded
 *   exponential respawn backoff and circuit breaker.
 */

export interface LivenessAnswer {
  readonly aliveRunIds: ReadonlyArray<string>;
  readonly deadRunIds: ReadonlyArray<string>;
}

/** Extracts a safe diagnostic tag/code/name without ever logging prompt or message content. */
export const safeErrorTag = (error: unknown): string => {
  if (typeof error === "object" && error !== null) {
    if ("_tag" in error && typeof error["_tag"] === "string") {
      return error["_tag"];
    }
    if ("code" in error && typeof error.code === "string") {
      return error.code;
    }
    if (error instanceof Error && error.name.length > 0) {
      return error.name;
    }
  }
  return "UnknownError";
};

export interface ProbeChannel<A> {
  readonly send: (
    timeoutMillis: number,
    fallback: A,
    buildCommand: (probeId: string) => MainToRunnerMessage,
  ) => Promise<A>;
  readonly sendEffect: (
    timeoutMillis: number,
    fallback: A,
    buildCommand: (probeId: string) => MainToRunnerMessage,
  ) => Effect.Effect<A>;
  readonly resolve: (probeId: string, answer: A) => void;
  readonly drain: (fallback: A) => void;
}

export const makeProbeChannel = <A>(
  postToRunner: (payload: MainToRunnerMessage) => boolean,
): ProbeChannel<A> => {
  const waiters = new Map<string, (answer: A) => void>();

  return {
    send: (timeoutMillis, fallback, buildCommand) => {
      const probeId = randomUUID();
      return new Promise<A>((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(probeId);
          resolve(fallback);
        }, timeoutMillis);
        waiters.set(probeId, (answer) => {
          clearTimeout(timer);
          resolve(answer);
        });
        if (!postToRunner(buildCommand(probeId))) {
          clearTimeout(timer);
          waiters.delete(probeId);
          resolve(fallback);
        }
      });
    },
    sendEffect: (timeoutMillis, fallback, buildCommand) =>
      Effect.callback<A>((resume) => {
        const probeId = randomUUID();
        let settled = false;
        const finish = (answer: A) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          waiters.delete(probeId);
          resume(Effect.succeed(answer));
        };
        const timer = setTimeout(() => {
          finish(fallback);
        }, timeoutMillis);
        waiters.set(probeId, finish);
        if (!postToRunner(buildCommand(probeId))) {
          finish(fallback);
          return Effect.void;
        }
        return Effect.sync(() => {
          settled = true;
          clearTimeout(timer);
          waiters.delete(probeId);
        });
      }),
    resolve: (probeId, answer) => {
      const waiter = waiters.get(probeId);
      if (waiter !== undefined) {
        waiters.delete(probeId);
        waiter(answer);
      }
    },
    drain: (fallback) => {
      for (const [probeId, waiter] of Array.from(waiters.entries())) {
        waiters.delete(probeId);
        waiter(fallback);
      }
    },
  };
};

export interface CrashBackoffController {
  readonly onReady: () => void;
  readonly cancelPendingTimer: () => void;
  readonly reset: () => void;
  readonly recordCrashAndSchedule: (onRestart: () => void) => "circuit_open" | "restarting";
}

export const makeCrashBackoffController = (options: {
  readonly baseBackoffMillis: number;
  readonly maxBackoffMillis: number;
  readonly circuitMaxCrashes: number;
  readonly circuitWindowMillis: number;
}): CrashBackoffController => {
  let consecutiveCrashes = 0;
  let crashTimestamps: Array<number> = [];
  let restartTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelPendingTimer = () => {
    if (restartTimer !== undefined) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
  };

  return {
    onReady: () => {
      consecutiveCrashes = 0;
    },
    cancelPendingTimer,
    reset: () => {
      cancelPendingTimer();
      crashTimestamps = [];
      consecutiveCrashes = 0;
    },
    recordCrashAndSchedule: (onRestart) => {
      cancelPendingTimer();
      const now = Date.now();
      crashTimestamps = crashTimestamps.filter((ts) => now - ts <= options.circuitWindowMillis);
      crashTimestamps.push(now);
      consecutiveCrashes += 1;

      if (crashTimestamps.length >= options.circuitMaxCrashes) {
        return "circuit_open";
      }

      const delay = Math.min(
        options.maxBackoffMillis,
        options.baseBackoffMillis * 2 ** Math.max(0, consecutiveCrashes - 1),
      );
      restartTimer = setTimeout(() => {
        restartTimer = undefined;
        onRestart();
      }, delay);
      return "restarting";
    },
  };
};
