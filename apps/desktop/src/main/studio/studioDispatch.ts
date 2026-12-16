import {
  isTerminalRunStatus,
  sameStudioScope,
  type StudioApproval,
  type StudioProviderSession,
  type StudioRun,
  type StudioRunOrigin,
  type StudioScope,
} from "@zeke/shared";
import { Effect, type Scope } from "effect";
import type {
  StudioAnswer,
  StudioCancelRunRequest,
  StudioDecideApprovalRequest,
  StudioPatch,
  StudioRecoverRunRequest,
  StudioStartRunRequest,
} from "../../studioIpc.ts";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import { finalizeRunInStore } from "./runnerEventCommitter.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  deriveChatTitle,
  runStoreAnswer,
  scopeKeyOf,
  type StudioProjection,
} from "./studioProjection.ts";
import type { ActiveRunEntry, QueuedRunEntry, StudioRunScheduler } from "./studioScheduler.ts";

/**
 * Run admission, managed working-dir provisioning, session lookup, scheduler
 * pumping, cancellation, approval decision, and interrupted-run recovery for
 * Agentic Studio.
 */

export interface StudioDispatchDeps {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly supervisor: Pick<
    RunnerSupervisorService,
    "start" | "waitUntilReady" | "dispatchRun" | "cancelRun" | "forgetRun" | "decideApproval"
  >;
  readonly scheduler: StudioRunScheduler;
  readonly projection: StudioProjection;
  readonly serviceScope: Scope.Scope;
  readonly knownOpenScopes: ReadonlyMap<string, StudioScope>;
  readonly isChatDeleting: (scopeKey: string, chatId: string) => boolean;
  readonly onStoreError: (scope: StudioScope, error: StudioStoreError) => void;
}

export interface StartRunExtraOptions {
  readonly origin?: StudioRunOrigin;
  readonly recoveryOfRunId?: string | null;
  readonly resumeGeneration?: number;
  readonly clearDraft?: boolean;
}

const nowIso = () => new Date().toISOString();

const findReusableSession = (
  sessions: ReadonlyArray<StudioProviderSession>,
  provider: StudioStartRunRequest["target"]["provider"],
  providerInstanceId: string,
): StudioProviderSession | undefined =>
  sessions.find(
    (session) =>
      session.provider === provider &&
      session.providerInstanceId === providerInstanceId &&
      session.status !== "retired" &&
      session.nativeSessionRef !== null,
  );

