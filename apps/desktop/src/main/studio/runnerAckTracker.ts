import { Effect } from "effect";
import type { CommitResult, CommitTarget, RunScopedRunnerPayload } from "./runnerEventCommitter.ts";
import { safeErrorTag } from "./runnerSupervisorControls.ts";

/**
 * Tracks contiguous durable `Ack(seq)` progress per epoch and owns serialized
 * bounded-exponential-backoff retries for transient SQLite I/O failures.
 *
 * Guarantees:
 * - `highestProcessedSeq` advances ONLY AFTER a frame is committed or retained
 *   in `failedByRun`, making premature `Ack(seq)` for an uncommitted frame impossible.
 * - Retryable failures (`StudioStoreIOError`) are NEVER abandoned or
 *   acknowledged past while the epoch is alive; backoff caps at `2_000 ms` and
 *   streaming deltas during contention respect `nextRetryAt`.
 * - Permanent failures (`permanent_error`) are never re-queued and do not wedge
 *   global Ack across unrelated runs or workspaces.
 * - In-place mutation of `failedByRun` ensures `dropRun`/`clearAll` cannot be
 *   resurrected by an in-flight `flush()`.
 */

export interface PendingRetryCommit<TTrack extends CommitTarget> {
  readonly epoch: number;
  readonly seq: number | null;
  readonly track: TTrack;
  readonly payload: RunScopedRunnerPayload;
  attempts: number;
}

export interface DurableAckTrackerOptions<TTrack extends CommitTarget, TDetail = unknown> {
  readonly getCurrentEpoch: () => number;
  readonly isStopped: () => boolean;
  readonly commit: (
    track: TTrack,
    payload: RunScopedRunnerPayload,
  ) => Promise<CommitResult<TDetail>>;
  readonly onCommitted: (
    track: TTrack,
    payload: RunScopedRunnerPayload,
    detail: TDetail | undefined,
  ) => void;
  readonly onPermanentError?: (track: TTrack, payload: RunScopedRunnerPayload) => void;
  readonly sendAck: (epoch: number, ackedSeq: number) => void;
  readonly enqueueFlush: (flush: () => Promise<void>) => void;
  readonly onError?: (context: string, error: unknown) => void;
  readonly baseRetryDelayMillis?: number;
  readonly maxRetryDelayMillis?: number;
}

export interface DurableAckTracker<TTrack extends CommitTarget> {
  readonly resetEpoch: () => void;
  readonly markControlProcessed: (messageEpoch: number, seq: number, shouldAck?: boolean) => void;
  readonly commitRunEvent: (
    messageEpoch: number,
    seq: number,
    track: TTrack | undefined,
    payload: RunScopedRunnerPayload,
  ) => Promise<void>;
  /**
   * Appends a synthetic `RunTerminal` (crash recovery or sleep-stall) behind
   * any pending writes for `track.runId` so all durability retries share one
   * FIFO queue. Returns `false` if a `RunTerminal` is already queued for that run.
   */
  readonly enqueueSyntheticTerminal: (
    targetEpoch: number,
    track: TTrack,
    payload: Extract<RunScopedRunnerPayload, { readonly _tag: "RunTerminal" }>,
  ) => boolean;
  readonly hasAnyPendingForRun: (runId: string) => boolean;
  readonly flush: (targetEpoch?: number) => Promise<void>;
  readonly dropRun: (runId: string) => void;
  readonly clearAll: () => void;
}

const defaultBaseRetryMillis = 50;
const defaultMaxRetryMillis = 2_000;

