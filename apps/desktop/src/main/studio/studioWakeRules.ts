import {
  capPermissionMode,
  type RunTarget,
  type StudioProvider,
  type StudioRun,
} from "@zeke/shared";
import { studioUserStopErrorCode } from "@zeke/shared/studioState";

/**
 * When a thread may be woken for messages from other threads, on what, and
 * what its next run is told about the ones before it. All read from the
 * thread's saved runs, oldest first, so the answers hold across a restart.
 *
 * Everything here turns on one question, `hadAgent`. A run without one did
 * nothing: its messages went back, its model and access were never used, and
 * stopping it stopped no work, so the rules look past it.
 */

/**
 * Whether an agent may have worked in a run: its prompt left for one, or the
 * app went away before anybody could tell. The store clears `startedAt` when a
 * run is known to have ended before that (`neverReachedAgent`).
 */
export const hadAgent = (run: Pick<StudioRun, "startedAt">): boolean => run.startedAt !== null;

export const maxFailedWakes = 3;

export const messagesWaitingErrorCode = "thread_messages_waiting";
/** A queued wake the person's own message made needless: that run takes the messages. */
export const joinedByMessageErrorCode = "joined_by_message";
export const nothingToDeliverErrorCode = "nothing_to_deliver";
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
 * Whether a thread on this harness may start without the person around.
 * Google's terms leave no room for unattended runs on a personal login, so an
 * Antigravity thread needs a message from the person, somewhere in its tree,
 * since the app started.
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
  readonly failedWakes: number;
} => {
  let failedWakes = 0;
  for (const run of runs.toReversed()) {
    const isInterrupted = run.status === "interrupted";
    if (hadAgent(run)) {
      return { interrupted: isInterrupted ? run : null, failedWakes };
    }
    const code = run.errorCode ?? "";
    const isWake = run.origin === "delegation";
    if (isInterrupted && !(isWake && retriedInterruptions.has(code))) {
      return { interrupted: run, failedWakes };
    }
    if (isWake && (run.status === "failed" || isInterrupted) && !uncountedWakeEnds.has(code)) {
      failedWakes += 1;
    }
    if (isWake && run.status === "failed" && run.recoveryOfRunId !== null) {
      // The person asked for this one, whatever came before it.
      break;
    }
  }
  return { interrupted: null, failedWakes };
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
 * what they were.
 */
export const unansweredRunsBefore = (
  runs: ReadonlyArray<StudioRun>,
  runId: string,
): ReadonlySet<string> => {
  const byId = new Map(runs.map((run) => [run.runId, run]));
  const found = new Set<string>();
  let recovered = byId.get(runId)?.recoveryOfRunId ?? null;
  while (recovered !== null && !found.has(recovered)) {
    found.add(recovered);
    recovered = byId.get(recovered)?.recoveryOfRunId ?? null;
  }
  for (const run of runsBefore(runs, runId)) {
    if (!hadAgent(run)) continue;
    if (run.status === "completed" || run.assistantMessageId !== null || isStopped(run)) {
      break;
    }
    found.add(run.runId);
  }
  return found;
};

/**
 * Whether the thread's work was stopped on purpose and the person has not
 * been heard since: only other threads' messages have started runs after it.
 */
export const isLastWordStop = (
  runs: ReadonlyArray<StudioRun>,
  runId: string,
  /** Runs that took a message of the person's, such as an answer. */
  runsHearingPerson: ReadonlySet<string | null>,
): boolean => {
  for (const run of runsBefore(runs, runId)) {
    if (!hadAgent(run)) continue;
    if (isStopped(run)) return true;
    if (run.origin !== "delegation" || runsHearingPerson.has(run.runId)) return false;
  }
  return false;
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
