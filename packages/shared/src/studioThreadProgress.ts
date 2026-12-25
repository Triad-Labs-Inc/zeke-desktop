import type { StudioRun } from "./DesktopStudio.ts";
import type {
  StudioRunOrigin,
  StudioRunStatus,
  StudioThreadCounts,
  StudioThreadStatus,
} from "./studioState.ts";
import { studioProviderLimitErrorCode, studioUserStopErrorCode } from "./studioState.ts";

/**
 * Whether a Studio thread's work is over: the one rule behind the store's
 * counts, the rows in the window, "done", and the report a sub-thread sends its
 * parent, so that none of them can disagree. Pure and Effect-free.
 *
 * A run that ends is not always the end of the work. A thread that asked
 * something, was interrupted (by a restart, or by its account's usage limit),
 * still has a message to read, or sent one that waits for the person's word is
 * open. One that finished its own part is done only once nothing inside it, at
 * any depth, is open.
 */

/** A queued wake the person's own message made needless: that run takes the messages. */
export const joinedByMessageErrorCode = "joined_by_message";
export const nothingToDeliverErrorCode = "nothing_to_deliver";
/** The person's Stop reached it before it began, so what it was for waits for them. */
export const keptByStopErrorCode = "kept_by_stop";
export const chatArchivedErrorCode = "chat_archived";

/** Ends of a run that nobody typed and that never began, which say nothing of its thread. */
export const studioSpentWakeErrorCodes = [
  joinedByMessageErrorCode,
  nothingToDeliverErrorCode,
  keptByStopErrorCode,
] as const;

/**
 * Whether a run says nothing about how its thread is doing: a wake with nothing to
 * read or kept by a Stop, or a message the person took back before any agent had it. The store asks
 * the same in SQL (`isTracelessRunSql`).
 */
export const isTracelessStudioRun = (run: {
  readonly origin: StudioRunOrigin;
  readonly errorCode: string | null;
  readonly startedAt: string | null;
}): boolean =>
  studioSpentWakeErrorCodes.some((code) => code === run.errorCode) ||
  (run.origin !== "delegation" &&
    run.startedAt === null &&
    run.errorCode === studioUserStopErrorCode);

/**
 * Stopped on purpose, as against a run Studio ended for reasons of its own.
 * Stops saved before they had a code of their own have none.
 */
export const isStopped = (run: Pick<StudioRun, "status" | "errorCode">): boolean =>
  run.errorCode === studioUserStopErrorCode ||
  (run.status === "cancelled" && run.errorCode === null);

/** Whether its account's usage limit cut a run off, which Studio goes on with by itself. */
export const isCutOffByLimit = (run: Pick<StudioRun, "status" | "errorCode">): boolean =>
  run.status === "interrupted" && run.errorCode === studioProviderLimitErrorCode;

/** Starts the request ID of runs Studio queues by itself to go on after a usage limit. */
export const goOnRequestPrefix = "limit:";
export const isGoingOnAfterLimit = ({
  clientRequestId,
}: Pick<StudioRun, "clientRequestId">): boolean => clientRequestId.startsWith(goOnRequestPrefix);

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
      return isGoingOnAfterLimit(run) && run.errorCode === nothingToDeliverErrorCode;
    }
    if (run.status === "interrupted") {
      // The thread asks for the person, unless their next message was waiting already.
      const next = since[index + 1];
      return next === undefined || Date.parse(next.createdAt) > endedAt(run);
    }
    const cameToNothing =
      run.status === "failed" || (run.status === "cancelled" && !isStopped(run));
    // When that work itself fails, it is over like any other.
    return !cameToNothing || isGoingOnAfterLimit(run);
  });
  return isOver ? null : paused;
};

/**
 * The run that says how a thread is doing: the work a usage limit paused while that is still to do,
 * or else its last one that says anything. When it is interrupted, it is what the person goes on
 * from. The store reads the same in SQL (`makeReadThreads`).
 */
export const tellingRunOf = (runs: ReadonlyArray<StudioRun>): StudioRun | undefined =>
  pausedRunOf(runs) ?? runs.findLast((run) => !isTracelessStudioRun(run));

/** One thread's own state, whatever is inside it. */
export type StudioThreadState =
  "settled" | "none" | "running" | "queued" | "waiting" | "interrupted" | "stopped" | "completed";

