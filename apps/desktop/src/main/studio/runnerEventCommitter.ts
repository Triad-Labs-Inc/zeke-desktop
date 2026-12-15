import type { RunnerToMainMessage, StudioScope } from "@zeke/shared";
import type { StudioTerminalRunStatus } from "@zeke/shared/studioState";
import { Effect } from "effect";
import { safeErrorTag } from "./runnerSupervisorControls.ts";
import {
  StudioInvalidTransitionError,
  type StudioStoreError,
  StudioStoreIOError,
  type StudioStoreService,
} from "./store/StudioStore.ts";

/**
 * Durable SQLite projection of runner events and atomic run finalization.
 *
 * Durability contract:
 * - Benign state races (`StudioInvalidTransitionError`) return `"committed"`.
 * - Transient I/O failures (`StudioStoreIOError`) return `"retryable_error"` so
 *   `makeDurableAckTracker` retains them for bounded exponential-backoff retry
 *   without advancing cumulative `Ack(seq)` past them.
 * - Permanent failures (`StudioNotFoundError`, `StudioInvalidInputError`,
 *   `StudioStoreCorruptError`, `StudioStoreVersionError`,
 *   `StudioIdempotencyConflictError`, or mismatched approval ownership) are
 *   logged once and return `"permanent_error"` so they never spin-retry or
 *   wedge global Ack.
 */

export type CommitOutcome = "committed" | "retryable_error" | "permanent_error";

export type RunScopedRunnerPayload =
  | Extract<
      RunnerToMainMessage,
      | { readonly _tag: "RunStarted" }
      | { readonly _tag: "TextDelta" }
      | { readonly _tag: "ActivityEvent" }
      | { readonly _tag: "PlanUpdated" }
      | { readonly _tag: "ApprovalRequested" }
      | { readonly _tag: "ApprovalSettled" }
      | { readonly _tag: "ProviderSessionBound" }
      | { readonly _tag: "RunTerminal" }
    >
  | (Extract<RunnerToMainMessage, { readonly _tag: "RunnerError" }> & {
      readonly runId: string;
    });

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
 * 1. Atomically commits terminal run status, assistant message finalization,
 *    `message_chunks` compaction, and chat `updated_at` via `store.finishRun`.
 * 2. Idles any bound `providerSessionId` (preserving `nativeSessionRef`).
 * 3. Cancels or orphans any unsettled (`pending` / `decided`) approvals while
 *    preserving recorded decisions.
 */
const finalizeRunInStore = (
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
    const finishResult = yield* readChecked(
      "finalize_finish_run",
      store.finishRun(scope, {
        runId: input.runId,
        status: input.status,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
        at: input.finishedAt,
      }),
      undefined,
    );
    if (finishResult.outcome !== "committed") {
      return finishResult.outcome;
    }

    let outcome: CommitOutcome = "committed";
    let providerSessionId: string | null = finishResult.value?.run.providerSessionId ?? null;
    if (finishResult.value === undefined) {
      // `finishRun` hit an already-terminal `StudioInvalidTransitionError` (retry after
      // a partial post-finish failure); fetch the run to finish session/approval cleanup.
      const runResult = yield* readChecked(
        "finalize_get_run",
        store.getRun(scope, input.runId),
        undefined,
      );
      outcome = combineOutcomes(outcome, runResult.outcome);
      providerSessionId = runResult.value?.providerSessionId ?? null;
    }

    if (providerSessionId !== null) {
      const sessionResult = yield* readChecked(
        "finalize_get_provider_session",
        store.getProviderSession(scope, providerSessionId),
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
      store.listApprovals(scope, { runId: input.runId }),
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

/**
 * Finalizes a batch of interrupted runs concurrently during graceful shutdown,
 * logging unexpected defects per run without failing the remaining tracks.
 */
export const finalizeTracksAsInterrupted = (args: {
  readonly store: StudioStoreService;
  readonly tracks: ReadonlyArray<CommitTarget>;
  readonly errorCode: string;
  readonly errorMessage: string;
}): Effect.Effect<void> => {
  const finishedAt = new Date().toISOString();
  return Effect.forEach(
    args.tracks,
    (track) =>
      finalizeRunInStore(args.store, track.scope, {
        runId: track.runId,
        status: "interrupted",
        errorCode: args.errorCode,
        errorMessage: args.errorMessage,
        finishedAt,
      }).pipe(
        Effect.catchDefect((defect) =>
          Effect.logError(
            `Studio finalizeTracksAsInterrupted defect for run ${track.runId}: ${safeErrorTag(defect)}`,
          ),
        ),
      ),
    { concurrency: "unbounded", discard: true },
  );
};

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
        if (existingResult.value !== undefined) {
          if (existingResult.value.runId !== target.runId) {
            yield* Effect.logError(
              `Studio ApprovalRequested runId mismatch for approval ${payload.approvalId}`,
            );
            return "permanent_error";
          }
        } else {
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
        const existingResult = yield* readChecked(
          "approval_settled_check",
          store.getApproval(target.scope, payload.approvalId),
          undefined,
        );
        if (existingResult.outcome !== "committed") {
          return existingResult.outcome;
        }
        const existing = existingResult.value;
        if (existing === undefined || existing.runId !== target.runId) {
          yield* Effect.logError(
            `Studio ApprovalSettled approval missing or runId mismatch for ${payload.approvalId}`,
          );
          return "permanent_error";
        }
        if (existing.status !== "decided" && existing.status !== "settled") {
          yield* Effect.logError(
            `Studio ApprovalSettled invalid approval status "${existing.status}" for ${payload.approvalId}`,
          );
          return "permanent_error";
        }
        if (existing.status === "decided") {
          const settled = yield* runChecked(
            "approval_settled_store",
            store.settleApproval(target.scope, payload.approvalId, payload.settledAt),
          );
          if (settled !== "committed") {
            return settled;
          }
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
    case "RunnerError":
      return runChecked(
        "runner_error",
        store.appendRunEvent(target.scope, {
          runId: target.runId,
          kind: "runner_error",
          payload: { code: payload.code, message: payload.message },
        }),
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
