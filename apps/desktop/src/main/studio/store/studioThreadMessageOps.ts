import type {
  StudioRunStatus,
  StudioThreadMessage,
  StudioThreadMessageKind,
  StudioThreadMessageStateReason,
} from "@zeke/shared";
import {
  shortenStudioThreadReport,
  studioThreadMessageBodyMaxLength,
  studioThreadMessagePayloadMaxLength,
  studioUserStopErrorCode,
} from "@zeke/shared/studioState";
import { studioUntitledChatTitle } from "@zeke/shared/studioTitles";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  clampSqlLimit,
  decodeRunStatus,
  decodeThreadMessageRow,
  inStudioTransaction,
  readTextColumn,
  requireRow,
  type SqlRow,
  storedInstant,
  terminalRunSql,
} from "./studioRows.ts";
import {
  StudioInvalidInputError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
} from "./studioStoreErrors.ts";
import type { ThreadTalkRules } from "./studioThreadTalkOps.ts";
import {
  assertGuard,
  assertNonEmptyId,
  assertNullableId,
  assertOptionalId,
  assertOptionalIsoTimestamp,
  isStudioThreadMessageKind,
  stringifyJsonInput,
} from "./studioValidation.ts";

/**
 * The mailbox between threads, and from a thread to the person, for one
 * scoped Studio SQLite database. A message is saved `pending` before anything
 * acts on it, and a queued run takes every pending message of its thread.
 *
 * When a run ends (`settleRunInTx`, in the transaction that ends it, and at
 * startup for any the app left behind):
 *
 * - What it took and its agent never got (`runs.started_at` is empty) is
 *   `pending` again, or `cancelled` when somebody stopped the run on purpose
 *   (`user_stop`), but for reports, which wait for the thread's next run
 *   (`keptReason`). Once it started, the agent may have read them, so they
 *   are never sent a second time.
 * - A run stopped on purpose takes back the questions it asked. Stop takes back
 *   whatever its thread asked, so when the run had begun, and its agent never got the answers
 *   it held, their questions go too.
 *
 * A question is open until it is answered, or cancelled: with the thread that
 * asked it, by its id, or once the person goes on in that thread instead
 * (until it turns out that the agent never got what they wrote).
 * An open one never waits on a thread that will not answer: when the run that
 * read it ends, or the thread asked is stopped, settled, deleted or no longer
 * the parent, the person is asked instead. So is the person when an answer is
 * cancelled before it was read.
 */

export interface AddThreadMessageInput {
  readonly id?: string;
  /** The sending thread; `null` when the person sent it. */
  readonly fromChatId: string | null;
  /**
   * Missing takes the sending thread's title as it is now. Never saved for the
   * person: an empty label is what tells their messages from those of a thread
   * deleted since (`isThreadMessageFromPerson`).
   */
  readonly fromLabel?: string;
  /** The sending thread's run it was sent from. A `question` must name it. */
  readonly fromRunId?: string | null;
  /**
   * The receiving thread; `null` asks the person, for a `question` only. A
   * question to a settled thread is saved for the person too.
   */
  readonly toChatId: string | null;
  readonly kind: StudioThreadMessageKind;
  /** Not blank, and at most `studioThreadMessageBodyMaxLength`; a longer report is shortened. */
  readonly body: string;
  /** Anything JSON can hold, for the window or a tool to read back. As text, at most `studioThreadMessagePayloadMaxLength`. */
  readonly payload?: unknown;
  /**
   * An `answer` must name the question it answers, go to the thread that
   * asked, and come from whoever was asked or from the person.
   */
  readonly inReplyTo?: string | null;
  readonly createdAt?: string;
}

/** What a sub-thread tells its parent as its work ends (`studioReportOps.ts`). */
export interface ThreadReportInput extends Pick<
  AddThreadMessageInput,
  "body" | "payload" | "createdAt"
> {
  readonly fromChatId: string;
  /** The last run of the work; `null` when the thread never had one. */
  readonly fromRunId: string | null;
  readonly toChatId: string;
}

export interface AnswerQuestionInput extends Pick<
  AddThreadMessageInput,
  "id" | "body" | "payload" | "createdAt"
> {
  readonly questionId: string;
}

export interface HandQuestionToPersonInput {
  readonly questionId: string;
  /** The thread that was asked and passes the question on. */
  readonly askedChatId: string;
}

/** What ending a run did to messages. */
export interface SettledRunMessages {
  /**
   * What the run took and its agent never got, as it is now: `pending` again,
   * `cancelled`, or a question that is now for the person.
   */
  readonly returnedThreadMessages: ReadonlyArray<StudioThreadMessage>;
  /** Every question that is now for the person (`toChatId` is `null`). */
  readonly questionsForPerson: ReadonlyArray<StudioThreadMessage>;
  /**
   * With `neverReachedAgent`: questions the run had closed, open again as they
   * are now. One that is `pending` for a thread waits to wake it.
   */
  readonly reopenedQuestions: ReadonlyArray<StudioThreadMessage>;
}

/** Questions one thread asked, or any thread of the tree this one is in. */
export type OpenQuestionsFilter = { readonly chatId: string } | { readonly treeOf: string };

/** How much a run takes at once; the rest stays pending for a later run. */
export interface ClaimThreadMessagesLimit {
  readonly maxCount: number;
  /** Over all the bodies, each counted up to `maxCharsEach`. The oldest always fits. */
  readonly maxChars: number;
  readonly maxCharsEach: number;
}

export type CancelThreadMessagesFilter =
  | {
      readonly toChatIds: ReadonlyArray<string>;
      /** The person stopped their work, so no report starts them until they go on. */
      readonly byPerson?: boolean;
    }
  | { readonly ids: ReadonlyArray<string> };

export interface ListThreadMessagesOptions {
  /** How many of the newest to read; 500 unless given, 1,000 at most. */
  readonly limit?: number;
}