export const makeDurableAckTracker = <TTrack extends CommitTarget, TDetail = unknown>(
  options: DurableAckTrackerOptions<TTrack, TDetail>,
): DurableAckTracker<TTrack> => {
  const baseRetryDelayMillis = options.baseRetryDelayMillis ?? defaultBaseRetryMillis;
  const maxRetryDelayMillis = options.maxRetryDelayMillis ?? defaultMaxRetryMillis;

  const failedByRun = new Map<string, Array<PendingRetryCommit<TTrack>>>();
  let highestProcessedSeq = 0;
  let lastAckedSeq = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let nextRetryAt = 0;
  let flushChain: Promise<void> = Promise.resolve();

  const logError = (context: string, error: unknown) => {
    if (options.onError !== undefined) {
      options.onError(context, error);
    } else {
      Effect.runSync(
        Effect.logError(`DurableAckTracker ${context} failed: ${safeErrorTag(error)}`),
      );
    }
  };

  const clearTimer = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    nextRetryAt = 0;
  };

  const pushFailed = (item: PendingRetryCommit<TTrack>) => {
    let list = failedByRun.get(item.payload.runId);
    if (list === undefined) {
      list = [];
      failedByRun.set(item.payload.runId, list);
    }
    list.push(item);
  };

  const hasAnyPendingForRun = (runId: string): boolean => {
    const list = failedByRun.get(runId);
    return list !== undefined && list.length > 0;
  };

  const recordSeq = (messageEpoch: number, seq: number) => {
    if (messageEpoch === options.getCurrentEpoch() && seq > highestProcessedSeq) {
      highestProcessedSeq = seq;
    }
  };

  const emitContiguousAck = (messageEpoch: number) => {
    if (messageEpoch !== options.getCurrentEpoch()) {
      return;
    }
    let earliestBlockedSeq: number | undefined;
    for (const list of failedByRun.values()) {
      for (const item of list) {
        if (item.epoch === messageEpoch && item.seq !== null) {
          if (earliestBlockedSeq === undefined || item.seq < earliestBlockedSeq) {
            earliestBlockedSeq = item.seq;
          }
          // Each run's list is ordered by ascending wire `seq`.
          break;
        }
      }
    }
    const maxAckable =
      earliestBlockedSeq === undefined
        ? highestProcessedSeq
        : Math.min(highestProcessedSeq, earliestBlockedSeq - 1);
    if (maxAckable > lastAckedSeq) {
      lastAckedSeq = maxAckable;
      options.sendAck(messageEpoch, maxAckable);
    }
  };

  const scheduleRetry = () => {
    if (retryTimer !== undefined || options.isStopped() || failedByRun.size === 0) {
      return;
    }
    let maxAttempts = 0;
    for (const list of failedByRun.values()) {
      for (const item of list) {
        if (item.attempts > maxAttempts) {
          maxAttempts = item.attempts;
        }
      }
    }
    const delay = Math.min(
      maxRetryDelayMillis,
      baseRetryDelayMillis * 2 ** Math.min(20, Math.max(0, maxAttempts - 1)),
    );
    nextRetryAt = Date.now() + delay;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      nextRetryAt = 0;
      options.enqueueFlush(() => flush());
    }, delay);
  };

  const runFlushBody = async (targetEpoch?: number): Promise<void> => {
    clearTimer();
    if (failedByRun.size === 0) {
      return;
    }

    for (const runId of Array.from(failedByRun.keys())) {
      while (true) {
        const list = failedByRun.get(runId);
        const item = list?.[0];
        if (list === undefined || item === undefined) {
          break;
        }
        if (targetEpoch !== undefined && item.epoch !== targetEpoch) {
          break;
        }
        const result = await options.commit(item.track, item.payload);

        // Re-fetch after await so concurrent `dropRun`/`clearAll` cannot be clobbered.
        const currentList = failedByRun.get(runId);
        if (currentList === undefined || currentList[0] !== item) {
          break;
        }
        if (result.outcome === "committed") {
          currentList.shift();
          if (currentList.length === 0) {
            failedByRun.delete(runId);
          }
          options.onCommitted(item.track, item.payload, result.detail);
        } else if (result.outcome === "retryable_error") {
          item.attempts += 1;
          break;
        } else {
          // `permanent_error` is logged inside commitRunPayload and not re-queued.
          currentList.shift();
          if (currentList.length === 0) {
            failedByRun.delete(runId);
          }
          options.onPermanentError?.(item.track, item.payload);
        }
      }
    }

    emitContiguousAck(options.getCurrentEpoch());
    if (failedByRun.size > 0) {
      scheduleRetry();
    } else {
      clearTimer();
    }
  };

  const flush = (targetEpoch?: number): Promise<void> => {
    const next = flushChain
      .then(() => runFlushBody(targetEpoch))
      .catch((error) => {
        logError("flush", error);
      });
    flushChain = next;
    return next;
  };

  return {
    resetEpoch: () => {
      highestProcessedSeq = 0;
      lastAckedSeq = 0;
      // Preserve pending writes from dead epochs so SQLite contention across a crash
      // continues retrying until committed or permanently failed.
      if (failedByRun.size === 0) {
        clearTimer();
      } else {
        scheduleRetry();
      }
    },
    markControlProcessed: (messageEpoch, seq, shouldAck = true) => {
      recordSeq(messageEpoch, seq);
      if (shouldAck) {
        emitContiguousAck(messageEpoch);
      }
    },
    commitRunEvent: async (messageEpoch, seq, track, payload) => {
      // Only run opportunistic flush once the scheduled backoff window has elapsed
      // so streaming deltas under SQLITE_BUSY never bypass exponential backoff.
      if (failedByRun.size > 0 && Date.now() >= nextRetryAt) {
        await flush();
      }
      if (track === undefined) {
        recordSeq(messageEpoch, seq);
        emitContiguousAck(messageEpoch);
        return;
      }
      // Preserve strict per-run FIFO if an earlier event for this run is still awaiting retry.
      if (failedByRun.has(payload.runId)) {
        recordSeq(messageEpoch, seq);
        pushFailed({ epoch: messageEpoch, seq, track, payload, attempts: 0 });
        scheduleRetry();
        return;
      }
      const result = await options.commit(track, payload);
      recordSeq(messageEpoch, seq);
      if (result.outcome === "committed") {
        options.onCommitted(track, payload, result.detail);
        emitContiguousAck(messageEpoch);
      } else if (result.outcome === "retryable_error") {
        // Keep the run active (even for RunTerminal) and retain for retry so
        // failed writes are never acknowledged past or silently abandoned.
        pushFailed({ epoch: messageEpoch, seq, track, payload, attempts: 1 });
        scheduleRetry();
      } else {
        // Permanent error: logged once, clean up terminal state, and never wedge Ack.
        options.onPermanentError?.(track, payload);
        emitContiguousAck(messageEpoch);
      }
    },
    enqueueSyntheticTerminal: (targetEpoch, track, payload) => {
      const existing = failedByRun.get(track.runId);
      if (
        existing !== undefined &&
        existing.some((item) => item.payload["_tag"] === "RunTerminal")
      ) {
        return false;
      }
      pushFailed({ epoch: targetEpoch, seq: null, track, payload, attempts: 0 });
      return true;
    },
    hasAnyPendingForRun,
    flush,
    dropRun: (runId) => {
      const existed = failedByRun.delete(runId);
      if (failedByRun.size === 0) {
        clearTimer();
      }
      if (existed) {
        emitContiguousAck(options.getCurrentEpoch());
      }
    },
    clearAll: () => {
      clearTimer();
      failedByRun.clear();
      highestProcessedSeq = 0;
      lastAckedSeq = 0;
    },
  };
};
