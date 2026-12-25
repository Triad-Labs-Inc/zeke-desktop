import type { StudioThreadMessage } from "@zeke/shared";
import type { StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import { isTerminalRunStatus, studioUserStopErrorCode } from "@zeke/shared/studioState";
import type { DatabaseSync } from "node:sqlite";
import {
  decodeRunStatus,
  decodeThreadMessageRow,
  inStudioTransaction,
  readNullableTextColumn,
  readTextColumn,
  type SqlRow,
} from "./studioRows.ts";
import { StudioInvalidInputError, StudioNotFoundError } from "./studioStoreErrors.ts";
import {
  type AddThreadMessageInput,
  isOpenQuestionSql,
  isPassedOverByRunSql,
} from "./studioThreadMessageOps.ts";
import { assertNonEmptyId } from "./studioValidation.ts";

/**
 * Asking, and reading what was asked with its answer. A question is a row of
 * the mailbox, whose rules on who has it and when it closes are in
 * `studioThreadMessageOps.ts`.
 */

/** Enough for any real turn; a layout holds many questions, so more is an agent going round in circles. */
export const studioQuestionLimits = {
  /** Open at once, from one thread. */
  open: 5,
  /** Asked by one run, open or not. */
  perRun: 10,
} as const;

export interface AskQuestionInput extends Pick<AddThreadMessageInput, "body" | "payload"> {
  /** The same for every try of one call: it is saved once. */
  readonly id: string;
  /** The run that asks; its thread is the one that gets the answer. */
  readonly fromRunId: string;
  /** Skips the thread above, which could otherwise answer. */
  readonly onlyPerson: boolean;
}

export type AskQuestionResult =
  | { readonly kind: "asked"; readonly question: StudioThreadMessage }
  /** An earlier try saved it; nothing changed. */
  | { readonly kind: "asked_before"; readonly question: StudioThreadMessage }
  | { readonly kind: "too_many_open" }
  | { readonly kind: "too_many_in_run" }
  /** The run is over, so nobody would be left to take the question back. */
  | { readonly kind: "run_ended" };

export const makeQuestionOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly addThreadMessageInTx: (input: AddThreadMessageInput) => StudioThreadMessage;
}) => {
  const { db, dbPath, runOp, addThreadMessageInTx } = args;

  const selectMessageStmt = db.prepare("SELECT * FROM thread_messages WHERE id = ?");
  const selectAskerStmt = db.prepare(
    `SELECT r.chat_id, r.status, c.parent_chat_id
       FROM runs r JOIN chats c ON c.chat_id = r.chat_id
      WHERE r.run_id = ? AND c.deleted_at IS NULL`,
  );
  const countAskedStmt = db.prepare(
    `SELECT count(*) FILTER (WHERE q.from_run_id = ?2) AS in_run,
            count(*) FILTER (WHERE ${isOpenQuestionSql("q")}) AS open
       FROM thread_messages q
      WHERE q.from_chat_id = ?1 AND q.kind = 'question'`,
  );
  const selectAnswerStmt = db.prepare(
    `SELECT * FROM thread_messages
      WHERE in_reply_to = ? AND kind = 'answer' AND state <> 'cancelled'`,
  );
  const listAskedStmt = db.prepare(
    `SELECT * FROM thread_messages
      WHERE from_chat_id = ? AND kind = 'question'
      ORDER BY created_at ASC, rowid ASC`,
  );
  const listAnswersStmt = db.prepare(
    `SELECT a.* FROM thread_messages q
       JOIN thread_messages a ON a.in_reply_to = q.id
      WHERE q.from_chat_id = ? AND q.kind = 'question'
        AND a.kind = 'answer' AND a.state <> 'cancelled'`,
  );
  const listOpenStmt = db.prepare(
    `SELECT q.* FROM thread_messages q
       JOIN chats c ON c.chat_id = q.from_chat_id
      WHERE q.kind = 'question' AND q.state <> 'cancelled'
        AND c.status = 'active' AND c.deleted_at IS NULL AND ${isOpenQuestionSql("q")}
      ORDER BY q.created_at ASC, q.rowid ASC`,
  );
  // One cancelled by Stop is told of by the first run after it. Of older ones no more can
  // have been open at once than the limit, so the newest are enough.
  const listLostStmt = db.prepare(
    `SELECT * FROM (
     SELECT q.*, q.rowid AS position FROM thread_messages q
      WHERE q.kind = 'question'
        AND q.from_chat_id = (SELECT chat_id FROM runs WHERE run_id = ?1)
        AND (
          (${isPassedOverByRunSql("q", "?1")} AND ${isOpenQuestionSql("q")})
          OR (
            q.state = 'cancelled' AND q.passed_by_run_id IS NULL
            AND EXISTS (
              SELECT 1 FROM runs now
                JOIN runs stopped ON stopped.chat_id = now.chat_id AND stopped.rowid < now.rowid
               WHERE now.run_id = ?1 AND stopped.error_code = '${studioUserStopErrorCode}'
                 AND NOT EXISTS (
                   SELECT 1 FROM runs since
                    WHERE since.chat_id = now.chat_id AND since.started_at IS NOT NULL
                      AND since.rowid > stopped.rowid AND since.rowid < now.rowid
                 )
            )
          )
        )
      ORDER BY q.created_at DESC, q.rowid DESC
      LIMIT ${studioQuestionLimits.open}
     )
     ORDER BY created_at ASC, position ASC`,
  );

  const decode = (row: SqlRow): StudioThreadMessage => decodeThreadMessageRow(dbPath, row);

  return {
    /**
     * Saves a question, for the thread above or for the person. A thread has
     * its parent only from its own row, read here, so one moved meanwhile asks
     * the right one.
     */
    askQuestion: (input: AskQuestionInput): AskQuestionResult =>
      runOp("ask_question", () => {
        assertNonEmptyId("thread_message", "id", input.id);
        assertNonEmptyId("thread_message", "fromRunId", input.fromRunId);
        return inStudioTransaction(db, (): AskQuestionResult => {
          const before = selectMessageStmt.get(input.id);
          if (before !== undefined) {
            const question = decode(before);
            if (question.kind !== "question" || question.fromRunId !== input.fromRunId) {
              throw new StudioInvalidInputError({
                entity: "thread_message",
                field: "id",
                reason: "id_taken",
              });
            }
            return { kind: "asked_before", question };
          }
          const asker = selectAskerStmt.get(input.fromRunId);
          if (asker === undefined) {
            throw new StudioNotFoundError({ entity: "run", id: input.fromRunId });
          }
          if (isTerminalRunStatus(decodeRunStatus(dbPath, asker.status))) {
            return { kind: "run_ended" };
          }
          const fromChatId = readTextColumn(dbPath, asker.chat_id, "corrupt_run_chat_id");
          const counts = countAskedStmt.get(fromChatId, input.fromRunId);
          if (Number(counts?.in_run) >= studioQuestionLimits.perRun) {
            return { kind: "too_many_in_run" };
          }
          if (Number(counts?.open) >= studioQuestionLimits.open) {
            return { kind: "too_many_open" };
          }
          const question = addThreadMessageInTx({
            id: input.id,
            fromChatId,
            fromRunId: input.fromRunId,
            toChatId: input.onlyPerson
              ? null
              : readNullableTextColumn(dbPath, asker.parent_chat_id),
            kind: "question",
            body: input.body,
            payload: input.payload,
          });
          return { kind: "asked", question };
        });
      }),

    /** One question with its answer, or `undefined` when there is no question with that id. */
    getThreadQuestion: (id: string): StudioThreadQuestion | undefined =>
      runOp("get_thread_question", () => {
        const row = selectMessageStmt.get(id);
        if (row === undefined || row.kind !== "question") {
          return undefined;
        }
        const answer = selectAnswerStmt.get(id);
        return { question: decode(row), answer: answer === undefined ? null : decode(answer) };
      }),

    /** Everything a thread asked, whoever answers, oldest first. */
    listThreadQuestions: (chatId: string): ReadonlyArray<StudioThreadQuestion> =>
      runOp("list_thread_questions", () => {
        const answers = new Map(
          listAnswersStmt.all(chatId).map((row) => {
            const answer = decode(row);
            return [answer.inReplyTo, answer];
          }),
        );
        return listAskedStmt.all(chatId).map((row) => {
          const question = decode(row);
          return { question, answer: answers.get(question.id) ?? null };
        });
      }),

    /** Every question of a thread that is not settled which waits for an answer, from anyone. */
    listOpenQuestions: (): ReadonlyArray<StudioThreadMessage> =>
      runOp("list_open_questions", () => listOpenStmt.all().map(decode)),

    /**
     * What this run's thread asked before and will get no answer to: the person's
     * message for this run passes it over, or the thread was stopped since.
     */
    listLostQuestions: (runId: string): ReadonlyArray<StudioThreadMessage> =>
      runOp("list_lost_questions", () => listLostStmt.all(runId).map(decode)),
  };
};