/** Waits for its thread's next run. One the person must let through first does not (`studioThreadTalkOps.ts`). */
export const waitsForRunSql = "state = 'pending' AND state_reason IS NULL";

const oldestFirst = "ORDER BY created_at ASC, rowid ASC";

/**
 * Whether message `alias` is a question that still waits for an answer. One whose thread was
 * deleted does not, though its answer went with that thread.
 */
export const isOpenQuestionSql = (alias: string): string => `(
  ${alias}.kind = 'question' AND ${alias}.state <> 'cancelled'
  AND ${alias}.from_chat_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM thread_messages answer
     WHERE answer.in_reply_to = ${alias}.id AND answer.kind = 'answer'
       AND answer.state <> 'cancelled'
  )
  -- One about a message to send, or a doc to edit, is settled with it, also when its answer
  -- was never read.
  AND NOT EXISTS (
    SELECT 1 FROM workspace_sends sending
     WHERE sending.id = ${alias}.id AND sending.status <> 'waiting'
  )
  AND NOT EXISTS (
    SELECT 1 FROM space_edits editing
     WHERE editing.id = ${alias}.id AND editing.status <> 'waiting'
  )
)`;

const isAtWorkSql = (runId: string): string => `EXISTS (
  SELECT 1 FROM runs closer
   WHERE closer.run_id = ${runId} AND closer.status NOT IN (${terminalRunSql})
)`;

/**
 * Whether what question `alias` shows must be kept: it is open, or could be again. Its closing
 * counts once the run that closed it ended with it still closed. A run hands back what its agent
 * never got only as it ends (`settleRunInTx`), and an unread answer can still be cancelled.
 */
export const keepsPicturesSql = (alias: string): string => `(
  ${alias}.kind = 'question' AND ${alias}.from_chat_id IS NOT NULL
  AND CASE ${alias}.state
    WHEN 'cancelled' THEN ${isAtWorkSql(`${alias}.passed_by_run_id`)}
    ELSE NOT EXISTS (
      SELECT 1 FROM thread_messages answer
       WHERE answer.in_reply_to = ${alias}.id AND answer.kind = 'answer'
         AND answer.state = 'delivered' AND NOT ${isAtWorkSql("answer.delivered_run_id")}
    ) END
)`;

/**
 * The reason on a report whose reader was stopped before it read this. The thread's next
 * run takes it like any other message, but it starts none, and nothing waits for it.
 */
const keptReason = "reader_stopped" satisfies StudioThreadMessageStateReason;

/**
 * Whether question `alias` was asked before the message the person wrote for run
 * `runId`, so that run passes it over. By `seq`: what they wrote before the thread
 * asked says nothing about the question.
 */
export const isPassedOverByRunSql = (alias: string, runId: string): string => `(
  ${alias}.asked_after_seq < (
    SELECT said.seq FROM runs r JOIN messages said ON said.message_id = r.user_message_id
     WHERE r.run_id = ${runId} AND r.origin = 'studio' AND r.recovery_of_run_id IS NULL
  )
)`;

/**
 * The last run the thread that asked question `alias` had when a Stop closes it, kept in its
 * `delivered_run_id`: the next run to start is told, and none after it (`listLostQuestions`).
 * One taken back before it began is not it: another that was queued earlier may be the next.
 */
const closedAfterRunSql = (alias: string): string => `(
  SELECT r.run_id FROM runs r
   WHERE r.chat_id = ${alias}.from_chat_id AND r.status <> 'queued'
     AND NOT (r.started_at IS NULL AND r.status IN (${terminalRunSql}))
   ORDER BY r.rowid DESC LIMIT 1
)`;

/** Asks the person what a thread was asked, over an `UPDATE`'s own columns. */
const askPersonSql =
  "to_chat_id = NULL, state = 'pending', delivered_run_id = NULL, delivered_at = NULL";

const withPosition = "RETURNING *, rowid AS position";

/**
 * The statements that settle ended runs: the one with id `?1`, or `all` that
 * ended. Run them in this order; each is harmless to repeat.
 */
const settleSql = (which: "one" | "all") => {
  const isRun = which === "one" ? "r.run_id = ?1 AND" : "";
  const wasStopped = `EXISTS (
    SELECT 1 FROM runs stopped
     WHERE stopped.run_id = m.delivered_run_id AND stopped.error_code = '${studioUserStopErrorCode}'
  )`;
  return {
    // An answered question stays as answered, whoever took it unread.
    returnUnread: `
      UPDATE thread_messages AS m
         SET state = CASE
               WHEN m.kind = 'question' AND NOT ${isOpenQuestionSql("m")} THEN 'delivered'
               WHEN m.kind NOT IN ('question', 'report') AND ${wasStopped} THEN 'cancelled'
               ELSE 'pending' END,
             state_reason = CASE
               WHEN m.kind = 'report' AND ${wasStopped} THEN '${keptReason}'
               ELSE m.state_reason END,
             to_chat_id = CASE
               WHEN ${isOpenQuestionSql("m")} AND ${wasStopped} THEN NULL
               ELSE m.to_chat_id END,
             delivered_run_id = NULL,
             delivered_at = CASE
               WHEN m.kind = 'question' AND NOT ${isOpenQuestionSql("m")} THEN m.delivered_at END
       WHERE m.state = 'delivered'
         AND m.delivered_run_id IN (
           SELECT r.run_id FROM runs r
            WHERE ${isRun} r.status IN ('cancelled', 'failed', 'interrupted')
              AND r.started_at IS NULL
         )
      ${withPosition}`,
    askPersonWhatWasRead: `
      UPDATE thread_messages AS q SET ${askPersonSql}
       WHERE ${which === "one" ? "q.delivered_run_id = ?1 AND" : ""} ${isOpenQuestionSql("q")}
         AND EXISTS (
           SELECT 1 FROM runs r
            WHERE r.run_id = q.delivered_run_id AND r.status IN (${terminalRunSql})
         )
      ${withPosition}`,
    cancelAskedByStopped: `
      UPDATE thread_messages AS q
         SET state = 'cancelled', delivered_run_id = ${closedAfterRunSql("q")}
       WHERE ${which === "one" ? "q.from_run_id = ?1 AND" : ""} ${isOpenQuestionSql("q")}
         AND EXISTS (
           SELECT 1 FROM runs r
            WHERE r.run_id = q.from_run_id AND r.status IN (${terminalRunSql})
              AND r.error_code = '${studioUserStopErrorCode}'
         )
      ${withPosition}`,
  };
};

