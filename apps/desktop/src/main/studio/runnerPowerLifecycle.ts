import type { MainToRunnerMessage, StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import type { EpochPgidRegistry } from "./pgidRegistry.ts";
import { finalizeRunInStore } from "./runnerEventCommitter.ts";
import type { LivenessAnswer } from "./runnerSupervisorControls.ts";
import type { ActiveRunTrack } from "./runnerSupervisorTypes.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";

/**
 * Sleep/wake power lifecycle for `RunnerSupervisor`.
 *
 * Owns `powerGeneration`-fenced `onSuspend` / `onResume` liveness probing,
 * deferred dead-run revisit after wake commit drain, and bounded exponential
 * retry for `sleep_stalled` finalization under SQLite contention.
 */

const nowIso = () => new Date().toISOString();

export interface RunnerPowerLifecycleOptions {
  readonly store: StudioStoreService;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  readonly pgids: EpochPgidRegistry;
  readonly getEpoch: () => number;
  readonly isShuttingDownOrStopped: () => boolean;
  readonly getActiveTracksForEpoch: (targetEpoch: number) => ReadonlyArray<ActiveRunTrack>;
  readonly isRunActiveInEpoch: (runId: string, targetEpoch: number) => boolean;
  readonly completeRun: (runId: string) => void;
  readonly hasPendingForRun: (epoch: number, runId: string) => boolean;
  readonly postToRunner: (payload: MainToRunnerMessage, targetEpoch?: number) => boolean;
  readonly probeLiveness: (runIds: ReadonlyArray<string>) => Promise<LivenessAnswer>;
  readonly drainLivenessWaiters: (deadRunIds: ReadonlyArray<string>) => void;
  readonly drainCommitChainAndFlush: (targetEpoch: number, scheduleNext: boolean) => Promise<void>;
  readonly enqueueCommit: (work: () => Promise<void>) => Promise<void>;
  readonly onCommitted: (scope: StudioScope, runId: string) => void;
  readonly emitStateChanged: () => void;
}

export interface RunnerPowerLifecycle {
  readonly isSuspended: () => boolean;
  readonly clearDeferred: () => void;
  readonly forgetRun: (runId: string) => void;
  readonly onRunDrained: (drainedEpoch: number, runId: string) => void;
  readonly onSuspend: () => Promise<void>;
  readonly onResume: () => Promise<void>;
}

export const makeRunnerPowerLifecycle = (
  options: RunnerPowerLifecycleOptions,
): RunnerPowerLifecycle => {
  const { store, runPromise, pgids } = options;

  let suspended = false;
  let powerGeneration = 0;
  // Runs reported dead on wake while earlier writes await retry; finalized once writes drain.
  const deferredSleepStalledRuns = new Map<
    string,
    { readonly epoch: number; readonly powerGeneration: number }
  >();
  const sleepRetryTimers = new Set<ReturnType<typeof setTimeout>>();

  const isWakeStale = (expectedPowerGeneration: number, targetEpoch: number): boolean =>
    options.isShuttingDownOrStopped() ||
    suspended ||
    powerGeneration !== expectedPowerGeneration ||
    options.getEpoch() !== targetEpoch;

  const clearDeferred = () => {
    deferredSleepStalledRuns.clear();
    for (const timer of sleepRetryTimers) {
      clearTimeout(timer);
    }
    sleepRetryTimers.clear();
  };

  const interruptSleepStalledTrack = async (
    track: ActiveRunTrack,
    expectedPowerGeneration: number,
    at: string,
    attempt = 0,
  ): Promise<void> => {
    if (
      isWakeStale(expectedPowerGeneration, track.epoch) ||
      !options.isRunActiveInEpoch(track.runId, track.epoch)
    ) {
      return;
    }
    if (options.hasPendingForRun(track.epoch, track.runId)) {
      deferredSleepStalledRuns.set(track.runId, {
        epoch: track.epoch,
        powerGeneration: expectedPowerGeneration,
      });
      return;
    }
    if (attempt === 0) {
      options.postToRunner({ _tag: "CancelRun", runId: track.runId, reason: "sleep_stalled" });
      await pgids.killForRun(track.epoch, track.runId);
      // Re-check both wake generation and active membership so a concurrent `forgetRun`
      // (which closes the scope's SQLite DB) cannot be raced by `finalizeRunInStore`.
      if (
        isWakeStale(expectedPowerGeneration, track.epoch) ||
        !options.isRunActiveInEpoch(track.runId, track.epoch)
      ) {
        return;
      }
    }
    const outcome = await runPromise(
      finalizeRunInStore(store, track.scope, {
        runId: track.runId,
        status: "interrupted",
        errorCode: "sleep_stalled",
        errorMessage: "The task stopped responding after your Mac woke from sleep.",
        finishedAt: at,
      }),
    );
    if (outcome === "retryable_error") {
      if (
        isWakeStale(expectedPowerGeneration, track.epoch) ||
        !options.isRunActiveInEpoch(track.runId, track.epoch)
      ) {
        return;
      }
      // Retain in `activeRuns` and retry with bounded exponential backoff so transient
      // SQLite errors never drop the run or spam timers.
      const delay = Math.min(2_000, 100 * 2 ** attempt);
      const timer = setTimeout(() => {
        sleepRetryTimers.delete(timer);
        void options.enqueueCommit(() =>
          interruptSleepStalledTrack(track, expectedPowerGeneration, nowIso(), attempt + 1),
        );
      }, delay);
      sleepRetryTimers.add(timer);
      return;
    }
    options.completeRun(track.runId);
    if (outcome === "committed") {
      options.onCommitted(track.scope, track.runId);
    }
  };

  return {
    isSuspended: () => suspended,
    clearDeferred,
    forgetRun: (runId) => {
      deferredSleepStalledRuns.delete(runId);
    },
    onRunDrained: (drainedEpoch, runId) => {
      if (drainedEpoch !== options.getEpoch()) {
        return;
      }
      const deferred = deferredSleepStalledRuns.get(runId);
      if (deferred === undefined || deferred.epoch !== drainedEpoch) {
        return;
      }
      deferredSleepStalledRuns.delete(runId);
      const track = options.getActiveTracksForEpoch(drainedEpoch).find((t) => t.runId === runId);
      if (track !== undefined) {
        void options.enqueueCommit(() =>
          interruptSleepStalledTrack(track, deferred.powerGeneration, nowIso()),
        );
      }
    },
    onSuspend: async () => {
      if (options.isShuttingDownOrStopped()) {
        return;
      }
      powerGeneration += 1;
      suspended = true;
      options.drainLivenessWaiters([]);
      clearDeferred();
      const at = nowIso();
      options.emitStateChanged();
      const tracks = options.getActiveTracksForEpoch(options.getEpoch());
      await Promise.all(
        tracks.map((track) =>
          runPromise(
            store
              .updateRunSuspendedAt(track.scope, track.runId, at)
              .pipe(Effect.catch(() => Effect.void)),
          ),
        ),
      );
    },
    onResume: async () => {
      if (options.isShuttingDownOrStopped()) {
        return;
      }
      powerGeneration += 1;
      const myGen = powerGeneration;
      const probeEpoch = options.getEpoch();
      suspended = false;
      clearDeferred();
      options.emitStateChanged();
      const tracks = options.getActiveTracksForEpoch(probeEpoch);
      if (tracks.length === 0) {
        return;
      }
      const runIds = tracks.map((t) => t.runId);
      const report = await options.probeLiveness(runIds);
      // Abort if another suspend/resume cycle, runner crash, or shutdown superseded this probe.
      if (isWakeStale(myGen, probeEpoch)) {
        return;
      }

      const aliveSet = new Set(report.aliveRunIds);
      const at = nowIso();
      // Flush pending/retried commits before interrupting wake-dead runs so a completed
      // run retained in `ackTracker` is never overwritten as `sleep_stalled`.
      if (tracks.some((track) => !aliveSet.has(track.runId))) {
        await options.drainCommitChainAndFlush(probeEpoch, true);
        if (isWakeStale(myGen, probeEpoch)) {
          return;
        }
      }
      await Promise.all(
        tracks.map(async (track) => {
          if (aliveSet.has(track.runId)) {
            if (!options.isRunActiveInEpoch(track.runId, probeEpoch)) {
              return;
            }
            await runPromise(
              store
                .updateRunSuspendedAt(track.scope, track.runId, null)
                .pipe(Effect.catch(() => Effect.void)),
            );
          } else {
            await options.enqueueCommit(() => interruptSleepStalledTrack(track, myGen, at));
          }
        }),
      );
    },
  };
};
