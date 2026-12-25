import type { StudioThreadMessage } from "@zeke/shared";
import {
  isStudioThreadStateOpen,
  studioFinalAnswerOf,
  studioReportAnswerMaxLength,
  type StudioReportOutcome,
  studioReportOutcomeOf,
  type StudioReportPayload,
} from "@zeke/shared/studioThreadProgress";
import type { DatabaseSync } from "node:sqlite";
import {
  decodeThreadMessageRow,
  inStudioTransaction,
  readNullableTextColumn,
  readTextColumn,
} from "./studioRows.ts";
import type { ThreadReportInput } from "./studioThreadMessageOps.ts";
import type { ReadThread, ReadThreads } from "./studioThreadStates.ts";

/**
 * A sub-thread's report to the thread directly above it.
 *
 * Whatever may end a thread's work saves the reports that are due in its own
 * transaction, and so does startup. Nobody says which: a report is due when the
 * work is over by `studioReportOutcomeOf` and the thread's last run has none. So
 * one piece of work is reported once, whatever order things happen in, and more
 * work is reported again.
 *
 * A `cancelled` report was held back on purpose: the parent was stopped along
 * with the thread, or stopped it itself, and must not wake for it.
 */

/** What a report says when the thread is stopped before it could write one. */
const stoppedReportBody = "This thread was stopped.";

export interface DueReportsScope {
  /** Any thread of the tree to look through. */
  readonly treeOf: string;
}

const hasWork = (thread: ReadThread): boolean =>
  thread.lastRunId !== null || thread.hasPending || thread.hasOpenQuestion;

