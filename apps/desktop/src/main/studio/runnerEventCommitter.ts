import type { RunnerToMainMessage, StudioScope } from "@zeke/shared";
import type { StudioTerminalRunStatus } from "@zeke/shared/studioState";
import { Effect } from "effect";
import {
  StudioInvalidTransitionError,
  StudioStoreIOError,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";

/**
 * Durable SQLite projection of runner events and run finalization.
 *
 * Durability contract:
 * - Benign state races (`StudioInvalidTransitionError`) return `"committed"`.
 * - Transient I/O failures (`StudioStoreIOError`) return `"retryable_error"` so
 *   `makeDurableAckTracker` retains them for bounded exponential-backoff retry
 *   without advancing cumulative `Ack(seq)` past them.
 * - Permanent failures (`StudioNotFoundError`, `StudioStoreCorruptError`,
 *   `StudioStoreVersionError`, `StudioIdempotencyConflictError`) are logged
 *   once and return `"permanent_error"` so they never spin-retry or wedge
 *   global Ack across unrelated workspaces.
 */

export type CommitOutcome = "committed" | "retryable_error" | "permanent_error";

export type RunScopedRunnerPayload = Extract<
  RunnerToMainMessage,
  | { readonly _tag: "RunStarted" }
  | { readonly _tag: "TextDelta" }
  | { readonly _tag: "ActivityEvent" }
  | { readonly _tag: "PlanUpdated" }
  | { readonly _tag: "ApprovalRequested" }
  | { readonly _tag: "ApprovalSettled" }
  | { readonly _tag: "ProviderSessionBound" }
  | { readonly _tag: "RunTerminal" }
>;

export interface CommitTarget {
  readonly scope: StudioScope;
  readonly runId: string;
  readonly chatId: string;
}

const combineOutcomes = (a: CommitOutcome, b: CommitOutcome): CommitOutcome => {
  if (a === "retryable_error" || b === "retryable_error") {
    return "retryable_error";
  }
  if (a === "permanent_error" || b === "permanent_error") {
    return "permanent_error";
  }
  return "committed";
};

const handleStoreError = (
  operation: string,
  error: StudioStoreError,
): Effect.Effect<CommitOutcome> => {
  if (error instanceof StudioInvalidTransitionError) {
    return Effect.succeed("committed");
  }
  const outcome: CommitOutcome =
    error instanceof StudioStoreIOError ? "retryable_error" : "permanent_error";
  return Effect.logError(`Studio store failure during ${operation}: ${error["_tag"]}`).pipe(
    Effect.as(outcome),
  );
};

const runChecked = <A>(
  operation: string,
  effect: Effect.Effect<A, StudioStoreError>,
): Effect.Effect<CommitOutcome> =>
  effect.pipe(
    Effect.as<CommitOutcome>("committed"),
    Effect.catch((error) => handleStoreError(operation, error)),
  );

const readChecked = <A>(
  operation: string,
  effect: Effect.Effect<A, StudioStoreError>,
  fallback: A,
): Effect.Effect<{ readonly value: A; readonly outcome: CommitOutcome }> =>
  effect.pipe(
    Effect.map((value) => ({ value, outcome: "committed" as const })),
    Effect.catch((error) =>
      handleStoreError(operation, error).pipe(
        Effect.map((outcome) => ({ value: fallback, outcome })),
      ),
    ),
  );

/**
 * Shared terminal finalization for `RunTerminal`, crash recovery, shutdown,
 * and sleep-stalled runs:
 * 1. Finalizes any unfinalized assistant message chunks.
 * 2. Transitions the run to its immutable terminal status.
 * 3. Idles any bound `providerSessionId` (preserving `nativeSessionRef`).
 * 4. Cancels or orphans any unsettled (`pending` / `decided`) approvals while
 *    preserving recorded decisions.
 */
export const finalizeRunInStore = (
  store: StudioStoreService,
  scope: StudioScope,
  input: {
    readonly runId: string;
    readonly status: StudioTerminalRunStatus;
    readonly errorCode: string | null;
    readonly errorMessage: string | null;
    readonly finishedAt: string;
  },
): Effect.Effect<CommitOutcome> =>
  Effect.gen(function* () {
    let outcome: CommitOutcome = "committed";
    const runResult = yield* readChecked(
      "finalize_get_run",
      store.getRun(scope, input.runId),
      undefined,
    );
    outcome = combineOutcomes(outcome, runResult.outcome);
    const run = runResult.value;

    if (run !== undefined && run.assistantMessageId !== null) {
      outcome = combineOutcomes(
        outcome,
        yield* runChecked(
          "finalize_assistant_message",
          store.finalizeAssistantMessage(scope, run.assistantMessageId, input.finishedAt),
        ),
      );
    }

    outcome = combineOutcomes(
      outcome,
      yield* runChecked(
        "finalize_transition_run",
        store.transitionRun(scope, {
          runId: input.runId,
          to: input.status,
          errorCode: input.errorCode,
          errorMessage: input.errorMessage,
          at: input.finishedAt,
        }),
      ),
    );

    if (run !== undefined && run.providerSessionId !== null) {
      const sessionResult = yield* readChecked(
        "finalize_get_provider_session",
        store.getProviderSession(scope, run.providerSessionId),
        undefined,
      );
      outcome = combineOutcomes(outcome, sessionResult.outcome);
      const session = sessionResult.value;
      if (session !== undefined && (session.status === "busy" || session.status === "warm")) {
        outcome = combineOutcomes(
          outcome,
          yield* runChecked(
            "finalize_idle_session",
            store.upsertProviderSession(scope, {
              providerSessionId: session.providerSessionId,
              chatId: session.chatId,
              provider: session.provider,
              providerInstanceId: session.providerInstanceId,
              status: "idle",
              at: input.finishedAt,
            }),
          ),
        );
      }
    }

    const approvalsResult = yield* readChecked(
      "finalize_list_approvals",
      store.listApprovalsForRun(scope, input.runId),
      [] as const,
    );
    outcome = combineOutcomes(outcome, approvalsResult.outcome);
    for (const approval of approvalsResult.value) {
      if (approval.status === "pending" || approval.status === "decided") {
        const settleOp =
          input.status === "cancelled"
            ? store.cancelApproval(scope, approval.approvalId, input.finishedAt)
            : store.orphanApproval(scope, approval.approvalId, input.finishedAt);
        outcome = combineOutcomes(outcome, yield* runChecked("finalize_settle_approval", settleOp));
      }
    }

    return outcome;
  });

/** Commits a single run-scoped runner event durably to `StudioStore`. */
export const commitRunPayload = (
  store: StudioStoreService,
  target: CommitTarget,
  payload: RunScopedRunnerPayload,
): Effect.Effect<CommitOutcome> => {
  switch (payload["_tag"]) {
    case "RunStarted":
      return runChecked(
        "run_started",
        store.transitionRun(target.scope, {
          runId: target.runId,
          to: "running",
          at: payload.startedAt,
        }),
      );
    case "TextDelta":
      return runChecked(
        "text_delta",
        store.appendMessageChunk(target.scope, {
          runId: target.runId,
          delta: payload.delta,
          createdAt: payload.createdAt,
        }),
      );
    case "ActivityEvent":
      return runChecked(
        "activity_event",
        store.appendRunEvent(target.scope, {
          runId: target.runId,
          kind: "activity",
          payload: payload.item,
        }),
      );
    case "PlanUpdated":
      return runChecked(
        "plan_updated",
        store.updateRunPlan(target.scope, target.runId, payload.plan).pipe(
          Effect.andThen(
            store.appendRunEvent(target.scope, {
              runId: target.runId,
              kind: "plan",
              payload: payload.plan,
            }),
          ),
        ),
      );
    case "ApprovalRequested":
      return Effect.gen(function* () {
        // Check first so retries after a partial failure never hit SQLITE_CONSTRAINT_PRIMARYKEY.
        const existingResult = yield* readChecked(
          "approval_requested_check",
          store.getApproval(target.scope, payload.approvalId),
          undefined,
        );
        if (existingResult.outcome !== "committed") {
          return existingResult.outcome;
        }
        if (existingResult.value === undefined) {
          const created = yield* runChecked(
            "approval_requested_create",
            store.createApproval(target.scope, {
              approvalId: payload.approvalId,
              runId: target.runId,
              kind: payload.kind,
              title: payload.title,
              plainSummary: payload.plainSummary,
              technicalDetails: payload.technicalDetails,
              targetPath: payload.targetPath,
              requestedAt: payload.requestedAt,
            }),
          );
          if (created !== "committed") {
            return created;
          }
        }
        return yield* runChecked(
          "approval_requested_transition",
          store.transitionRun(target.scope, {
            runId: target.runId,
            to: "waiting_approval",
            at: payload.requestedAt,
          }),
        );
      });
    case "ApprovalSettled":
      return Effect.gen(function* () {
        const settled = yield* runChecked(
          "approval_settled_store",
          store.settleApproval(target.scope, payload.approvalId, payload.settledAt),
        );
        if (settled !== "committed") {
          return settled;
        }
        return yield* runChecked(
          "approval_settled_transition",
          store.transitionRun(target.scope, {
            runId: target.runId,
            to: "running",
            at: payload.settledAt,
          }),
        );
      });
    case "ProviderSessionBound":
      return runChecked(
        "provider_session_bound",
        store
          .upsertProviderSession(target.scope, {
            providerSessionId: payload.providerSessionId,
            chatId: target.chatId,
            provider: payload.provider,
            providerInstanceId: payload.providerInstanceId,
            nativeSessionRef: payload.nativeSessionRef,
            configDir: payload.configDir,
            credentialGeneration: payload.credentialGeneration,
            status: "busy",
          })
          .pipe(
            Effect.andThen(
              store.bindRunProviderSession(target.scope, target.runId, payload.providerSessionId),
            ),
          ),
      );
    case "RunTerminal":
      return finalizeRunInStore(store, target.scope, {
        runId: target.runId,
        status: payload.status,
        errorCode: payload.errorCode,
        errorMessage: payload.errorMessage,
        finishedAt: payload.finishedAt,
      });
    default:
      return payload satisfies never;
  }
};

export interface PendingRetryCommit<TTrack extends CommitTarget> {
  readonly epoch: number;
  readonly seq: number;
  readonly track: TTrack;
  readonly payload: RunScopedRunnerPayload;
  attempts: number;
}

const defaultBaseRetryMillis = 50;
const defaultMaxRetryMillis = 2_000;

/**
 * Tracks contiguous durable Ack progress per epoch and owns serialized
 * exponential-backoff retries for transient SQLite I/O failures.
 *
 * Guarantees:
 * - `highestProcessedSeq` advances ONLY AFTER a frame is committed or retained
 *   in `failed`, making premature `Ack(seq)` for an uncommitted frame impossible.
 * - Retryable failures (`StudioStoreIOError`) are NEVER abandoned or
 *   acknowledged past while the epoch is alive; backoff caps at `2_000 ms`.
 * - All `flush()` calls serialize onto `flushChain` so crash/shutdown drains
 *   can never overlap a timer-driven retry and double-commit text chunks.
 */
export const makeDurableAckTracker = <TTrack extends CommitTarget>(options: {
  readonly getCurrentEpoch: () => number;
  readonly isStopped: () => boolean;
  readonly commit: (track: TTrack, payload: RunScopedRunnerPayload) => Promise<CommitOutcome>;
  readonly onCommitted: (track: TTrack, payload: RunScopedRunnerPayload) => void;
  readonly onRunDrained?: (epoch: number, runId: string) => void;
  readonly sendAck: (epoch: number, ackedSeq: number) => void;
  readonly enqueueFlush: (flush: () => Promise<void>) => void;
  readonly baseRetryDelayMillis?: number;
  readonly maxRetryDelayMillis?: number;
}) => {
  const baseRetryDelayMillis = options.baseRetryDelayMillis ?? defaultBaseRetryMillis;
  const maxRetryDelayMillis = options.maxRetryDelayMillis ?? defaultMaxRetryMillis;

  let failed: Array<PendingRetryCommit<TTrack>> = [];
  let highestProcessedSeq = 0;
  let lastAckedSeq = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let flushChain: Promise<void> = Promise.resolve();

  const clearTimer = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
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
    for (const item of failed) {
      if (
        item.epoch === messageEpoch &&
        (earliestBlockedSeq === undefined || item.seq < earliestBlockedSeq)
      ) {
        earliestBlockedSeq = item.seq;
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
    if (retryTimer !== undefined || options.isStopped()) {
      return;
    }
    const currentEpoch = options.getCurrentEpoch();
    let maxAttempts = 0;
    let hasCurrentEpochFailure = false;
    for (const item of failed) {
      if (item.epoch === currentEpoch) {
        hasCurrentEpochFailure = true;
        if (item.attempts > maxAttempts) {
          maxAttempts = item.attempts;
        }
      }
    }
    if (!hasCurrentEpochFailure) {
      return;
    }
    const delay = Math.min(
      maxRetryDelayMillis,
      baseRetryDelayMillis * 2 ** Math.max(0, maxAttempts - 1),
    );
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      options.enqueueFlush(() => flush());
    }, delay);
  };

  const runFlushBody = async (
    targetEpoch?: number,
    flushOptions?: { readonly scheduleNext?: boolean },
  ): Promise<void> => {
    clearTimer();
    if (failed.length === 0) {
      return;
    }
    const blockedRuns = new Set<string>();
    const remaining: Array<PendingRetryCommit<TTrack>> = [];
    const touchedRuns = new Map<string, number>();

    for (const item of failed) {
      if (targetEpoch !== undefined && item.epoch !== targetEpoch) {
        remaining.push(item);
        continue;
      }
      const runId = item.payload.runId;
      if (blockedRuns.has(runId)) {
        remaining.push(item);
        continue;
      }
      touchedRuns.set(runId, item.epoch);
      const outcome = await options.commit(item.track, item.payload);
      if (outcome === "committed") {
        options.onCommitted(item.track, item.payload);
      } else if (outcome === "retryable_error") {
        item.attempts += 1;
        blockedRuns.add(runId);
        remaining.push(item);
      }
      // `permanent_error` is logged inside commitRunPayload and not re-queued.
    }

    failed = remaining;
    emitContiguousAck(options.getCurrentEpoch());
    for (const [runId, itemEpoch] of touchedRuns.entries()) {
      if (!failed.some((item) => item.epoch === itemEpoch && item.payload.runId === runId)) {
        options.onRunDrained?.(itemEpoch, runId);
      }
    }
    if (failed.length > 0 && flushOptions?.scheduleNext !== false) {
      scheduleRetry();
    } else if (failed.length === 0) {
      clearTimer();
    }
  };

  const flush = (
    targetEpoch?: number,
    flushOptions?: { readonly scheduleNext?: boolean },
  ): Promise<void> => {
    const next = flushChain
      .then(() => runFlushBody(targetEpoch, flushOptions))
      .catch(() => undefined);
    flushChain = next;
    return next;
  };

  return {
    resetEpoch: () => {
      highestProcessedSeq = 0;
      lastAckedSeq = 0;
      clearTimer();
    },
    markControlProcessed: (messageEpoch: number, seq: number, shouldAck = true) => {
      recordSeq(messageEpoch, seq);
      if (shouldAck) {
        emitContiguousAck(messageEpoch);
      }
    },
    commitRunEvent: async (
      messageEpoch: number,
      seq: number,
      track: TTrack | undefined,
      payload: RunScopedRunnerPayload,
    ): Promise<void> => {
      // Flush earlier retained failures BEFORE recording `seq` so `flush()` can
      // never emit `Ack(seq)` before `seq` itself has been attempted in SQLite.
      if (failed.length > 0) {
        await flush(messageEpoch);
      }
      if (track === undefined) {
        recordSeq(messageEpoch, seq);
        emitContiguousAck(messageEpoch);
        return;
      }
      // Preserve strict per-run FIFO if an earlier event for this run is still awaiting retry.
      if (
        failed.some((item) => item.epoch === messageEpoch && item.payload.runId === payload.runId)
      ) {
        recordSeq(messageEpoch, seq);
        failed.push({ epoch: messageEpoch, seq, track, payload, attempts: 0 });
        scheduleRetry();
        return;
      }
      const outcome = await options.commit(track, payload);
      recordSeq(messageEpoch, seq);
      if (outcome === "committed") {
        options.onCommitted(track, payload);
        emitContiguousAck(messageEpoch);
      } else if (outcome === "retryable_error") {
        // Keep the run in `activeRuns` (even for RunTerminal) and retain for retry
        // so failed writes are never acknowledged past or silently abandoned.
        failed.push({ epoch: messageEpoch, seq, track, payload, attempts: 1 });
        scheduleRetry();
      } else {
        // Permanent error: logged once, do not spin-retry or wedge unrelated runs.
        emitContiguousAck(messageEpoch);
      }
    },
    hasPendingForRun: (messageEpoch: number, runId: string) =>
      failed.some((item) => item.epoch === messageEpoch && item.payload.runId === runId),
    flush,
    dropRun: (runId: string) => {
      const before = failed.length;
      failed = failed.filter((item) => item.payload.runId !== runId);
      if (failed.length === 0) {
        clearTimer();
      }
      if (failed.length !== before) {
        emitContiguousAck(options.getCurrentEpoch());
      }
    },
    dropEpoch: (deadEpoch: number) => {
      failed = failed.filter((item) => item.epoch !== deadEpoch);
      if (failed.length === 0) {
        clearTimer();
      }
    },
    clearAll: () => {
      clearTimer();
      failed = [];
      highestProcessedSeq = 0;
      lastAckedSeq = 0;
    },
  };
};
