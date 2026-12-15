import type { StudioScope } from "@zeke/shared";
import { Effect, type Scope } from "effect";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import { finalizeRunInStore } from "./runnerEventCommitter.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { ActiveRunEntry, QueuedRunEntry, StudioRunScheduler } from "./studioScheduler.ts";

/**
 * Queued run dispatch and cancellation helpers extracted from `Studio.ts` to
 * keep the orchestrator focused and comfortably below 1,000 lines.
 */

export interface StudioDispatchDeps {
  readonly store: StudioStoreService;
  readonly supervisor: RunnerSupervisorService;
  readonly scheduler: StudioRunScheduler;
  readonly serviceScope: Scope.Scope;
  readonly knownOpenScopes: ReadonlyMap<string, StudioScope>;
  readonly emitVisibleOrBackground: (
    scope: StudioScope,
    chatId: string | null,
  ) => Effect.Effect<void>;
}

const nowIso = () => new Date().toISOString();

export const makeStudioDispatcher = (deps: StudioDispatchDeps) => {
  const { store, supervisor, scheduler, serviceScope, knownOpenScopes, emitVisibleOrBackground } =
    deps;

  const finalizeCancelledInStore = (scope: StudioScope, runId: string, reason: string) =>
    finalizeRunInStore(store, scope, {
      runId,
      status: "cancelled",
      errorCode: reason,
      errorMessage: null,
      finishedAt: nowIso(),
    });

  const abortBeforeDispatch = (entry: QueuedRunEntry, reason: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const wasCancelled = scheduler.completeStarting(entry.runId);
      scheduler.releaseActive(entry.runId);
      if (!wasCancelled && knownOpenScopes.has(entry.scopeKey)) {
        yield* finalizeCancelledInStore(entry.scope, entry.runId, reason);
        yield* emitVisibleOrBackground(entry.scope, entry.chatId);
      }
      yield* pumpScheduler;
    });

  const dispatchSingleQueued = (entry: QueuedRunEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!scheduler.isStillStarting(entry.runId) || !knownOpenScopes.has(entry.scopeKey)) {
        yield* abortBeforeDispatch(entry, "cancelled_during_startup");
        return;
      }
      // Look up latest reusable provider session matching provider + instance + non-retired status.
      const sessions = yield* store
        .listProviderSessionsForChat(entry.scope, entry.chatId)
        .pipe(Effect.orElseSucceed(() => [] as const));
      const reusable = sessions.find(
        (s) =>
          s.provider === entry.target.provider &&
          s.providerInstanceId === entry.target.providerInstanceId &&
          s.status !== "retired" &&
          s.nativeSessionRef !== null,
      );

      yield* supervisor.start;
      const ready = yield* supervisor.waitUntilReady(5_000);
      if (!scheduler.isStillStarting(entry.runId) || !knownOpenScopes.has(entry.scopeKey)) {
        yield* abortBeforeDispatch(entry, "cancelled_during_startup");
        return;
      }

      if (!ready) {
        scheduler.completeStarting(entry.runId);
        scheduler.releaseActive(entry.runId);
        yield* finalizeRunInStore(store, entry.scope, {
          runId: entry.runId,
          status: "failed",
          errorCode: "runner_unavailable",
          errorMessage: "The local Studio runner could not start.",
          finishedAt: nowIso(),
        });
        yield* emitVisibleOrBackground(entry.scope, entry.chatId);
        yield* pumpScheduler;
        return;
      }

      // Verify the chat was not soft-deleted or archived before spawning a CLI in its workDir.
      const chat = yield* store
        .getChat(entry.scope, entry.chatId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (
        chat === undefined ||
        chat.deletedAt !== null ||
        chat.status !== "active" ||
        !scheduler.isStillStarting(entry.runId) ||
        !knownOpenScopes.has(entry.scopeKey)
      ) {
        yield* abortBeforeDispatch(entry, "chat_unavailable");
        return;
      }

      scheduler.markDispatching({
        scope: entry.scope,
        scopeKey: entry.scopeKey,
        chatId: entry.chatId,
        runId: entry.runId,
      });
      const dispatched = yield* Effect.gen(function* () {
        const didDispatch = yield* supervisor.dispatchRun(entry.scope, {
          runId: entry.runId,
          chatId: entry.chatId,
          prompt: entry.prompt,
          workDir: entry.workDir,
          inputsDir: entry.inputsDir,
          attachments: entry.attachments ?? [],
          target: entry.target,
          providerSessionId: reusable?.providerSessionId ?? null,
          nativeSessionRef: reusable?.nativeSessionRef ?? null,
          resumeGeneration: entry.resumeGeneration,
        });

        // Keep starting + dispatching guards held through `dispatchRun` + `forgetRun`
        // teardown so `deleteChat` / `archiveChat` / `beforeSignOut` always await cleanup
        // and no cancelled startup run ever remains orphaned in `supervisor.activeRuns`.
        const wasCancelled = scheduler.completeStarting(entry.runId);
        if (wasCancelled || !knownOpenScopes.has(entry.scopeKey)) {
          scheduler.releaseActive(entry.runId);
          if (didDispatch) {
            yield* supervisor.forgetRun(entry.runId, "cancelled_during_startup");
          }
          return "cancelled" as const;
        }
        return didDispatch ? ("dispatched" as const) : ("not_dispatched" as const);
      }).pipe(Effect.ensuring(Effect.sync(() => scheduler.completeDispatching(entry.runId))));

      if (dispatched === "cancelled") {
        yield* pumpScheduler;
        return;
      }

      if (dispatched === "not_dispatched") {
        scheduler.releaseActive(entry.runId);
        yield* finalizeRunInStore(store, entry.scope, {
          runId: entry.runId,
          status: "interrupted",
          errorCode: "runner_suspended_or_busy",
          errorMessage: "Task could not start right now. Retry when ready.",
          finishedAt: nowIso(),
        });
        yield* emitVisibleOrBackground(entry.scope, entry.chatId);
        yield* pumpScheduler;
        return;
      }
    });

  /**
   * Claims open scheduler slots synchronously and forks each dispatch into
   * `serviceScope` so IPC mutations and `beforeSignOut` never block on
   * `waitUntilReady(5_000)`.
   */
  const pumpScheduler: Effect.Effect<void> = Effect.gen(function* () {
    while (true) {
      const next = scheduler.popNextDispatchable();
      if (next === undefined) {
        break;
      }
      scheduler.markStarting(next);
      yield* Effect.forkIn(dispatchSingleQueued(next), serviceScope);
    }
  });

  const cancelMatchingRuns = (
    matchQueued: (entry: QueuedRunEntry) => boolean,
    matchActive: (entry: ActiveRunEntry) => boolean,
    reason: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const item of scheduler.queuedMatching(matchQueued)) {
        scheduler.removeQueued(item.runId);
        yield* finalizeCancelledInStore(item.scope, item.runId, reason);
      }

      const dispatchingToAwait = new Set<string>();
      for (const item of scheduler.activeMatching(matchActive)) {
        if (scheduler.isStarting(item.runId)) {
          scheduler.cancelStarting(item.runId);
          dispatchingToAwait.add(item.runId);
        } else {
          scheduler.releaseActive(item.runId);
          yield* supervisor.forgetRun(item.runId, reason);
        }
        yield* finalizeCancelledInStore(item.scope, item.runId, reason);
      }

      for (const item of scheduler.dispatchingMatching(matchActive)) {
        scheduler.cancelStarting(item.runId);
        dispatchingToAwait.add(item.runId);
      }

      for (const runId of dispatchingToAwait) {
        yield* scheduler.waitForDispatchingToFinish(runId);
      }
    });

  return {
    finalizeCancelledInStore,
    pumpScheduler,
    cancelMatchingRuns,
  };
};
