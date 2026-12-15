import {
  isTerminalRunStatus,
  type StudioActivityItem,
  type StudioAttachmentRef,
  type StudioRunOrigin,
  type StudioScope,
} from "@zeke/shared";
import { Effect, type Scope } from "effect";
import type {
  StudioAnswer,
  StudioRecoverRunRequest,
  StudioStartRunRequest,
} from "../../studioIpc.ts";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import { finalizeRunInStore } from "./runnerEventCommitter.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioStoreError } from "./store/studioStoreErrors.ts";
import {
  buildCrossProviderContextHandoff,
  type CrossProviderContextHandoffInput,
  quoteSlashCommands,
} from "./studioContextHandoff.ts";
import { resolveContainedInputAttachment } from "./studioPathContainment.ts";
import { extractActivitiesForRun, runStoreAnswer } from "./studioProjection.ts";
import type { ActiveRunEntry, QueuedRunEntry, StudioRunScheduler } from "./studioScheduler.ts";

export {
  buildCrossProviderContextHandoff,
  type CrossProviderContextHandoffInput,
  quoteSlashCommands,
};

/**
 * Queued run dispatch and cancellation helpers extracted from `Studio.ts` to
 * keep the orchestrator focused and comfortably below 1,000 lines.
 */

export interface StudioDispatchDeps {
  readonly store: StudioStoreService;
  readonly supervisor: Pick<
    RunnerSupervisorService,
    "start" | "waitUntilReady" | "dispatchRun" | "forgetRun"
  >;
  readonly scheduler: StudioRunScheduler;
  readonly serviceScope: Scope.Scope;
  readonly knownOpenScopes: ReadonlyMap<string, StudioScope>;
  readonly isChatDeleting?: (scopeKey: string, chatId: string) => boolean;
  readonly emitVisibleOrBackground: (
    scope: StudioScope,
    chatId: string | null,
  ) => Effect.Effect<void>;
}

const nowIso = () => new Date().toISOString();
const maxHandoffActivityRuns = 12;
const maxHandoffActivityEventsPerRun = 24;

/**
 * Formats the prompt delivered to local CLI provider adapters so attached
 * private files copied into the chat's sibling `inputs/` directory reach
 * every provider (Claude Code, Codex, Antigravity) with verified read-only
 * paths while keeping `messages.content` clean in SQLite.
 */
export const formatPromptWithAttachments = (
  prompt: string,
  inputsDir: string,
  attachments: ReadonlyArray<StudioAttachmentRef> | undefined,
): string => {
  if (attachments === undefined || attachments.length === 0) {
    return prompt;
  }
  const lines: Array<string> = [];
  for (const att of attachments) {
    const verifiedPath = resolveContainedInputAttachment(inputsDir, att.relativePath);
    if (verifiedPath !== null) {
      lines.push(`- ${att.name} (${att.mimeType}, ${att.sizeBytes} bytes): ${verifiedPath}`);
    }
  }
  if (lines.length === 0) {
    return prompt;
  }
  return [
    "Attached private files (read-only copies in inputs/):",
    ...lines,
    "",
    "User request:",
    prompt,
  ].join("\n");
};

