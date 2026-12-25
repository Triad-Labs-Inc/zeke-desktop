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
import type { ReadThreads } from "./studioThreadStates.ts";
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
  readonly at?: string;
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

  return {
    /**
     * Stops a thread and everything inside it: ends their runs, cancels what was
     * on its way to them and what they asked. In the thread itself, what the
     * person has queued behind the task at work still goes next, as with any Stop;
     * they take it back beside it.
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
          const threads = readThreads([input.chatId]);
          const top = threads.get(input.chatId);
          const openInside = top?.inside.open ?? 0;
          const wasOpen = top !== undefined && isStudioThreadStateOpen(top.state);

          const unfinished = listUnfinishedStmt
            .all(JSON.stringify([...threads.keys()]))
            .map((row) => decodeRunRow(dbPath, row));
          const firstOfTop = unfinished.find((run) => run.chatId === input.chatId);
          const toStop = unfinished.filter(
            (run) => run.chatId !== input.chatId || run === firstOfTop || !isUnsent(run),
          );
          const goesOn = unfinished.length > toStop.length;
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
            // A main thread owes nobody a report, and its own Continue stays of use.
            if (thread.parentId === null || thread.state === "settled") continue;
            const isTop = thread.chatId === input.chatId;
            if (!isTop || input.by === "thread") args.forgetAwaitedInTx(thread.chatId);
            const ending = toStop.filter((run) => run.chatId === thread.chatId);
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
              const target = getChat(thread.chatId)?.lastTarget ?? null;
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
          return { wasOpen, openInside, runs, recorded, messages, reports, stillReports };
        });
      }),
  };
};
