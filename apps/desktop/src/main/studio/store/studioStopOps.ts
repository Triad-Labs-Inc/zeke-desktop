import type { RunTarget, StudioChat, StudioRun, StudioThreadMessage } from "@zeke/shared";
import { isStudioThreadStateOpen } from "@zeke/shared/studioThreadProgress";
import type { DatabaseSync } from "node:sqlite";
import type { DueReportsScope } from "./studioReportOps.ts";
import {
  decodeRunRow,
  inStudioTransaction,
  nonTerminalRunSql,
  storedInstant,
} from "./studioRows.ts";
import { StudioNotFoundError } from "./studioStoreErrors.ts";
import type { ReadThread, ReadThreads } from "./studioThreadStates.ts";
import { assertNonEmptyId } from "./studioValidation.ts";

/**
 * Stopping a thread with everything inside it, in one transaction, so that a
 * restart half-way finds all of it stopped. What agents still have to be told
 * is the caller's (`studioStopThreads.ts`).
 */

export interface StopThreadsInput {
  readonly chatId: string;
  /** `thread` when the agent of the thread above stops it, which needs no report of it. */
  readonly by: "person" | "thread";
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
}

/** A message of the person's that waits in the queue. */
const isUnsent = (run: StudioRun): boolean =>
  run.status === "queued" && run.origin !== "delegation";

/**
 * Whether ending a run may leave no trace of it (`isTracelessStudioRun`): the
 * person's message, for which no agent has written a word.
 */
const mayLeaveNoTrace = (run: StudioRun): boolean =>
  run.origin !== "delegation" && run.assistantMessageId === null;

/**
 * Whether a thread whose runs do not say so must be saved as stopped: it waits
 * for something other than a run of its own.
 */
const waitsElsewhere = (thread: ReadThread): boolean =>
  thread.hasPending ||
  thread.hasOpenQuestion ||
  thread.state === "interrupted" ||
  ((thread.state === "completed" || thread.state === "queued") && thread.inside.open > 0);

export const makeStopOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly readThreads: ReadThreads;
  readonly getChat: (chatId: string) => StudioChat | undefined;
  readonly cancelToChatsInTx: (
    chatIds: ReadonlyArray<string>,
  ) => ReadonlyArray<StudioThreadMessage>;
  readonly recordStoppedRunInTx: (chatId: string, target: RunTarget, at: string) => StudioRun;
  readonly holdReportBackInTx: (input: {
    readonly fromChatId: string;
    readonly fromRunId: string;
    readonly toChatId: string;
    readonly stoppedBy: "person" | "thread";
    readonly at: string;
  }) => void;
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
  const stopRunsStmt = db.prepare(
    `UPDATE runs SET status = 'cancelling'
      WHERE run_id IN (SELECT value FROM json_each(?))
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
            .all(JSON.stringify(toStop.map(({ runId }) => runId)))
            .map((row) => decodeRunRow(dbPath, row));
          const messages = args.cancelToChatsInTx([...threads.keys()]);

          const recorded: Array<StudioRun> = [];
          for (const thread of threads.values()) {
            // A main thread owes nobody a report, and its own Continue stays of use.
            if (thread.parentId === null || thread.state === "settled") continue;
            const ending = toStop.filter((run) => run.chatId === thread.chatId);
            let endedBy = ending.findLast((run) => !mayLeaveNoTrace(run));
            // The person's next message in the thread itself will say how it went on.
            const isLast = thread.chatId !== input.chatId || !goesOn;
            if (endedBy === undefined && isLast && (ending.length > 0 || waitsElsewhere(thread))) {
              const target = getChat(thread.chatId)?.lastTarget ?? null;
              if (target !== null) {
                endedBy = args.recordStoppedRunInTx(thread.chatId, target, at);
                recorded.push(endedBy);
              }
            }
            const isTold = thread.chatId === input.chatId && input.by === "person";
            if (endedBy !== undefined && !isTold) {
              args.holdReportBackInTx({
                fromChatId: thread.chatId,
                fromRunId: endedBy.runId,
                toChatId: thread.parentId,
                stoppedBy: input.by,
                at,
              });
            }
          }
          const reports = args.saveDueReportsInTx({ treeOf: input.chatId }, at);
          return { wasOpen, openInside, runs, recorded, messages, reports };
        });
      }),
  };
};
