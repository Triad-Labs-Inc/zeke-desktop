import {
  capPermissionMode,
  isTerminalRunStatus,
  type RunTarget,
  type StudioPermissionMode,
  type StudioProvider,
  type StudioRun,
  type StudioThreadMessage,
} from "@zeke/shared";
import {
  isThreadMessageFromPerson,
  studioProviderLimitErrorCode,
  studioUserStopErrorCode,
} from "@zeke/shared/studioState";
import {
  chatArchivedErrorCode,
  nothingToDeliverErrorCode,
  studioSpentWakeErrorCodes,
} from "@zeke/shared/studioThreadProgress";
export {
  joinedByMessageErrorCode,
  keptByStopErrorCode,
  nothingToDeliverErrorCode,
} from "@zeke/shared/studioThreadProgress";

/**
 * When a thread may be woken for messages from other threads, on what, and
 * what its next run is told about the ones before it. All read from the
 * thread's saved runs, oldest first, so the answers hold across a restart.
 *
 * Everything here turns on one question, `hadAgent`. A run without one did
 * nothing: its messages went back, its model and access were never used, and
 * stopping it stopped no work, so the rules look past it, all but `isStoppedAtRest`.
 */

/**
 * Whether an agent may have worked in a run: its prompt left for one, or the
 * app went away before anybody could tell. The store clears `startedAt` when a
 * run is known to have ended before that (`neverReachedAgent`).
 */
export const hadAgent = (run: Pick<StudioRun, "startedAt">): boolean => run.startedAt !== null;

export const maxFailedWakes = 3;

export const messagesWaitingErrorCode = "thread_messages_waiting";
export const scopeClosedErrorCode = "scope_closed";
export const deleteFailedErrorCode = "delete_failed";

/** Ends of a wake that say nothing about the thread: the app went away, or its deletion failed. */
const uncountedWakeEnds: ReadonlySet<string> = new Set([
  "app_shutdown",
  "runner_shutting_down",
  deleteFailedErrorCode,
  scopeClosedErrorCode,
]);
/** Interrupted before the agent had its prompt, so there is no work to wait for the person with. */
const retriedInterruptions: ReadonlySet<string> = new Set([
  ...uncountedWakeEnds,
  "app_restarted",
  "runner_suspended_or_busy",
  "storage_error",
]);

/**
 * Stopped on purpose, as against a run Studio ended for reasons of its own.
 * Stops saved before they had a code of their own have none.
 */
export const isStopped = (run: Pick<StudioRun, "status" | "errorCode">): boolean =>
  run.errorCode === studioUserStopErrorCode ||
  (run.status === "cancelled" && run.errorCode === null);

/**
 * Whether a run says that its thread was stopped while no agent was at work: a
 * wake stopped in the queue, or what `stopThreads` saves for a thread at rest. It
 * did nothing, but unlike other runs without an agent the rules may not look past it.
 */
const isStoppedAtRest = (run: StudioRun): boolean =>
  !hadAgent(run) && run.origin === "delegation" && isStopped(run);

/** Whether a message was stopped before its agent got anything, so it leaves no trace. */
export const isTakenBack = (run: StudioRun): boolean => !hadAgent(run) && isStopped(run);

/**
 * Whether a thread on this harness may start without the person around.
 * Google's terms leave no room for unattended runs on a personal login, so an
 * Antigravity thread needs a message from the person, somewhere in its tree or
 * the one it came from, since the app started.
 */
export const mayWake = (provider: StudioProvider, personSpokeInTree: boolean): boolean =>
  provider !== "antigravity" || personSpokeInTree;

/**
 * What a thread's runs say about waking it. Wakes that never had an agent are
 * looked past, and counted: from the database, so a wake that brings the app
 * down is not tried at every start.
 */