export const makeStudioDispatcher = (deps: StudioDispatchDeps) => {
  const {
    store,
    directories,
    supervisor,
    scheduler,
    projection,
    serviceScope,
    knownOpenScopes,
    isChatDeleting,
    onStoreError,
  } = deps;

  const finalizeAndEmit = (
    scope: StudioScope,
    chatId: string,
    input: {
      readonly runId: string;
      readonly status: "cancelled" | "failed" | "interrupted";
      readonly errorCode: string | null;
      readonly errorMessage: string | null;
    },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const result = yield* finalizeRunInStore(store, scope, {
        runId: input.runId,
        status: input.status,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
        finishedAt: nowIso(),
      });
      if (result.detail !== undefined && knownOpenScopes.has(scopeKeyOf(scope))) {
        yield* projection.emitCommittedDetail(scope, chatId, input.runId, result.detail);
      }
    });

  const canFinalizeChat = (entry: QueuedRunEntry): boolean =>
    knownOpenScopes.has(entry.scopeKey) && !isChatDeleting(entry.scopeKey, entry.chatId);

  const shouldAbortStartup = (entry: QueuedRunEntry): boolean =>
    !scheduler.isStillStarting(entry.runId) || !canFinalizeChat(entry);

  const abortBeforeDispatch = (entry: QueuedRunEntry, reason: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const wasCancelled = scheduler.completeStarting(entry.runId);
      scheduler.releaseActive(entry.runId);
      if (!wasCancelled && canFinalizeChat(entry)) {
        yield* finalizeAndEmit(entry.scope, entry.chatId, {
          runId: entry.runId,
          status: "cancelled",
          errorCode: reason,
          errorMessage: null,
        });
      }
      yield* pumpScheduler;
    });

  const dispatchSingleQueued = (entry: QueuedRunEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (shouldAbortStartup(entry)) {
        yield* abortBeforeDispatch(entry, "cancelled_during_startup");
        return;
      }

      yield* supervisor.start;
      const ready = yield* supervisor.waitUntilReady(5_000);
      if (shouldAbortStartup(entry)) {
        yield* abortBeforeDispatch(entry, "cancelled_during_startup");
        return;
      }

      if (!ready) {
        const wasCancelled = scheduler.completeStarting(entry.runId);
        scheduler.releaseActive(entry.runId);
        if (!wasCancelled && canFinalizeChat(entry)) {
          yield* finalizeAndEmit(entry.scope, entry.chatId, {
            runId: entry.runId,
            status: "failed",
            errorCode: "runner_unavailable",
            errorMessage: "Studio could not start this task in time. Try again.",
          });
        }
        yield* pumpScheduler;
        return;
      }

      const sessions = yield* store
        .listProviderSessionsForChat(entry.scope, entry.chatId)
        .pipe(Effect.orElseSucceed(() => [] as const));
      const reusable = findReusableSession(
        sessions,
        entry.target.provider,
        entry.target.providerInstanceId,
      );

      if (shouldAbortStartup(entry)) {
        yield* abortBeforeDispatch(entry, "cancelled_during_startup");
        return;
      }

      const startingRun = yield* store
        .transitionRun(entry.scope, { runId: entry.runId, to: "starting" })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (startingRun !== undefined && canFinalizeChat(entry)) {
        yield* projection.emitCommittedDetail(entry.scope, entry.chatId, entry.runId, {
          kind: "run_updated",
          run: startingRun,
        });
      }

      if (shouldAbortStartup(entry)) {
        yield* abortBeforeDispatch(entry, "cancelled_during_startup");
        return;
      }

      const didDispatch = yield* supervisor.dispatchRun(entry.scope, {
        runId: entry.runId,
        chatId: entry.chatId,
        prompt: entry.prompt,
        fallbackPrompt: null,
        workDir: entry.workDir,
        inputsDir: null,
        attachments: entry.attachments,
        target: entry.target,
        providerSessionId: reusable?.providerSessionId ?? null,
        nativeSessionRef: reusable?.nativeSessionRef ?? null,
        resumeGeneration: entry.resumeGeneration,
      });

      const cancelledWhileStarting = scheduler.completeStarting(entry.runId);
      if (cancelledWhileStarting || !canFinalizeChat(entry)) {
        scheduler.releaseActive(entry.runId);
        if (didDispatch) {
          yield* supervisor.forgetRun(entry.runId, "cancelled_during_startup");
        }
        yield* pumpScheduler;
        return;
      }

      if (!didDispatch) {
        scheduler.releaseActive(entry.runId);
        if (canFinalizeChat(entry)) {
          yield* finalizeAndEmit(entry.scope, entry.chatId, {
            runId: entry.runId,
            status: "interrupted",
            errorCode: "runner_suspended_or_busy",
            errorMessage: "Task could not start right now. Retry when ready.",
          });
        }
        yield* pumpScheduler;
      }
    }).pipe(Effect.ensuring(Effect.sync(() => scheduler.completeDispatching(entry.runId))));

  /**
   * Claims open scheduler slots synchronously (<= 1 per chat, <= 3 globally)
   * and forks each dispatch into `serviceScope` so IPC mutations never block
   * on runner readiness.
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

  const startRun = (
    scope: StudioScope,
    request: StudioStartRunRequest,
    extra?: StartRunExtraOptions,
  ): Effect.Effect<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>> =>
    Effect.gen(function* () {
      const sKey = scopeKeyOf(scope);
      if (isChatDeleting(sKey, request.chatId)) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "Studio conversation is being deleted.",
        };
      }

      const chatAnswer = yield* runStoreAnswer(store.getChat(scope, request.chatId), (err) =>
        onStoreError(scope, err),
      );
      if (!chatAnswer.ok) {
        return chatAnswer;
      }
      const chat = chatAnswer.data;
      if (chat === undefined || chat.deletedAt !== null || chat.status !== "active") {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "Studio conversation was not found.",
        };
      }

      // Provision private managed working directory automatically — zero folder prompt.
      const dirResult = yield* directories.ensureChatWorkDir(scope, request.chatId).pipe(
        Effect.map((paths) => ({ ok: true as const, paths })),
        Effect.catch((error) =>
          Effect.succeed({
            ok: false as const,
            message: error.message,
          }),
        ),
      );
      if (!dirResult.ok) {
        return {
          ok: false as const,
          error: "storage_error" as const,
          message: dirResult.message,
        };
      }

      const workDir = dirResult.paths.workDir;
      const shouldSetTitle =
        chat.title.trim().length === 0 || chat.title.trim() === "New conversation";
      let updatedChat = chat;
      if (chat.workDir !== workDir || shouldSetTitle) {
        const savedChat = yield* store
          .updateChat(scope, {
            chatId: request.chatId,
            workDir,
            ...(shouldSetTitle ? { title: deriveChatTitle(request.prompt) } : {}),
          })
          .pipe(Effect.orElseSucceed(() => undefined));
        if (savedChat !== undefined) {
          updatedChat = savedChat;
        }
      }

      const startedAnswer = yield* runStoreAnswer(
        store.startRun(scope, {
          chatId: request.chatId,
          clientRequestId: request.clientRequestId,
          prompt: request.prompt,
          ...(request.attachments !== undefined ? { attachments: request.attachments } : {}),
          target: request.target,
          origin: extra?.origin ?? "studio",
          ...(extra?.recoveryOfRunId !== undefined
            ? { recoveryOfRunId: extra.recoveryOfRunId }
            : {}),
          clearDraft: extra?.clearDraft ?? true,
        }),
        (err) => onStoreError(scope, err),
      );
      if (!startedAnswer.ok) {
        return startedAnswer;
      }

      const { run, userMessage, replayed } = startedAnswer.data;
      if (replayed) {
        return { ok: true as const, data: { run, replayed: true } };
      }

      // Emit immediate incremental patches so the user message, queued run, and
      // derived first-prompt title appear at once on both chat and scope streams.
      const chatPatches: Array<StudioPatch> = [
        { kind: "message_upserted", message: userMessage },
        { kind: "run_upserted", run },
      ];
      if (shouldSetTitle) {
        chatPatches.push({
          kind: "chat_upserted",
          summary: {
            chat: {
              ...updatedChat,
              lastTarget: request.target,
              draftText: (extra?.clearDraft ?? true) ? "" : updatedChat.draftText,
              updatedAt: run.createdAt,
            },
            activeRunStatus: run.status,
            pendingApprovalCount: 0,
            hasInterruptedRun: false,
          },
        });
      }
      yield* projection.emitChatPatchesOrInvalidate(scope, request.chatId, chatPatches);
      yield* projection.emitSummaryAndScopePatches(scope, request.chatId, [
        { kind: "run_upserted", run },
      ]);

      scheduler.enqueue({
        scope,
        scopeKey: sKey,
        chatId: request.chatId,
        runId: run.runId,
        prompt: request.prompt,
        target: request.target,
        attachments: request.attachments ?? [],
        workDir,
        resumeGeneration: extra?.resumeGeneration ?? 0,
      });
      yield* pumpScheduler;

      return { ok: true as const, data: { run, replayed: false } };
    });

  const cancelRun = (
    scope: StudioScope,
    request: StudioCancelRunRequest,
  ): Effect.Effect<StudioAnswer<{ readonly cancelled: boolean }>> =>
    Effect.gen(function* () {
      const removedQueue = scheduler.removeQueuedMatching(request.runId, (entry) =>
        sameStudioScope(entry.scope, scope),
      );
      if (removedQueue !== undefined) {
        yield* finalizeAndEmit(scope, removedQueue.chatId, {
          runId: request.runId,
          status: "cancelled",
          errorCode: "user_stop",
          errorMessage: null,
        });
        return { ok: true as const, data: { cancelled: true } };
      }

      const active = scheduler.getActive(request.runId);
      if (active !== undefined && sameStudioScope(active.scope, scope)) {
        if (scheduler.isStarting(request.runId)) {
          scheduler.cancelStarting(request.runId);
          yield* finalizeAndEmit(scope, active.chatId, {
            runId: request.runId,
            status: "cancelled",
            errorCode: "user_stop",
            errorMessage: null,
          });
          yield* pumpScheduler;
          return { ok: true as const, data: { cancelled: true } };
        }
        yield* supervisor.cancelRun(request.runId, "user_stop");
        return { ok: true as const, data: { cancelled: true } };
      }

      // Handle runs that might be non-terminal in SQLite without an active scheduler slot.
      const storedRun = yield* store
        .getRun(scope, request.runId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (storedRun !== undefined && !isTerminalRunStatus(storedRun.status)) {
        yield* finalizeAndEmit(scope, storedRun.chatId, {
          runId: storedRun.runId,
          status: "cancelled",
          errorCode: "user_stop",
          errorMessage: null,
        });
        return { ok: true as const, data: { cancelled: true } };
      }

      return { ok: true as const, data: { cancelled: false } };
    });

  const decideApproval = (
    scope: StudioScope,
    request: StudioDecideApprovalRequest,
  ): Effect.Effect<StudioAnswer<StudioApproval>> =>
    runStoreAnswer(
      supervisor.decideApproval(scope, {
        runId: request.runId,
        approvalId: request.approvalId,
        decision: request.decision,
        ...(request.decisionNote !== undefined ? { decisionNote: request.decisionNote } : {}),
      }),
      (err) => onStoreError(scope, err),
    );

  const recoverRun = (
    scope: StudioScope,
    request: StudioRecoverRunRequest,
  ): Effect.Effect<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>> =>
    Effect.gen(function* () {
      const runAnswer = yield* runStoreAnswer(store.getRun(scope, request.runId), (err) =>
        onStoreError(scope, err),
      );
      if (!runAnswer.ok) {
        return runAnswer;
      }
      const run = runAnswer.data;
      if (run === undefined || run.chatId !== request.chatId) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "Interrupted task was not found.",
        };
      }
      if (run.status !== "interrupted") {
        return {
          ok: false as const,
          error: "invalid_state" as const,
          message: "Only an interrupted task can be recovered.",
        };
      }
      const originalUserMsg = yield* store
        .getMessage(scope, run.userMessageId)
        .pipe(Effect.orElseSucceed(() => undefined));
      const prompt =
        request.mode === "retry"
          ? (originalUserMsg?.content ?? "Retry the previous request.")
          : "Continue from where the previous interrupted task left off.";

      return yield* startRun(
        scope,
        {
          chatId: run.chatId,
          clientRequestId: request.clientRequestId,
          prompt,
          target: run.target,
          ...(request.mode === "retry" && originalUserMsg !== undefined
            ? { attachments: originalUserMsg.attachments }
            : {}),
        },
        {
          origin: "studio",
          recoveryOfRunId: run.runId,
          resumeGeneration: request.mode === "continue" ? 1 : 0,
          clearDraft: false,
        },
      );
    });

  /**
   * Cancels and forgets all queued, starting, and dispatched runs matching
   * `matchQueued` / `matchActive`. Uses `supervisor.forgetRun` and waits for
   * any in-flight `dispatchRun` gate before returning so callers can safely
   * close the scope SQLite DB immediately afterward.
   */
  const cancelMatchingRuns = (
    matchQueued: (entry: QueuedRunEntry) => boolean,
    matchActive: (entry: ActiveRunEntry) => boolean,
    reason: string,
    finalizeInStore = true,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const toFinalize: Array<{
        readonly scope: StudioScope;
        readonly chatId: string;
        readonly runId: string;
      }> = [];
      const seenFinalizeIds = new Set<string>();
      const queueFinalize = (entry: {
        readonly scope: StudioScope;
        readonly chatId: string;
        readonly runId: string;
      }) => {
        if (finalizeInStore && !seenFinalizeIds.has(entry.runId)) {
          seenFinalizeIds.add(entry.runId);
          toFinalize.push(entry);
        }
      };

      for (const item of scheduler.queuedMatching(matchQueued)) {
        scheduler.removeQueued(item.runId);
        queueFinalize(item);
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
        queueFinalize(item);
      }

      for (const item of scheduler.dispatchingMatching(matchActive)) {
        scheduler.cancelStarting(item.runId);
        dispatchingToAwait.add(item.runId);
        queueFinalize(item);
      }

      // Await all in-flight startup/dispatch fibers BEFORE finalizing in SQLite or
      // returning to callers that may close the DB or trash `workDir`.
      for (const runId of dispatchingToAwait) {
        yield* scheduler.waitForDispatchingToFinish(runId);
      }

      for (const item of toFinalize) {
        yield* finalizeAndEmit(item.scope, item.chatId, {
          runId: item.runId,
          status: "cancelled",
          errorCode: reason,
          errorMessage: null,
        });
      }

      yield* pumpScheduler;
    });

  return {
    startRun,
    cancelRun,
    decideApproval,
    recoverRun,
    pumpScheduler,
    cancelMatchingRuns,
  };
};
