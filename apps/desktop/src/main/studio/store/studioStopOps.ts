import type { RunTarget, StudioChat, StudioRun, StudioThreadMessage } from "@zeke/shared";
import {
  isStudioThreadStateOpen,
  isStudioThreadUnfinished,
} from "@zeke/shared/studioThreadProgress";
import type { DatabaseSync } from "node:sqlite";
import type { DueReportsScope, HoldReportBackInput, StoppedBy } from "./studioReportOps.ts";
import {
  decodeRunRow,
  inStudioTransaction,
  nonTerminalRunSql,
  storedInstant,
} from "./studioRows.ts";
import { StudioNotFoundError } from "./studioStoreErrors.ts";
import { isOpenQuestionSql, waitsForRunSql } from "./studioThreadMessageOps.ts";
import type { ReadThread, ReadThreads } from "./studioThreadStates.ts";
import { holdsUpSenderSql } from "./studioThreadTalkOps.ts";
import { assertNonEmptyId } from "./studioValidation.ts";

/**
 * Stopping a thread with everything inside it, in one transaction, so that a
 * restart half-way finds all of it stopped. What agents still have to be told
 * is the caller's (`studioStopThreads.ts`).
 */

export interface StopThreadsInput {
  readonly chatId: string;
  /** `thread` when the agent of the thread above stops it, which needs no report of it. */
  readonly by: StoppedBy;
  /** What the person saw as they pressed Stop; missing when it was not aimed at one task. */
  readonly seen?: SeenTask;
  /** The person stops all there is: also what they have queued in the thread itself. */
  readonly isForAll?: boolean;
  readonly at?: string;
}

/** The task a Stop is aimed at, as the window showed it. */
export interface SeenTask {
  readonly runId: string;
  /** The button said that threads inside stop as well. */
  readonly withInside: boolean;
}

export interface StopThreadsResult {
  /** Whether the thread itself had anything to stop. */
  readonly wasOpen: boolean;
  /** How many threads inside it, at any depth, were open. */
  readonly openInside: number;
  /** The runs to end, `cancelling` now: whatever becomes of them, they end as stopped. */
  readonly runs: ReadonlyArray<StudioRun>;
  /** Runs saved as stopped, for threads whose own runs would not say so. */
  readonly recorded: ReadonlyArray<StudioRun>;
  /** Messages changed: those to the stopped threads, and what they asked. */
  readonly messages: ReadonlyArray<StudioThreadMessage>;
  /** What the thread above is told, unless a run that is still ending tells it. */
  readonly reports: ReadonlyArray<StudioThreadMessage>;
  /** An agent stopped a thread the person was stopping already, whose report still comes. */
  readonly stillReports: boolean;
}

/** A message of the person's that waits in the queue. */
const isUnsent = (run: StudioRun): boolean =>
  run.status === "queued" && run.origin !== "delegation";

/**
 * Whether a run being stopped leaves no trace (`isTracelessStudioRun`): the person's
 * message, still in the queue. One that began stands for the Stop itself, and when its
 * agent turns out never to have had it, its end sees to that (`keepStopOfInTx`).
 */
const leavesNoTrace = (run: StudioRun): boolean =>
  run.origin !== "delegation" && run.startedAt === null;

const stoppedNothing: StopThreadsResult = {
  wasOpen: false,
  openInside: 0,
  runs: [],
  recorded: [],
  messages: [],
  reports: [],
  stillReports: false,
};

const isEnding = (run: StudioRun): boolean => run.status === "cancelling";

