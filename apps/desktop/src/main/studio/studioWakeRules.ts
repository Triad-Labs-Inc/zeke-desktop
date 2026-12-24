import {
  capPermissionMode,
  type RunTarget,
  type StudioChat,
  type StudioProvider,
  type StudioRun,
} from "@zeke/shared";
import { studioUserStopErrorCode } from "@zeke/shared/studioState";

/**
 * When a thread may be woken for messages from other threads, on what, and
 * what its next run is told about the ones before it. All read from the
 * thread's saved runs, oldest first, so the answers hold across a restart.
 */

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
 * What a thread's runs say about waking it. Wakes that never reached the
 * agent are looked past, and counted: from the database, so a wake that
 * brings the app down is not tried at every start.
 */
export const readWakeHistory = (
  runs: ReadonlyArray<StudioRun>,
  /** The runs that kept messages: their agent may have read them. */
  runsWithMail: ReadonlySet<string | null>,
): { readonly waitsForPerson: boolean; readonly failedWakes: number } => {
  let failedWakes = 0;
  for (const run of runs.toReversed()) {
    const code = run.errorCode ?? "";
    const neverReachedAgent =
      run.origin === "delegation" &&
      run.assistantMessageId === null &&
      !runsWithMail.has(run.runId) &&
      (run.status === "failed" || (run.status === "interrupted" && retriedInterruptions.has(code)));
    if (!neverReachedAgent) {
      return { waitsForPerson: run.status === "interrupted", failedWakes };
    }
    if (!uncountedWakeEnds.has(code)) {
      failedWakes += 1;
    }
    if (run.recoveryOfRunId !== null) {
      // The person asked for this one, whatever came before it.
      break;
    }
  }
  return { waitsForPerson: false, failedWakes };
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
    if (run.status === "completed" || run.assistantMessageId !== null || isStopped(run)) {
      break;
    }
    found.add(run.runId);
  }
  return found;
};

/**
 * Whether the thread's work was stopped on purpose and the person has not
 * written since: only other threads' messages have started runs after it.
 */
export const isLastWordStop = (runs: ReadonlyArray<StudioRun>, runId: string): boolean => {
  for (const run of runsBefore(runs, runId)) {
    // One that never started, such as a message the person took back, stopped nothing.
    if (run.startedAt === null) continue;
    if (isStopped(run)) return true;
    if (run.origin !== "delegation") return false;
  }
  return false;
};

/** Whether an agent was at work in it, so its model and access are ones the thread really had. */
const hadAgent = (run: StudioRun): boolean =>
  run.startedAt !== null &&
  (run.status === "completed" || run.assistantMessageId !== null || run.providerSessionId !== null);

/**
 * What a woken run runs on: the last run that had an agent, or what the thread
 * was made with when none did. `lastTarget` alone would not do: it is also what
 * the person picked and never sent, or sent and took back. It only ever
 * narrows the access.
 */
export const wakeTargetOf = (
  chat: Pick<StudioChat, "lastTarget">,
  runs: ReadonlyArray<StudioRun>,
): RunTarget | null => {
  const target = runs.findLast(hadAgent)?.target;
  if (target === undefined || chat.lastTarget === null) {
    return target ?? chat.lastTarget;
  }
  return {
    ...target,
    options: {
      ...target.options,
      permissionMode: capPermissionMode(
        target.options.permissionMode,
        chat.lastTarget.options.permissionMode,
      ),
    },
  };
};