export const readWakeHistory = (
  runs: ReadonlyArray<StudioRun>,
): {
  /** The interruption only the person may go on from. */
  readonly interrupted: StudioRun | null;
  /**
   * The interrupted run the next one goes on from: that one, or the one the
   * person already chose to go on from when that failed before its agent had
   * anything. Until an agent did, the next try is still theirs to have
   * supervised.
   */
  readonly goesOnFrom: string | null;
  /**
   * The next wake may not have the access the thread had: that was cut off, and
   * the person has not given it again. Stopping the thread since is no consent.
   */
  readonly needsLeastAccess: boolean;
  readonly failedWakes: number;
} => {
  let failedWakes = 0;
  let goesOnFrom: string | null = null;
  /** The app went away while it was going on, so the person has to say so again. */
  let isAskCutShort = false;
  const newestFirst = runs.toReversed();
  for (const [index, run] of newestFirst.entries()) {
    const isInterrupted = run.status === "interrupted";
    if (goesOnFrom !== null && (hadAgent(run) || isInterrupted)) break;
    if (hadAgent(run)) {
      const interrupted = isInterrupted ? run : null;
      const goesOn = interrupted?.runId ?? null;
      return { interrupted, goesOnFrom: goesOn, needsLeastAccess: goesOn !== null, failedWakes };
    }
    if (isStoppedAtRest(run)) {
      // Whatever was cut off before is over, so nothing waits for the person any more.
      const worked = newestFirst.slice(index).find(hadAgent);
      const needsLeastAccess = goesOnFrom !== null || worked?.status === "interrupted";
      return { interrupted: null, goesOnFrom, needsLeastAccess, failedWakes };
    }
    const code = run.errorCode ?? "";
    const isWake = run.origin === "delegation";
    if (isInterrupted && !(isWake && retriedInterruptions.has(code))) {
      return { interrupted: run, goesOnFrom: run.runId, needsLeastAccess: true, failedWakes };
    }
    if (!isWake || !(run.status === "failed" || isInterrupted)) continue;
    // Tries before the person chose to go on say nothing about the ones since.
    if (goesOnFrom !== null && run.recoveryOfRunId !== goesOnFrom) break;
    if (!uncountedWakeEnds.has(code)) {
      failedWakes += 1;
    }
    if (run.recoveryOfRunId === null) continue;
    if (isInterrupted) {
      isAskCutShort = true;
    } else if (!isAskCutShort) {
      goesOnFrom = run.recoveryOfRunId;
    }
  }
  return {
    interrupted: null,
    goesOnFrom,
    needsLeastAccess: goesOnFrom !== null,
    failedWakes,
  };
};

/** The person's own among what waits for a thread. A run woken for any of them is theirs, not another agent's. */
export const answersFromPerson = (
  pending: ReadonlyArray<StudioThreadMessage>,
): ReadonlyArray<StudioThreadMessage> =>
  pending.filter((message) => message.kind === "answer" && isThreadMessageFromPerson(message));

/**
 * Whether the person answered after an interruption. That is them going on in the
 * thread, as with Continue. An answer from before must not take up interrupted work
 * by itself when the app starts.
 */
export const hasAnswerSince = (
  interrupted: Pick<StudioRun, "finishedAt">,
  /** {@link answersFromPerson} */
  answers: ReadonlyArray<StudioThreadMessage>,
): boolean => {
  const { finishedAt } = interrupted;
  return (
    finishedAt !== null &&
    answers.some(({ createdAt }) => Date.parse(createdAt) > Date.parse(finishedAt))
  );
};

/**
 * Where the work a run stands for began: the last run before it, or itself,
 * that had an agent, or the first that was to have one.
 */
export const beginningOf = (runs: ReadonlyArray<StudioRun>, run: StudioRun): StudioRun => {
  const before = runs.find(({ runId }) => runId === run.recoveryOfRunId);
  return hadAgent(run) || before === undefined ? run : beginningOf(runs, before);
};

const runsBefore = (runs: ReadonlyArray<StudioRun>, runId: string): ReadonlyArray<StudioRun> => {
  const at = runs.findIndex((run) => run.runId === runId);
  return runs.slice(0, Math.max(0, at)).toReversed();
};

