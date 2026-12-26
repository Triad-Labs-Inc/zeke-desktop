import type { StudioThreadMessage } from "@zeke/shared";
import {
  isStudioThreadStateOpen,
  isStudioThreadUnfinished,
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
 * Not all work comes to a run: a message is taken back or refused, or the thread is put
 * away. So once the thread above is told that it waits for one that reported, that report
 * is not the last word any more (`noteAwaitedInTx`), and it hears once when that is over.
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

/** Said for a thread that has told of its last run, but whose parent waited for more. */
const nothingNewNote =
  "[This thread has done nothing itself since its last report, and has nothing left to do.]";

/** Said before a thread's own words, which know nothing of it. */
const refusedNote = (senders: ReadonlyArray<string>): string =>
  `[This thread never got what ${senders.map((title) => `"${title}"`).join(" and ")} last wrote to it, and has done nothing for it: it may do more now than the thread that wrote could then.]`;

const hasWork = (thread: ReadThread): boolean =>
  thread.lastRunId !== null || thread.hasPending || thread.hasOpenQuestion;

/** Whether more is to come of a thread before it reports. */
const isOpen = (thread: ReadThread | undefined): boolean =>
  thread !== undefined && isStudioThreadUnfinished(thread.state, thread.inside.open);

const readStoppedBy = (row: SqlRow | undefined): StoppedBy =>
  row?.held_back_for === "thread" ? "thread" : "person";

export const makeReportOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly readThreads: ReadThreads;
  readonly addReportInTx: (input: ThreadReportInput) => StudioThreadMessage;
  readonly noteAwaitedInTx: (pair: { readonly from: string; readonly to: string }) => void;
}) => {
  const { db, dbPath, runOp, readThreads, addReportInTx } = args;

  const selectTopStmt = db.prepare(
    "SELECT COALESCE(root_chat_id, chat_id) AS top_id FROM chats WHERE chat_id = ?",
  );
  const listParentsStmt = db.prepare(
    "SELECT DISTINCT parent_chat_id AS chat_id FROM chats WHERE parent_chat_id IS NOT NULL",
  );
  const listDirectlyUnderStmt = db.prepare(
    `WITH RECURSIVE above(chat_id, parent_chat_id) AS (
       SELECT c.chat_id, c.parent_chat_id
         FROM json_each(?2) told CROSS JOIN chats c ON c.chat_id = told.value
       UNION
       SELECT c.chat_id, c.parent_chat_id
         FROM above CROSS JOIN chats c ON c.chat_id = above.parent_chat_id
     )
     SELECT chat_id FROM above WHERE parent_chat_id = ?1`,
  );
  const selectLastRunStmt = db.prepare(
    "SELECT run_id FROM runs WHERE chat_id = ? ORDER BY rowid DESC LIMIT 1",
  );
  const selectReportedStmt = db.prepare(
    `SELECT count(*) AS told,
            count(*) FILTER (
              WHERE json_extract(payload_json, '$.awaitedBy') IS NOT ?3
            ) AS settled,
            EXISTS (
              SELECT 1 FROM thread_messages
               WHERE to_chat_id = ?1 AND from_chat_id = ?3
                 AND state = 'pending' AND state_reason = 'paused'
            ) AS is_paused
       FROM thread_messages
      WHERE from_chat_id = ?1 AND kind = 'report' AND from_run_id IS ?2`,
  );
  const forgetAwaitedStmt = db.prepare(
    `UPDATE thread_messages SET payload_json = json_remove(payload_json, '$.awaitedBy')
      WHERE from_chat_id = ? AND kind = 'report'`,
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
  const selectBranchStmt = db.prepare("SELECT worktree_branch FROM chats WHERE chat_id = ?");
  // The last run an agent worked in, and whether the thread it is under now had its words in a
  // report since: of that run, or of a later one that never began.
  const selectAnswerStmt = db.prepare(
    `SELECT a.content, a.seq,
            COALESCE((SELECT MAX(json_extract(e.payload_json, '$.contentOffset'))
                        FROM run_events e
                       WHERE e.run_id = r.run_id AND e.kind = 'activity'), 0) AS last_step_at,
            EXISTS (
              SELECT 1 FROM thread_messages told
                JOIN runs ended ON ended.run_id = told.from_run_id
                JOIN chats c ON c.chat_id = told.from_chat_id
               WHERE told.from_chat_id = r.chat_id AND told.kind = 'report'
                 AND ended.rowid >= r.rowid AND told.to_chat_id = c.parent_chat_id
                 AND told.state <> 'cancelled' AND told.state_reason IS NOT 'thread_deleted'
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
  const listHeldBackStopsStmt = db.prepare(
    `SELECT id FROM thread_messages
      WHERE from_chat_id = ?1 AND to_chat_id <> ?2 AND ${isHeldBackSql}`,
  );
  const takeAlongStmt = db.prepare(
    `UPDATE thread_messages
        SET to_chat_id = ?2, payload_json = json_patch(payload_json, '{"stoppedAlong":false}')
      WHERE id = ?1`,
  );
  const keepMovedReportsStmt = db.prepare(
    `UPDATE thread_messages AS told
        SET state = iif(told.state = 'pending', 'cancelled', told.state),
            state_reason = 'thread_deleted',
            to_chat_id = (SELECT parent_chat_id FROM chats WHERE chat_id = told.from_chat_id)
      WHERE told.to_chat_id = ?1 AND told.kind = 'report'
        AND EXISTS (
          SELECT 1 FROM chats c WHERE c.chat_id = told.from_chat_id AND c.parent_chat_id <> ?1
        )`,
  );
  const forgetOldStopsStmt = db.prepare(
    `UPDATE thread_messages SET payload_json = json_patch(payload_json, '{"stoppedAlong":false}')
      WHERE from_chat_id = ? AND from_run_id IS NOT ? AND ${isHeldBackSql}`,
  );
  const selectStopStmt = db.prepare(
    `SELECT r.finished_at,
            c.created_by = 'agent' AND (c.parent_chat_id IS NULL OR EXISTS (
              SELECT 1 FROM thread_messages b
               WHERE b.to_chat_id = c.chat_id AND b.kind = 'brief' AND b.from_chat_id IS NULL
            )) AS lost_parent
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

  /**
   * Whether its last run was reported, and whether that is still the last word: the thread above
   * waits for nothing since, or the person has yet to say whether what it sent may go on.
   */
  const readReported = ({ chatId, lastRunId, parentId }: ReadThread) => {
    const row = selectReportedStmt.get(chatId, lastRunId, parentId);
    const isTold = Number(row?.told) > 0;
    return { isTold, isLastWord: Number(row?.settled) > 0 || (isTold && row?.is_paused === 1) };
  };
  const isReported = (thread: ReadThread): boolean => readReported(thread).isLastWord;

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
      ...(body === "" ? { wroteNothing: true } : {}),
    };
    const refused = listRefusedSinceStmt
      .all(thread.chatId)
      .map((row) => readTextColumn(dbPath, row.from_label, "corrupt_thread_message_label"));
    const note =
      refused.length > 0
        ? refusedNote(refused)
        : readReported(thread).isTold
          ? nothingNewNote
          : null;
    return addReportInTx({
      fromChatId: thread.chatId,
      fromRunId: thread.lastRunId,
      toChatId,
      body: note === null ? body : `${note}\n\n${body}`.trim(),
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
       * The agent of `toldId` is told how these threads are doing. Of one inside it that is not
       * done it hears through the thread directly under it, so that is what it waits for. Not for
       * one that sends no report of its Stop, though it may look at work until that is over.
       */
      noteToldInTx: (
        toldId: string,
        threads: ReturnType<ReadThreads>,
        chatIds: ReadonlyArray<string>,
      ): void => {
        const open = chatIds.filter((chatId) => isOpen(threads.get(chatId)));
        if (open.length === 0) return;
        const under = listDirectlyUnderStmt
          .all(toldId, JSON.stringify(open))
          .map((row) => readTextColumn(dbPath, row.chat_id, "corrupt_chat_id"));
        if (under.length === 0) return;
        const lastRunId = selectLastRunStmt.get(toldId)?.run_id ?? null;
        const silent = new Set(listHeldBackStmt.all(lastRunId).map((row) => row.from_chat_id));
        const awaited = under.every((chatId) => threads.has(chatId)) ? threads : readThreads(under);
        for (const chatId of under) {
          if (silent.has(chatId) || !isOpen(awaited.get(chatId))) continue;
          args.noteAwaitedInTx({ from: toldId, to: chatId });
        }
      },

      /** The thread above waits for this one no longer: it was stopped along with it, or did that. */
      forgetAwaitedInTx: (chatId: string): void => {
        forgetAwaitedStmt.run(chatId);
      },

      /** The same for every tree, when the app starts. */
      saveAllDueReportsInTx: (at?: string): ReadonlyArray<StudioThreadMessage> => {
        const parents = listParentsStmt
          .all()
          .map((row) => readTextColumn(dbPath, row.chat_id, "corrupt_chat_id"));
        return parents.length === 0 ? [] : saveDueIn(parents, at);
      },

      /**
       * Before a thread is deleted: its parent must not wait for work that is gone. What threads
       * told it that are under another one by now is kept with that one, but never delivered there:
       * it only says that they told of that work, or they would again.
       */
      reportDeletedInTx: (chatId: string): StudioThreadMessage | null => {
        keepMovedReportsStmt.run(chatId);
        const thread = readThreads([chatId]).get(chatId);
        if (thread === undefined || thread.parentId === null || !hasWork(thread)) return null;
        const isTold = isReported(thread);
        // With its runs gone, nothing shows any more that it went on after a Stop.
        forgetOldStopsStmt.run(chatId, isTold ? thread.lastRunId : null);
        return isTold ? null : reportInTx(thread, thread.parentId, "deleted", undefined);
      },

      /**
       * After a thread went under another one: that it was stopped is that one's to know now, which
       * was not stopped along with it. One moved out has nobody above it, so the thread it was
       * stopped with still hears of it.
       */
      takeHeldBackAlongInTx: (chatId: string, parentChatId: string): void => {
        for (const { id } of listHeldBackStopsStmt.all(chatId, parentChatId)) {
          takeAlongStmt.run(id ?? null, parentChatId);
        }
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
       * went with the thread it was for, wherever this one was moved since: an agent there may have
       * done it, or the person.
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
