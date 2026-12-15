import {
  MainToRunnerEnvelope,
  type RunnerLimits,
  type RunnerProviderCapability,
  type RunnerToMainEnvelope,
  type RunnerToMainMessage,
  studioRunnerProtocolVersion,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import type {
  AdapterApprovalOutcome,
  AdapterRunEmitter,
  HarnessRegistryService,
  ProviderSessionsService,
} from "./HarnessAdapter.ts";
import { makeProcessHost, type ProcessHostService } from "./ProcessHost.ts";
import { terminateActiveModelProbes } from "./adapters/modelDiscovery.ts";
import { createTextCoalescer } from "./textCoalescer.ts";

/**
 * Core bidirectional runner process runtime (`runner.js`).
 *
 * Invariants:
 * - Handshake: emits `Hello(pid)` -> receives `Initialize(epoch, limits)` -> emits `Ready`.
 * - Coalesces `TextDelta` chunks (`32 ms` / `16 KiB`) and flushes synchronously
 *   before every ordering boundary (`ApprovalRequested`, `ActivityEvent`, `PlanUpdated`, `RunTerminal`).
 * - Strictly preserves per-run FIFO ordering under backpressure:
 *   - `seq` is assigned ONLY when transmitting on the wire (`sendFrameNow`), so
 *     cumulative `Ack(ackedSeq)` never covers unsent frames.
 *   - While a run has buffered streaming frames, all subsequent run-scoped
 *     events (including `ApprovalRequested`, `PlanUpdated`, `RunTerminal`)
 *     enqueue behind them so trailing text can never be overtaken or dropped.
 *   - Global/control frames (`ChildRegistered`, `ChildExited`, `LivenessReport`,
 *     `CapabilitiesReport`, `ShutdownComplete`, `RunnerError`) always transmit
 *     immediately using `controlReserveBytes` headroom.
 *   - A single oversized frame is allowed through when `unackedRunBytes === 0`
 *     and `unackedGlobalBytes === 0` so head-of-line deadlock is impossible.
 * - Handles early `Shutdown` even before `Initialize`, and self-terminates all
 *   tracked child process groups on port close / parent exit.
 */

export interface RunnerPort {
  readonly send: (message: unknown) => void;
  readonly onMessage: (handler: (message: unknown) => void) => () => void;
  readonly onClose: (handler: () => void) => () => void;
}

export interface RunnerRuntimeOptions {
  readonly port: RunnerPort;
  readonly registry: HarnessRegistryService;
  readonly sessions: ProviderSessionsService;
  readonly coalesceMillis?: number;
  readonly coalesceMaxBytes?: number;
  readonly childAckTimeoutMillis?: number;
  readonly onPortClosed?: () => void;
}

export interface RunnerRuntimeHandle {
  readonly processHost: ProcessHostService;
  readonly stop: () => Promise<void>;
}

const decodeMainEnvelope = Schema.decodeUnknownSync(MainToRunnerEnvelope);

const defaultLimits: RunnerLimits = {
  maxInFlightBytesPerRun: 1024 * 1024,
  maxInFlightBytesGlobal: 8 * 1024 * 1024,
  controlReserveBytes: 256 * 1024,
};

const nowIso = () => new Date().toISOString();

const childAckKey = (runId: string, pgid: number) => `${runId}:${pgid}`;

const isControlBypassPayload = (payload: RunnerToMainMessage): boolean => {
  switch (payload["_tag"]) {
    case "Hello":
    case "Ready":
    case "ChildRegistered":
    case "ChildExited":
    case "LivenessReport":
    case "CapabilitiesReport":
    case "ShutdownComplete":
    case "RunnerError":
      return true;
    case "RunStarted":
    case "TextDelta":
    case "ActivityEvent":
    case "PlanUpdated":
    case "ApprovalRequested":
    case "ApprovalSettled":
    case "ProviderSessionBound":
    case "RunTerminal":
      return false;
    default: {
      const exhaustive: never = payload;
      return exhaustive;
    }
  }
};

const runIdOfPayload = (payload: RunnerToMainMessage): string | undefined =>
  "runId" in payload && typeof payload.runId === "string" ? payload.runId : undefined;

const estimatePayloadBytes = (payload: RunnerToMainMessage): number =>
  Buffer.byteLength(JSON.stringify(payload), "utf8") + 64;

interface ActiveRunEntry {
  readonly runId: string;
  readonly abortController: AbortController;
  readonly pendingApprovals: Map<
    string,
    {
      readonly resolve: (outcome: AdapterApprovalOutcome) => void;
      readonly reject: (reason: Error) => void;
    }
  >;
  boundSessionId: string | undefined;
  abortedByShutdown: boolean;
  terminalEmitted: boolean;
}

interface PendingOutbound {
  readonly payload: RunnerToMainMessage;
  readonly envelopeEpoch: number;
  readonly bytes: number;
  readonly runId: string | undefined;
}

interface UnackedOutbound {
  readonly bytes: number;
  readonly runId: string | undefined;
  readonly isTerminal: boolean;
}

export const startRunnerRuntime = (options: RunnerRuntimeOptions): RunnerRuntimeHandle => {
  const { port, registry, sessions } = options;
  const childAckTimeoutMillis = options.childAckTimeoutMillis ?? 5_000;

  let epoch = 0;
  let initialized = false;
  let shuttingDown = false;
  let closed = false;
  let nextSeq = 0;
  let limits: RunnerLimits = defaultLimits;

  const activeRuns = new Map<string, ActiveRunEntry>();
  const pendingChildAcks = new Map<
    string,
    {
      readonly runId: string;
      readonly resolve: () => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  // Per-run FIFO queues preserve ordering across TextDelta -> ApprovalRequested -> RunTerminal.
  const runQueues = new Map<string, Array<PendingOutbound>>();
  const unackedFrames = new Map<number, UnackedOutbound>();
  let unackedGlobalBytes = 0;
  const unackedRunBytes = new Map<string, number>();
  const drainWaiters = new Set<() => void>();

  const hasPendingRunTraffic = (): boolean => {
    if (runQueues.size > 0) {
      return true;
    }
    for (const frame of unackedFrames.values()) {
      if (frame.runId !== undefined) {
        return true;
      }
    }
    return false;
  };

  const resolveDrainWaiters = () => {
    for (const resolve of drainWaiters) {
      resolve();
    }
    drainWaiters.clear();
  };

  const waitForRunDrain = (deadlineMs: number): Promise<void> => {
    drainRunQueues();
    if (closed || !hasPendingRunTraffic()) {
      return Promise.resolve();
    }
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const onDrained = () => {
        clearTimeout(timer);
        drainWaiters.delete(onDrained);
        resolve();
      };
      const timer = setTimeout(onDrained, remaining);
      drainWaiters.add(onDrained);
    });
  };

  const sendNow = (frame: PendingOutbound) => {
    if (closed) {
      return;
    }
    nextSeq += 1;
    const envelope: RunnerToMainEnvelope = {
      protocolVersion: studioRunnerProtocolVersion,
      epoch: frame.envelopeEpoch,
      seq: nextSeq,
      payload: frame.payload,
    };
    unackedFrames.set(nextSeq, {
      bytes: frame.bytes,
      runId: frame.runId,
      isTerminal: frame.payload["_tag"] === "RunTerminal",
    });
    unackedGlobalBytes += frame.bytes;
    if (frame.runId !== undefined) {
      unackedRunBytes.set(frame.runId, (unackedRunBytes.get(frame.runId) ?? 0) + frame.bytes);
    }
    port.send(envelope);
  };

  const canSendRunFrame = (frame: PendingOutbound): boolean => {
    // Never head-of-line deadlock on a single oversized frame when nothing is in-flight.
    const currentRunBytes = frame.runId === undefined ? 0 : (unackedRunBytes.get(frame.runId) ?? 0);
    if (unackedGlobalBytes === 0 && currentRunBytes === 0) {
      return true;
    }
    const globalStreamingLimit = Math.max(
      1,
      limits.maxInFlightBytesGlobal - limits.controlReserveBytes,
    );
    if (unackedGlobalBytes + frame.bytes > globalStreamingLimit) {
      return false;
    }
    if (
      frame.runId !== undefined &&
      currentRunBytes + frame.bytes > limits.maxInFlightBytesPerRun
    ) {
      return false;
    }
    return true;
  };

  const drainRunQueues = () => {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [runId, queue] of Array.from(runQueues.entries())) {
        while (queue.length > 0) {
          const head = queue[0];
          if (head === undefined || !canSendRunFrame(head)) {
            break;
          }
          queue.shift();
          sendNow(head);
          progressed = true;
        }
        if (queue.length === 0) {
          runQueues.delete(runId);
        }
      }
    }
  };

  const emit = (payload: RunnerToMainMessage, envelopeEpoch = epoch) => {
    if (closed) {
      return;
    }
    const runId = runIdOfPayload(payload);
    const frame: PendingOutbound = {
      payload,
      envelopeEpoch,
      bytes: estimatePayloadBytes(payload),
      runId,
    };

    if (isControlBypassPayload(payload) || runId === undefined) {
      sendNow(frame);
      return;
    }

    const existingQueue = runQueues.get(runId);
    if (existingQueue !== undefined && existingQueue.length > 0) {
      // Strictly preserve per-run FIFO order behind any buffered streaming frames.
      existingQueue.push(frame);
      return;
    }

    if (!canSendRunFrame(frame)) {
      runQueues.set(runId, [frame]);
      return;
    }

    sendNow(frame);
  };

  const handleAck = (ackedSeq: number) => {
    for (const [seq, frame] of Array.from(unackedFrames.entries())) {
      if (seq > ackedSeq) {
        continue;
      }
      unackedFrames.delete(seq);
      unackedGlobalBytes = Math.max(0, unackedGlobalBytes - frame.bytes);
      if (frame.runId !== undefined) {
        const nextRunBytes = Math.max(0, (unackedRunBytes.get(frame.runId) ?? 0) - frame.bytes);
        if (nextRunBytes === 0) {
          unackedRunBytes.delete(frame.runId);
        } else {
          unackedRunBytes.set(frame.runId, nextRunBytes);
        }
      }
    }
    drainRunQueues();
    if (!hasPendingRunTraffic()) {
      resolveDrainWaiters();
    }
  };

  const coalescer = createTextCoalescer({
    ...(options.coalesceMillis !== undefined ? { maxMillis: options.coalesceMillis } : {}),
    ...(options.coalesceMaxBytes !== undefined ? { maxBytes: options.coalesceMaxBytes } : {}),
    onFlush: (runId, combinedDelta) => {
      emit({
        _tag: "TextDelta",
        runId,
        delta: combinedDelta,
        createdAt: nowIso(),
      });
    },
  });

  const processHost = makeProcessHost({
    registerAndAwaitAck: (info) =>
      new Promise<void>((resolve, reject) => {
        if (closed || shuttingDown) {
          reject(new Error("run_cancelled_during_spawn"));
          return;
        }
        if (info.sharedDaemon !== true) {
          const runEntry = activeRuns.get(info.runId);
          if (runEntry === undefined || runEntry.abortController.signal.aborted) {
            reject(new Error("run_cancelled_during_spawn"));
            return;
          }
        }
        const key = childAckKey(info.runId, info.pgid);
        const timer = setTimeout(() => {
          pendingChildAcks.delete(key);
          reject(new Error("child_registered_ack_timeout"));
        }, childAckTimeoutMillis);
        pendingChildAcks.set(key, { runId: info.runId, resolve, reject, timer });
        emit({
          _tag: "ChildRegistered",
          runId: info.runId,
          pid: info.pid,
          pgid: info.pgid,
          binary: info.binary,
        });
      }),
    notifyExited: (info) => {
      emit({
        _tag: "ChildExited",
        runId: info.runId,
        pid: info.pid,
        pgid: info.pgid,
        exitCode: info.exitCode,
        signal: info.signal,
      });
    },
  });

  const failPendingChildAcks = (reason: string) => {
    for (const [key, entry] of Array.from(pendingChildAcks.entries())) {
      clearTimeout(entry.timer);
      pendingChildAcks.delete(key);
      entry.reject(new Error(reason));
    }
  };

  const abortAllActiveRuns = (reason: string) => {
    for (const entry of activeRuns.values()) {
      entry.abortController.abort(reason);
      for (const pending of entry.pendingApprovals.values()) {
        pending.reject(new Error(reason));
      }
      entry.pendingApprovals.clear();
    }
  };

  const handleStartRun = (
    command: Extract<MainToRunnerEnvelope["payload"], { readonly _tag: "StartRun" }>,
  ) => {
    if (shuttingDown) {
      emit({
        _tag: "RunTerminal",
        runId: command.runId,
        status: "interrupted",
        errorCode: "runner_shutting_down",
        errorMessage: "Runner is shutting down.",
        finishedAt: nowIso(),
      });
      return;
    }
    const adapter = registry.get(command.target.provider);
    if (adapter === undefined) {
      emit({
        _tag: "RunTerminal",
        runId: command.runId,
        status: "failed",
        errorCode: "adapter_not_registered",
        errorMessage: `No adapter registered for ${command.target.provider}.`,
        finishedAt: nowIso(),
      });
      return;
    }

    const abortController = new AbortController();
    const runEntry: ActiveRunEntry = {
      runId: command.runId,
      abortController,
      pendingApprovals: new Map(),
      boundSessionId: command.providerSessionId ?? undefined,
      abortedByShutdown: false,
      terminalEmitted: false,
    };
    activeRuns.set(command.runId, runEntry);

    const emitTerminalOnce: AdapterRunEmitter["emitTerminal"] = (info) => {
      if (runEntry.terminalEmitted) {
        return;
      }
      runEntry.terminalEmitted = true;
      coalescer.flush(command.runId);
      coalescer.clear(command.runId);
      for (const pending of runEntry.pendingApprovals.values()) {
        pending.reject(new Error(`run_${info.status}`));
      }
      runEntry.pendingApprovals.clear();
      if (runEntry.boundSessionId !== undefined) {
        sessions.setState(runEntry.boundSessionId, "idle");
      }
      activeRuns.delete(command.runId);
      processHost.forgetRun(command.runId);
      // Runs aborted by app shutdown are deterministically finalized by Main as
      // `interrupted (app_shutdown)` rather than racing a synthetic `cancelled`.
      if (runEntry.abortedByShutdown && info.status !== "completed") {
        return;
      }
      emit({
        _tag: "RunTerminal",
        runId: command.runId,
        status: info.status,
        errorCode: info.errorCode ?? null,
        errorMessage: info.errorMessage ?? null,
        finishedAt: nowIso(),
      });
    };

    const emitter: AdapterRunEmitter = {
      emitStarted: () => {
        emit({
          _tag: "RunStarted",
          runId: command.runId,
          startedAt: nowIso(),
        });
      },
      emitTextDelta: (delta) => {
        if (runEntry.terminalEmitted) {
          return;
        }
        coalescer.push(command.runId, delta);
      },
      emitActivity: (item) => {
        if (runEntry.terminalEmitted) {
          return;
        }
        coalescer.flush(command.runId);
        emit({ _tag: "ActivityEvent", runId: command.runId, item });
      },
      emitPlan: (plan) => {
        if (runEntry.terminalEmitted) {
          return;
        }
        coalescer.flush(command.runId);
        emit({ _tag: "PlanUpdated", runId: command.runId, plan });
      },
      requestApproval: (request) =>
        new Promise<AdapterApprovalOutcome>((resolve, reject) => {
          if (runEntry.terminalEmitted || abortController.signal.aborted) {
            reject(new Error("run_already_ended"));
            return;
          }
          coalescer.flush(command.runId);
          runEntry.pendingApprovals.set(request.approvalId, { resolve, reject });
          emit({
            _tag: "ApprovalRequested",
            runId: command.runId,
            approvalId: request.approvalId,
            kind: request.kind,
            title: request.title,
            plainSummary: request.plainSummary,
            technicalDetails: request.technicalDetails ?? null,
            targetPath: request.targetPath ?? null,
            requestedAt: nowIso(),
          });
        }),
      emitApprovalSettled: (approvalId) => {
        emit({
          _tag: "ApprovalSettled",
          runId: command.runId,
          approvalId,
          settledAt: nowIso(),
        });
      },
      emitProviderSessionBound: (info) => {
        runEntry.boundSessionId = info.providerSessionId;
        sessions.bind({
          providerSessionId: info.providerSessionId,
          chatId: command.chatId,
          provider: command.target.provider,
          providerInstanceId: command.target.providerInstanceId,
          nativeSessionRef: info.nativeSessionRef,
          configDir: info.configDir,
          credentialGeneration: info.credentialGeneration,
          state: "busy",
        });
        emit({
          _tag: "ProviderSessionBound",
          runId: command.runId,
          providerSessionId: info.providerSessionId,
          provider: command.target.provider,
          providerInstanceId: command.target.providerInstanceId,
          nativeSessionRef: info.nativeSessionRef,
          configDir: info.configDir,
          credentialGeneration: info.credentialGeneration,
        });
      },
      emitTerminal: emitTerminalOnce,
    };

    void adapter
      .startRun({
        runId: command.runId,
        chatId: command.chatId,
        prompt: command.prompt,
        fallbackPrompt: command.fallbackPrompt ?? null,
        workDir: command.workDir,
        inputsDir: command.inputsDir ?? null,
        attachments: command.attachments,
        target: command.target,
        providerSessionId: command.providerSessionId,
        nativeSessionRef: command.nativeSessionRef,
        resumeGeneration: command.resumeGeneration,
        processHost,
        emitter,
        abortSignal: abortController.signal,
      })
      .then((handle) => {
        if (abortController.signal.aborted) {
          void handle.cancel("cancelled").catch(() => undefined);
        }
        if (!runEntry.terminalEmitted) {
          processHost.registerNativeInterrupt(command.runId, (reason) => handle.cancel(reason));
        }
        return handle.done;
      })
      .then(() => {
        if (!runEntry.terminalEmitted && !closed) {
          emitTerminalOnce({
            status: abortController.signal.aborted ? "cancelled" : "completed",
          });
        }
      })
      .catch((error) => {
        if (!runEntry.terminalEmitted && !closed) {
          emitTerminalOnce({
            status: abortController.signal.aborted ? "cancelled" : "failed",
            errorCode: "adapter_error",
            errorMessage: error instanceof Error ? error.message : "Adapter execution failed.",
          });
        }
      })
      .finally(() => {
        processHost.unregisterNativeInterrupt(command.runId);
      });
  };

  const failPendingChildAcksForRun = (runId: string, reason: string) => {
    for (const [key, pending] of Array.from(pendingChildAcks.entries())) {
      if (pending.runId !== runId) {
        continue;
      }
      clearTimeout(pending.timer);
      pendingChildAcks.delete(key);
      pending.reject(new Error(reason));
    }
  };

  const handleCancelRun = async (runId: string, reason: string) => {
    failPendingChildAcksForRun(runId, `run_cancelled:${reason}`);
    const entry = activeRuns.get(runId);
    if (entry !== undefined) {
      entry.abortController.abort(reason);
      for (const pending of entry.pendingApprovals.values()) {
        pending.reject(new Error("run_cancelled"));
      }
      entry.pendingApprovals.clear();
    }
    await Effect.runPromise(processHost.terminateRun(runId, undefined, reason));
  };

  const teardownAll = async (
    reason: string,
    graceMillis: number,
    emitComplete: boolean,
    replyEpoch = epoch,
  ) => {
    const deadline = Date.now() + Math.max(0, graceMillis);
    shuttingDown = true;
    coalescer.flushAll();
    coalescer.clearAll();
    failPendingChildAcks(reason);
    for (const entry of activeRuns.values()) {
      if (!entry.abortController.signal.aborted) {
        entry.abortedByShutdown = true;
      }
    }
    abortAllActiveRuns(reason);
    // Reserve part of graceMillis so queued TextDelta / completed RunTerminal frames
    // can drain and be Acked by Main before ShutdownComplete kills the runner.
    const killBudget = Math.floor(Math.max(0, graceMillis) * 0.6);
    terminateActiveModelProbes();
    await Effect.runPromise(processHost.terminateAll(killBudget));
    coalescer.flushAll();
    coalescer.clearAll();
    if (emitComplete && !closed) {
      await waitForRunDrain(deadline);
      terminateActiveModelProbes();
      if (!closed) {
        emit({ _tag: "ShutdownComplete" }, replyEpoch);
      }
    }
  };

  const onMessage = (raw: unknown) => {
    let envelope: MainToRunnerEnvelope;
    try {
      envelope = decodeMainEnvelope(raw);
    } catch {
      emit({
        _tag: "RunnerError",
        runId: null,
        code: "invalid_envelope",
        message: "Malformed MainToRunnerEnvelope.",
      });
      return;
    }

    const { payload } = envelope;

    // Handle early Shutdown even if Initialize hasn't completed yet (avoids SIGTERM stall).
    if (payload["_tag"] === "Shutdown") {
      if (initialized && envelope.epoch !== epoch) {
        return;
      }
      if (!shuttingDown) {
        const replyEpoch = initialized ? epoch : envelope.epoch;
        void teardownAll("runner_shutting_down", payload.graceMillis, true, replyEpoch).catch(
          () => undefined,
        );
      }
      return;
    }

    if (payload["_tag"] === "Initialize") {
      if (initialized || shuttingDown) {
        return;
      }
      epoch = envelope.epoch;
      limits = payload.limits;
      initialized = true;
      emit({ _tag: "Ready" }, epoch);
      return;
    }

    if (!initialized || envelope.epoch !== epoch) {
      return;
    }

    switch (payload["_tag"]) {
      case "Ack":
        handleAck(payload.ackedSeq);
        return;
      case "ChildRegisteredAck": {
        const key = childAckKey(payload.runId, payload.pgid);
        const pending = pendingChildAcks.get(key);
        if (pending !== undefined) {
          clearTimeout(pending.timer);
          pendingChildAcks.delete(key);
          pending.resolve();
        }
        return;
      }
      case "StartRun":
        handleStartRun(payload);
        return;
      case "CancelRun":
        void handleCancelRun(payload.runId, payload.reason).catch(() => undefined);
        return;
      case "DecideApproval": {
        const entry = activeRuns.get(payload.runId);
        const pending = entry?.pendingApprovals.get(payload.approvalId);
        if (pending !== undefined) {
          entry?.pendingApprovals.delete(payload.approvalId);
          pending.resolve({
            decision: payload.decision,
            decisionNote: payload.decisionNote,
          });
        }
        return;
      }
      case "ProbeLiveness": {
        const aliveRunIds: Array<string> = [];
        const deadRunIds: Array<string> = [];
        for (const runId of payload.runIds) {
          const entry = activeRuns.get(runId);
          const inMemoryAlive = entry !== undefined && !entry.terminalEmitted;
          const osAlive = processHost.hasTrackedChildren(runId)
            ? processHost.isRunAlive(runId)
            : !processHost.hadAbnormalChildExit(runId);
          // Treat a run with a queued or transmitted-but-unacked RunTerminal as alive so
          // LivenessReport (which bypasses queues) cannot overwrite a completed run as sleep_stalled.
          const queuedTerminal =
            runQueues.get(runId)?.some((frame) => frame.payload["_tag"] === "RunTerminal") ?? false;
          let unackedTerminal = false;
          if (!queuedTerminal) {
            for (const frame of unackedFrames.values()) {
              if (frame.runId === runId && frame.isTerminal) {
                unackedTerminal = true;
                break;
              }
            }
          }
          if (queuedTerminal || unackedTerminal || (inMemoryAlive && osAlive)) {
            aliveRunIds.push(runId);
          } else {
            deadRunIds.push(runId);
          }
        }
        emit({
          _tag: "LivenessReport",
          probeId: payload.probeId,
          aliveRunIds,
          deadRunIds,
        });
        return;
      }
      case "ProbeCapabilities": {
        const requested = payload.providers;
        const adapters = registry
          .list()
          .filter((adapter) => requested === undefined || requested.includes(adapter.provider));
        void Promise.allSettled(adapters.map((adapter) => adapter.probeCapability()))
          .then((results) => {
            const capabilities: Array<RunnerProviderCapability> = [];
            for (const result of results) {
              if (result.status === "fulfilled") {
                capabilities.push(result.value);
              }
            }
            emit({
              _tag: "CapabilitiesReport",
              probeId: payload.probeId,
              capabilities,
            });
          })
          .catch(() => undefined);
        return;
      }
      case "RetireSessions": {
        sessions.retire({
          provider: payload.provider,
          configDir: payload.configDir,
          credentialGeneration: payload.credentialGeneration,
        });
        const adapter = registry.get(payload.provider);
        if (adapter !== undefined) {
          void adapter
            .retireSessions({
              configDir: payload.configDir,
              credentialGeneration: payload.credentialGeneration,
            })
            .catch(() => undefined);
        }
        return;
      }
      default: {
        const exhaustive: never = payload;
        void exhaustive;
        return;
      }
    }
  };

  const unsubscribeMessage = port.onMessage(onMessage);
  const unsubscribeClose = port.onClose(() => {
    if (closed) {
      return;
    }
    closed = true;
    resolveDrainWaiters();
    void teardownAll("parent_port_closed", 500, false)
      .catch(() => undefined)
      .finally(() => {
        options.onPortClosed?.();
      });
  });

  // Initiate protocol handshake immediately.
  emit({ _tag: "Hello", runnerPid: process.pid }, 0);

  return {
    processHost,
    stop: async () => {
      unsubscribeMessage();
      unsubscribeClose();
      if (!closed) {
        closed = true;
        resolveDrainWaiters();
        await teardownAll("runner_stopped", 500, false);
      }
    },
  };
};
