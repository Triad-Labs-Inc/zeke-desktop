import {
  capPermissionMode,
  clampPermissionModeToSupported,
  isTerminalRunStatus,
  type RunTarget,
  type StudioPermissionMode,
  studioProviderPermissionModes,
  type StudioRun,
  type StudioScope,
} from "@zeke/shared";
import { Cause, Effect, type Scope } from "effect";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import { needsPersonForProvider } from "../../studio/providerErrors.ts";
import type {
  CommittedRunEventDetail,
  IsPausedByLimit,
  LimitToSave,
} from "./runnerEventCommitter.ts";
import type {
  EndedProviderLimit,
  StudioStoreError,
  StudioStoreService,
} from "./store/StudioStore.ts";
import type { StudioDispatcher } from "./studioDispatch.ts";
import { scopeKeyOf } from "./studioProjection.ts";
import type { ProviderLimitTiming, StudioProviderLimits } from "./studioProviderLimits.ts";
import { chatKeyOf } from "./studioRunOrder.ts";
import type { QueuedRunEntry, StudioRunScheduler } from "./studioScheduler.ts";
import {
  answersFromPerson,
  beginningOf,
  goOnRequestPrefix,
  hadAgent,
  isCutOffByLimit,
  mayWake,
  keptByStopErrorCode,
  pausedAccessOf,
  pausedRunOf,
} from "./studioWakeRules.ts";

/**
 * Holds what agents started while their AI account is out of usage, and lets
 * it go on by itself afterwards (`studioProviderLimits.ts` says when).
 *
 * A held run is an ordinary queued run the scheduler keeps back, so stopping,
 * settling or deleting its thread ends it like any other, and it is saved
 * (`held_runs`) to wait on after a restart. Work a limit cut off ends as
 * interrupted (`studioProviderLimitErrorCode`) and gets a new run that waits the
 * same way: the only work Studio takes up again by itself. So does a held run
 * that made way for a message of the person's which then failed. Whether a
 * thread has such work is read from its runs each time (`pausedRunOf`).
 *
 * Work goes on with the access of the run that was paused: the person gave it
 * for this very work, which ended at a known point. After a restart that is
 * supervised. No run an agent started begins with more than its thread, or any
 * thread above, is set to by then. What waits is the thread, on its account:
 * where it is in a tree matters only for that, and is looked up as it starts.
 */

export interface StudioLimitHoldsDeps {
  readonly store: StudioStoreService;
  readonly scheduler: StudioRunScheduler;
  readonly limits: StudioProviderLimits;
  readonly dispatcher: Pick<
    StudioDispatcher,
    "startRun" | "requeueRun" | "recordUnstartedRun" | "pumpScheduler"
  >;
  readonly supervisor: Pick<RunnerSupervisorService, "state">;
  readonly serviceScope: Scope.Scope;
  /** Holds off opening, closing and changing scopes (`StudioMailboxDeps`). */
  readonly withScopeLock: <A>(work: Effect.Effect<A>) => Effect.Effect<A>;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  readonly isChatDeleting: (scopeKey: string, chatId: string) => boolean;
  /** Lets the mailbox look at a thread whose messages wait. */
  readonly wakeThread: (scope: StudioScope, chatId: string) => Effect.Effect<void>;
  /** Whether the person's Stop keeps a thread from starting (`StudioMailboxService`). */
  readonly isKeptByStop: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<boolean, StudioStoreError>;
  readonly timing: Pick<ProviderLimitTiming, "elapsed" | "tickMillis" | "retryMillis">;
}

/** A thread that may have paused work, to be looked at once it is free. */
interface PausedThread {
  readonly scope: StudioScope;
  readonly chatId: string;
  /** How often the work could not be queued, and by `timing.elapsed` when to try again. */
  failures: number;
  retryAt: number;
  /** An attempt to queue it is on its way. */
  isStarting: boolean;
}

export const pausedWorkErrorCode = "paused_work_not_started";