export const makeStopOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly readThreads: ReadThreads;
  readonly getChat: (chatId: string) => StudioChat | undefined;
  readonly cancelToChatsInTx: (
    chatIds: ReadonlyArray<string>,
  ) => ReadonlyArray<StudioThreadMessage>;
  readonly noteWorkStoppedInTx: (chatIds: ReadonlyArray<string>) => void;
  readonly recordStoppedRunInTx: (chatId: string, target: RunTarget, at: string) => StudioRun;
  readonly forgetAwaitedInTx: (chatId: string) => void;
  readonly isHeldBackInTx: (runId: string) => boolean;
  readonly holdReportBackInTx: (input: HoldReportBackInput) => void;
  readonly saveDueReportsInTx: (
    scope: DueReportsScope,
    at: string,
  ) => ReadonlyArray<StudioThreadMessage>;
}) => {
  const { db, dbPath, runOp, readThreads, getChat } = args;

  const listUnfinishedStmt = db.prepare(
    `SELECT r.* FROM runs r LEFT JOIN messages m ON m.message_id = r.user_message_id
      WHERE r.status IN (${nonTerminalRunSql})
        AND r.chat_id IN (SELECT value FROM json_each(?))
      ORDER BY r.status = 'queued', COALESCE(m.seq, 0) ASC, r.rowid ASC`,
  );
  // It is over when it is stopped, however long it takes to end. An agent that stops what is
  // being stopped already changes nothing.
  const stopRunsStmt = db.prepare(
    `UPDATE runs
        SET status = 'cancelling',
            finished_at = CASE WHEN status = 'cancelling' AND ?3 = 'thread'
                               THEN COALESCE(finished_at, ?2) ELSE ?2 END
      WHERE run_id IN (SELECT value FROM json_each(?1))
      RETURNING *`,
  );
  const hasMoreThanReportsStmt = db.prepare(
    `SELECT 1 FROM thread_messages
      WHERE to_chat_id = ? AND kind <> 'report' AND ${waitsForRunSql} LIMIT 1`,
  );
  const isAfterSeenSql = "later.rowid > COALESCE((SELECT rowid FROM runs WHERE run_id = ?2), 0)";
  const cameSinceStmt = db.prepare(
    `SELECT 1 FROM runs later WHERE later.run_id = ?1 AND ${isAfterSeenSql}`,
  );
  const waitsSinceStmt = db.prepare(
    `SELECT 1 FROM thread_messages m JOIN runs later ON later.run_id = m.from_run_id
      WHERE m.from_chat_id = ?1 AND ${isAfterSeenSql}
        AND ((m.kind = 'question' AND ${isOpenQuestionSql("m")}) OR ${holdsUpSenderSql("m")})
      LIMIT 1`,
  );
  /** Whether something that came after `runId`, the task the person saw, keeps a thread open. */
  const isOpenSince = (thread: ReadThread, runId: string): boolean =>
    (thread.lastRunStatus === "interrupted" &&
      cameSinceStmt.get(thread.lastRunId, runId) !== undefined) ||
    hasMoreThanReportsStmt.get(thread.chatId) !== undefined ||
    waitsSinceStmt.get(thread.chatId, runId) !== undefined;

  return {
    /**
     * Stops a thread and everything inside it: ends their runs, cancels what was
     * on its way to them and what they asked. In the thread itself, what the
     * person has queued behind the task at work still goes next, as with any Stop;
     * they take it back beside it, or stop all (`isForAll`).
     *
     * Aimed at a task that is not the thread's current one any more (`seen`), it leaves what
     * came after that alone: the person never saw it. The threads inside still stop if the
     * button said so, since that is as true as it was. While the thread goes on with something
     * else, they stop as if each was stopped by itself, so that it hears of it; otherwise as by
     * any Stop for the threads inside alone, or their reports would start the thread again. One
     * that waits for it already is still of the work being stopped, and nothing else to go on with,
     * as is a question that task ended with; one of a task since is not.
     */
    stopThreads: (input: StopThreadsInput): StopThreadsResult =>
      runOp("stop_threads", () => {
        assertNonEmptyId("chat", "chatId", input.chatId);
        return inStudioTransaction(db, () => {
          const chat = getChat(input.chatId);
          if (chat === undefined || chat.deletedAt !== null) {
            throw new StudioNotFoundError({ entity: "chat", id: input.chatId });
          }
          const at = storedInstant(input.at);
          const threads = new Map(readThreads([input.chatId]));
          const top = threads.get(input.chatId);
          const openInside = top?.inside.open ?? 0;
          const wasOpen = top !== undefined && isStudioThreadStateOpen(top.state);

          const unfinished = listUnfinishedStmt
            .all(JSON.stringify([...threads.keys()]))
            .map((row) => decodeRunRow(dbPath, row));
          const firstOfTop = unfinished.find((run) => run.chatId === input.chatId);
          const { seen } = input;
          const isPast = seen !== undefined && seen.runId !== firstOfTop?.runId;
          if (isPast && !seen.withInside) return stoppedNothing;
          /** The thread goes on with something the person did not see, or waits with it. */
          const isSpared =
            isPast && wasOpen && (firstOfTop !== undefined || isOpenSince(top, seen.runId));
          if (isSpared) threads.delete(input.chatId);
          const toStop = unfinished.filter((run) =>
            run.chatId === input.chatId
              ? !isSpared && (input.isForAll === true || run === firstOfTop || !isUnsent(run))
              : true,
          );
          const goesOn = !isSpared && unfinished.length > toStop.length;
          const runs = stopRunsStmt
            .all(JSON.stringify(toStop.map(({ runId }) => runId)), at, input.by)
            .map((row) => decodeRunRow(dbPath, row));
          const messages = args.cancelToChatsInTx([...threads.keys()]);

          if (input.by === "person") {
            args.noteWorkStoppedInTx(
              [...threads.values()]
                .filter(
                  ({ state, inside }) =>
                    state !== "settled" && (isStudioThreadStateOpen(state) || inside.open > 0),
                )
                .map(({ chatId }) => chatId),
            );
          }

          const recorded: Array<StudioRun> = [];
          let stillReports = false;
          for (const thread of threads.values()) {
            if (thread.state === "settled") continue;
            const isTop = isSpared
              ? thread.parentId === input.chatId
              : thread.chatId === input.chatId;
            if (!isTop || input.by === "thread") args.forgetAwaitedInTx(thread.chatId);
            const ending = toStop.filter((run) => run.chatId === thread.chatId);
            const target = getChat(thread.chatId)?.lastTarget ?? thread.pausedRun?.target ?? null;
            if (thread.parentId === null) {
              // It owes nobody a report, and its own Continue stays of use. But work a usage
              // limit paused would go on by itself, if no run said that it was stopped.
              if (thread.pausedRun !== null && ending.length === 0 && target !== null) {
                recorded.push(args.recordStoppedRunInTx(thread.chatId, target, at));
              }
              continue;
            }
            /** Stopped before, and that has yet to end. */
            const wasEnding = ending.length > 0 && ending.every(isEnding);
            // One that has yet to report must be saved as stopped if no run of its says so.
            const isAtRest =
              ending.length === 0 && !isStudioThreadUnfinished(thread.state, thread.inside.open);
            let endedBy = ending.findLast((run) => !leavesNoTrace(run))?.runId ?? null;
            if (endedBy === null && (wasEnding || isAtRest)) {
              endedBy = thread.lastRunId;
            } else if (endedBy === null && !(isTop && goesOn)) {
              // The person's next message in the thread itself will say how it went on.
              if (target !== null) {
                const run = args.recordStoppedRunInTx(thread.chatId, target, at);
                recorded.push(run);
                endedBy = run.runId;
              }
            }
            if (endedBy === null) continue;
            const isHeldBack = args.isHeldBackInTx(endedBy);
            // It said how it ended, or was stopped long ago.
            if (isAtRest && !(isHeldBack && thread.inside.open > 0)) continue;
            // Whatever is being stopped with nothing held back, the person stopped by itself.
            const isPersons = input.by === "person" || (wasEnding && !isHeldBack);
            if (isTop && isPersons && !isHeldBack) {
              stillReports = input.by === "thread";
              continue;
            }
            args.holdReportBackInTx({
              fromChatId: thread.chatId,
              fromRunId: endedBy,
              toChatId: thread.parentId,
              heldBackFor: isPersons ? "person" : "thread",
              stoppedAlong: !isTop,
              at,
            });
          }
          const reports = args.saveDueReportsInTx({ treeOf: input.chatId }, at);
          return {
            wasOpen: wasOpen && !isSpared,
            openInside,
            runs,
            recorded,
            messages,
            reports,
            stillReports,
          };
        });
      }),
  };
};
