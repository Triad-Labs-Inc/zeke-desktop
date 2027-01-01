import {
  connectionLimits,
  defaultRunnerLimits,
  localServerLimits,
  type RunnerLimits,
  type RunnerToMainEnvelope,
  type RunnerToMainMessage,
  studioMaxDocumentBytes,
  studioRunnerProtocolVersion,
  zekeMaxToolArgumentsBytes,
} from "@zeke/shared";

/**
 * Bounded outbound event queue and unacked sequence buffer for `RunnerRuntime`.
 *
 * Invariants:
 * - `seq` is assigned ONLY when transmitting on the wire (`sendNow`), so
 *   cumulative `Ack(ackedSeq)` never covers unsent buffered frames.
 * - Strictly preserves per-run FIFO ordering under backpressure: while a run
 *   has buffered frames, all subsequent run-scoped events (including
 *   `ApprovalRequested`, `PlanUpdated`, and `RunTerminal`) enqueue behind them.
 * - Control frames (`Hello`, `Ready`, `ChildRegistered`, `ChildExited`,
 *   `LivenessReport`, `CapabilitiesReport`, `ShutdownComplete`, `RunnerError`)
 *   bypass per-run queues using `controlReserveBytes` headroom.
 * - A single oversized frame is allowed through when `unackedGlobalBytes === 0`
 *   and `unackedRunBytes === 0` so head-of-line deadlock is impossible.
 * - What local servers say (`local_server_received`) has budgets of its own, for each
 *   server and for all. Past one `emit` answers `false` and the server is ended, and
 *   `local_server_ended` still goes out.
 * - Queued memory is strictly bounded (`maxQueuedBytesPerRun` /
 *   `maxQueuedBytesGlobal`): under sustained Main stall, `PlanUpdated` frames
 *   coalesce in place (latest snapshot wins), sheddable streaming frames
 *   (`TextDelta`, `ActivityEvent`, and uncoalesced `PlanUpdated`) are shed past
 *   the soft cap with a single `runner_queue_overflow` `RunnerError` per
 *   episode, and all non-terminal lifecycle frames are bounded by a hard cap so
 *   space is always reserved for `RunTerminal`.
 */

const minDefaultQueuedBytesPerRun = 4 * 1024 * 1024;
const minDefaultQueuedBytesGlobal = 16 * 1024 * 1024;
const maxDocumentOpControlFrameBytes = studioMaxDocumentBytes + 128 * 1024;
const maxZekeToolControlFrameBytes = zekeMaxToolArgumentsBytes + 16 * 1024;
const maxConnectionToolControlFrameBytes = connectionLimits.maxArgumentsBytes + 16 * 1024;
/** JSON inside a JSON string: each quote and backslash in it takes one byte more. */
const maxLocalServerFrameBytes = localServerLimits.maxMessageBytes * 2 + 16 * 1024;
/** Of one local server, while Main takes nothing. Never less than one whole message. */
export const maxUnackedBytesPerLocalServer = maxLocalServerFrameBytes * 2;
/** Of all together. More than one's own, so that one alone can't have the others ended. */
export const maxUnackedLocalServerBytes = maxLocalServerFrameBytes * 4;

/** The most bytes a tool call to Main may take, or `undefined` for any other frame. */
const toolCallFrameLimit = (payload: RunnerToMainMessage): number | undefined => {
  switch (payload["_tag"]) {
    case "document_op_request":
      return maxDocumentOpControlFrameBytes;
    case "zeke_tool_request":
      return maxZekeToolControlFrameBytes;
    case "connection_tool_request":
      return maxConnectionToolControlFrameBytes;
    case "local_server_received":
      return maxLocalServerFrameBytes;
    default:
      return undefined;
  }
};