export interface StudioThreadFacts {
  readonly isSettled: boolean;
  /** A run of its waits for the person to approve something. */
  readonly needsApproval: boolean;
  /** An agent is at work in it, or being stopped. */
  readonly isAtWork: boolean;
  /** A run waits for its turn, or a message to be read. */
  readonly hasWorkWaiting: boolean;
  /** Something to read that waits for the person, who stopped the thread. */
  readonly isHeldByStop: boolean;
  readonly hasOpenQuestion: boolean;
  /** A message it sent waits for the person to say whether to keep going. */
  readonly hasPausedMessage: boolean;
  /** How its last run ended, looking past the traceless ones; `null` when it never had one. */
  readonly lastRunStatus: StudioRunStatus | null;
}

/**
 * Whether a thread waits for the person to approve something. An agent can ask for
 * several at once and go on with its work, and one being stopped waits for none.
 */
export const needsStudioApproval = (
  activeRuns: ReadonlyArray<StudioRunStatus>,
  hasOpenApproval: boolean,
): boolean =>
  !activeRuns.includes("cancelling") &&
  (hasOpenApproval || activeRuns.includes("waiting_approval"));

export const studioThreadStateOf = (facts: StudioThreadFacts): StudioThreadState => {
  if (facts.isSettled) return "settled";
  if (facts.needsApproval) return "waiting";
  if (facts.isAtWork) return "running";
  // Mail never restarts interrupted work: that waits for the person, whatever came for it.
  if (facts.hasWorkWaiting && facts.lastRunStatus !== "interrupted") return "queued";
  if (facts.isHeldByStop && facts.lastRunStatus !== "interrupted") return "waiting";
  if (facts.hasOpenQuestion) return "waiting";
  switch (facts.lastRunStatus) {
    case null:
      return "none";
    case "completed":
      return facts.hasPausedMessage ? "waiting" : "completed";
    case "interrupted":
      return "interrupted";
    default:
      return "stopped";
  }
};

/** Whether more is to come from the thread itself, so nothing above it is done yet. */
export const isStudioThreadStateOpen = (state: StudioThreadState): boolean =>
  state === "running" || state === "queued" || state === "waiting" || state === "interrupted";

/** Whether a thread's own part is done and nothing inside it is still open. */
export const isStudioThreadDone = (state: StudioThreadState, openInside: number): boolean =>
  state === "completed" && openInside === 0;

/** Whether more is to come of a thread, itself or from inside it, before it reports. */
export const isStudioThreadUnfinished = (state: StudioThreadState, openInside: number): boolean =>
  isStudioThreadStateOpen(state) || (state === "completed" && openInside > 0);

export type MutableStudioThreadCounts = { -readonly [K in keyof StudioThreadCounts]: number };

export const noStudioThreadCounts: StudioThreadCounts = {
  total: 0,
  open: 0,
  running: 0,
  queued: 0,
  waiting: 0,
  interrupted: 0,
  stopped: 0,
  finished: 0,
};

/** Counts one thread, with everything inside it, into those of the thread above. */
export const addStudioThreadToCounts = (
  above: MutableStudioThreadCounts,
  state: StudioThreadState,
  inside: StudioThreadCounts,
): void => {
  above.total += inside.total;
  above.open += inside.open;
  above.running += inside.running;
  above.queued += inside.queued;
  above.waiting += inside.waiting;
  above.interrupted += inside.interrupted;
  above.stopped += inside.stopped;
  above.finished += inside.finished;
  if (state === "settled") return;
  above.total += 1;
  if (state === "completed") {
    if (isStudioThreadDone(state, inside.open)) above.finished += 1;
  } else if (state !== "none") {
    above[state] += 1;
    if (isStudioThreadStateOpen(state)) above.open += 1;
  }
};