const byAge = (left: SqlRow, right: SqlRow): number =>
  String(left.created_at) < String(right.created_at)
    ? -1
    : String(left.created_at) > String(right.created_at)
      ? 1
      : Number(left.position) - Number(right.position);

/** The questions that the cancelled answers among these were for. */
const questionIdsOf = (rows: ReadonlyArray<SqlRow>) =>
  rows
    .filter((row) => row.kind === "answer" && row.state === "cancelled")
    .map((row) => row.in_reply_to);

const invalidMessage = (field: string, reason: string): StudioInvalidInputError =>
  new StudioInvalidInputError({ entity: "thread_message", field, reason });

const assertBody = (body: unknown): void => {
  if (typeof body !== "string" || body.trim().length === 0) {
    throw invalidMessage("body", "empty_body");
  }
  if (body.length > studioThreadMessageBodyMaxLength) {
    throw invalidMessage("body", "body_too_long");
  }
};

const payloadText = (payload: unknown): string | null => {
  if (payload === undefined || payload === null) {
    return null;
  }
  const text = stringifyJsonInput("thread_message", "payload", payload);
  if (text.length > studioThreadMessagePayloadMaxLength) {
    throw invalidMessage("payload", "payload_too_large");
  }
  return text;
};

/** What a report says when the thread wrote none. */
const emptyReportBody = "This thread ended without writing a report.";
const lostPayloadNote = "[Its details could not be saved with it.]";