export const makeStudioDispatcher = (deps: StudioDispatchDeps) => {
  const {
    store,
    supervisor,
    scheduler,
    serviceScope,
    knownOpenScopes,
    isChatDeleting,
    emitVisibleOrBackground,
  } = deps;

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
        isChatDeleting?.(entry.scopeKey, entry.chatId) === true ||
        !scheduler.isStillStarting(entry.runId) ||
        !knownOpenScopes.has(entry.scopeKey)
      ) {
        yield* abortBeforeDispatch(entry, "chat_unavailable");
        return;
      }

      // Read sessions, runs, and messages together after runner startup so sessions retired
      // during `waitUntilReady` are never reused and handoff never pairs empty runs with messages.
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

      const historySnapshot = yield* Effect.all([
        store.listRunsForChat(entry.scope, entry.chatId),
        store.listMessages(entry.scope, entry.chatId),
      ]).pipe(Effect.orElseSucceed(() => null));

      const activitiesByRun: Record<string, ReadonlyArray<StudioActivityItem>> = {};
      const artifactsByRun: Record<string, Array<string>> = {};
      if (historySnapshot !== null) {
        const [chatRuns] = historySnapshot;
        const currentRunIdx = chatRuns.findIndex((r) => r.runId === entry.runId);
        const priorTerminalRuns = (currentRunIdx >= 0 ? chatRuns.slice(0, currentRunIdx) : chatRuns)
          .filter((r) => r.runId !== entry.runId && isTerminalRunStatus(r.status))
          .slice(-maxHandoffActivityRuns);

        if (priorTerminalRuns.length > 0) {
          for (const run of priorTerminalRuns) {
            const events = yield* store
              .listRecentRunEventsByKind(
                entry.scope,
                run.runId,
                "activity",
                maxHandoffActivityEventsPerRun,
              )
              .pipe(Effect.orElseSucceed(() => [] as const));
            const activities = extractActivitiesForRun(events);
            if (activities.length > 0) {
              activitiesByRun[run.runId] = activities;
            }
          }

          const artifactSnapshot = yield* Effect.all([
            store.listArtifacts(entry.scope, entry.chatId),
            store.listArtifactVersionsForChat(entry.scope, entry.chatId),
          ]).pipe(Effect.orElseSucceed(() => null));
          if (artifactSnapshot !== null) {
            const [artifacts, versions] = artifactSnapshot;
            const artifactNameById = new Map(
              artifacts.map((art) => [art.artifactId, art.relativePath || art.displayName]),
            );
            for (const version of versions) {
              if (version.runId === null) {
                continue;
              }
              const name = artifactNameById.get(version.artifactId);
              if (name === undefined) {
                continue;
              }
              const label = `${name} (v${version.versionNumber})`;
              const list = artifactsByRun[version.runId];
              if (list !== undefined) {
                list.push(label);
              } else {
                artifactsByRun[version.runId] = [label];
              }
            }
          }
        }
      }

      const handoffContext =
        historySnapshot !== null
          ? buildCrossProviderContextHandoff({
              currentRunId: entry.runId,
              reusableProviderSessionId: reusable?.providerSessionId ?? null,
              runs: historySnapshot[0],
              messages: historySnapshot[1],
              activitiesByRun,
              artifactsByRun,
            })
          : null;
      const promptWithAttachments = formatPromptWithAttachments(
        entry.prompt,
        entry.inputsDir,
        entry.attachments,
      );
      const dispatchPrompt =
        handoffContext !== null
          ? `${handoffContext}\n\nCurrent user request:\n${promptWithAttachments}`
          : promptWithAttachments;
      // Pre-build a full recovery prompt when attempting a native session resume so that
      // if the adapter's resume call fails and falls back to a fresh native session,
      // the turn still runs with complete prior conversation context.
      const fallbackHandoff =
        reusable !== undefined && historySnapshot !== null
          ? buildCrossProviderContextHandoff({
              currentRunId: entry.runId,
              reusableProviderSessionId: null,
              runs: historySnapshot[0],
              messages: historySnapshot[1],
              activitiesByRun,
              artifactsByRun,
            })
          : null;
      const fallbackPrompt =
        fallbackHandoff !== null && fallbackHandoff !== handoffContext
          ? `${fallbackHandoff}\n\nCurrent user request:\n${promptWithAttachments}`
          : null;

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
          prompt: dispatchPrompt,
          ...(fallbackPrompt !== null ? { fallbackPrompt } : {}),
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

export interface PreparedRecoveryRun {
  readonly startRequest: StudioStartRunRequest;
  readonly extra: {
    readonly origin: StudioRunOrigin;
    readonly recoveryOfRunId: string;
    readonly resumeGeneration: number;
    readonly clearDraft: boolean;
  };
}

export const prepareRecoveryRunInput = (
  store: StudioStoreService,
  scope: StudioScope,
  request: StudioRecoverRunRequest,
  onStoreError: (error: StudioStoreError) => void,
): Effect.Effect<StudioAnswer<PreparedRecoveryRun>> =>
  Effect.gen(function* () {
    const runAnswer = yield* runStoreAnswer(store.getRun(scope, request.runId), onStoreError);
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
    const messages = yield* store
      .listMessages(scope, run.chatId)
      .pipe(Effect.orElseSucceed(() => [] as const));
    const originalUserMsg = messages.find((m) => m.messageId === run.userMessageId);
    const prompt =
      request.mode === "retry"
        ? (originalUserMsg?.content ?? "Retry the previous request.")
        : "Continue from where the previous interrupted task left off.";
    return {
      ok: true as const,
      data: {
        startRequest: {
          accountId: request.accountId,
          workspaceId: request.workspaceId,
          chatId: run.chatId,
          clientRequestId: request.clientRequestId,
          prompt,
          target: run.target,
          ...(originalUserMsg !== undefined && request.mode === "retry"
            ? { attachments: originalUserMsg.attachments }
            : {}),
        },
        extra: {
          origin: "studio",
          recoveryOfRunId: run.runId,
          resumeGeneration: request.mode === "continue" ? 1 : 0,
          clearDraft: false,
        },
      },
    };
  });
