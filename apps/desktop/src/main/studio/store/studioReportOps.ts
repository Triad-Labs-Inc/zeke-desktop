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
  inStudioTransaction,
  readNullableTextColumn,
  readTextColumn,
  requireRow,
  type SqlRow,
} from "./studioRows.ts";
import { isTracelessRunSql, type ReadThread, type ReadThreads } from "./studioThreadStates.ts";
import { type ThreadReportInput, waitsForRunSql } from "./studioThreadMessageOps.ts";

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

/** Who stopped a thread on purpose: the person, or the agent of the thread above it. */
export type StoppedBy = "person" | "thread";

/** What a report that was held back has beside its outcome. */
interface HeldBack {
  readonly heldBackFor: StoppedBy;
  /** The thread it is for was stopped along with it, and does not know. */
  readonly stoppedAlong: boolean;
}

export interface HoldReportBackInput extends HeldBack {
  readonly fromChatId: string;
  /** The run that says the thread was stopped. */
  readonly fromRunId: string;
  readonly toChatId: string;
  readonly at: string;
}

/** A sub-thread that was stopped, and will not tell the thread above it. */
export interface HeldBackThread {
  /** `null` once it is deleted. */
  readonly chatId: string | null;
  readonly title: string;
  readonly by: StoppedBy;
  /** It was stopped along with the thread above since that one's last turn, so that has yet to hear of it. */
  readonly isNews: boolean;
}

export interface DueReportsScope {
  /** Any thread of the tree to look through. */
  readonly treeOf: string;
}

/** Message `p` came to a thread that could do more by then than the one that sent it. */
const isRefusedSql = "(p.state = 'cancelled' AND p.state_reason = 'more_access')";

/** Said before a thread's own words, which know nothing of it. */
const refusedNote = (senders: ReadonlyArray<string>): string =>
  `[This thread never got what ${senders.map((title) => `"${title}"`).join(" and ")} last wrote to it, and has done nothing for it: it may do more now than the thread that wrote could then.]`;

const hasWork = (thread: ReadThread): boolean =>
  thread.lastRunId !== null || thread.hasPending || thread.hasOpenQuestion;

