import type {
  RunnerToMainMessage,
  RunProviderLimit,
  StudioActivityItem,
  StudioApproval,
  StudioMessage,
  StudioProvider,
  StudioRun,
  StudioScope,
  StudioThreadMessage,
} from "@zeke/shared";
import {
  isTerminalRunStatus,
  studioProviderLimitErrorCode,
  type StudioTerminalRunStatus,
} from "@zeke/shared/studioState";
import { Effect } from "effect";
import { extractActivitiesForRun } from "./studioProjection.ts";
import { safeErrorTag } from "./runnerSupervisorControls.ts";
import {
  type SavedProviderLimit,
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

export interface CommitResult<TDetail = CommittedRunEventDetail> {
  readonly outcome: CommitOutcome;
  readonly detail?: TDetail;
  /** True once `store.finishRun` has durably persisted (or observed) a terminal run status. */
  readonly runPersistedTerminal?: boolean;
}

/**
 * Committed row/delta detail emitted directly from SQLite write results so
 * `studioProjection` can push revisioned incremental patches without re-reading
 * full chat pages or message lists from SQLite.
 */
export type CommittedRunEventDetail =
  | { readonly kind: "run_updated"; readonly run: StudioRun }
  | {
      readonly kind: "text_delta";
      readonly messageId: string;
      readonly delta: string;
      readonly createdAt: string;
    }
  | { readonly kind: "activity_appended"; readonly item: StudioActivityItem }
  | { readonly kind: "provider_session_bound"; readonly providerSessionId: string }
  | {
      readonly kind: "approval_updated";
      readonly approval: StudioApproval;
      readonly run?: StudioRun;
    }
  | {
      readonly kind: "run_finished";
      readonly run: StudioRun;
      readonly assistantMessage: StudioMessage | null;
      readonly settledApprovals: ReadonlyArray<StudioApproval>;
      /** Messages from other threads it took and its agent never got (`finishRun`). */
      readonly returnedThreadMessages: ReadonlyArray<StudioThreadMessage>;
      /** Questions no thread will answer now that it ended, so the person is asked. */
      readonly questionsForPerson: ReadonlyArray<StudioThreadMessage>;
      /** Questions it had closed that are open again, for its agent never got the message. */
      readonly reopenedQuestions: ReadonlyArray<StudioThreadMessage>;
      /** What sub-threads tell their parents now that it ended (`studioReportOps.ts`). */
      readonly reports: ReadonlyArray<StudioThreadMessage>;
      /** Saved to say in its place that the thread was stopped (`finishRun`). */
      readonly stoppedRun?: StudioRun;
      /** The account's usage limit it ended on. */
      readonly limit?: RunProviderLimit;
    };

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
export const finalizeRunInStore = (
  store: StudioStoreService,
  scope: StudioScope,
  input: {
    readonly runId: string;
    readonly status: StudioTerminalRunStatus;
    readonly errorCode: string | null;
    readonly errorMessage: string | null;
    readonly finishedAt: string;
    /** It was marked as starting, but its agent never got the prompt (`finishRun`). */
    readonly neverReachedAgent?: boolean;
    readonly limit?: SavedProviderLimit;
  },
): Effect.Effect<CommitResult> =>
  Effect.gen(function* () {
    type FinishAttempt =
      | {
          readonly kind: "finished";
          readonly run: StudioRun;
          readonly assistantMessage: StudioMessage | null;
          readonly returnedThreadMessages: ReadonlyArray<StudioThreadMessage>;
          readonly questionsForPerson: ReadonlyArray<StudioThreadMessage>;
          readonly reopenedQuestions: ReadonlyArray<StudioThreadMessage>;
          readonly reports: ReadonlyArray<StudioThreadMessage>;
          readonly stoppedRun: StudioRun | null;
        }
      | { readonly kind: "invalid_transition" }
      | { readonly kind: "error"; readonly outcome: CommitOutcome };

    const finishAttempt: FinishAttempt = yield* store
      .finishRun(scope, {
        runId: input.runId,
        status: input.status,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
        at: input.finishedAt,
        ...(input.neverReachedAgent === true ? { neverReachedAgent: true } : {}),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      })
      .pipe(
        Effect.map((value): FinishAttempt => ({
          kind: "finished",
          run: value.run,
          assistantMessage: value.assistantMessage,
          returnedThreadMessages: value.returnedThreadMessages,
          questionsForPerson: value.questionsForPerson,
          reopenedQuestions: value.reopenedQuestions,
          reports: value.reports,
          stoppedRun: value.stoppedRun,
        })),
        Effect.catch((error): Effect.Effect<FinishAttempt> => {
          if (error instanceof StudioInvalidTransitionError) {
            return Effect.succeed({ kind: "invalid_transition" });
          }
          return handleStoreError("finalize_finish_run", error).pipe(
            Effect.map((outcome): FinishAttempt => ({ kind: "error", outcome })),
          );
        }),
      );
    if (finishAttempt.kind === "error") {
      return { outcome: finishAttempt.outcome, runPersistedTerminal: false };
    }

    let outcome: CommitOutcome = "committed";
    let finalRun: StudioRun | undefined =
      finishAttempt.kind === "finished" ? finishAttempt.run : undefined;
    let assistantMessage: StudioMessage | null =
      finishAttempt.kind === "finished" ? finishAttempt.assistantMessage : null;
    let providerSessionId: string | null = finalRun?.providerSessionId ?? null;
    const isTerminalRetry = finishAttempt.kind === "invalid_transition";
    if (isTerminalRetry) {
      // Only treat `StudioInvalidTransitionError` as a benign terminal retry if the
      // stored run has ACTUALLY reached a terminal status. Rejecting e.g.
      // `waiting_approval -> completed` MUST NOT emit a false `run_finished`.
      const runResult = yield* readChecked(
        "finalize_get_run",
        store.getRun(scope, input.runId),
        undefined,
      );
      if (runResult.outcome !== "committed") {
        return { outcome: runResult.outcome, runPersistedTerminal: false };
      }
      finalRun = runResult.value;
      if (finalRun === undefined || !isTerminalRunStatus(finalRun.status)) {
        yield* Effect.logError(
          `Studio finalizeRunInStore rejected non-terminal invalid transition for run ${input.runId} (stored status: ${finalRun?.status ?? "missing"}, requested: ${input.status})`,
        );
        return { outcome: "permanent_error", runPersistedTerminal: false };
      }
      providerSessionId = finalRun.providerSessionId;
      if (finalRun.assistantMessageId !== null) {
        const messageResult = yield* readChecked(
          "finalize_get_assistant_message",
          store.getMessage(scope, finalRun.assistantMessageId),
          undefined,
        );
        outcome = combineOutcomes(outcome, messageResult.outcome);
        assistantMessage = messageResult.value ?? null;
      }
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
    const settledApprovals: Array<StudioApproval> = [];
    for (const approval of approvalsResult.value) {
      if (approval.status === "pending" || approval.status === "decided") {
        const settleOp =
          input.status === "cancelled"
            ? store.cancelApproval(scope, approval.approvalId, input.finishedAt)
            : store.orphanApproval(scope, approval.approvalId, input.finishedAt);
        const settled = yield* readChecked("finalize_settle_approval", settleOp, undefined);
        outcome = combineOutcomes(outcome, settled.outcome);
        if (settled.value !== undefined) {
          settledApprovals.push(settled.value);
        }
      } else if (
        isTerminalRetry &&
        (approval.status === "cancelled" || approval.status === "orphaned")
      ) {
        settledApprovals.push(approval);
      }
    }

    if (outcome === "committed" && finalRun !== undefined) {
      return {
        outcome,
        runPersistedTerminal: true,
        detail: {
          kind: "run_finished",
          run: finalRun,
          assistantMessage,
          settledApprovals,
          returnedThreadMessages:
            finishAttempt.kind === "finished" ? finishAttempt.returnedThreadMessages : [],
          questionsForPerson:
            finishAttempt.kind === "finished" ? finishAttempt.questionsForPerson : [],
          reopenedQuestions:
            finishAttempt.kind === "finished" ? finishAttempt.reopenedQuestions : [],
          reports: finishAttempt.kind === "finished" ? finishAttempt.reports : [],
          ...(finishAttempt.kind === "finished" && finishAttempt.stoppedRun !== null
            ? { stoppedRun: finishAttempt.stoppedRun }
            : {}),
        },
      };
    }

    return { outcome, runPersistedTerminal: true };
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

/**
 * UTF-16 length of the run's assistant text so far (saved content plus
 * streamed chunks). The runner flushes buffered text before each activity, so
 * this is exactly where the step falls in the prose.
 */
const assistantContentLength = (
  store: StudioStoreService,
  target: CommitTarget,
): Effect.Effect<number, StudioStoreError> =>
  store.getAssistantContentLength(target.scope, target.runId);

export interface ProviderSessionBindingPolicy {
  readonly minCredentialGeneration: number;
  readonly expectedConfigDir?: string | null;
}

/**
 * Whether a run that failed is only paused, and Studio goes on with it by
 * itself: its account's limit cut it off, or it failed (`hasLimit` false) as
 * the one that was to find out whether a limit is over.
 */
export type IsPausedByLimit = (
  runId: string,
  end: {
    readonly hasLimit: boolean;
    readonly errorCode: string | null;
    readonly errorMessage: string | null;
  },
) => boolean;

/** What is saved of the limit a run ends on, in the same transaction: the app may quit right after. */
export type LimitToSave = (
  scope: StudioScope,
  run: Pick<StudioRun, "runId" | "chatId" | "target">,
  limit: RunProviderLimit,
) => SavedProviderLimit;

/** Whether the run's agent said or did anything, by what is saved of it. */
const hasAnswered = (
  store: StudioStoreService,
  target: CommitTarget,
): Effect.Effect<boolean, StudioStoreError> =>
  Effect.gen(function* () {
    const run = yield* store.getRun(target.scope, target.runId);
    if (run === undefined || run.assistantMessageId !== null) return true;
    const steps = extractActivitiesForRun(yield* store.listRunEvents(target.scope, target.runId));
    return steps.some(({ kind }) => kind !== "note");
  });

/** Commits a single run-scoped runner event durably to `StudioStore`. */
export const commitRunPayload = (
  store: StudioStoreService,
  target: CommitTarget,
  payload: RunScopedRunnerPayload,
  getSessionPolicy?: (provider: StudioProvider) => ProviderSessionBindingPolicy,
  isPausedByLimit?: IsPausedByLimit,
  limitToSave?: LimitToSave,
): Effect.Effect<CommitResult> => {
  switch (payload["_tag"]) {
    case "RunStarted":
      return readChecked(
        "run_started",
        store.transitionRun(target.scope, {
          runId: target.runId,
          to: "running",
          at: payload.startedAt,
        }),
        undefined,
      ).pipe(
        Effect.map((res): CommitResult =>
          res.outcome === "committed" && res.value !== undefined
            ? { outcome: res.outcome, detail: { kind: "run_updated", run: res.value } }
            : { outcome: res.outcome },
        ),
      );
    case "TextDelta":
      return readChecked(
        "text_delta",
        store.appendMessageChunk(target.scope, {
          runId: target.runId,
          delta: payload.delta,
          createdAt: payload.createdAt,
        }),
        undefined,
      ).pipe(
        Effect.map((res): CommitResult =>
          res.outcome === "committed" && res.value !== undefined
            ? {
                outcome: res.outcome,
                detail: {
                  kind: "text_delta",
                  messageId: res.value.messageId,
                  delta: payload.delta,
                  createdAt: payload.createdAt,
                },
              }
            : { outcome: res.outcome },
        ),
      );
    case "ActivityEvent":
      return Effect.gen(function* () {
        const offset = yield* readChecked(
          "activity_content_offset",
          assistantContentLength(store, target),
          0,
        );
        if (offset.outcome !== "committed") {
          return { outcome: offset.outcome };
        }
        // Stamped on every event; `upsertStudioActivity` keeps the first one per step.
        // One the runner tells of late says itself where it was.
        const contentOffset = Math.min(payload.item.contentOffset ?? offset.value, offset.value);
        const item: StudioActivityItem = { ...payload.item, contentOffset };
        const outcome = yield* runChecked(
          "activity_event",
          store.appendRunEvent(target.scope, {
            runId: target.runId,
            kind: "activity",
            payload: item,
          }),
        );
        return outcome === "committed"
          ? { outcome, detail: { kind: "activity_appended", item } }
          : { outcome };
      });
    case "PlanUpdated":
      return Effect.gen(function* () {
        const updated = yield* readChecked(
          "plan_updated_run",
          store.updateRunPlan(target.scope, target.runId, payload.plan),
          undefined,
        );
        if (updated.outcome !== "committed") {
          return { outcome: updated.outcome };
        }
        const appended = yield* runChecked(
          "plan_updated",
          store.appendRunEvent(target.scope, {
            runId: target.runId,
            kind: "plan",
            payload: payload.plan,
          }),
        );
        if (appended === "committed" && updated.value !== undefined) {
          return { outcome: appended, detail: { kind: "run_updated", run: updated.value } };
        }
        return { outcome: appended };
      });
    case "ApprovalRequested":
      return Effect.gen(function* () {
        // Check first so retries after a partial failure never hit SQLITE_CONSTRAINT_PRIMARYKEY.
        const existingResult = yield* readChecked(
          "approval_requested_check",
          store.getApproval(target.scope, payload.approvalId),
          undefined,
        );
        if (existingResult.outcome !== "committed") {
          return { outcome: existingResult.outcome };
        }
        let approval: StudioApproval | undefined = existingResult.value;
        if (approval !== undefined) {
          if (approval.runId !== target.runId) {
            yield* Effect.logError(
              `Studio ApprovalRequested runId mismatch for approval ${payload.approvalId}`,
            );
            return { outcome: "permanent_error" };
          }
        } else {
          const created = yield* readChecked(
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
            undefined,
          );
          if (created.outcome !== "committed") {
            return { outcome: created.outcome };
          }
          approval = created.value;
        }
        const transitioned = yield* readChecked(
          "approval_requested_transition",
          store.transitionRun(target.scope, {
            runId: target.runId,
            to: "waiting_approval",
            at: payload.requestedAt,
          }),
          undefined,
        );
        if (transitioned.outcome === "committed" && approval !== undefined) {
          return {
            outcome: transitioned.outcome,
            detail: {
              kind: "approval_updated",
              approval,
              ...(transitioned.value !== undefined ? { run: transitioned.value } : {}),
            },
          };
        }
        return { outcome: transitioned.outcome };
      });
    case "ApprovalSettled":
      return Effect.gen(function* () {
        const existingResult = yield* readChecked(
          "approval_settled_check",
          store.getApproval(target.scope, payload.approvalId),
          undefined,
        );
        if (existingResult.outcome !== "committed") {
          return { outcome: existingResult.outcome };
        }
        const existing = existingResult.value;
        if (existing === undefined || existing.runId !== target.runId) {
          yield* Effect.logError(
            `Studio ApprovalSettled approval missing or runId mismatch for ${payload.approvalId}`,
          );
          return { outcome: "permanent_error" };
        }
        if (existing.status !== "decided" && existing.status !== "settled") {
          yield* Effect.logError(
            `Studio ApprovalSettled invalid approval status "${existing.status}" for ${payload.approvalId}`,
          );
          return { outcome: "permanent_error" };
        }
        let approval: StudioApproval = existing;
        if (existing.status === "decided") {
          const settled = yield* readChecked(
            "approval_settled_store",
            store.settleApproval(target.scope, payload.approvalId, payload.settledAt),
            undefined,
          );
          if (settled.outcome !== "committed") {
            return { outcome: settled.outcome };
          }
          if (settled.value !== undefined) {
            approval = settled.value;
          }
        }
        const transitioned = yield* readChecked(
          "approval_settled_transition",
          store.transitionRun(target.scope, {
            runId: target.runId,
            to: "running",
            at: payload.settledAt,
          }),
          undefined,
        );
        if (transitioned.outcome === "committed") {
          return {
            outcome: transitioned.outcome,
            detail: {
              kind: "approval_updated",
              approval,
              ...(transitioned.value !== undefined ? { run: transitioned.value } : {}),
            },
          };
        }
        return { outcome: transitioned.outcome };
      });
    case "ProviderSessionBound": {
      // Defense-in-depth: reject stale or wrong-profile session bindings in Main even if
      // an adapter raced credential retirement before emitting ProviderSessionBound.
      const policy = getSessionPolicy?.(payload.provider);
      if (
        policy !== undefined &&
        (payload.credentialGeneration < policy.minCredentialGeneration ||
          (policy.expectedConfigDir !== undefined &&
            payload.configDir !== policy.expectedConfigDir))
      ) {
        return Effect.succeed({ outcome: "committed" });
      }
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
            accountFingerprint: payload.accountFingerprint ?? null,
            credentialGeneration: payload.credentialGeneration,
            status: "busy",
            ...(payload.workDir !== undefined ? { workDir: payload.workDir } : {}),
          })
          .pipe(
            Effect.andThen(
              store.bindRunProviderSession(target.scope, target.runId, payload.providerSessionId),
            ),
          ),
      ).pipe(
        Effect.map((outcome): CommitResult =>
          outcome === "committed"
            ? {
                outcome,
                detail: {
                  kind: "provider_session_bound",
                  providerSessionId: payload.providerSessionId,
                },
              }
            : { outcome },
        ),
      );
    }
    case "RunnerError":
      return runChecked(
        "runner_error",
        store.appendRunEvent(target.scope, {
          runId: target.runId,
          kind: "runner_error",
          payload: { code: payload.code, message: payload.message },
        }),
      ).pipe(Effect.map((outcome): CommitResult => ({ outcome })));
    case "RunTerminal":
      return Effect.gen(function* () {
        const limit = payload.status === "failed" ? payload.limit : undefined;
        const mayPause =
          payload.status === "failed" &&
          isPausedByLimit?.(target.runId, { ...payload, hasLimit: limit !== undefined }) === true;
        const answered =
          mayPause && limit === undefined
            ? yield* readChecked("paused_run_answer", hasAnswered(store, target), true)
            : null;
        if (answered !== null && answered.outcome !== "committed") {
          return { outcome: answered.outcome };
        }
        // Only paused, so its thread is not done.
        const isPaused = mayPause && answered?.value !== true;
        // Without it, the work only waits for less long after a restart.
        const run =
          isPaused && limit !== undefined
            ? yield* store
                .getRun(target.scope, target.runId)
                .pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
        const saved =
          run === undefined || limit === undefined
            ? undefined
            : limitToSave?.(target.scope, run, limit);
        const result = yield* finalizeRunInStore(store, target.scope, {
          runId: target.runId,
          ...(saved === undefined ? {} : { limit: saved }),
          status: isPaused ? "interrupted" : payload.status,
          errorCode: isPaused ? studioProviderLimitErrorCode : payload.errorCode,
          errorMessage: payload.errorMessage,
          finishedAt: payload.finishedAt,
          neverReachedAgent: payload.neverReachedAgent === true,
        });
        return limit === undefined || result.detail?.kind !== "run_finished"
          ? result
          : { ...result, detail: { ...result.detail, limit } };
      });
    default:
      return payload satisfies never;
  }
};
