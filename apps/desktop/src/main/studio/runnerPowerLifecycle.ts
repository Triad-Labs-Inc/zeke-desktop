import type { MainToRunnerMessage } from "@zeke/shared";
import { Effect } from "effect";
import type { EpochPgidRegistry } from "./pgidRegistry.ts";
import type { RunScopedRunnerPayload } from "./runnerEventCommitter.ts";
import type { LivenessAnswer } from "./runnerSupervisorControls.ts";
import type { ActiveRunTrack } from "./runnerSupervisorTypes.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";

/**
 * Sleep/wake power lifecycle for `RunnerSupervisor`.
 *
 * Owns `powerGeneration`-fenced `onSuspend` / `onResume` liveness probing,
 * parallel child PGID teardown for wake-dead runs, and handoff of
 * `sleep_stalled` `RunTerminal` writes into the shared `DurableAckTracker`.
 */

const nowIso = () => new Date().toISOString();

type SyntheticRunTerminal = Extract<RunScopedRunnerPayload, { readonly _tag: "RunTerminal" }>;

export interface RunnerPowerLifecycleOptions {
  readonly store: StudioStoreService;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  readonly pgids: EpochPgidRegistry;
  readonly getEpoch: () => number;
  readonly isShuttingDownOrStopped: () => boolean;
  readonly getActiveTracksForEpoch: (targetEpoch: number) => ReadonlyArray<ActiveRunTrack>;
  readonly isRunActiveInEpoch: (runId: string, targetEpoch: number) => boolean;
  readonly postToRunner: (payload: MainToRunnerMessage, targetEpoch?: number) => boolean;
  readonly probeLiveness: (runIds: ReadonlyArray<string>) => Promise<LivenessAnswer>;
  readonly drainLivenessWaiters: (deadRunIds: ReadonlyArray<string>) => void;
  readonly drainCommitChainAndFlush: (targetEpoch: number) => Promise<void>;
  readonly enqueueCommit: (work: () => Promise<void>) => Promise<void>;
  readonly enqueueSyntheticTerminal: (
    targetEpoch: number,
    track: ActiveRunTrack,
    payload: SyntheticRunTerminal,
  ) => boolean;
  readonly flushEpoch: (targetEpoch: number) => Promise<void>;
  readonly emitStateChanged: () => void;
}

export interface RunnerPowerLifecycle {
  readonly isSuspended: () => boolean;
  readonly onSuspend: () => Promise<void>;
  readonly onResume: () => Promise<void>;
}

export const makeRunnerPowerLifecycle = (
  options: RunnerPowerLifecycleOptions,
): RunnerPowerLifecycle => {
  const { store, runPromise, pgids } = options;

  let suspended = false;
  let powerGeneration = 0;

  const isWakeStale = (expectedPowerGeneration: number, targetEpoch: number): boolean =>
    options.isShuttingDownOrStopped() ||
    suspended ||
    powerGeneration !== expectedPowerGeneration ||
    options.getEpoch() !== targetEpoch;

  return {
    isSuspended: () => suspended,
    onSuspend: async () => {
      if (options.isShuttingDownOrStopped()) {
        return;
      }
      powerGeneration += 1;
      suspended = true;
      options.drainLivenessWaiters([]);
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
      const aliveTracks = tracks.filter((track) => aliveSet.has(track.runId));
      const deadTracks = tracks.filter((track) => !aliveSet.has(track.runId));
      const at = nowIso();

      // Flush pending/retried commits before interrupting wake-dead runs so a completed
      // run retained in `ackTracker` is never overwritten as `sleep_stalled`.
      if (deadTracks.length > 0) {
        await options.drainCommitChainAndFlush(probeEpoch);
        if (isWakeStale(myGen, probeEpoch)) {
          return;
        }
      }

      const clearSuspendedTask = Promise.all(
        aliveTracks.map(async (track) => {
          if (!options.isRunActiveInEpoch(track.runId, probeEpoch)) {
            return;
          }
          await runPromise(
            store
              .updateRunSuspendedAt(track.scope, track.runId, null)
              .pipe(Effect.catch(() => Effect.void)),
          );
        }),
      );

      // Enqueue and flush `sleep_stalled` BEFORE sending `CancelRun` / reaping PGIDs so
      // a runner `RunTerminal(cancelled)` can never race ahead of `sleep_stalled`,
      // already-terminal runs are untouched, and parallel PGID teardown runs outside `commitChain`.
      const interruptDeadTask = (async () => {
        if (deadTracks.length === 0) {
          return;
        }
        const stalledTracks: Array<ActiveRunTrack> = [];
        await options.enqueueCommit(async () => {
          if (isWakeStale(myGen, probeEpoch)) {
            return;
          }
          for (const track of deadTracks) {
            if (!options.isRunActiveInEpoch(track.runId, probeEpoch)) {
              continue;
            }
            const enqueued = options.enqueueSyntheticTerminal(probeEpoch, track, {
              _tag: "RunTerminal",
              runId: track.runId,
              status: "interrupted",
              errorCode: "sleep_stalled",
              errorMessage: "The task stopped responding after your Mac woke from sleep.",
              finishedAt: at,
            });
            if (enqueued) {
              stalledTracks.push(track);
            }
          }
          if (stalledTracks.length > 0) {
            await options.flushEpoch(probeEpoch);
          }
        });
        await Promise.all(
          stalledTracks.map(async (track) => {
            options.postToRunner(
              { _tag: "CancelRun", runId: track.runId, reason: "sleep_stalled" },
              probeEpoch,
            );
            await pgids.killForRun(track.epoch, track.runId);
          }),
        );
      })();

      await Promise.all([clearSuspendedTask, interruptDeadTask]);
    },
  };
};
