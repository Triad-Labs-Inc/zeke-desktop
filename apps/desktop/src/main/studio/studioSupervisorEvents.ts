import { type RunnerSupervisorPhase, sameStudioScope, type StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import type { SupervisedStudioEvent } from "./RunnerSupervisor.ts";
import { finalizeTracksAsInterrupted } from "./runnerEventCommitter.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioAutoCodebases } from "./studioAutoCodebases.ts";
import type { makeStudioCapabilities } from "./studioCapabilities.ts";
import type { makeStudioDispatcher } from "./studioDispatch.ts";
import type { makeStudioFileCaptureController } from "./studioFileCapture.ts";
import { type makeStudioProjection, scopeKeyOf } from "./studioProjection.ts";
import type { StudioLimitHolds } from "./studioLimitHolds.ts";
import type { StudioMailboxService } from "./studioMailbox.ts";
import type { StudioQuestionFeed } from "./studioQuestionFeed.ts";
import type { StudioTitleGenerator } from "./studioTitleGeneration.ts";
import type { StudioTurnSnapshots } from "./studioTurnSnapshots.ts";
import type { ActiveRunEntry, QueuedRunEntry, StudioRunScheduler } from "./studioScheduler.ts";

export interface DrainedShutdownEntries {
  readonly released: ReadonlyArray<ActiveRunEntry>;
  readonly queued: ReadonlyArray<QueuedRunEntry>;
}

export interface StudioSupervisorEventDeps {
  readonly store: StudioStoreService;
  readonly scheduler: StudioRunScheduler;
  readonly dispatcher: ReturnType<typeof makeStudioDispatcher>;
  readonly capabilities: ReturnType<typeof makeStudioCapabilities>;
  readonly fileCapture: ReturnType<typeof makeStudioFileCaptureController>;
  readonly titleGenerator: StudioTitleGenerator;
  readonly projection: ReturnType<typeof makeStudioProjection>;
  readonly knownOpenScopes: ReadonlyMap<string, StudioScope>;
  readonly getCurrentScope: () => StudioScope | null;
  readonly getVisibleChatId: () => string | null;
  readonly scopeNoticeFor: (scope: StudioScope, phase: RunnerSupervisorPhase) => string | null;
  /** Takes a finished coding turn's closing snapshot, so it can be undone. */
  readonly turnSnapshots?: StudioTurnSnapshots;
  /** Promotes/registers newly cloned or scaffolded codebases when a run finishes. */
  readonly autoCodebases?: Pick<StudioAutoCodebases, "beginRunEnd">;
  /** Hears of ended runs, so messages that wait for their threads can go on. */
  readonly mailbox: Pick<StudioMailboxService, "runEnded">;
  readonly questions: Pick<StudioQuestionFeed, "changed">;
  /** Hears which runs an account's usage limit ended, and which show that it is over. */
  readonly limitHolds?: Pick<StudioLimitHolds, "runEnded" | "agentAnswered">;
  /** Runs slow follow-up work in the background, in the service's scope. */
  readonly forkInBackground?: (effect: Effect.Effect<void>) => Effect.Effect<void>;
}

/**
 * Pure Effect handler for ordered `RunnerSupervisor` lifecycle and commit
 * events, extracted from `Studio.ts` to keep the top-level service concise.
 */
export const makeStudioSupervisorEventHandler = (deps: StudioSupervisorEventDeps) => {
  const {
    store,
    scheduler,
    dispatcher,
    capabilities,
    fileCapture,
    titleGenerator,
    projection,
    knownOpenScopes,
    getCurrentScope,
    getVisibleChatId,
    scopeNoticeFor,
  } = deps;

  return (
    event: SupervisedStudioEvent,
    drainedShutdown?: DrainedShutdownEntries,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const currentScope = getCurrentScope();
      const visibleChatId = getVisibleChatId();

      switch (event.kind) {
        case "committed": {
          if (event.detail?.kind === "provider_session_bound") {
            yield* dispatcher.onProviderSessionBound(
              event.scope,
              event.chatId,
              event.runId,
              event.detail.providerSessionId,
            );
            return;
          }
          if (
            event.detail?.kind === "text_delta" ||
            (event.detail?.kind === "activity_appended" && event.detail.item.kind !== "note")
          ) {
            yield* deps.limitHolds?.agentAnswered(event.runId) ?? Effect.void;
          }
          if (event.detail?.kind === "run_finished") {
            deps.limitHolds?.runEnded(event.scope, event.detail);
            yield* deps.mailbox.runEnded(event.scope, event.detail);
            dispatcher.clearPendingFallbackReceipt(event.runId);
            if (
              event.detail.run.status === "failed" &&
              event.detail.run.errorCode !== null &&
              event.detail.run.errorCode.endsWith("_session_retired")
            ) {
              // Persist session retirement in SQLite and advance Main's credential
              // generation so runner crashes/restarts never re-admit the stale ref.
              yield* capabilities.retireProviderOnSessionRetired(event.detail.run.target.provider);
            }
            // Registered before the slot frees, so the thread's next turn waits for both.
            const closingSnapshot =
              deps.turnSnapshots === undefined
                ? null
                : yield* deps.turnSnapshots.beginTurnEnd(event.scope, event.chatId, event.runId);
            const postRunPromotion =
              deps.autoCodebases?.beginRunEnd(event.scope, event.chatId, event.runId) ?? null;
            scheduler.releaseActive(event.runId);
            if (closingSnapshot !== null) {
              yield* deps.forkInBackground === undefined
                ? closingSnapshot
                : deps.forkInBackground(closingSnapshot);
            }
            if (postRunPromotion !== null) {
              yield* deps.forkInBackground === undefined
                ? postRunPromotion
                : deps.forkInBackground(postRunPromotion);
            }
            yield* fileCapture.schedulePostRunCapture(event.scope, event.chatId, event.runId);
            yield* dispatcher.pumpScheduler;
            yield* titleGenerator.onRunFinished(event.scope, event.chatId, event.detail.run);
          }
          if (event.detail?.kind === "approval_updated") {
            const { approvalId, status } = event.detail.approval;
            if (status === "pending") {
              scheduler.approvalAsked(event.runId, approvalId);
              yield* dispatcher.pumpScheduler;
            } else {
              scheduler.approvalClosed(event.runId, approvalId);
            }
          }
          yield* projection.emitCommittedDetail(
            event.scope,
            event.chatId,
            event.runId,
            event.detail,
          );
          // The person's message at work passes over what its thread had asked.
          if (event.detail?.kind === "run_updated" && event.detail.run.status === "running") {
            yield* deps.questions.changed(event.scope);
          }
          return;
        }
        case "run_dropped": {
          deps.turnSnapshots?.discardOpenTurn(event.runId);
          dispatcher.clearPendingFallbackReceipt(event.runId);
          scheduler.releaseActive(event.runId);
          yield* dispatcher.pumpScheduler;
          return;
        }
        case "runner_error": {
          const targetScope = event.scope ?? currentScope;
          if (targetScope === null || !sameStudioScope(currentScope, targetScope)) {
            return;
          }
          const patch = {
            kind: "runner_error" as const,
            chatId: event.chatId,
            runId: event.runId,
            code: event.code,
            message: event.message,
          };
          if (event.chatId !== null) {
            yield* projection.emitChatPatchesOrInvalidate(targetScope, event.chatId, [patch]);
          }
          yield* projection.emitScopePatches(targetScope, [patch]);
          return;
        }
        case "runner_crashed": {
          for (const runId of event.interruptedRunIds) {
            dispatcher.clearPendingFallbackReceipt(runId);
            const closingSnapshot =
              deps.turnSnapshots === undefined
                ? null
                : yield* deps.turnSnapshots.beginTurnEndByRunId(runId);
            scheduler.releaseActive(runId);
            if (closingSnapshot !== null) {
              yield* deps.forkInBackground === undefined
                ? closingSnapshot
                : deps.forkInBackground(closingSnapshot);
            }
          }
          // Interrupted runs are NEVER auto-restarted; user explicitly chooses Continue or Retry.
          if (currentScope !== null && knownOpenScopes.has(scopeKeyOf(currentScope))) {
            yield* projection.emitScopeInvalidated(currentScope, "runner_crashed");
            if (visibleChatId !== null) {
              yield* projection.emitScopeInvalidated(currentScope, "runner_crashed", visibleChatId);
            }
          }
          yield* dispatcher.pumpScheduler;
          return;
        }
        case "state_changed": {
          if (event.state.phase === "ready") {
            yield* capabilities.resyncAllToRunner;
            // Pumping also wakes waiting mail, and lets held runs whose time came during sleep go.
            yield* dispatcher.pumpScheduler;
          }
          if (
            drainedShutdown !== undefined &&
            (event.state.phase === "shutting_down" || event.state.phase === "stopped")
          ) {
            // Use ONLY the entries drained synchronously in `supervisor.subscribe` so an
            // async catch-up on `supervisorEventChain` never cancels a brand-new run
            // started after a failed update install returned the app to active use.
            const { released, queued } = drainedShutdown;
            const affectedScopes = new Map<string, StudioScope>();
            for (const entry of released) {
              dispatcher.clearPendingFallbackReceipt(entry.runId);
              if (knownOpenScopes.has(entry.scopeKey)) {
                affectedScopes.set(entry.scopeKey, entry.scope);
              }
            }
            const openQueued = queued.filter((entry) => knownOpenScopes.has(entry.scopeKey));
            for (const entry of queued) {
              dispatcher.clearPendingFallbackReceipt(entry.runId);
            }
            for (const entry of openQueued) {
              affectedScopes.set(entry.scopeKey, entry.scope);
            }
            if (openQueued.length > 0) {
              yield* finalizeTracksAsInterrupted({
                store,
                tracks: openQueued,
                errorCode: "app_shutdown",
                errorMessage: "Zeke shut down.",
              });
            }
            for (const scope of affectedScopes.values()) {
              yield* projection.emitScopeInvalidated(scope, "runner_stopped");
            }
          }
          if (currentScope !== null && knownOpenScopes.has(scopeKeyOf(currentScope))) {
            yield* projection.emitScopePatches(currentScope, [
              {
                kind: "runner_state_changed",
                runnerPhase: event.state.phase,
                notice: scopeNoticeFor(currentScope, event.state.phase),
              },
            ]);
          }
          return;
        }
        default: {
          const exhaustive: never = event;
          void exhaustive;
        }
      }
    });
};