const readStoppedBy = (row: SqlRow | undefined): StoppedBy =>
  row?.held_back_for === "thread" ? "thread" : "person";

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
  // Something sent to it after a report made it look at work again. When that was never begun, or
  // was refused, no run of its own says so, and whoever is told it is at work still waits. So does
  // the thread above one that was put away, and then taken up again.
  const selectReportedStmt = db.prepare(
    `SELECT 1 FROM thread_messages r
      WHERE r.from_chat_id = ?1 AND r.kind = 'report' AND r.from_run_id IS ?2
        AND json_extract(r.payload_json, '$.reopened') IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM thread_messages p
           WHERE p.to_chat_id = ?1 AND p.kind = 'message' AND p.rowid > r.rowid
             AND ((p.state = 'pending' AND p.state_reason IS NULL) OR ${isRefusedSql})
        )`,
  );
  const listRefusedSinceStmt = db.prepare(
    `SELECT DISTINCT p.from_label FROM thread_messages p
      WHERE p.to_chat_id = ?1 AND p.kind = 'message' AND ${isRefusedSql}
        AND NOT EXISTS (
          SELECT 1 FROM thread_messages told
           WHERE told.from_chat_id = ?1 AND told.kind = 'report' AND told.rowid > p.rowid
        )
      ORDER BY p.rowid ASC`,
  );
  const noteReopenedStmt = db.prepare(
    `UPDATE thread_messages SET payload_json = json_patch(payload_json, '{"reopened":true}')
      WHERE from_chat_id = ? AND kind = 'report' AND from_run_id IS ?
        AND json_extract(payload_json, '$.outcome') = 'settled'`,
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
  const isHeldBackSql =
    "kind = 'report' AND state = 'cancelled' AND json_extract(payload_json, '$.heldBackFor') IS NOT NULL";
  const selectHeldBackStmt = db.prepare(
    `SELECT id, created_at, json_extract(payload_json, '$.heldBackFor') AS held_back_for
       FROM thread_messages WHERE from_run_id = ? AND ${isHeldBackSql}`,
  );
  const stopAgainStmt = db.prepare(
    "UPDATE thread_messages SET created_at = ?, payload_json = json_patch(payload_json, ?) WHERE id = ?",
  );
  const moveHeldBackStmt = db.prepare(
    `UPDATE thread_messages SET from_run_id = ?2 WHERE from_run_id = ?1 AND ${isHeldBackSql}`,
  );
  const forgetOldStopsStmt = db.prepare(
    `UPDATE thread_messages SET payload_json = json_patch(payload_json, '{"stoppedAlong":false}')
      WHERE from_chat_id = ? AND from_run_id IS NOT ? AND ${isHeldBackSql}`,
  );
  const selectStopStmt = db.prepare(
    `SELECT r.finished_at, c.created_by = 'agent' AND c.parent_chat_id IS NULL AS lost_parent
       FROM runs r JOIN chats c ON c.chat_id = r.chat_id
      WHERE r.run_id = ?`,
  );
  // Only while the Stop is the last thing to say of a thread: one that went on since, or has more
  // to read, reports again. A message the person had queued ends without a trace of its own.
  const listHeldBackStmt = db.prepare(
    `SELECT told.from_chat_id, told.from_label,
            json_extract(told.payload_json, '$.heldBackFor') AS held_back_for,
            json_extract(told.payload_json, '$.stoppedAlong') = 1
              AND told.created_at >= COALESCE((
                SELECT before.started_at FROM runs now
                  JOIN runs before ON before.chat_id = now.chat_id AND before.rowid < now.rowid
                 WHERE now.run_id = ?1 AND before.started_at IS NOT NULL
                 ORDER BY before.rowid DESC LIMIT 1
              ), '') AS is_news
       FROM (SELECT rowid AS position, * FROM thread_messages
              WHERE to_chat_id = (SELECT chat_id FROM runs WHERE run_id = ?1)
                AND ${isHeldBackSql}) told
      WHERE NOT EXISTS (
              SELECT 1 FROM thread_messages
               WHERE to_chat_id = told.from_chat_id AND ${waitsForRunSql}
            )
        AND NOT EXISTS (
              SELECT 1 FROM runs stopped JOIN runs since
                  ON since.chat_id = stopped.chat_id AND since.rowid > stopped.rowid
               WHERE stopped.run_id = told.from_run_id
                 AND NOT ${isTracelessRunSql("since")}
                 AND NOT (since.status = 'cancelling' AND since.started_at IS NULL)
            )
      ORDER BY told.created_at ASC, told.position ASC`,
  );

  const isReported = (thread: ReadThread): boolean =>
    selectReportedStmt.get(thread.chatId, thread.lastRunId) !== undefined;

  const readAnswer = (
    chatId: string,
  ): { readonly body: string } & Pick<StudioReportPayload, "more"> => {
    const row = selectAnswerStmt.get(chatId);
    const content = row?.is_told === 1 ? "" : (readNullableTextColumn(dbPath, row?.content) ?? "");
    const { text, start, endsShort } = studioFinalAnswerOf(content, Number(row?.last_step_at ?? 0));
    if (text.length <= studioReportAnswerMaxLength) return { body: text, more: null };
    if (endsShort) {
      const end = text.slice(-studioReportAnswerMaxLength).replace(/^[\uDC00-\uDFFF]/, "");
      return { body: end, more: { from: Number(row?.seq), offset: 0, isEnd: true } };
    }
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
      // Nobody can read on in a deleted one, but that the beginning is missing must still be said.
      more: outcome === "deleted" && more?.isEnd !== true ? null : more,
    };
    const refused = listRefusedSinceStmt
      .all(thread.chatId)
      .map((row) => readTextColumn(dbPath, row.from_label, "corrupt_thread_message_label"));
    return addReportInTx({
      fromChatId: thread.chatId,
      fromRunId: thread.lastRunId,
      toChatId,
      body: refused.length === 0 ? body : `${refusedNote(refused)}\n\n${body}`.trim(),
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

      /**
       * After a thread that was put away is taken up again. With more to come of it, that it was
       * put away is no longer the last word, however it ends now.
       */
      noteReopenedInTx: (chatId: string): void => {
        const thread = readThreads([chatId]).get(chatId);
        if (thread === undefined) return;
        const isOpen =
          isStudioThreadStateOpen(thread.state) ||
          (thread.state === "completed" && thread.inside.open > 0);
        if (isOpen) noteReopenedStmt.run(chatId, thread.lastRunId);
      },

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
        if (thread === undefined || thread.parentId === null || !hasWork(thread)) return null;
        const isTold = isReported(thread);
        // With its runs gone, nothing shows any more that it went on after a Stop.
        forgetOldStopsStmt.run(chatId, isTold ? thread.lastRunId : null);
        return isTold ? null : reportInTx(thread, thread.parentId, "deleted", undefined);
      },

      /** Whether a run's end is already not to be told to the thread above. */
      isHeldBackInTx: (runId: string): boolean => selectHeldBackStmt.get(runId) !== undefined,

      /** Another run says now that the thread was stopped, so what was held back is about that one. */
      moveHeldBackInTx: (fromRunId: string, toRunId: string): void => {
        moveHeldBackStmt.run(fromRunId, toRunId);
      },

      /**
       * Notes that a run's end is not to be told to the thread above, once however often it is
       * stopped. The person's Stop is the one that counts, also over an agent's before it.
       */
      holdReportBackInTx: ({
        heldBackFor,
        stoppedAlong,
        at,
        ...from
      }: HoldReportBackInput): void => {
        const before = selectHeldBackStmt.get(from.fromRunId);
        if (before !== undefined) {
          if (heldBackFor === "thread") return;
          const again = { heldBackFor, ...(stoppedAlong ? { stoppedAlong } : {}) };
          stopAgainStmt.run(at, JSON.stringify(again), before.id ?? null);
          return;
        }
        const payload = {
          outcome: "stopped",
          branch: null,
          more: null,
          heldBackFor,
          stoppedAlong,
        } satisfies StudioReportPayload & HeldBack;
        const report = addReportInTx({
          ...from,
          body: stoppedReportBody,
          payload,
          createdAt: at,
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

      /**
       * Who stopped a run on purpose, by the report held back for it, and when. `null` when that
       * went with the thread it was for: an agent there may have done it, or the person.
       */
      whoStopped: (runId: string): { readonly by: StoppedBy | null; readonly at: string } =>
        runOp("who_stopped", () => {
          const held = selectHeldBackStmt.get(runId);
          const stop = requireRow(dbPath, selectStopStmt.get(runId), "missing_stopped_run");
          return {
            by: held === undefined && stop.lost_parent === 1 ? null : readStoppedBy(held),
            at: readTextColumn(dbPath, held?.created_at ?? stop.finished_at, "corrupt_stop_time"),
          };
        }),

      /**
       * The threads directly under this run's that were stopped and will send no report of it,
       * the first to be stopped first.
       */
      listHeldBackThreads: (runId: string): ReadonlyArray<HeldBackThread> =>
        runOp("list_held_back_threads", () =>
          listHeldBackStmt.all(runId).map((row) => ({
            chatId: readNullableTextColumn(dbPath, row.from_chat_id),
            title: readTextColumn(dbPath, row.from_label, "corrupt_thread_message_label"),
            by: readStoppedBy(row),
            isNews: row.is_news === 1,
          })),
        ),
    },
  };
};
