import type { RunnerToMainMessage, StudioScope } from "@zeke/shared";
import type { StudioTerminalRunStatus } from "@zeke/shared/studioState";
import { Effect } from "effect";
import {
  StudioInvalidTransitionError,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";

/**
 * Durable SQLite projection of runner events and run finalization.
 *
 * Durability contract:
 * - Benign state races (e.g., `StudioInvalidTransitionError` on duplicate or
 *   already-terminal runs) are treated as idempotently handled.
 * - Real storage failures (`StudioStoreIOError`, `StudioStoreCorruptError`,
 *   `StudioStoreVersionError`) are logged and return `false` so
 *   `RunnerSupervisor` NEVER emits `Ack(seq)` or `committed` for an uncommitted
 *   event.
 */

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

const handleStoreError = (operation: string, error: StudioStoreError): Effect.Effect<boolean> => {
  if (error instanceof StudioInvalidTransitionError) {
    return Effect.succeed(true);
  }
  return Effect.logError(`Studio store failure during ${operation}: ${error["_tag"]}`).pipe(
    Effect.as(false),
  );
};

const runChecked = <A>(
  operation: string,
  effect: Effect.Effect<A, StudioStoreError>,
): Effect.Effect<boolean> =>
  effect.pipe(
    Effect.as(true),
    Effect.catch((error) => handleStoreError(operation, error)),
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
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    let ok = true;
    const run = yield* store.getRun(scope, input.runId).pipe(
      Effect.catch((error) =>
        handleStoreError("finalize_get_run", error).pipe(
          Effect.tap(() => {
            ok = false;
            return Effect.void;
          }),
          Effect.as(undefined),
        ),
      ),
    );

    if (run !== undefined && run.assistantMessageId !== null) {
      const finalizedOk = yield* runChecked(
        "finalize_assistant_message",
        store.finalizeAssistantMessage(scope, run.assistantMessageId, input.finishedAt),
      );
      ok = ok && finalizedOk;
    }

    const transitionedOk = yield* runChecked(
      "finalize_transition_run",
      store.transitionRun(scope, {
        runId: input.runId,
        to: input.status,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
        at: input.finishedAt,
      }),
    );
    ok = ok && transitionedOk;

    if (run !== undefined && run.providerSessionId !== null) {
      const session = yield* store.getProviderSession(scope, run.providerSessionId).pipe(
        Effect.catch((error) =>
          handleStoreError("finalize_get_provider_session", error).pipe(
            Effect.tap((handled) => {
              if (!handled) {
                ok = false;
              }
              return Effect.void;
            }),
            Effect.as(undefined),
          ),
        ),
      );
      if (session !== undefined && (session.status === "busy" || session.status === "warm")) {
        const idledOk = yield* runChecked(
          "finalize_idle_session",
          store.upsertProviderSession(scope, {
            providerSessionId: session.providerSessionId,
            chatId: session.chatId,
            provider: session.provider,
            providerInstanceId: session.providerInstanceId,
            status: "idle",
            at: input.finishedAt,
          }),
        );
        ok = ok && idledOk;
      }
    }

    const approvals = yield* store.listApprovalsForRun(scope, input.runId).pipe(
      Effect.catch((error) =>
        handleStoreError("finalize_list_approvals", error).pipe(
          Effect.tap((handled) => {
            if (!handled) {
              ok = false;
            }
            return Effect.void;
          }),
          Effect.as([] as const),
        ),
      ),
    );
    for (const approval of approvals) {
      if (approval.status === "pending" || approval.status === "decided") {
        const settleOp =
          input.status === "cancelled"
            ? store.cancelApproval(scope, approval.approvalId, input.finishedAt)
            : store.orphanApproval(scope, approval.approvalId, input.finishedAt);
        const settledOk = yield* runChecked("finalize_settle_approval", settleOp);
        ok = ok && settledOk;
      }
    }

    return ok;
  });

/** Commits a single run-scoped runner event durably to `StudioStore`. */
export const commitRunPayload = (
  store: StudioStoreService,
  target: CommitTarget,
  payload: RunScopedRunnerPayload,
): Effect.Effect<boolean> => {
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
        if (!created) {
          return false;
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
        if (!settled) {
          return false;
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
