import {
  type MainToRunnerEnvelope,
  type MainToRunnerMessage,
  type RunnerLimits,
  type RunnerProviderCapability,
  RunnerToMainEnvelope,
  type RunnerToMainMessage,
  type StudioApproval,
  type StudioApprovalDecision,
  type StudioProvider,
  studioRunnerProtocolVersion,
  type StudioScope,
} from "@zeke/shared";
import { Context, Effect, Layer, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { makeEpochPgidRegistry } from "./pgidRegistry.ts";
import {
  commitRunPayload,
  finalizeRunInStore,
  makeDurableAckTracker,
} from "./runnerEventCommitter.ts";
import { StudioNotFoundError, StudioStore, type StudioStoreError } from "./store/StudioStore.ts";

/**
 * Supervises the single long-lived Studio utility process (`runner.js`) from
 * Electron's Main process.
 *
 * Guarantees:
 * - Versioned, epoch-fenced handshake (`Hello` -> `Initialize(epoch, limits)` -> `Ready`).
 * - Cumulative `Ack(seq)` is emitted ONLY after durable SQLite commit succeeds.
 * - Tracks child PGIDs per `(epoch, runId)` (rejecting `pgid <= 1` / own PID),
 *   acknowledging `ChildRegisteredAck` before prompts run and reaping survivors
 *   on crash, sleep-stall, or shutdown.
 * - Synchronously fences crashes, drains already-queued pre-crash commits
 *   before marking remaining active runs `interrupted`, orphans unsettled
 *   approvals (preserving decisions), and respawns with exponential backoff +
 *   circuit breaker (never auto-restarting runs).
 * - Monotonic `powerGeneration` fences `onSuspend`/`onResume` probes so double
 *   sleep/wake cycles never kill healthy runs or clear `suspended_at` mid-sleep.
 */

export interface RunnerProcessHandle {
  readonly send: (message: unknown) => void;
  readonly onMessage: (handler: (message: unknown) => void) => () => void;
  readonly onExit: (handler: (code: number | null) => void) => () => void;
  readonly kill: () => void;
}

export type RunnerProcessFactory = () => RunnerProcessHandle;

import type { RunnerSupervisorPhase } from "../../studioIpc.ts";
export type { RunnerSupervisorPhase };

export interface RunnerSupervisorState {
  readonly phase: RunnerSupervisorPhase;
  readonly epoch: number;
  readonly suspended: boolean;
  readonly activeRunCount: number;
  readonly trackedPgidCount: number;
}

export type SupervisedStudioEvent =
  | { readonly kind: "committed"; readonly scope: StudioScope; readonly runId: string }
  | {
      readonly kind: "runner_crashed";
      readonly epoch: number;
      readonly interruptedRunIds: ReadonlyArray<string>;
    }
  | { readonly kind: "state_changed"; readonly state: RunnerSupervisorState };

export type StartRunPayload = Omit<
  Extract<MainToRunnerMessage, { readonly _tag: "StartRun" }>,
  "_tag"
>;

export interface RunnerSupervisorOptions {
  readonly spawnRunner: RunnerProcessFactory;
  readonly limits?: RunnerLimits;
  readonly baseBackoffMillis?: number;
  readonly maxBackoffMillis?: number;
  readonly circuitBreakerMaxCrashes?: number;
  readonly circuitBreakerWindowMillis?: number;
  readonly livenessTimeoutMillis?: number;
  readonly pgidKillGraceMillis?: number;
}

export interface RunnerSupervisorService {
  readonly start: Effect.Effect<void>;
  readonly waitUntilReady: (timeoutMillis?: number) => Effect.Effect<boolean>;
  readonly state: () => RunnerSupervisorState;
  readonly activeRunCount: () => number;
  readonly dispatchRun: (scope: StudioScope, payload: StartRunPayload) => Effect.Effect<boolean>;
  readonly cancelRun: (runId: string, reason: string) => Effect.Effect<void>;
  /**
   * Cancels a run on the runner process and drops it from `activeRuns` without
   * touching SQLite (used when a scope is being signed out or revoked and its
   * SQLite database is about to be closed, so trailing runner frames never
   * reopen the closed DB).
   */
  readonly forgetRun: (runId: string, reason: string) => Effect.Effect<void>;
  readonly decideApproval: (
    scope: StudioScope,
    input: {
      readonly runId: string;
      readonly approvalId: string;
      readonly decision: StudioApprovalDecision;
      readonly decisionNote?: string | null;
    },
  ) => Effect.Effect<StudioApproval, StudioStoreError>;
  readonly probeCapabilities: (
    providers?: ReadonlyArray<StudioProvider>,
    timeoutMillis?: number,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  readonly retireSessions: (input: {
    readonly provider: StudioProvider;
    readonly configDir: string | null;
    readonly credentialGeneration: number;
  }) => Effect.Effect<void>;
  readonly onSuspend: Effect.Effect<void>;
  readonly onResume: Effect.Effect<void>;
  readonly resetCircuitBreaker: Effect.Effect<void>;
  readonly shutdown: (graceMillis?: number) => Effect.Effect<void>;
  readonly subscribe: (listener: (event: SupervisedStudioEvent) => void) => () => void;
}

const decodeRunnerEnvelope = Schema.decodeUnknownSync(RunnerToMainEnvelope);

export const defaultRunnerLimits: RunnerLimits = {
  maxInFlightBytesPerRun: 1024 * 1024,
  maxInFlightBytesGlobal: 8 * 1024 * 1024,
  controlReserveBytes: 256 * 1024,
};

interface ActiveRunTrack {
  readonly scope: StudioScope;
  readonly runId: string;
  readonly chatId: string;
  readonly epoch: number;
}

const nowIso = () => new Date().toISOString();

const makeRunnerSupervisor = (options: RunnerSupervisorOptions) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const runPromise = Effect.runPromiseWith(yield* Effect.context());
    const limits = options.limits ?? defaultRunnerLimits;
    const baseBackoffMillis = options.baseBackoffMillis ?? 250;
    const maxBackoffMillis = options.maxBackoffMillis ?? 4_000;
    const circuitMaxCrashes = options.circuitBreakerMaxCrashes ?? 5;
    const circuitWindowMillis = options.circuitBreakerWindowMillis ?? 60_000;
    const livenessTimeoutMillis = options.livenessTimeoutMillis ?? 3_000;
    const pgidKillGraceMillis = options.pgidKillGraceMillis ?? 500;

    let phase: RunnerSupervisorPhase = "idle";
    let shutDown = false;
    let epoch = 0;
    let mainSeq = 0;
    let suspended = false;
    let powerGeneration = 0;
    let consecutiveCrashes = 0;
    let crashTimestamps: Array<number> = [];
    let restartTimer: ReturnType<typeof setTimeout> | undefined;

    let currentProcess: RunnerProcessHandle | undefined;
    let unsubMessage: (() => void) | undefined;
    let unsubExit: (() => void) | undefined;

    const activeRuns = new Map<string, ActiveRunTrack>();
    const pgids = makeEpochPgidRegistry(pgidKillGraceMillis);
    const listeners = new Set<(event: SupervisedStudioEvent) => void>();
    const readyWaiters = new Set<(ready: boolean) => void>();
    const livenessWaiters = new Map<
      string,
      (report: {
        readonly aliveRunIds: ReadonlyArray<string>;
        readonly deadRunIds: ReadonlyArray<string>;
      }) => void
    >();
    const capabilityWaiters = new Map<
      string,
      (capabilities: ReadonlyArray<RunnerProviderCapability>) => void
    >();
    let shutdownResolver: (() => void) | undefined;
    let shutdownInFlight: Promise<void> | undefined;
    let recoveryInFlight: Promise<void> = Promise.resolve();
    let commitChain: Promise<void> = Promise.resolve();
    // Runs reported dead on wake while earlier writes were awaiting retry; finalized once writes drain.
    const deferredSleepStalledRuns = new Map<
      string,
      { readonly epoch: number; readonly powerGeneration: number }
    >();
    const sleepRetryTimers = new Set<ReturnType<typeof setTimeout>>();

    const clearDeferredSleepState = () => {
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
      const isStale = () =>
        shutDown ||
        suspended ||
        powerGeneration !== expectedPowerGeneration ||
        track.epoch !== epoch;
      if (isStale()) {
        return;
      }
      const currentTrack = activeRuns.get(track.runId);
      if (currentTrack === undefined || currentTrack.epoch !== track.epoch) {
        return;
      }
      if (ackTracker.hasPendingForRun(track.epoch, track.runId)) {
        deferredSleepStalledRuns.set(track.runId, {
          epoch: track.epoch,
          powerGeneration: expectedPowerGeneration,
        });
        return;
      }
      if (attempt === 0) {
        postToRunner({ _tag: "CancelRun", runId: track.runId, reason: "sleep_stalled" });
        await pgids.killForRun(track.epoch, track.runId);
        if (isStale()) {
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
        if (isStale()) {
          return;
        }
        // Retain in `activeRuns` and retry with bounded exponential backoff so transient
        // SQLite errors never drop the run or spam timers.
        const delay = Math.min(2_000, 100 * 2 ** attempt);
        const timer = setTimeout(() => {
          sleepRetryTimers.delete(timer);
          commitChain = commitChain
            .then(() =>
              interruptSleepStalledTrack(track, expectedPowerGeneration, nowIso(), attempt + 1),
            )
            .catch(() => undefined);
        }, delay);
        sleepRetryTimers.add(timer);
        return;
      }
      if (activeRuns.delete(track.runId)) {
        emitStateChanged();
      }
      if (outcome === "committed") {
        notify({ kind: "committed", scope: track.scope, runId: track.runId });
      }
    };

    const ackTracker = makeDurableAckTracker<ActiveRunTrack>({
      getCurrentEpoch: () => epoch,
      isStopped: () => shutDown || phase === "stopped",
      commit: (track, payload) => runPromise(commitRunPayload(store, track, payload)),
      onCommitted: (track, payload) => {
        if (payload["_tag"] === "RunTerminal") {
          deferredSleepStalledRuns.delete(payload.runId);
          activeRuns.delete(payload.runId);
          emitStateChanged();
        }
        notify({ kind: "committed", scope: track.scope, runId: payload.runId });
      },
      onRunDrained: (drainedEpoch, runId) => {
        if (drainedEpoch !== epoch) {
          return;
        }
        const deferred = deferredSleepStalledRuns.get(runId);
        if (deferred === undefined || deferred.epoch !== drainedEpoch) {
          return;
        }
        deferredSleepStalledRuns.delete(runId);
        const track = activeRuns.get(runId);
        if (track !== undefined && track.epoch === drainedEpoch) {
          commitChain = commitChain
            .then(() => interruptSleepStalledTrack(track, deferred.powerGeneration, nowIso()))
            .catch(() => undefined);
        }
      },
      sendAck: (targetEpoch, ackedSeq) => {
        postToRunner({ _tag: "Ack", ackedSeq }, targetEpoch);
      },
      enqueueFlush: (flush) => {
        commitChain = commitChain.then(flush).catch(() => undefined);
      },
    });

    const currentState = (): RunnerSupervisorState => ({
      phase,
      epoch,
      suspended,
      activeRunCount: activeRuns.size,
      trackedPgidCount: pgids.count(),
    });

    const notify = (event: SupervisedStudioEvent) => {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // Listener errors never break supervision.
        }
      }
    };

    const emitStateChanged = () => {
      notify({ kind: "state_changed", state: currentState() });
    };

    const setPhase = (next: RunnerSupervisorPhase) => {
      if (phase === next) {
        return;
      }
      phase = next;
      emitStateChanged();
      if (next === "ready") {
        for (const resolve of readyWaiters) {
          resolve(true);
        }
        readyWaiters.clear();
      } else if (next === "circuit_open" || next === "shutting_down" || next === "stopped") {
        for (const resolve of readyWaiters) {
          resolve(false);
        }
        readyWaiters.clear();
      }
    };

    const postToRunner = (payload: MainToRunnerMessage, targetEpoch = epoch): boolean => {
      if (currentProcess === undefined) {
        return false;
      }
      mainSeq += 1;
      const envelope: MainToRunnerEnvelope = {
        protocolVersion: studioRunnerProtocolVersion,
        epoch: targetEpoch,
        seq: mainSeq,
        payload,
      };
      try {
        currentProcess.send(envelope);
        return true;
      } catch {
        return false;
      }
    };

    const sendProbe = <A>(
      waiters: Map<string, (answer: A) => void>,
      timeoutMillis: number,
      fallback: A,
      buildCommand: (probeId: string) => MainToRunnerMessage,
    ): Promise<A> => {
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
    };

    const drainLivenessWaiters = (deadRunIds: ReadonlyArray<string>) => {
      for (const [probeId, resolve] of Array.from(livenessWaiters.entries())) {
        livenessWaiters.delete(probeId);
        resolve({ aliveRunIds: [], deadRunIds });
      }
    };

    const drainCapabilityWaiters = () => {
      for (const [probeId, resolve] of Array.from(capabilityWaiters.entries())) {
        capabilityWaiters.delete(probeId);
        resolve([]);
      }
    };

    const drainCommitChainAndFlush = async (
      targetEpoch?: number,
      scheduleNext = false,
    ): Promise<void> => {
      let prev: Promise<void> | undefined;
      while (prev !== commitChain) {
        prev = commitChain;
        await prev;
      }
      const flushTask = commitChain
        .then(() => ackTracker.flush(targetEpoch, { scheduleNext }))
        .catch(() => undefined);
      commitChain = flushTask;
      await flushTask;
    };

    const commitRunnerPayload = async (
      messageEpoch: number,
      seq: number,
      payload: RunnerToMainMessage,
    ) => {
      const ackControl = () => {
        ackTracker.markControlProcessed(messageEpoch, seq, true);
      };

      switch (payload["_tag"]) {
        case "Hello":
          return;
        case "Ready":
          if (
            messageEpoch === epoch &&
            !shutDown &&
            phase !== "shutting_down" &&
            phase !== "stopped"
          ) {
            consecutiveCrashes = 0;
            setPhase("ready");
            ackControl();
          }
          return;
        case "ChildRegistered":
          if (pgids.record(messageEpoch, payload.runId, payload.pgid) && messageEpoch === epoch) {
            postToRunner(
              { _tag: "ChildRegisteredAck", runId: payload.runId, pgid: payload.pgid },
              messageEpoch,
            );
            ackControl();
          }
          return;
        case "ChildExited":
          pgids.remove(messageEpoch, payload.runId, payload.pgid);
          ackControl();
          return;
        case "LivenessReport": {
          const waiter = livenessWaiters.get(payload.probeId);
          if (waiter !== undefined) {
            livenessWaiters.delete(payload.probeId);
            waiter({ aliveRunIds: payload.aliveRunIds, deadRunIds: payload.deadRunIds });
          }
          ackControl();
          return;
        }
        case "CapabilitiesReport": {
          const waiter = capabilityWaiters.get(payload.probeId);
          if (waiter !== undefined) {
            capabilityWaiters.delete(payload.probeId);
            waiter(payload.capabilities);
          }
          ackControl();
          return;
        }
        case "ShutdownComplete":
          shutdownResolver?.();
          shutdownResolver = undefined;
          return;
        case "RunnerError":
          ackControl();
          return;
        case "RunStarted":
        case "TextDelta":
        case "ActivityEvent":
        case "PlanUpdated":
        case "ApprovalRequested":
        case "ApprovalSettled":
        case "ProviderSessionBound":
        case "RunTerminal": {
          const candidate = activeRuns.get(payload.runId);
          const track =
            candidate !== undefined && candidate.epoch === messageEpoch ? candidate : undefined;
          await ackTracker.commitRunEvent(messageEpoch, seq, track, payload);
          return;
        }
        default: {
          const exhaustive: never = payload;
          void exhaustive;
          return;
        }
      }
    };

    const detachCurrentProcess = () => {
      unsubMessage?.();
      unsubMessage = undefined;
      unsubExit?.();
      unsubExit = undefined;
      currentProcess = undefined;
    };

    const spawnNewEpoch = () => {
      if (shutDown || phase === "shutting_down" || phase === "circuit_open") {
        return;
      }
      if (restartTimer !== undefined) {
        clearTimeout(restartTimer);
        restartTimer = undefined;
      }
      detachCurrentProcess();

      epoch += 1;
      clearDeferredSleepState();
      ackTracker.resetEpoch();
      const myEpoch = epoch;
      setPhase("starting");

      const handle = options.spawnRunner();
      currentProcess = handle;

      unsubMessage = handle.onMessage((raw) => {
        if (myEpoch !== epoch) {
          return;
        }
        let envelope: RunnerToMainEnvelope;
        try {
          envelope = decodeRunnerEnvelope(raw);
        } catch {
          return;
        }

        if (envelope.payload["_tag"] === "Hello") {
          if (!shutDown && phase !== "shutting_down" && phase !== "stopped") {
            postToRunner({ _tag: "Initialize", limits }, myEpoch);
          }
          return;
        }
        if (envelope.epoch !== myEpoch) {
          return;
        }

        // Enqueued pre-crash commits continue through `commitChain` so trailing
        // text/events already delivered before exit are durably persisted.
        commitChain = commitChain
          .then(() => commitRunnerPayload(myEpoch, envelope.seq, envelope.payload))
          .catch(() => undefined);
      });

      unsubExit = handle.onExit(() => {
        if (myEpoch !== epoch) {
          return;
        }
        detachCurrentProcess();
        const deadEpoch = myEpoch;
        // Advance epoch synchronously so NO new incoming messages from `deadEpoch` are accepted.
        epoch += 1;
        clearDeferredSleepState();
        ackTracker.resetEpoch();

        // Immediately move out of `"ready"` so callers wait for respawn rather than sending into a dead handle.
        if (!shutDown && phase !== "shutting_down" && phase !== "stopped") {
          setPhase("restarting");
        }

        drainLivenessWaiters(
          Array.from(activeRuns.values())
            .filter((t) => t.epoch === deadEpoch)
            .map((t) => t.runId),
        );
        drainCapabilityWaiters();
        shutdownResolver?.();
        shutdownResolver = undefined;

        if (shutDown || phase === "shutting_down" || phase === "stopped") {
          // Intentional shutdown owns draining commits, reaping PGIDs, and `app_shutdown` finalization.
          return;
        }

        const recoverDeadEpoch = async () => {
          // 1. Drain already-queued pre-crash commits and serialize one final retry pass for `deadEpoch`.
          await drainCommitChainAndFlush(deadEpoch, false);
          ackTracker.dropEpoch(deadEpoch);
          // 2. Reap any surviving child process groups from `deadEpoch`.
          await pgids.killForEpoch(deadEpoch);
          // 3. Interrupt ONLY runs still active for `deadEpoch` (already-completed runs stay completed).
          const remainingTracks = Array.from(activeRuns.values()).filter(
            (track) => track.epoch === deadEpoch,
          );
          if (remainingTracks.length > 0) {
            for (const track of remainingTracks) {
              activeRuns.delete(track.runId);
            }
            emitStateChanged();
          }
          const at = nowIso();
          await Promise.all(
            remainingTracks.map((track) =>
              runPromise(
                finalizeRunInStore(store, track.scope, {
                  runId: track.runId,
                  status: "interrupted",
                  errorCode: "runner_crashed",
                  errorMessage: "The Studio runner exited unexpectedly.",
                  finishedAt: at,
                }),
              )
                .then((outcome) => {
                  if (outcome === "committed") {
                    notify({ kind: "committed", scope: track.scope, runId: track.runId });
                  }
                })
                .catch(() => undefined),
            ),
          );
          notify({
            kind: "runner_crashed",
            epoch: deadEpoch,
            interruptedRunIds: remainingTracks.map((t) => t.runId),
          });
        };

        const recovery = recoverDeadEpoch()
          .catch(() => undefined)
          .finally(() => {
            if (shutDown || phase === "shutting_down" || phase === "stopped") {
              return;
            }
            const now = Date.now();
            crashTimestamps = crashTimestamps.filter((ts) => now - ts <= circuitWindowMillis);
            crashTimestamps.push(now);
            consecutiveCrashes += 1;

            if (crashTimestamps.length >= circuitMaxCrashes) {
              setPhase("circuit_open");
              return;
            }

            setPhase("restarting");
            const delay = Math.min(
              maxBackoffMillis,
              baseBackoffMillis * 2 ** Math.max(0, consecutiveCrashes - 1),
            );
            restartTimer = setTimeout(() => {
              restartTimer = undefined;
              if (!shutDown && phase === "restarting") {
                spawnNewEpoch();
              }
            }, delay);
          });
        recoveryInFlight = recovery;
      });
    };

    const waitUntilReadyPromise = (timeoutMillis = 5_000): Promise<boolean> => {
      if (phase === "ready") {
        return Promise.resolve(true);
      }
      if (
        shutDown ||
        phase === "circuit_open" ||
        phase === "shutting_down" ||
        phase === "stopped"
      ) {
        return Promise.resolve(false);
      }
      if (phase === "idle") {
        spawnNewEpoch();
      }
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          readyWaiters.delete(onDone);
          resolve(false);
        }, timeoutMillis);
        const onDone = (ok: boolean) => {
          clearTimeout(timer);
          resolve(ok);
        };
        readyWaiters.add(onDone);
      });
    };

    const shutdownPromise = (graceMillis = 2_000): Promise<void> => {
      if (shutdownInFlight !== undefined) {
        return shutdownInFlight;
      }
      if (phase === "stopped") {
        return Promise.resolve();
      }
      shutDown = true;
      setPhase("shutting_down");
      if (restartTimer !== undefined) {
        clearTimeout(restartTimer);
        restartTimer = undefined;
      }

      shutdownInFlight = (async () => {
        const activeEpoch = epoch;
        const wasReady = currentProcess !== undefined;
        if (wasReady) {
          const done = new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              shutdownResolver = undefined;
              resolve();
            }, graceMillis);
            shutdownResolver = () => {
              clearTimeout(timer);
              shutdownResolver = undefined;
              resolve();
            };
          });
          if (
            !postToRunner({ _tag: "Shutdown", reason: "app_shutdown", graceMillis }, activeEpoch)
          ) {
            shutdownResolver?.();
          }
          await done;
        }

        const proc = currentProcess;
        detachCurrentProcess();
        drainLivenessWaiters([]);
        drainCapabilityWaiters();
        proc?.kill();

        await recoveryInFlight;
        await drainCommitChainAndFlush(undefined, false);
        clearDeferredSleepState();
        ackTracker.clearAll();

        await pgids.killAll();

        const remaining = Array.from(activeRuns.values());
        if (remaining.length > 0) {
          activeRuns.clear();
          emitStateChanged();
        }
        const at = nowIso();
        await Promise.all(
          remaining.map((track) =>
            runPromise(
              finalizeRunInStore(store, track.scope, {
                runId: track.runId,
                status: "interrupted",
                errorCode: "app_shutdown",
                errorMessage: "Zeke shut down.",
                finishedAt: at,
              }),
            ).catch(() => undefined),
          ),
        );

        setPhase("stopped");
        shutdownInFlight = undefined;
      })();

      return shutdownInFlight;
    };

    yield* Effect.addFinalizer(() => Effect.promise(() => shutdownPromise(1_000)));

    const service: RunnerSupervisorService = {
      start: Effect.promise(async () => {
        if (shutdownInFlight !== undefined) {
          await shutdownInFlight;
        }
        shutDown = false;
        if (phase === "idle" || phase === "stopped") {
          spawnNewEpoch();
        }
      }),

      waitUntilReady: (timeoutMillis) => Effect.promise(() => waitUntilReadyPromise(timeoutMillis)),

      state: currentState,

      activeRunCount: () => activeRuns.size,

      dispatchRun: (scope, payload) =>
        Effect.promise(async () => {
          if (suspended || shutDown || phase === "shutting_down" || phase === "circuit_open") {
            return false;
          }
          const ready = await waitUntilReadyPromise();
          if (!ready || suspended || shutDown || phase !== "ready") {
            return false;
          }
          const targetEpoch = epoch;
          activeRuns.set(payload.runId, {
            scope,
            runId: payload.runId,
            chatId: payload.chatId,
            epoch: targetEpoch,
          });
          emitStateChanged();
          const sent = postToRunner({ _tag: "StartRun", ...payload }, targetEpoch);
          if (!sent) {
            activeRuns.delete(payload.runId);
            emitStateChanged();
            return false;
          }
          return true;
        }),

      cancelRun: (runId, reason) =>
        Effect.promise(async () => {
          const track = activeRuns.get(runId);
          if (track !== undefined) {
            const transitioned = await runPromise(
              store.transitionRun(track.scope, { runId, to: "cancelling" }).pipe(
                Effect.as(true),
                Effect.catch(() => Effect.succeed(false)),
              ),
            );
            if (transitioned) {
              notify({ kind: "committed", scope: track.scope, runId });
            }
          }
          postToRunner({ _tag: "CancelRun", runId, reason });
        }),

      forgetRun: (runId, reason) =>
        Effect.promise(async () => {
          const removed = activeRuns.delete(runId);
          deferredSleepStalledRuns.delete(runId);
          if (removed) {
            emitStateChanged();
          }
          postToRunner({ _tag: "CancelRun", runId, reason });
          // Drain any in-flight SQLite commit and drop retained retries for this run
          // BEFORE `Studio` closes the signed-out/revoked SQLite handle.
          await commitChain.catch(() => undefined);
          ackTracker.dropRun(runId);
        }),

      decideApproval: (scope, input) =>
        Effect.gen(function* () {
          // Verify approval belongs to `input.runId` BEFORE mutating SQLite so a mismatched
          // runId can never transition another run's approval without forwarding DecideApproval.
          const existing = yield* store.getApproval(scope, input.approvalId);
          if (existing === undefined || existing.runId !== input.runId) {
            return yield* Effect.fail(
              new StudioNotFoundError({ entity: "approval", id: input.approvalId }),
            );
          }
          // Commit user decision durably BEFORE delivering to Runner so a crash
          // right after delivery still preserves the recorded decision as `orphaned`.
          const updated = yield* store.recordApprovalDecision(scope, {
            approvalId: input.approvalId,
            decision: input.decision,
            decisionNote: input.decisionNote ?? null,
          });
          const track = activeRuns.get(updated.runId);
          if (track !== undefined && track.epoch === epoch) {
            postToRunner({
              _tag: "DecideApproval",
              runId: updated.runId,
              approvalId: input.approvalId,
              decision: input.decision,
              decisionNote: input.decisionNote ?? null,
            });
          }
          notify({ kind: "committed", scope, runId: updated.runId });
          return updated;
        }),

      probeCapabilities: (providers, timeoutMillis = 5_000) =>
        Effect.promise(async () => {
          const ready = await waitUntilReadyPromise(timeoutMillis);
          if (!ready) {
            return [];
          }
          return sendProbe(capabilityWaiters, timeoutMillis, [], (probeId) => ({
            _tag: "ProbeCapabilities",
            probeId,
            ...(providers !== undefined ? { providers } : {}),
          }));
        }),

      retireSessions: (input) =>
        Effect.sync(() => {
          postToRunner({
            _tag: "RetireSessions",
            provider: input.provider,
            configDir: input.configDir,
            credentialGeneration: input.credentialGeneration,
          });
        }),

      onSuspend: Effect.promise(async () => {
        powerGeneration += 1;
        suspended = true;
        // Resolve and clear any stale in-flight resume probes immediately so timers never leak.
        drainLivenessWaiters([]);
        clearDeferredSleepState();
        const at = nowIso();
        emitStateChanged();
        await Promise.all(
          Array.from(activeRuns.values()).map((track) =>
            runPromise(
              store
                .updateRunSuspendedAt(track.scope, track.runId, at)
                .pipe(Effect.catch(() => Effect.void)),
            ),
          ),
        );
      }),

      onResume: Effect.promise(async () => {
        powerGeneration += 1;
        const myGen = powerGeneration;
        const probeEpoch = epoch;
        suspended = false;
        clearDeferredSleepState();
        emitStateChanged();
        const tracks = Array.from(activeRuns.values()).filter((t) => t.epoch === probeEpoch);
        if (tracks.length === 0) {
          return;
        }
        const runIds = tracks.map((t) => t.runId);
        const report = await sendProbe(
          livenessWaiters,
          livenessTimeoutMillis,
          { aliveRunIds: [] as ReadonlyArray<string>, deadRunIds: runIds },
          (probeId) => ({ _tag: "ProbeLiveness", probeId, runIds }),
        );
        // Abort if another suspend/resume cycle, runner crash, or shutdown superseded this probe.
        if (myGen !== powerGeneration || suspended || shutDown || epoch !== probeEpoch) {
          return;
        }

        const aliveSet = new Set(report.aliveRunIds);
        const at = nowIso();
        // Flush any pending/retried commits before interrupting runs reported dead so
        // a completed run retained in `ackTracker` is never overwritten as `sleep_stalled`.
        if (tracks.some((track) => !aliveSet.has(track.runId))) {
          await drainCommitChainAndFlush(probeEpoch, true);
          if (myGen !== powerGeneration || suspended || shutDown || epoch !== probeEpoch) {
            return;
          }
        }
        await Promise.all(
          tracks.map(async (track) => {
            if (aliveSet.has(track.runId)) {
              const currentTrack = activeRuns.get(track.runId);
              if (currentTrack === undefined || currentTrack.epoch !== probeEpoch) {
                return;
              }
              await runPromise(
                store
                  .updateRunSuspendedAt(track.scope, track.runId, null)
                  .pipe(Effect.catch(() => Effect.void)),
              );
            } else {
              const task = commitChain
                .then(() => interruptSleepStalledTrack(track, myGen, at))
                .catch(() => undefined);
              commitChain = task;
              await task;
            }
          }),
        );
      }),

      resetCircuitBreaker: Effect.sync(() => {
        shutDown = false;
        crashTimestamps = [];
        consecutiveCrashes = 0;
        if (phase === "circuit_open" || phase === "stopped" || phase === "idle") {
          phase = "idle";
          spawnNewEpoch();
        }
      }),

      shutdown: (graceMillis) => Effect.promise(() => shutdownPromise(graceMillis)),

      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };

    return service;
  });

export class RunnerSupervisor extends Context.Service<RunnerSupervisor, RunnerSupervisorService>()(
  "@zeke/desktop/RunnerSupervisor",
) {
  static readonly layer = (options: RunnerSupervisorOptions) =>
    Layer.effect(RunnerSupervisor, makeRunnerSupervisor(options));
}