export const isControlBypassPayload = (payload: RunnerToMainMessage): boolean => {
  switch (payload["_tag"]) {
    case "Hello":
    case "Ready":
    case "ChildRegistered":
    case "ChildExited":
    case "LivenessReport":
    case "CapabilitiesReport":
    case "TitleGenerated":
    case "ProviderSignInReady":
    case "SignInCodeAnswered":
    case "ProviderSetupFinished":
    case "ShutdownComplete":
    case "RunnerError":
    case "document_op_request":
    case "zeke_tool_request":
    case "connection_catalog_request":
    case "connection_tool_request":
    case "connection_tool_cancelled":
    case "local_server_started":
    case "local_server_received":
    case "local_server_ended":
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

const isSheddableStreamingPayload = (payload: RunnerToMainMessage): boolean =>
  payload["_tag"] === "TextDelta" || payload["_tag"] === "ActivityEvent";

const runIdOfPayload = (payload: RunnerToMainMessage): string | undefined =>
  "runId" in payload && typeof payload.runId === "string" ? payload.runId : undefined;

const estimatePayloadBytes = (payload: RunnerToMainMessage): number =>
  Buffer.byteLength(JSON.stringify(payload), "utf8") + 64;

interface PendingOutbound {
  readonly payload: RunnerToMainMessage;
  readonly envelopeEpoch: number;
  readonly bytes: number;
  readonly runId: string | undefined;
}

interface UnackedOutbound {
  readonly bytes: number;
  /** The local server that said it, and how much. */
  readonly localServer: { readonly serverId: string; readonly bytes: number } | undefined;
  readonly runId: string | undefined;
  readonly isTerminal: boolean;
}

interface RunFrameQueue {
  items: Array<PendingOutbound>;
  head: number;
}

const queueLength = (queue: RunFrameQueue): number => queue.items.length - queue.head;

const peekQueue = (queue: RunFrameQueue): PendingOutbound | undefined =>
  queue.head < queue.items.length ? queue.items[queue.head] : undefined;

const shiftQueue = (queue: RunFrameQueue): PendingOutbound | undefined => {
  if (queue.head >= queue.items.length) {
    return undefined;
  }
  const item = queue.items[queue.head];
  queue.head += 1;
  if (queue.head > 64 && queue.head * 2 >= queue.items.length) {
    queue.items = queue.items.slice(queue.head);
    queue.head = 0;
  }
  return item;
};

export interface RunnerOutboundQueueOptions {
  readonly sendEnvelope: (envelope: RunnerToMainEnvelope) => void;
  readonly getEpoch: () => number;
  readonly maxQueuedBytesPerRun?: number;
  readonly maxQueuedBytesGlobal?: number;
}

export interface RunnerOutboundQueue {
  readonly setLimits: (nextLimits: RunnerLimits) => void;
  readonly emit: (payload: RunnerToMainMessage, envelopeEpoch?: number) => boolean;
  readonly handleAck: (ackedSeq: number) => void;
  readonly hasTerminalForRun: (runId: string) => boolean;
  readonly waitForRunDrain: (deadlineMs: number) => Promise<void>;
  readonly close: () => void;
}

export const makeRunnerOutboundQueue = (
  options: RunnerOutboundQueueOptions,
): RunnerOutboundQueue => {
  let limits: RunnerLimits = defaultRunnerLimits;
  let nextSeq = 0;
  let closed = false;

  const runQueues = new Map<string, RunFrameQueue>();
  const queuedRunBytes = new Map<string, number>();
  let queuedGlobalBytes = 0;

  const unackedFrames = new Map<number, UnackedOutbound>();
  const unackedRunBytes = new Map<string, number>();
  let unackedGlobalBytes = 0;
  const unackedLocalServerBytes = new Map<string, number>();

  const overflowReportedRuns = new Set<string>();
  const drainWaiters = new Set<() => void>();

  const perRunQueueCap = () =>
    options.maxQueuedBytesPerRun ??
    Math.max(minDefaultQueuedBytesPerRun, limits.maxInFlightBytesPerRun * 4);

  const globalQueueCap = () =>
    options.maxQueuedBytesGlobal ??
    Math.max(minDefaultQueuedBytesGlobal, limits.maxInFlightBytesGlobal * 4);

  const perRunHardCap = () => perRunQueueCap() * 2;
  const globalHardCap = () => globalQueueCap() * 2;

  const emitOverflowOnce = (runId: string, envelopeEpoch: number) => {
    if (overflowReportedRuns.has(runId)) {
      return;
    }
    overflowReportedRuns.add(runId);
    const overflowPayload: RunnerToMainMessage = {
      _tag: "RunnerError",
      runId,
      code: "runner_queue_overflow",
      message: "Outbound runner queue limit exceeded; streaming output was shed.",
    };
    sendNow({
      payload: overflowPayload,
      envelopeEpoch,
      bytes: estimatePayloadBytes(overflowPayload),
      runId,
    });
  };

  const mayLocalServerSay = (serverId: string, bytes: number): boolean => {
    let all = bytes;
    for (const unacked of unackedLocalServerBytes.values()) all += unacked;
    const own = (unackedLocalServerBytes.get(serverId) ?? 0) + bytes;
    return own <= maxUnackedBytesPerLocalServer && all <= maxUnackedLocalServerBytes;
  };

  const countLocalServer = (serverId: string, bytes: number) => {
    const own = (unackedLocalServerBytes.get(serverId) ?? 0) + bytes;
    if (own === 0) unackedLocalServerBytes.delete(serverId);
    else unackedLocalServerBytes.set(serverId, own);
  };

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
    // Tool calls bypass streaming backpressure and are bounded independently so
    // a large document payload never starves sibling runs' streaming headroom.
    const accountedBytes = toolCallFrameLimit(frame.payload) === undefined ? frame.bytes : 0;
    const localServer =
      frame.payload["_tag"] === "local_server_received"
        ? { serverId: frame.payload.serverId, bytes: frame.bytes }
        : undefined;
    if (localServer !== undefined) countLocalServer(localServer.serverId, localServer.bytes);
    unackedFrames.set(nextSeq, {
      bytes: accountedBytes,
      localServer,
      runId: frame.runId,
      isTerminal: frame.payload["_tag"] === "RunTerminal",
    });
    unackedGlobalBytes += accountedBytes;
    if (frame.runId !== undefined) {
      unackedRunBytes.set(frame.runId, (unackedRunBytes.get(frame.runId) ?? 0) + accountedBytes);
    }
    options.sendEnvelope(envelope);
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

  const enqueueRunFrame = (runId: string, frame: PendingOutbound): boolean => {
    const currentQueuedRun = queuedRunBytes.get(runId) ?? 0;
    const existingQueue = runQueues.get(runId);

    // `PlanUpdated` carries a full plan snapshot: coalesce in place so repeated
    // plan updates under backpressure never grow the queue unboundedly.
    if (frame.payload["_tag"] === "PlanUpdated" && existingQueue !== undefined) {
      for (let i = existingQueue.items.length - 1; i >= existingQueue.head; i -= 1) {
        const candidate = existingQueue.items[i];
        if (candidate?.payload["_tag"] === "PlanUpdated") {
          const deltaBytes = frame.bytes - candidate.bytes;
          if (
            deltaBytes <= 0 ||
            (currentQueuedRun + deltaBytes <= perRunQueueCap() &&
              queuedGlobalBytes + deltaBytes <= globalQueueCap())
          ) {
            existingQueue.items[i] = frame;
            queuedRunBytes.set(runId, Math.max(0, currentQueuedRun + deltaBytes));
            queuedGlobalBytes = Math.max(0, queuedGlobalBytes + deltaBytes);
            return true;
          }
          emitOverflowOnce(runId, frame.envelopeEpoch);
          return false;
        }
      }
    }

    const isTerminal = frame.payload["_tag"] === "RunTerminal";
    const exceedsSoftCap =
      currentQueuedRun + frame.bytes > perRunQueueCap() ||
      queuedGlobalBytes + frame.bytes > globalQueueCap();

    if (
      exceedsSoftCap &&
      (isSheddableStreamingPayload(frame.payload) || frame.payload["_tag"] === "PlanUpdated")
    ) {
      emitOverflowOnce(runId, frame.envelopeEpoch);
      return false;
    }

    // Reserve unbounded headroom only for `RunTerminal`; any other non-terminal
    // frame hitting the hard cap is shed with an overflow error so memory stays bounded.
    if (!isTerminal) {
      const exceedsHardCap =
        currentQueuedRun + frame.bytes > perRunHardCap() ||
        queuedGlobalBytes + frame.bytes > globalHardCap();
      if (exceedsHardCap) {
        emitOverflowOnce(runId, frame.envelopeEpoch);
        return false;
      }
    }

    let queue = existingQueue;
    if (queue === undefined) {
      queue = { items: [], head: 0 };
      runQueues.set(runId, queue);
    }
    queue.items.push(frame);
    queuedRunBytes.set(runId, currentQueuedRun + frame.bytes);
    queuedGlobalBytes += frame.bytes;
    return true;
  };

  const drainRunQueues = () => {
    for (const [runId, queue] of Array.from(runQueues.entries())) {
      while (queueLength(queue) > 0) {
        const head = peekQueue(queue);
        if (head === undefined || !canSendRunFrame(head)) {
          break;
        }
        shiftQueue(queue);
        const nextQueued = Math.max(0, (queuedRunBytes.get(runId) ?? 0) - head.bytes);
        if (nextQueued === 0) {
          queuedRunBytes.delete(runId);
        } else {
          queuedRunBytes.set(runId, nextQueued);
        }
        queuedGlobalBytes = Math.max(0, queuedGlobalBytes - head.bytes);
        sendNow(head);
      }
      if (queueLength(queue) === 0) {
        runQueues.delete(runId);
        queuedRunBytes.delete(runId);
        overflowReportedRuns.delete(runId);
      }
    }
  };

  return {
    setLimits: (nextLimits) => {
      limits = nextLimits;
    },

    emit: (payload, envelopeEpoch = options.getEpoch()): boolean => {
      if (closed) {
        return false;
      }
      const runId = runIdOfPayload(payload);
      const bytes = estimatePayloadBytes(payload);
      if (bytes > (toolCallFrameLimit(payload) ?? Infinity)) {
        return false;
      }
      const frame: PendingOutbound = {
        payload,
        envelopeEpoch,
        bytes,
        runId,
      };
      if (
        payload["_tag"] === "local_server_received" &&
        !mayLocalServerSay(payload.serverId, bytes)
      ) {
        return false;
      }

      if (isControlBypassPayload(payload) || runId === undefined) {
        sendNow(frame);
        return true;
      }

      const existingQueue = runQueues.get(runId);
      if (existingQueue !== undefined && queueLength(existingQueue) > 0) {
        return enqueueRunFrame(runId, frame);
      }

      if (!canSendRunFrame(frame)) {
        return enqueueRunFrame(runId, frame);
      }

      sendNow(frame);
      return true;
    },

    handleAck: (ackedSeq) => {
      for (const [seq, frame] of unackedFrames) {
        if (seq > ackedSeq) {
          break;
        }
        unackedFrames.delete(seq);
        unackedGlobalBytes = Math.max(0, unackedGlobalBytes - frame.bytes);
        if (frame.localServer !== undefined) {
          countLocalServer(frame.localServer.serverId, -frame.localServer.bytes);
        }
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
    },

    hasTerminalForRun: (runId) => {
      const queue = runQueues.get(runId);
      if (queue !== undefined) {
        for (let i = queue.head; i < queue.items.length; i += 1) {
          if (queue.items[i]?.payload["_tag"] === "RunTerminal") {
            return true;
          }
        }
      }
      for (const frame of unackedFrames.values()) {
        if (frame.runId === runId && frame.isTerminal) {
          return true;
        }
      }
      return false;
    },

    waitForRunDrain: (deadlineMs) => {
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
    },

    close: () => {
      closed = true;
      resolveDrainWaiters();
    },
  };
};