/**
 * The runs whose messages the next one is told of again: those it goes on
 * from after an interruption, and those right before it that ended without a
 * word, unless they were stopped on purpose. Their agent may have read them, so
 * they stay delivered and wake nobody, but nothing in the conversation says
 * what they were. A run of the person's that failed while other work was paused
 * may have taken that work's messages, so those are told again whatever it said.
 */
export const unansweredRunsBefore = (
  runs: ReadonlyArray<StudioRun>,
  runId: string,
): ReadonlySet<string> => {
  const byId = new Map(runs.map((run) => [run.runId, run]));
  const found = new Set<string>();
  const goesOnFrom = byId.get(runId)?.recoveryOfRunId ?? null;
  let recovered = goesOnFrom;
  while (recovered !== null && !found.has(recovered)) {
    found.add(recovered);
    recovered = byId.get(recovered)?.recoveryOfRunId ?? null;
  }
  const earlier = runsBefore(runs, runId);
  const paused = pausedRunOf(earlier.toReversed());
  const pausedAt =
    paused !== null && paused.runId === goesOnFrom ? beginningOf(runs, paused) : undefined;
  let isSincePaused = pausedAt !== undefined;
  for (const run of earlier) {
    if (run === pausedAt) isSincePaused = false;
    if (isStoppedAtRest(run)) break;
    if (!hadAgent(run)) continue;
    const hasSpoken = run.assistantMessageId !== null && !isSincePaused;
    if (run.status === "completed" || hasSpoken || isStopped(run)) {
      break;
    }
    found.add(run.runId);
  }
  return found;
};

/** Whether its account's usage limit cut a run off, which Studio goes on with by itself. */
export const isCutOffByLimit = (run: Pick<StudioRun, "status" | "errorCode">): boolean =>
  run.status === "interrupted" && run.errorCode === studioProviderLimitErrorCode;

/** Starts the request ID of runs Studio queues by itself to go on after a usage limit. */
export const goOnRequestPrefix = "limit:";
const isGoingOn = ({ clientRequestId }: Pick<StudioRun, "clientRequestId">): boolean =>
  clientRequestId.startsWith(goOnRequestPrefix);

const endedAt = ({ finishedAt }: Pick<StudioRun, "finishedAt">): number =>
  finishedAt === null ? Number.POSITIVE_INFINITY : Date.parse(finishedAt);

/**
 * The work a usage limit paused in a thread and that is still to do, by the run
 * that was cut off, or that waited and made way for the person. What they say
 * there meanwhile takes its place only once it comes to something: a message
 * that failed changes nothing. This is all there is to know of paused work, so
 * it is read from the saved runs whenever it matters, and kept nowhere else.
 */
export const pausedRunOf = (runs: ReadonlyArray<StudioRun>): StudioRun | null => {
  const at = runs.findLastIndex(isCutOffByLimit);
  const paused = runs[at];
  if (paused === undefined) return null;
  const isOver = runs.slice(at + 1).some((run, index, since) => {
    // The person put the thread away, whatever it was at.
    if (run.errorCode === chatArchivedErrorCode) return true;
    // A message taken back while that work still went on says nothing about it.
    if (endedAt(run) < endedAt(paused)) return false;
    if (studioSpentWakeErrorCodes.some((code) => code === run.errorCode)) {
      // A Stop may have kept that work from going on. But with nothing left to tell its agent
      // it is over, or it would be tried again at once, for ever.
      return isGoingOn(run) && run.errorCode === nothingToDeliverErrorCode;
    }
    if (run.status === "interrupted") {
      // The thread asks for the person, unless their next message was waiting already.
      const next = since[index + 1];
      return next === undefined || Date.parse(next.createdAt) > endedAt(run);
    }
    const cameToNothing =
      run.status === "failed" || (run.status === "cancelled" && !isStopped(run));
    // When that work itself fails, it is over like any other.
    return !cameToNothing || isGoingOn(run);
  });
  return isOver ? null : paused;
};

/**
 * Whether a run is to go on with paused work that is over by now: an agent stopped the
 * thread in the moment between looking at that work and queueing this run.
 */