export const makeReportOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly readThreads: ReadThreads;
  readonly addReportInTx: (input: ThreadReportInput) => StudioThreadMessage;
}) => {
  const { db, dbPath, runOp, readThreads, addReportInTx } = args;

  const selectTopStmt = db.prepare(
    "SELECT COALESCE(root_chat_id, chat_id) AS top_id FROM chats WHERE chat_id = ?",
  );
  const listParentsStmt = db.prepare(
    "SELECT DISTINCT parent_chat_id AS chat_id FROM chats WHERE parent_chat_id IS NOT NULL",
  );
  // More work its parent sent after a report, and that was never begun, has none yet.
  const selectReportedStmt = db.prepare(
    `SELECT 1 FROM thread_messages r
      WHERE r.from_chat_id = ?1 AND r.kind = 'report' AND r.from_run_id IS ?2
        AND NOT EXISTS (
          SELECT 1 FROM thread_messages p
           WHERE p.to_chat_id = ?1 AND p.state = 'pending' AND p.state_reason IS NULL
             AND p.from_chat_id = ?3
             AND p.rowid > r.rowid
        )`,
  );
  const selectBranchStmt = db.prepare("SELECT worktree_branch FROM chats WHERE chat_id = ?");
  // The last run an agent worked in. Its words may have been in an earlier report.
  const selectAnswerStmt = db.prepare(
    `SELECT a.content, a.seq,
            COALESCE((SELECT MAX(json_extract(e.payload_json, '$.contentOffset'))
                        FROM run_events e
                       WHERE e.run_id = r.run_id AND e.kind = 'activity'), 0) AS last_step_at,
            EXISTS (
              SELECT 1 FROM thread_messages told
               WHERE told.from_run_id = r.run_id AND told.kind = 'report'
            ) AS is_told
       FROM messages said
       JOIN runs r ON r.run_id = said.run_id
       LEFT JOIN messages a ON a.message_id = r.assistant_message_id
      WHERE said.chat_id = ? AND said.role = 'user' AND r.started_at IS NOT NULL
      ORDER BY said.seq DESC LIMIT 1`,
  );
  const holdBackStmt = db.prepare(
    "UPDATE thread_messages SET state = 'cancelled' WHERE id = ? AND state = 'pending'",
  );
  const listStoppedWithStmt = db.prepare(
    `SELECT told.* FROM thread_messages told
      WHERE told.to_chat_id = (SELECT chat_id FROM runs WHERE run_id = ?1)
        AND told.kind = 'report' AND told.state = 'cancelled'
        AND json_extract(told.payload_json, '$.heldBackFor') = 'person'
        AND told.created_at >= COALESCE((
          SELECT before.started_at FROM runs now
            JOIN runs before ON before.chat_id = now.chat_id AND before.rowid < now.rowid
           WHERE now.run_id = ?1 AND before.started_at IS NOT NULL
           ORDER BY before.rowid DESC LIMIT 1
        ), '')
      ORDER BY told.created_at ASC, told.rowid ASC`,
  );

  const selectStoppedByThreadStmt = db.prepare(
    `SELECT 1 FROM thread_messages
      WHERE from_run_id = ? AND kind = 'report' AND state = 'cancelled'
        AND json_extract(payload_json, '$.heldBackFor') = 'thread'`,
  );

  const isReported = (thread: ReadThread): boolean =>
    selectReportedStmt.get(thread.chatId, thread.lastRunId, thread.parentId) !== undefined;

  const readAnswer = (
    chatId: string,
  ): { readonly body: string } & Pick<StudioReportPayload, "more"> => {
    const row = selectAnswerStmt.get(chatId);
    const content = row?.is_told === 1 ? "" : (readNullableTextColumn(dbPath, row?.content) ?? "");
    const { text, start } = studioFinalAnswerOf(content, Number(row?.last_step_at ?? 0));
    if (text.length <= studioReportAnswerMaxLength) return { body: text, more: null };
    // Half a character at the cut would be lost to both parts.
    const kept = text.slice(0, studioReportAnswerMaxLength).replace(/[\uD800-\uDBFF]$/, "");
    return {
      body: kept,
      // Counted as `zeke_read_thread` does, by code point.
      more: {
        from: Number(row?.seq),
        offset: Array.from(content.slice(0, start + kept.length)).length,
      },
    };
  };

  const reportInTx = (
    thread: ReadThread,
    toChatId: string,
    outcome: StudioReportOutcome,
    at: string | undefined,
  ): StudioThreadMessage => {
    const { body, more } = readAnswer(thread.chatId);
    const payload: StudioReportPayload = {
      outcome,
      branch: readNullableTextColumn(dbPath, selectBranchStmt.get(thread.chatId)?.worktree_branch),
      more: outcome === "deleted" ? null : more,
    };
    return addReportInTx({
      fromChatId: thread.chatId,
      fromRunId: thread.lastRunId,
      toChatId,
      body,
      payload,
      ...(at === undefined ? {} : { createdAt: at }),
    });
  };

  const saveDueIn = (
    topIds: ReadonlyArray<string>,
    at: string | undefined,
  ): ReadonlyArray<StudioThreadMessage> => {
    const reports: Array<StudioThreadMessage> = [];
    readThreads(topIds, (thread, above) => {
      if (above === undefined) return;
      const outcome = studioReportOutcomeOf({ ...thread, openInside: thread.inside.open });
      if (outcome === null || !hasWork(thread) || isReported(thread)) return;
      reports.push(reportInTx(thread, above.chatId, outcome, at));
      // It has a message to read now, so its own work goes on.
      if (above.state !== "settled" && !isStudioThreadStateOpen(above.state)) {
        above.state = "queued";
      }
    });
    return reports;
  };

  const saveDueReportsInTx = (
    { treeOf }: DueReportsScope,
    at?: string,
  ): ReadonlyArray<StudioThreadMessage> => {
    const top = selectTopStmt.get(treeOf);
    return top === undefined
      ? []
      : saveDueIn([readTextColumn(dbPath, top.top_id, "corrupt_root_chat_id")], at);
  };

  return {
    helpers: {
      saveDueReportsInTx,

      /** The same for every tree, when the app starts. */
      saveAllDueReportsInTx: (at?: string): ReadonlyArray<StudioThreadMessage> => {
        const parents = listParentsStmt
          .all()
          .map((row) => readTextColumn(dbPath, row.chat_id, "corrupt_chat_id"));
        return parents.length === 0 ? [] : saveDueIn(parents, at);
      },

      /** Before a thread is deleted: its parent must not wait for work that is gone. */
      reportDeletedInTx: (chatId: string): StudioThreadMessage | null => {
        const thread = readThreads([chatId]).get(chatId);
        return thread === undefined ||
          thread.parentId === null ||
          !hasWork(thread) ||
          isReported(thread)
          ? null
          : reportInTx(thread, thread.parentId, "deleted", undefined);
      },

      /** Notes that a run's end is not to be told to the thread above. */
      holdReportBackInTx: (input: {
        readonly fromChatId: string;
        readonly fromRunId: string;
        readonly toChatId: string;
        readonly stoppedBy: "person" | "thread";
        readonly at: string;
      }): void => {
        const payload = {
          outcome: "stopped",
          branch: null,
          more: null,
          heldBackFor: input.stoppedBy,
        } satisfies StudioReportPayload & Readonly<Record<string, unknown>>;
        const report = addReportInTx({
          fromChatId: input.fromChatId,
          fromRunId: input.fromRunId,
          toChatId: input.toChatId,
          body: stoppedReportBody,
          payload,
          createdAt: input.at,
        });
        holdBackStmt.run(report.id);
      },
    },

    ops: {
      /** Saves what the tree of a thread has to report and did not yet. */
      saveDueReports: (chatId: string): ReadonlyArray<StudioThreadMessage> =>
        runOp("save_due_reports", () =>
          inStudioTransaction(db, () => saveDueReportsInTx({ treeOf: chatId })),
        ),

      /** Who stopped a run on purpose, by the report held back for it: `thread` for the one above. */
      whoStopped: (runId: string): "person" | "thread" =>
        runOp("who_stopped", () =>
          selectStoppedByThreadStmt.get(runId) === undefined ? "person" : "thread",
        ),

      /**
       * The sub-threads the person stopped along with this run's thread since its
       * last turn, by the reports held back then. Nobody told the thread.
       */
      listStoppedWith: (runId: string): ReadonlyArray<StudioThreadMessage> =>
        runOp("list_stopped_with", () =>
          listStoppedWithStmt.all(runId).map((row) => decodeThreadMessageRow(dbPath, row)),
        ),
    },
  };
};