export const makeThreadMessageOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly talks: ThreadTalkRules;
}) => {
  const { db, dbPath, runOp, talks } = args;

  const selectThreadStmt = db.prepare(
    "SELECT title, status FROM chats WHERE chat_id = ? AND deleted_at IS NULL",
  );
  const selectRunStmt = db.prepare("SELECT chat_id, status FROM runs WHERE run_id = ?");
  const selectMessageStmt = db.prepare("SELECT * FROM thread_messages WHERE id = ?");
  const selectAnswerStmt = db.prepare(
    `SELECT 1 FROM thread_messages
      WHERE in_reply_to = ? AND kind = 'answer' AND state <> 'cancelled'`,
  );
  const insertMessageStmt = db.prepare(
    `INSERT INTO thread_messages (id, from_chat_id, from_label, from_run_id, to_chat_id, kind, body, payload_json, in_reply_to, state, created_at, asked_after_seq)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', ?10,
             CASE ?6 WHEN 'question' THEN (SELECT MAX(seq) FROM messages WHERE chat_id = ?2) END)
     RETURNING *`,
  );
  const listPendingStmt = db.prepare(
    `SELECT * FROM thread_messages WHERE to_chat_id = ? AND ${waitsForRunSql} ${oldestFirst}`,
  );
  const listChatsWithPendingStmt = db.prepare(
    `SELECT m.to_chat_id
       FROM thread_messages m
       JOIN chats c ON c.chat_id = m.to_chat_id
      WHERE m.state = 'pending' AND m.state_reason IS NULL AND c.status = 'active' AND c.deleted_at IS NULL
      GROUP BY m.to_chat_id
      ORDER BY min(m.created_at) ASC, min(m.rowid) ASC`,
  );
  const claimStmt = db.prepare(
    `UPDATE thread_messages
        SET state = 'delivered', delivered_run_id = ?, delivered_at = ?
      WHERE state = 'pending' AND id IN (SELECT value FROM json_each(?))`,
  );
  // `state` is set too, so the thread's row hears of it (`studioThreadMailOps.ts`).
  const readKeptReportsStmt = db.prepare(
    `UPDATE thread_messages SET state = 'pending', state_reason = NULL
      WHERE to_chat_id = ? AND state = 'pending' AND state_reason = '${keptReason}'`,
  );
  const listPendingSizesStmt = db.prepare(
    `SELECT id, kind, length(body) AS size, sent_reach FROM thread_messages
      WHERE to_chat_id = ? AND ${waitsForRunSql} ${oldestFirst}`,
  );
  const listDeliveredStmt = db.prepare(
    `SELECT * FROM thread_messages
      WHERE to_chat_id = ? AND state = 'delivered' ${oldestFirst}`,
  );
  const noteStoppedStmt = db.prepare(
    `UPDATE thread_messages SET delivered_run_id = ?
      WHERE state = 'cancelled' AND delivered_run_id IS NULL
        AND id IN (SELECT value FROM json_each(?))`,
  );
  const countStoppedStmt = db.prepare(
    `SELECT delivered_run_id AS run_id, count(*) AS count FROM thread_messages
      WHERE to_chat_id = ? AND state = 'cancelled' AND delivered_run_id IS NOT NULL
      GROUP BY delivered_run_id`,
  );
  const listTakenByRunStmt = db.prepare(
    // One cancelled since then still names the run, but is not for its agent any more.
    `SELECT * FROM thread_messages
      WHERE delivered_run_id = ? AND state = 'delivered' ${oldestFirst}`,
  );
  const prepareSettle = (which: "one" | "all") => {
    const sql = settleSql(which);
    return {
      returnUnread: db.prepare(sql.returnUnread),
      askPersonWhatWasRead: db.prepare(sql.askPersonWhatWasRead),
      cancelAskedByStopped: db.prepare(sql.cancelAskedByStopped),
    };
  };
  const settleOneStmts = prepareSettle("one");
  const settleAllStmts = prepareSettle("all");
  // One that only waited was never counted as begun, so there is nothing to take back.
  const forgetStartStmt = db.prepare(
    `UPDATE runs SET started_at = NULL
      WHERE run_id = ? AND started_at IS NOT NULL
        AND status IN ('cancelled', 'failed', 'interrupted')
        AND assistant_message_id IS NULL`,
  );
  const askPersonAgainStmt = db.prepare(
    `UPDATE thread_messages AS q SET ${askPersonSql}
      WHERE q.id IN (SELECT value FROM json_each(?))
        AND ${isOpenQuestionSql("q")}
      ${withPosition}`,
  );
  const closeUnansweredStmt = db.prepare(
    `UPDATE thread_messages AS q SET state = 'cancelled', delivered_run_id = ${closedAfterRunSql("q")}
      WHERE q.id IN (SELECT value FROM json_each(?)) AND ${isOpenQuestionSql("q")}`,
  );
  const closePassedQuestionsStmt = db.prepare(
    `UPDATE thread_messages AS q SET state = 'cancelled', passed_by_run_id = ?1
      WHERE q.kind = 'question'
        AND q.from_chat_id = (SELECT chat_id FROM runs WHERE run_id = ?1)
        AND ${isPassedOverByRunSql("q", "?1")}
        AND ${isOpenQuestionSql("q")}`,
  );
  const reopenPassedStmt = db.prepare(
    `UPDATE thread_messages
        SET state = CASE WHEN delivered_run_id IS NULL THEN 'pending' ELSE 'delivered' END,
            passed_by_run_id = NULL
      WHERE kind = 'question' AND state = 'cancelled' AND passed_by_run_id = ?1
        AND from_chat_id = (SELECT chat_id FROM runs WHERE run_id = ?1)
      ${withPosition}`,
  );
  // Whoever was asked may have finished, been settled or lost the asker while it was closed.
  const askPersonIfDesertedStmt = db.prepare(
    `UPDATE thread_messages AS q SET ${askPersonSql}
      WHERE q.id IN (SELECT value FROM json_each(?)) AND q.to_chat_id IS NOT NULL
        AND (
          EXISTS (
            SELECT 1 FROM runs r
             WHERE r.run_id = q.delivered_run_id AND r.status IN (${terminalRunSql})
          )
          OR EXISTS (SELECT 1 FROM chats c WHERE c.chat_id = q.to_chat_id AND c.status = 'archived')
          OR q.to_chat_id IS NOT (
            SELECT asker.parent_chat_id FROM chats asker WHERE asker.chat_id = q.from_chat_id
          )
        )
      ${withPosition}`,
  );
  // Cancelled on purpose while closed: that run no longer opens them again.
  const forgetPassedStmt = db.prepare(
    `UPDATE thread_messages SET passed_by_run_id = NULL
      WHERE kind = 'question' AND passed_by_run_id IS NOT NULL
        AND (id IN (SELECT value FROM json_each(?1))
          OR from_chat_id IN (SELECT value FROM json_each(?2)))`,
  );
  // An answer their queued run holds was not read, and will not be: that run is being stopped.
  const cancelAskedByChatsStmt = db.prepare(
    `UPDATE thread_messages AS q
        SET state = 'cancelled', delivered_run_id = ${closedAfterRunSql("q")}
      WHERE q.kind = 'question' AND q.state <> 'cancelled'
        AND q.from_chat_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (
          SELECT 1 FROM thread_messages answer
           WHERE answer.in_reply_to = q.id AND answer.kind = 'answer'
             AND answer.state <> 'cancelled'
             AND NOT EXISTS (
               SELECT 1 FROM runs holder
                WHERE holder.run_id = answer.delivered_run_id AND holder.started_at IS NULL
             )
        )
      ${withPosition}`,
  );
  // A thread among the stopped ones takes its question with it; any other still wants an answer.
  // What was paused waits for nobody's word any more, so it keeps no reason.
  const cancelToChatsStmt = db.prepare(
    `UPDATE thread_messages AS m
        SET state = CASE
              WHEN m.kind = 'question'
                AND m.from_chat_id NOT IN (SELECT value FROM json_each(?1)) THEN 'pending'
              WHEN m.kind = 'report' THEN 'pending'
              ELSE 'cancelled' END,
            state_reason = CASE WHEN m.kind = 'report' THEN '${keptReason}' END,
            to_chat_id = CASE
              WHEN m.kind = 'question'
                AND m.from_chat_id NOT IN (SELECT value FROM json_each(?1)) THEN NULL
              ELSE m.to_chat_id END,
            delivered_run_id = CASE
              WHEN m.kind = 'question'
                AND m.from_chat_id IN (SELECT value FROM json_each(?1))
                THEN ${closedAfterRunSql("m")} END
      WHERE m.state = 'pending' AND m.to_chat_id IN (SELECT value FROM json_each(?1))
        AND m.state_reason IS NOT '${keptReason}'
      ${withPosition}`,
  );
  const cancelIdsStmt = db.prepare(
    `UPDATE thread_messages AS m SET state = 'cancelled', state_reason = NULL
      WHERE m.id IN (SELECT value FROM json_each(?)) AND m.kind <> 'question'
        AND m.state = 'pending'
      ${withPosition}`,
  );
  const cancelQuestionIdsStmt = db.prepare(
    `UPDATE thread_messages AS q SET state = 'cancelled'
      WHERE q.id IN (SELECT value FROM json_each(?)) AND ${isOpenQuestionSql("q")}
      ${withPosition}`,
  );
  // An answered question to the person has nobody else to show it to, so it goes too.
  const deleteQuestionsToPersonStmt = db.prepare(
    "DELETE FROM thread_messages WHERE from_chat_id = ? AND kind = 'question' AND to_chat_id IS NULL",
  );
  const cancelQuestionsFromStmt = db.prepare(
    `UPDATE thread_messages AS q SET state = 'cancelled'
      WHERE q.from_chat_id = ? AND q.kind = 'question' AND ${isOpenQuestionSql("q")}`,
  );
  // Closed because the person went on, but open again if that never reached the agent: by then
  // only the person is left to ask, and a question still naming the thread would go with it.
  const forgetAskedInPassedStmt = db.prepare(
    `UPDATE thread_messages
        SET to_chat_id = NULL, delivered_run_id = NULL, delivered_at = NULL
      WHERE to_chat_id = ? AND kind = 'question' AND state = 'cancelled'
        AND passed_by_run_id IS NOT NULL`,
  );
  const handQuestionsToPersonStmt = db.prepare(
    `UPDATE thread_messages AS q
        SET ${askPersonSql}
      WHERE q.to_chat_id = ?1 AND (?2 IS NULL OR q.from_chat_id = ?2)
        AND ${isOpenQuestionSql("q")}
      ${withPosition}`,
  );
  const markAnsweredStmt = db.prepare(
    `UPDATE thread_messages SET state = 'delivered', delivered_at = ?
      WHERE id = ? AND state = 'pending'`,
  );
  const prepareOpenForPerson = (whichChats: string) =>
    db.prepare(
      `SELECT q.* FROM thread_messages q
        WHERE q.kind = 'question' AND q.to_chat_id IS NULL AND ${isOpenQuestionSql("q")}
          AND ${whichChats}
        ORDER BY q.created_at ASC, q.rowid ASC`,
    );
  const isActiveAskerSql = `EXISTS (
    SELECT 1 FROM chats c WHERE c.chat_id = q.from_chat_id AND c.status = 'active'
  )`;
  const listOpenForPersonStmt = prepareOpenForPerson(isActiveAskerSql);
  const listOpenForPersonFromChatStmt = prepareOpenForPerson(
    `q.from_chat_id = ? AND ${isActiveAskerSql}`,
  );
  const listOpenForPersonInTreeStmt = prepareOpenForPerson(
    `q.from_chat_id IN (
       WITH top(chat_id) AS (SELECT COALESCE(root_chat_id, chat_id) FROM chats WHERE chat_id = ?)
       SELECT chat_id FROM top
       UNION ALL
       SELECT c.chat_id FROM top CROSS JOIN chats c ON c.root_chat_id = top.chat_id
     ) AND ${isActiveAskerSql}`,
  );
  const listForChatStmt = db.prepare(
    `SELECT * FROM (
       SELECT rowid AS position, * FROM thread_messages
        WHERE to_chat_id = ?1 OR from_chat_id = ?1
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?2
     )
     ORDER BY created_at ASC, position ASC`,
  );

  const decode = (row: SqlRow): StudioThreadMessage => decodeThreadMessageRow(dbPath, row);

  const requireThread = (
    chatId: string,
  ): { readonly title: string; readonly isSettled: boolean } => {
    const row = selectThreadStmt.get(chatId);
    if (row === undefined) {
      throw new StudioNotFoundError({ entity: "chat", id: chatId });
    }
    return {
      title: readTextColumn(dbPath, row.title, "corrupt_chat_title"),
      isSettled: row.status === "archived",
    };
  };

  const requireRun = (
    runId: string,
  ): { readonly chatId: string; readonly status: StudioRunStatus } => {
    const row = selectRunStmt.get(runId);
    if (row === undefined) {
      throw new StudioNotFoundError({ entity: "run", id: runId });
    }
    return {
      chatId: readTextColumn(dbPath, row.chat_id, "corrupt_run_chat_id"),
      status: decodeRunStatus(dbPath, row.status),
    };
  };

  const assertUnanswered = (question: StudioThreadMessage): void => {
    const answered = selectAnswerStmt.get(question.id) !== undefined;
    if (answered || question.state === "cancelled") {
      throw new StudioInvalidTransitionError({
        entity: "thread_message",
        id: question.id,
        from: answered ? "answered" : "cancelled",
        to: "answered",
        reason: answered ? "already_answered" : "question_cancelled",
      });
    }
  };

  const assertReply = (input: AddThreadMessageInput): void => {
    const inReplyTo = input.inReplyTo ?? null;
    if (inReplyTo === null) {
      if (input.kind === "answer") {
        throw invalidMessage("inReplyTo", "answer_needs_question");
      }
      return;
    }
    const row = selectMessageStmt.get(inReplyTo);
    if (row === undefined) {
      throw new StudioNotFoundError({ entity: "thread_message", id: inReplyTo });
    }
    if (input.kind !== "answer") {
      return;
    }
    const question = decode(row);
    if (question.kind !== "question" || question.fromChatId !== input.toChatId) {
      throw invalidMessage("inReplyTo", "not_a_question_from_that_thread");
    }
    if (input.fromChatId !== null && input.fromChatId !== question.toChatId) {
      throw invalidMessage("fromChatId", "not_the_one_asked");
    }
    assertUnanswered(question);
  };

  const assertSender = (input: AddThreadMessageInput): void => {
    const fromRunId = input.fromRunId ?? null;
    if (input.kind === "question" && fromRunId === null) {
      throw invalidMessage("fromRunId", "question_needs_run");
    }
    if (input.toChatId === null && input.kind !== "question") {
      throw invalidMessage("toChatId", "only_questions_go_to_the_person");
    }
    if (input.fromChatId !== null && input.fromChatId === input.toChatId) {
      throw invalidMessage("toChatId", "same_thread");
    }
    const run = fromRunId === null ? null : requireRun(fromRunId);
    if (run !== null && run.chatId !== input.fromChatId) {
      throw new StudioNotFoundError({ entity: "run", id: fromRunId ?? "" });
    }
    // Its last words would wake a thread that Stop has already gone past.
    if (run?.status === "cancelling" && input.kind !== "report") {
      throw new StudioInvalidTransitionError({
        entity: "run",
        id: fromRunId ?? "",
        from: run.status,
        to: "sending",
        reason: "run_stopping",
      });
    }
  };

  /** Saves a message in the caller's transaction, which must be open. */
  const addThreadMessageInTx = (input: AddThreadMessageInput): StudioThreadMessage => {
    assertOptionalId("thread_message", "id", input.id);
    assertNullableId("thread_message", "fromChatId", input.fromChatId);
    assertNullableId("thread_message", "fromRunId", input.fromRunId);
    assertNullableId("thread_message", "toChatId", input.toChatId);
    assertNullableId("thread_message", "inReplyTo", input.inReplyTo);
    assertOptionalIsoTimestamp("thread_message", "createdAt", input.createdAt);
    assertGuard(
      "thread_message",
      "kind",
      "invalid_thread_message_kind",
      isStudioThreadMessageKind,
      input.kind,
    );
    const body =
      input.kind === "report" && typeof input.body === "string"
        ? shortenStudioThreadReport(input.body)
        : input.body;
    assertBody(body);
    const payloadJson = payloadText(input.payload);
    const asksSettled =
      input.toChatId !== null &&
      requireThread(input.toChatId).isSettled &&
      input.kind === "question";
    const senderTitle = input.fromChatId === null ? "" : requireThread(input.fromChatId).title;
    assertSender(input);
    assertReply(input);
    const createdAt = storedInstant(input.createdAt);
    const label = (input.fromLabel ?? senderTitle).trim();
    const row = insertMessageStmt.get(
      input.id ?? randomUUID(),
      input.fromChatId,
      input.fromChatId === null ? "" : label || studioUntitledChatTitle,
      input.fromRunId ?? null,
      asksSettled ? null : input.toChatId,
      input.kind,
      body,
      payloadJson,
      input.inReplyTo ?? null,
      createdAt,
    );
    if (input.kind === "answer") {
      // Whoever was asked need not hear it any more.
      markAnsweredStmt.run(createdAt, input.inReplyTo ?? null);
    }
    const saved = decode(requireRow(dbPath, row, "missing_thread_message_after_insert"));
    talks.noteMessageInTx(saved);
    if (saved.kind === "answer" && saved.fromChatId === null && saved.toChatId !== null) {
      talks.personSpokeInTx(saved.toChatId);
    }
    return saved;
  };

  /** Saves a report whatever it holds, so that it never keeps a run from ending. */
  const addReportInTx = (input: ThreadReportInput): StudioThreadMessage => {
    let payload = input.payload;
    let body = input.body.trim().length === 0 ? emptyReportBody : input.body;
    try {
      payloadText(payload);
    } catch {
      payload = null;
      body = `${lostPayloadNote}\n\n${body}`;
    }
    return addThreadMessageInTx({ ...input, body, payload, kind: "report" });
  };

  const decodeByAge = (rows: ReadonlyArray<SqlRow>): ReadonlyArray<StudioThreadMessage> =>
    rows.toSorted(byAge).map(decode);

  /** The questions these cancelled answers were for, which the person is asked again. */
  const askAgainFor = (rows: ReadonlyArray<SqlRow>): ReadonlyArray<SqlRow> => {
    const questionIds = questionIdsOf(rows);
    return questionIds.length === 0 ? [] : askPersonAgainStmt.all(JSON.stringify(questionIds));
  };

  const settleWith = (
    statements: ReturnType<typeof prepareSettle>,
    /** The run was at work for all anybody knew, also when it was stopped. */
    hadBegun: boolean,
    ...params: ReadonlyArray<string>
  ): SettledRunMessages => {
    const unread = statements.returnUnread.all(...params);
    if (hadBegun) closeUnansweredStmt.run(JSON.stringify(questionIdsOf(unread)));
    const again = askAgainFor(unread);
    const read = statements.askPersonWhatWasRead.all(...params);
    // Asked by a run that was stopped too, so what the first steps did with it is out of date.
    const cancelled = new Map(
      statements.cancelAskedByStopped.all(...params).map((row) => [row.id, row]),
    );
    const now = (rows: ReadonlyArray<SqlRow>) => rows.map((row) => cancelled.get(row.id) ?? row);
    return {
      returnedThreadMessages: decodeByAge(now(unread).filter((row) => row.state !== "delivered")),
      questionsForPerson: decodeByAge(
        now([...unread, ...again, ...read]).filter(
          (row) => row.kind === "question" && row.to_chat_id === null && row.state !== "cancelled",
        ),
      ),
      reopenedQuestions: [],
    };
  };

  /** What the person wrote never got there, so the questions it went past are open again. */
  const reopenPassedInTx = (runId: string): ReadonlyArray<SqlRow> => {
    const reopened = reopenPassedStmt.all(runId);
    if (reopened.length === 0) {
      return [];
    }
    const forPerson = new Map(
      askPersonIfDesertedStmt
        .all(JSON.stringify(reopened.map((row) => row.id)))
        .map((row) => [row.id, row]),
    );
    return reopened.map((row) => forPerson.get(row.id) ?? row);
  };

  /**
   * Settles the messages of a run that just ended, by the rules at the top
   * of this file. `neverReachedAgent` says it was marked as started but its
   * agent got nothing: it counts as not started from then on.
   */
  const settleRunInTx = (runId: string, neverReachedAgent: boolean): SettledRunMessages => {
    const isForgotten = neverReachedAgent && Number(forgetStartStmt.run(runId).changes) > 0;
    if (isForgotten) talks.noteRunForgottenInTx(runId);
    const reopened = isForgotten ? reopenPassedInTx(runId) : [];
    const settled = settleWith(settleOneStmts, isForgotten, runId);
    return {
      ...settled,
      questionsForPerson: [
        ...decodeByAge(reopened.filter((row) => row.to_chat_id === null)),
        ...settled.questionsForPerson,
      ],
      reopenedQuestions: decodeByAge(reopened),
    };
  };

  const cancelIdsInTx = (ids: ReadonlyArray<string>): ReadonlyArray<SqlRow> => {
    const json = JSON.stringify(ids);
    forgetPassedStmt.run(json, "[]");
    const cancelled = cancelIdsStmt.all(json);
    const again = askAgainFor(cancelled);
    const questions = cancelQuestionIdsStmt.all(json);
    const questionIds = new Set(questions.map((row) => row.id));
    return [...cancelled, ...again.filter((row) => !questionIds.has(row.id)), ...questions];
  };

  const cancelToChatsInTx = (chatIds: ReadonlyArray<string>): ReadonlyArray<SqlRow> => {
    const json = JSON.stringify(chatIds);
    forgetPassedStmt.run("[]", json);
    // Answers to these threads go first, so the questions they were for go too.
    const changed = cancelToChatsStmt.all(json);
    return [...changed, ...cancelAskedByChatsStmt.all(json)];
  };

  /** Gives the person what `askedChatId` was asked and never answered, by one thread or by any. */
  const handQuestionsToPersonInTx = (
    askedChatId: string,
    fromChatId: string | null,
  ): ReadonlyArray<StudioThreadMessage> =>
    decodeByAge(handQuestionsToPersonStmt.all(askedChatId, fromChatId));

  /**
   * What a run may take beside the `held` it has, oldest first, never one before an older one.
   * One from a thread that may do less than this run is passed over: the mailbox refuses those.
   */
  const pendingWithin = (
    chatId: string,
    runId: string,
    held: ReadonlyArray<StudioThreadMessage>,
    limit: ClaimThreadMessagesLimit | undefined,
  ): ReadonlyArray<string> => {
    const sizeOf = (length: number): number =>
      limit === undefined ? 0 : Math.min(length, limit.maxCharsEach);
    const taken: Array<string> = [];
    let count = held.length;
    let chars = held.reduce((sum, message) => sum + sizeOf(message.body.length), 0);
    const reach = talks.reachOfRun(runId);
    for (const row of listPendingSizesStmt.all(chatId)) {
      if (!talks.mayRead(row, reach)) continue;
      const size = sizeOf(Number(row.size));
      if (
        limit !== undefined &&
        count > 0 &&
        (count >= limit.maxCount || chars + size > limit.maxChars)
      ) {
        break;
      }
      count += 1;
      chars += size;
      taken.push(readTextColumn(dbPath, row.id, "corrupt_thread_message_id"));
    }
    return taken;
  };

  return {
    helpers: {
      addThreadMessageInTx,
      addReportInTx,
      askAgainFor,
      /** The thread that was asked is not to answer: the person is. */
      askPersonInsteadInTx: (questionId: string): void => {
        askPersonAgainStmt.all(JSON.stringify([questionId]));
      },
      /** `cancelPendingThreadMessages` for stopped threads. */
      cancelToChatsInTx: (chatIds: ReadonlyArray<string>): ReadonlyArray<StudioThreadMessage> =>
        decodeByAge(cancelToChatsInTx(chatIds)),
      settleRunInTx,
      /** The same for every run that has ended, when the app starts. */
      settleEndedRunsInTx: (): SettledRunMessages => settleWith(settleAllStmts, false),
      /** The person's run is at work: what its thread had asked before is passed over. */
      closePassedQuestionsInTx: (runId: string): void => {
        closePassedQuestionsStmt.run(runId);
      },
      handQuestionsToPersonInTx,
      /**
       * Before a thread is deleted: the person gets what others still wait to
       * hear from it, and nobody is left to hear the answer to what it asked.
       */
      settleQuestionsOfDeletedInTx: (chatId: string): ReadonlyArray<StudioThreadMessage> => {
        deleteQuestionsToPersonStmt.run(chatId);
        cancelQuestionsFromStmt.run(chatId);
        forgetAskedInPassedStmt.run(chatId);
        return handQuestionsToPersonInTx(chatId, null);
      },
    },

    ops: {
      addThreadMessage: (input: AddThreadMessageInput): StudioThreadMessage =>
        runOp("add_thread_message", () =>
          inStudioTransaction(db, () => {
            const { fromChatId: from, toChatId: to } = input;
            if (input.kind === "message" && from !== null && to !== null) {
              talks.noteAwaitedInTx({ from, to });
            }
            return addThreadMessageInTx(input);
          }),
        ),

      getThreadMessage: (id: string): StudioThreadMessage | undefined =>
        runOp("get_thread_message", () => {
          const row = selectMessageStmt.get(id);
          return row === undefined ? undefined : decode(row);
        }),

      /** What waits for a thread, oldest first. */
      listPendingThreadMessages: (chatId: string): ReadonlyArray<StudioThreadMessage> =>
        runOp("list_pending_thread_messages", () => listPendingStmt.all(chatId).map(decode)),

      /**
       * The threads with something waiting, the longest wait first, such as
       * after a restart. A settled thread's messages wait until it is reopened.
       */
      listChatsWithPendingThreadMessages: (): ReadonlyArray<string> =>
        runOp("list_chats_with_pending_thread_messages", () =>
          listChatsWithPendingStmt
            .all()
            .map((row) => readTextColumn(dbPath, row.to_chat_id, "corrupt_thread_message_chat")),
        ),

      /** What a thread's runs took, oldest first; `deliveredRunId` says which run. */
      listDeliveredThreadMessages: (chatId: string): ReadonlyArray<StudioThreadMessage> =>
        runOp("list_delivered_thread_messages", () => listDeliveredStmt.all(chatId).map(decode)),

      /**
       * Gives a queued run the pending messages of its own thread, all of
       * them or the oldest within `limit`, and answers all it holds, oldest
       * first. Asking again for the same run is safe; another run never gets
       * the same message.
       */
      claimThreadMessages: (
        runId: string,
        at?: string,
        limit?: ClaimThreadMessagesLimit,
      ): ReadonlyArray<StudioThreadMessage> =>
        runOp("claim_thread_messages", () => {
          assertNonEmptyId("thread_message", "runId", runId);
          assertOptionalIsoTimestamp("thread_message", "at", at);
          return inStudioTransaction(db, () => {
            const run = requireRun(runId);
            // A started run already has its prompt, so it would never read them.
            if (run.status !== "queued") {
              throw new StudioInvalidTransitionError({
                entity: "run",
                id: runId,
                from: run.status,
                to: "claimed",
                reason: "run_not_queued",
              });
            }
            readKeptReportsStmt.run(run.chatId);
            const held = listTakenByRunStmt.all(runId).map(decode);
            const ids = pendingWithin(run.chatId, runId, held, limit);
            claimStmt.run(runId, storedInstant(at), JSON.stringify(ids));
            return listTakenByRunStmt.all(runId).map(decode);
          });
        }),

      /**
       * Cancels what is still pending for threads that are stopped
       * (`toChatIds`), but for reports, which their next run reads, with every question they asked that has no answer they
       * read, or messages by their `ids`; other messages that were read stay.
       * By id, also a question somebody has read but nobody answered. A
       * question from a thread that is not stopped too goes to the person
       * instead, as does the question of an answer cancelled by its id.
       * Answers everything it changed.
       */
      cancelPendingThreadMessages: (
        filter: CancelThreadMessagesFilter,
      ): ReadonlyArray<StudioThreadMessage> =>
        runOp("cancel_pending_thread_messages", () =>
          inStudioTransaction(db, () => {
            if ("ids" in filter) return decodeByAge(cancelIdsInTx(filter.ids));
            if (filter.byPerson === true) talks.noteWorkStoppedInTx(filter.toChatIds);
            return decodeByAge(cancelToChatsInTx(filter.toChatIds));
          }),
        ),

      /** The thread that was asked passes an open question on to the person. */
      handQuestionToPerson: (input: HandQuestionToPersonInput): StudioThreadMessage =>
        runOp("hand_question_to_person", () => {
          assertNonEmptyId("thread_message", "questionId", input.questionId);
          assertNonEmptyId("thread_message", "askedChatId", input.askedChatId);
          return inStudioTransaction(db, () => {
            const row = selectMessageStmt.get(input.questionId);
            const question = row === undefined ? undefined : decode(row);
            if (question === undefined || question.kind !== "question") {
              throw new StudioNotFoundError({ entity: "thread_message", id: input.questionId });
            }
            if (question.toChatId !== input.askedChatId) {
              throw invalidMessage("askedChatId", "not_the_one_asked");
            }
            assertUnanswered(question);
            const [handed] = askPersonAgainStmt.all(JSON.stringify([question.id]));
            return decode(requireRow(dbPath, handed, "missing_question_after_hand_over"));
          });
        }),

      /**
       * Remembers which run the person stopped when messages for its thread
       * were cancelled, in `deliveredRunId`, so the thread can say so there.
       */
      noteStoppedThreadMessages: (runId: string, ids: ReadonlyArray<string>): void =>
        runOp("note_stopped_thread_messages", () => {
          assertNonEmptyId("thread_message", "runId", runId);
          noteStoppedStmt.run(runId, JSON.stringify(ids));
        }),

      /** How many messages were cancelled with each run of a thread the person stopped. */
      countStoppedThreadMessages: (chatId: string): Readonly<Record<string, number>> =>
        runOp("count_stopped_thread_messages", () =>
          Object.fromEntries(
            countStoppedStmt
              .all(chatId)
              .map((row) => [
                readTextColumn(dbPath, row.run_id, "corrupt_delivered_run_id"),
                Number(row.count),
              ]),
          ),
        ),

      /**
       * What the person was asked and has not answered, oldest first: by one
       * thread, by a whole tree, or by all. Settled threads ask nothing.
       */
      listOpenQuestionsForPerson: (
        filter?: OpenQuestionsFilter,
      ): ReadonlyArray<StudioThreadMessage> =>
        runOp("list_open_questions_for_person", () =>
          (filter === undefined
            ? listOpenForPersonStmt.all()
            : "chatId" in filter
              ? listOpenForPersonFromChatStmt.all(filter.chatId)
              : listOpenForPersonInTreeStmt.all(filter.treeOf)
          ).map(decode),
        ),

      /**
       * Saves the person's answer for the thread that asked. A second one is
       * refused (`already_answered`), whoever gave the first. The person may
       * also answer what one thread asked another.
       */
      answerQuestionAsPerson: (input: AnswerQuestionInput): StudioThreadMessage =>
        runOp("answer_question_as_person", () => {
          const { questionId, ...answer } = input;
          assertNonEmptyId("thread_message", "questionId", questionId);
          return inStudioTransaction(db, () => {
            const row = selectMessageStmt.get(questionId);
            const askedBy = row === undefined ? null : decode(row).fromChatId;
            if (askedBy === null) {
              throw new StudioNotFoundError({ entity: "thread_message", id: questionId });
            }
            return addThreadMessageInTx({
              ...answer,
              fromChatId: null,
              toChatId: askedBy,
              kind: "answer",
              inReplyTo: questionId,
            });
          });
        }),

      /** The newest messages a thread got or sent, in any state, oldest first. */
      listThreadMessages: (
        chatId: string,
        options?: ListThreadMessagesOptions,
      ): ReadonlyArray<StudioThreadMessage> =>
        runOp("list_thread_messages", () =>
          listForChatStmt.all(chatId, clampSqlLimit(options?.limit ?? 500, 500, 1_000)).map(decode),
        ),
    },
  };
};