export const isGoingOnForNothing = (runs: ReadonlyArray<StudioRun>, runId: string): boolean => {
  const at = runs.findIndex((run) => run.runId === runId);
  const run = runs[at];
  return run !== undefined && isGoingOn(run) && pausedRunOf(runs.slice(0, at)) === null;
};

/** What paused work may go on with: what it had, unless the thread was interrupted since. */
export const pausedAccessOf = (
  runs: ReadonlyArray<StudioRun>,
  /** {@link pausedRunOf} */
  paused: StudioRun,
): StudioPermissionMode =>
  runs.slice(runs.indexOf(paused) + 1).some(({ status }) => status === "interrupted")
    ? "supervised"
    : paused.target.options.permissionMode;

/**
 * Whether a run goes on with work a usage limit cut off, however many tries
 * that never had an agent came between.
 */
export const isAfterLimit = (runs: ReadonlyArray<StudioRun>, runId: string): boolean => {
  const own = runs.find((run) => run.runId === runId);
  const goesOnFrom = runs.find((run) => run.runId === own?.recoveryOfRunId);
  if (goesOnFrom === undefined) return false;
  const began = beginningOf(runs, goesOnFrom);
  return isCutOffByLimit(began) && hadAgent(began);
};

/**
 * The run that says the thread's work was stopped on purpose, when the person has
 * not been heard since: only other threads' messages have started runs after it.
 * Who stopped it, the person or the thread above, is the store's to know (`whoStopped`).
 */
export const lastWordStop = (
  runs: ReadonlyArray<StudioRun>,
  runId: string,
  /** Runs that took a message of the person's, such as an answer. */
  runsHearingPerson: ReadonlySet<string | null>,
): StudioRun | null => {
  for (const run of runsBefore(runs, runId)) {
    if (isStoppedAtRest(run)) return run;
    if (!hadAgent(run)) continue;
    if (isStopped(run)) return run;
    if (run.origin !== "delegation" || runsHearingPerson.has(run.runId)) return null;
  }
  return null;
};

/**
 * What a woken run runs on: the last run that had an agent, or `madeWith`, the
 * target the thread was made with, when none did. `lastTarget` is also what a
 * message that never started was sent with, so it only ever narrows the access.
 */
export const wakeTargetOf = (
  {
    lastTarget,
    madeWith,
  }: {
    readonly lastTarget: RunTarget | null;
    readonly madeWith: RunTarget | null;
  },
  runs: ReadonlyArray<StudioRun>,
): RunTarget | null => {
  const target = runs.findLast(hadAgent)?.target ?? madeWith;
  if (target === null || lastTarget === null) {
    return target;
  }
  return {
    ...target,
    options: {
      ...target.options,
      permissionMode: capPermissionMode(
        target.options.permissionMode,
        lastTarget.options.permissionMode,
      ),
    },
  };
};

/**
 * The permission mode a message saved now would be read with: that of the run
 * already waiting for its turn, which takes it, or else of the wake after the
 * work under way. `null` when nothing says yet. Only a first answer: the run
 * that takes the message is what counts (`claimThreadMessages`).
 */
export const nextReaderMode = (
  targets: Parameters<typeof wakeTargetOf>[0],
  runs: ReadonlyArray<StudioRun>,
): StudioPermissionMode | null => {
  const queued = runs.find(({ status }) => status === "queued");
  if (queued !== undefined) return queued.target.options.permissionMode;
  const working = runs.findLast(({ status }) => !isTerminalRunStatus(status));
  const paused = working === undefined ? pausedRunOf(runs) : null;
  if (paused !== null) {
    const access = pausedAccessOf(runs, paused);
    const limit = targets.lastTarget?.options.permissionMode;
    return limit === undefined ? access : capPermissionMode(access, limit);
  }
  // As the wake itself does (`needsLeastAccess`).
  if (working === undefined && readWakeHistory(runs).needsLeastAccess) return "supervised";
  const target =
    working === undefined
      ? wakeTargetOf(targets, runs)
      : wakeTargetOf({ ...targets, madeWith: working.target }, []);
  return target?.options.permissionMode ?? null;
};