/** A thread's state and what is inside it, in the words agents get. */
export const studioThreadStatusOf = (thread: {
  readonly state: StudioThreadState;
  readonly lastRunStatus: StudioRunStatus | null;
  readonly openInside: number;
  /** What it waits for is an answer from the thread above. */
  readonly waitsForParent: boolean;
  /** Its next run, or work that was cut off, waits for its account's usage limit. */
  readonly waitsForLimit: boolean;
}): StudioThreadStatus => {
  const { state } = thread;
  if (thread.waitsForLimit && (state === "queued" || state === "interrupted")) {
    return "waiting_for_usage_limit";
  }
  switch (state) {
    case "settled":
    case "interrupted":
      return state;
    case "none":
      return "not_started";
    case "running":
    case "queued":
      return "working";
    case "waiting":
      return thread.waitsForParent ? "waiting_for_parent" : "waiting_for_person";
    case "completed":
      return isStudioThreadDone(state, thread.openInside) ? "done" : "waiting_for_threads";
    default:
      return thread.lastRunStatus === "failed" ? "failed" : "stopped";
  }
};

/** How a sub-thread's work ended, as its report says. */
export const studioReportOutcomes = [
  /** It and everything inside it is done. */
  "finished",
  /** Its last run failed: its parent has to decide what now. */
  "failed",
  /** Stopped on purpose. */
  "stopped",
  /** The person put it away before it was done, also after an interruption. */
  "settled",
  /** The person deleted it before it was done. */
  "deleted",
] as const;
export type StudioReportOutcome = (typeof studioReportOutcomes)[number];

/**
 * What a sub-thread has to tell its parent now, or `null` while its work goes on.
 * Whether it has told so already, for this work, is the store's to know.
 */
export const studioReportOutcomeOf = (thread: {
  readonly state: StudioThreadState;
  readonly lastRunErrorCode: string | null;
  readonly openInside: number;
}): StudioReportOutcome | null => {
  switch (thread.state) {
    case "settled":
      return "settled";
    case "completed":
      return isStudioThreadDone(thread.state, thread.openInside) ? "finished" : null;
    case "stopped":
      return thread.lastRunErrorCode === studioUserStopErrorCode
        ? "stopped"
        : thread.lastRunErrorCode === chatArchivedErrorCode
          ? "settled"
          : "failed";
    default:
      return null;
  }
};

/** The `payload` of a `report`: what Zeke knows of it, beside the agent's own words in `body`. */
export interface StudioReportPayload {
  readonly outcome: StudioReportOutcome;
  /** The thread's branch when it reported; its folder may have changed since. */
  readonly branch: string | null;
  /** Where to read on (`zeke_read_thread`) when not all of its answer fit; `null` when it did. */
  readonly more: {
    readonly from: number;
    readonly offset: number;
    /** `body` is the end of what it wrote, and `offset` where that begins. */
    readonly isEnd?: boolean;
  } | null;
  /** Its agent wrote nothing to report, so `body` is Zeke's own words; missing otherwise. */
  readonly wroteNothing?: true;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

export const readStudioReport = (message: { readonly payload: unknown }): StudioReportPayload => {
  const payload = isRecord(message.payload) ? message.payload : {};
  const more = isRecord(payload["more"]) ? payload["more"] : {};
  const { from, offset, isEnd } = more;
  return {
    outcome: studioReportOutcomes.find((each) => each === payload["outcome"]) ?? "finished",
    branch: typeof payload["branch"] === "string" ? payload["branch"] : null,
    more:
      typeof from === "number" && typeof offset === "number"
        ? { from, offset, ...(isEnd === true ? { isEnd } : {}) }
        : null,
    ...(payload["wroteNothing"] === true ? { wroteNothing: true } : {}),
  };
};

/** The most of a sub-thread's answer its report holds, so that several reach the parent at once. */
export const studioReportAnswerMaxLength = 6_000;
/** An answer this short ("Done.") often follows the real one, before a last step. */
const shortAnswerLength = 400;

/**
 * The part of what an agent wrote in a run that is its answer: the text after its
 * last step or, when that is only a few words, all of it. `start` is where that
 * part begins in `content`. `endsShort` when it is all of it for those few words:
 * they say how the work ended, so they must stay whatever else is cut.
 */
export const studioFinalAnswerOf = (
  content: string,
  lastStepAt: number,
): { readonly text: string; readonly start: number; readonly endsShort: boolean } => {
  const endsShort = content.slice(lastStepAt).trim().length < shortAnswerLength;
  const start = endsShort ? 0 : lastStepAt;
  const part = content.slice(start);
  const blank = part.length - part.trimStart().length;
  return { text: part.trim(), start: start + blank, endsShort };
};