/** Failures before a run's agent had anything that say only that the computer was not ready. */
const notReadyErrorCodes: ReadonlySet<string | null> = new Set([
  "runner_unavailable",
  "runner_suspended_or_busy",
]);

/** Whether an agent had anything of paused work, be it in a run of the person's that took it along. */
const hasBegun = (runs: ReadonlyArray<StudioRun>, paused: StudioRun): boolean =>
  runs.slice(runs.indexOf(beginningOf(runs, paused))).some(hadAgent);

type RunFinished = Extract<CommittedRunEventDetail, { readonly kind: "run_finished" }>;

const withAccess = (target: RunTarget, permissionMode: StudioPermissionMode): RunTarget => ({
  ...target,
  options: { ...target.options, permissionMode },
});
const supervised = (target: RunTarget): RunTarget => withAccess(target, "supervised");

const logged = <A>(
  operation: string,
  work: Effect.Effect<A, StudioStoreError>,
): Effect.Effect<A | undefined> =>
  work.pipe(
    Effect.catch((error) =>
      Effect.logError(`Studio could not ${operation}: ${error["_tag"]}`).pipe(Effect.as(undefined)),
    ),
  );

export const makeStudioLimitHolds = (deps: StudioLimitHoldsDeps) => {
  const { store, scheduler, limits, dispatcher, timing } = deps;
  /** What was last saved for each held run (`held_runs`), so only a change is written. */
  const saved = new Map<string, string>();
  /** By `chatKeyOf`. One stays until its work is queued, or nothing is left to do. */
  const paused = new Map<string, PausedThread>();
  const lookAtPaused = (scope: StudioScope, chatId: string): void => {
    paused.set(chatKeyOf({ scopeKey: scopeKeyOf(scope), chatId }), {
      scope,
      chatId,
      failures: 0,
      retryAt: 0,
      isStarting: false,
    });
  };
  /** Whether it only waits for its time: a thread at work tells when it is free. */
  const isReady = ({ scope, chatId, isStarting }: PausedThread): boolean =>
    !isStarting && !scheduler.isChatBusy(scopeKeyOf(scope), chatId);
  /** When the next look is due, by `timing.elapsed`; an older timer that wakes later does nothing. */
  let lookAt: number | null = null;

  const saveHeld: Effect.Effect<void> = Effect.gen(function* () {
    const queued = scheduler.queuedMatching(() => true);
    const queuedIds = new Set(queued.map(({ runId }) => runId));
    for (const runId of Array.from(saved.keys())) {
      if (!queuedIds.has(runId)) saved.delete(runId);
    }
    for (const entry of queued) {
      if (!deps.isScopeOpen(entry.scopeKey)) continue;
      const held = limits.savedFor(entry);
      if (held === null) {
        // It may still wait for a slot or its folder, as any other run does.
        if (!saved.has(entry.runId)) continue;
        const isReleased = yield* logged(
          "note that a thread's limit is over",
          store.releaseHeldRuns(entry.scope, [entry.runId]).pipe(Effect.as(true)),
        );
        if (isReleased === true) saved.delete(entry.runId);
        continue;
      }
      const version = `${held.key}#${held.revision}`;
      if (saved.get(entry.runId) === version) continue;
      const isSaved = yield* logged(
        "save a waiting thread",
        store.holdRuns(entry.scope, [entry.runId], held.limit).pipe(Effect.as(true)),
      );
      if (isSaved === true) saved.set(entry.runId, version);
    }
  });

  /** The limits that ended while the app runs, for a workspace that opens only later. */
  const ended = new Map<string, EndedProviderLimit>();
  const forgetIn = (scope: StudioScope, over: Iterable<EndedProviderLimit>): Effect.Effect<void> =>
    Effect.forEach(
      over,
      (limit) => logged("forget a limit that is over", store.forgetCutOffLimit(scope, limit)),
      { discard: true },
    );
  /** Work that is not queued yet has only what was saved as the limit cut it off. */
  const forgetEndedLimits: Effect.Effect<void> = Effect.suspend(() => {
    const over = limits.takeEnded();
    for (const { at, ...about } of over) ended.set(JSON.stringify(about), { ...about, at });
    const scopes = new Map(
      Array.from(paused.values()).flatMap(({ scope }) =>
        // Writing to one that was closed would open it again, or bring back what was deleted.
        deps.isScopeOpen(scopeKeyOf(scope)) ? [[scopeKeyOf(scope), scope] as const] : [],
      ),
    );
    return over.length === 0
      ? Effect.void
      : Effect.forEach(scopes.values(), (scope) => forgetIn(scope, over), { discard: true });
  });

  const look: Effect.Effect<void> = Effect.suspend(() => {
    lookAt = null;
    // The runner refuses work until the computer is fully awake; its return is told apart.
    return deps.supervisor.state().suspended ? scheduleLook : dispatcher.pumpScheduler;
  });

  const scheduleLook: Effect.Effect<void> = Effect.suspend(() => {
    const { tickMillis } = timing;
    const retries = Array.from(paused.values())
      .filter(isReady)
      .map(({ retryAt }) => {
        const left = retryAt - timing.elapsed();
        // One that is overdue was told to come later, so it is not asked again at once.
        return left > 0 ? Math.min(tickMillis, left) : tickMillis;
      });
    const next = limits.nextLookMillis(scheduler.queuedMatching(() => true));
    const looks = next === null ? retries : [...retries, next];
    if (looks.length === 0 && !deps.supervisor.state().suspended) return Effect.void;
    const millis = deps.supervisor.state().suspended ? timing.tickMillis : Math.min(...looks);
    const due = timing.elapsed() + millis;
    if (lookAt !== null && lookAt <= due) return Effect.void;
    lookAt = due;
    return Effect.sleep(millis).pipe(
      Effect.andThen(Effect.suspend(() => (lookAt === due ? look : Effect.void))),
      Effect.catchCause((cause) => Effect.logError("Studio could not look at its limits", cause)),
      Effect.forkIn(deps.serviceScope),
      Effect.asVoid,
    );
  });

  /** The target with no more access than its thread, and every one above, are set to now. */
  const narrowed = (
    scope: StudioScope,
    chatId: string,
    target: RunTarget,
  ): Effect.Effect<RunTarget, StudioStoreError> =>
    Effect.gen(function* () {
      const chat = yield* store.getChat(scope, chatId);
      const above = yield* store.listChatAncestors(scope, chatId);
      const asked = target.options.permissionMode;
      const capped = [chat, ...above].reduce(
        (mode, each) =>
          each?.lastTarget == null
            ? mode
            : capPermissionMode(mode, each.lastTarget.options.permissionMode),
        asked,
      );
      return capped === asked
        ? target
        : withAccess(
            target,
            clampPermissionModeToSupported(capped, studioProviderPermissionModes[target.provider]),
          );
    });

  /**
   * Leaves paused work to the person, by a run that says why. It is over with that, so the window
   * and the threads around it hear of an interrupted thread, and no more that it goes on by itself.
   */
  const askForPerson = (
    scope: StudioScope,
    chatId: string,
    target: RunTarget,
    errorMessage: string,
  ): Effect.Effect<"done" | "failed"> =>
    dispatcher
      .recordUnstartedRun(scope, { chatId, target, errorCode: pausedWorkErrorCode, errorMessage })
      .pipe(Effect.map((isAsked) => (isAsked ? "done" : "failed")));

  /**
   * Queues what a thread that is free is to go on with, from what is saved by
   * now: much may have come in between. The request ID is that of the thread's
   * last run, so nothing gets two that go on from it.
   */
  const goOn = ({
    scope,
    chatId,
    failures,
  }: PausedThread): Effect.Effect<"done" | "later" | "failed", StudioStoreError> =>
    Effect.gen(function* () {
      const scopeKey = scopeKeyOf(scope);
      if (!deps.isScopeOpen(scopeKey)) return "done";
      if (
        deps.isChatDeleting(scopeKey, chatId) ||
        deps.supervisor.state().phase === "shutting_down" ||
        scheduler.isChatBusy(scopeKey, chatId)
      ) {
        return "later";
      }
      const chat = yield* store.getChat(scope, chatId);
      if (chat === undefined || chat.deletedAt !== null || chat.status !== "active") return "done";
      const runs = yield* store.listRuns(scope, chatId);
      // One that is saved and not queued yet.
      if (runs.some(({ status }) => !isTerminalRunStatus(status))) return "later";
      const run = pausedRunOf(runs);
      const last = runs.at(-1);
      if (run === null || last === undefined) return "done";
      // Looked at again until they go on there or above it, for only that takes the Stop back.
      if (yield* deps.isKeptByStop(scope, chatId)) return "later";
      const pending = yield* store.listPendingThreadMessages(scope, chatId);
      if (answersFromPerson(pending).length > 0) {
        // The person's words never wait for a limit, so the mailbox starts a run of theirs.
        yield* deps.wakeThread(scope, chatId);
        return "later";
      }
      const target = yield* narrowed(
        scope,
        chatId,
        withAccess(run.target, pausedAccessOf(runs, run)),
      );
      if (failures >= timing.retryMillis.length || (pending.length === 0 && !hasBegun(runs, run))) {
        return yield* askForPerson(
          scope,
          chatId,
          target,
          "Zeke could not go on with this thread after the usage limit.",
        );
      }
      const started = yield* dispatcher.startRun(
        scope,
        { chatId, clientRequestId: `${goOnRequestPrefix}${last.runId}`, prompt: "", target },
        {
          origin: "delegation",
          isFromPerson: false,
          isFirst: true,
          parentRunId: run.parentRunId,
          recoveryOfRunId: run.runId,
          clearDraft: false,
        },
      );
      if (started.ok) return "done";
      yield* Effect.logWarning(`Studio could not go on with a thread: ${started.error}`);
      // Another try helps only against a failing disk, not when its agent was disconnected, say.
      return started.error === "storage_error"
        ? "failed"
        : yield* askForPerson(scope, chatId, target, started.message);
    });

  /** Goes on with what is due in threads that are free. */
  const goOnWithDue: Effect.Effect<void> = Effect.suspend(() => {
    const due = Array.from(paused).filter(
      ([, item]) => isReady(item) && item.retryAt <= timing.elapsed(),
    );
    return Effect.forEach(
      due,
      ([key, item]) => {
        item.isStarting = true;
        return deps
          .withScopeLock(
            Effect.suspend(() =>
              // Something else may have taken its place while it waited for the lock.
              paused.get(key) === item
                ? logged("go on with a thread", goOn(item))
                : Effect.succeed("later" as const),
            ),
          )
          .pipe(
            // Left as starting, it would keep every sign-out of a tool waiting for good.
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logError("Studio could not go on with a thread", cause).pipe(
                    Effect.as("failed" as const),
                  ),
            ),
            Effect.flatMap((outcome = "failed") => {
              item.isStarting = false;
              if (paused.get(key) !== item) return Effect.void;
              if (outcome === "done") {
                paused.delete(key);
              } else if (outcome === "failed") {
                const { retryMillis } = timing;
                item.retryAt =
                  timing.elapsed() + (retryMillis[item.failures] ?? retryMillis.at(-1) ?? 0);
                item.failures += 1;
              }
              return scheduleLook;
            }),
            Effect.forkIn(deps.serviceScope),
          );
      },
      { discard: true },
    );
  });

  return {
    /** {@link IsPausedByLimit}. Not for a failure that only the person can put right. */
    isPaused: ((runId, end) =>
      scheduler.isFromPerson(runId) === false &&
      (end.hasLimit ||
        (limits.mayTestAgain(runId) &&
          end.errorCode?.startsWith("provider_") !== true &&
          !needsPersonForProvider(end.errorMessage ?? "")))) satisfies IsPausedByLimit,

    /** {@link LimitToSave} */
    limitToSave: ((scope, { runId, chatId, target }, limit) =>
      limits.savedForHit(
        { runId, scopeKey: scopeKeyOf(scope), chatId, target, isFromPerson: false },
        limit,
      )) satisfies LimitToSave,

    /** The same for a run whose start failed, so no agent had it. */
    isPausedBeforeStart: (end: {
      readonly runId: string;
      readonly errorCode: string | null;
    }): boolean =>
      notReadyErrorCodes.has(end.errorCode) &&
      scheduler.isFromPerson(end.runId) === false &&
      limits.mayTestAgain(end.runId),

    /** Told as soon as a run's end is saved, before its slot frees. */
    runEnded: (scope: StudioScope, { run, limit }: RunFinished): void => {
      const { runId, chatId, target } = run;
      const scopeKey = scopeKeyOf(scope);
      const isFromPerson = scheduler.isFromPerson(runId) ?? run.origin !== "delegation";
      const limited = { runId, scopeKey, chatId, target, isFromPerson };
      const isCutOff = isCutOffByLimit(run);
      if (limit !== undefined) {
        limits.hit(limited, limit);
      } else if (isCutOff && limits.isTrying(runId)) {
        limits.testFailed(limited);
      } else {
        limits.ended(limited, {
          isCompleted: run.status === "completed",
          didReachAgent: hadAgent(run) && run.status !== "cancelled",
        });
      }
      // A message that came to nothing may leave paused work to go on with, and so does a run that
      // was to go on with it when the person stopped the thread's tree before it began.
      const mayLeaveWork = isFromPerson
        ? run.status !== "completed"
        : run.errorCode === keptByStopErrorCode;
      if (isCutOff || (mayLeaveWork && !paused.has(chatKeyOf(limited)))) {
        lookAtPaused(scope, chatId);
      }
    },

    /** Whether a queued run that makes way for the person waits for a limit, or goes on after one. */
    isPausedWork: (entry: QueuedRunEntry): Effect.Effect<boolean> =>
      entry.isFromPerson
        ? Effect.succeed(false)
        : limits.heldBy(entry) !== null
          ? Effect.succeed(true)
          : store.getRun(entry.scope, entry.runId).pipe(
              Effect.map((run) => run?.clientRequestId.startsWith(goOnRequestPrefix) === true),
              Effect.orElseSucceed(() => true),
            ),

    /**
     * What a run may start with now, `null` when that could not be read or
     * saved. One nobody chose the access of may have waited long since it was
     * read, for whatever reason, also when it brings an answer of the person's.
     */
    narrowedTarget: (entry: QueuedRunEntry): Effect.Effect<RunTarget | null> =>
      entry.origin !== "delegation"
        ? Effect.succeed(entry.target)
        : Effect.gen(function* () {
            const target = yield* narrowed(entry.scope, entry.chatId, entry.target);
            if (target !== entry.target) {
              yield* store.updateRunTarget(entry.scope, entry.runId, target, {
                keepLastTarget: true,
              });
            }
            return target;
          }).pipe(Effect.orElseSucceed(() => null)),

    /** Looks at a thread that has paused work again, unless it is already to. */
    goOnWithPaused: (scope: StudioScope, chatId: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (paused.has(chatKeyOf({ scopeKey: scopeKeyOf(scope), chatId }))) return Effect.void;
        lookAtPaused(scope, chatId);
        return goOnWithDue;
      }),

    /** An agent said or did something, which its account's limit would not let it. */
    agentAnswered: (runId: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (!limits.isTrying(runId)) return Effect.void;
        limits.answered(runId);
        return dispatcher.pumpScheduler;
      }),

    /** The queue was looked through: saves who waits, and looks again in time. */
    pumped: Effect.suspend(() => {
      limits.forgetEnded(scheduler.queuedMatching(() => true));
      return forgetEndedLimits.pipe(
        Effect.andThen(goOnWithDue),
        Effect.andThen(saveHeld),
        Effect.andThen(scheduleLook),
      );
    }),

    /** Whether a queued run stays queued when the app closes. */
    staysQueued: (entry: QueuedRunEntry): boolean =>
      saved.has(entry.runId) &&
      limits.heldBy(entry) !== null &&
      mayWake(entry.target.provider, false),

    /** Paused work is read again from what is saved once the workspace opens. */
    scopeClosed: (scope: StudioScope): void => {
      for (const [key, item] of Array.from(paused)) {
        if (scopeKeyOf(item.scope) === scopeKeyOf(scope)) paused.delete(key);
      }
    },

    /** Takes up what waited when the scope was last open. Call it holding the scope lock. */
    scopeOpened: (scope: StudioScope): Effect.Effect<void> =>
      Effect.gen(function* () {
        const scopeKey = scopeKeyOf(scope);
        for (const [key, item] of Array.from(paused)) {
          if (scopeKeyOf(item.scope) === scopeKey) paused.delete(key);
        }
        yield* forgetIn(scope, ended.values());
        const supervise = (run: StudioRun) =>
          store.updateRunTarget(scope, run.runId, supervised(run.target), { keepLastTarget: true });
        const held = (yield* logged("read waiting threads", store.listHeldRuns(scope))) ?? [];
        for (const { run, limit } of held) {
          limits.restore(limit, { scopeKey, chatId: run.chatId });
          saved.set(run.runId, "");
          if (run.recoveryOfRunId === null && run.target.options.permissionMode !== "full_access") {
            yield* dispatcher.requeueRun(scope, run);
            continue;
          }
          // Restored recovery runs and Full access runs narrow to `supervised` across restart/upgrade
          // so expanded Full access never runs unattended without fresh consent.
          yield* logged("save a waiting thread", supervise(run));
          yield* dispatcher.requeueRun(scope, { ...run, target: supervised(run.target) });
        }
        const cutOff = (yield* logged("read paused threads", store.listCutOffChats(scope))) ?? [];
        for (const chatId of cutOff) {
          yield* logged(
            "read a paused thread",
            Effect.gen(function* () {
              const run = pausedRunOf(yield* store.listRuns(scope, chatId));
              if (run === null) return;
              if (!mayWake(run.target.provider, false)) {
                yield* askForPerson(
                  scope,
                  chatId,
                  supervised(run.target),
                  "Antigravity had reached its usage limit. It goes on from here only when you say so.",
                );
                return;
              }
              yield* supervise(run);
              const limit = yield* store.getCutOffLimit(scope, run.runId);
              if (limit !== undefined) limits.restore(limit, { scopeKey, chatId });
              limits.rest({ scopeKey, chatId });
              lookAtPaused(scope, chatId);
            }),
          );
        }
        if (held.length + cutOff.length > 0) yield* dispatcher.pumpScheduler;
      }),

    /** Whether paused work is being queued right now, which it is holding the scope lock. */
    isQueueingPaused: (): boolean => Array.from(paused.values()).some((item) => item.isStarting),

    /** The person wants a held run to go now. `false` when it does not wait for a limit. */
    tryNow: (scope: StudioScope, runId: string): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        const scopeKey = scopeKeyOf(scope);
        const [entry] = scheduler.queuedMatching(
          (item) => item.runId === runId && item.scopeKey === scopeKey,
        );
        return entry === undefined || !limits.tryNow(entry)
          ? Effect.succeed(false)
          : dispatcher.pumpScheduler.pipe(Effect.as(true));
      }),
  };
};

export type StudioLimitHolds = ReturnType<typeof makeStudioLimitHolds>;
