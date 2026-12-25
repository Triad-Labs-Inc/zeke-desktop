import type { StudioPermissionMode, StudioThreadMessage } from "@zeke/shared";
import type { StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import { isTerminalRunStatus, studioUserStopErrorCode } from "@zeke/shared/studioState";
import { mayStudioThreadReach, studioThreadReach } from "@zeke/shared/studioThreadTalks";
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
import type { ThreadTalkRules } from "./studioThreadTalkOps.ts";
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
  /** Every picture it shows. All must be there as it is saved: from then on they are kept for it. */
  readonly pictures?: ReadonlyArray<{ readonly fileId: string; readonly versionNumber: number }>;
}

/** Why a run can't ask now, whatever it asks. */
export type AskRefusal =
  | "too_many_open"
  | "too_many_in_run"
  /** The run is over, so nobody would be left to take the question back. */
  | "run_ended";

export type AskQuestionResult =
  | { readonly kind: "asked"; readonly question: StudioThreadMessage }
  /** An earlier try saved it; nothing changed. */
  | { readonly kind: "asked_before"; readonly question: StudioThreadMessage }
  | { readonly kind: AskRefusal }
  /** A picture was deleted, or its version let go of for a newer one, since it was looked up. */
  | { readonly kind: "picture_gone" };

/**
 * Why a cancelled question closed: the person went on, or else a Stop did it,
 * which is told before its run has ended. Not read off `passed_by_run_id` alone: a
 * later Stop empties that, so its run can't open the question again. The
 * person's run went past it only if it started, and only if no Stop had
 * closed the question before.
 */
const closedBySql = `
  CASE
    WHEN q.state <> 'cancelled' THEN NULL
    WHEN q.passed_by_run_id IS NOT NULL OR EXISTS (
      SELECT 1 FROM runs passing
       WHERE passing.chat_id = q.from_chat_id AND passing.started_at IS NOT NULL
         AND ${isPassedOverByRunSql("q", "passing.run_id")}
         AND NOT EXISTS (
           SELECT 1 FROM runs asking
             JOIN runs stopped ON stopped.chat_id = asking.chat_id AND stopped.rowid >= asking.rowid
            WHERE asking.run_id = q.from_run_id AND stopped.rowid < passing.rowid
              AND stopped.error_code = '${studioUserStopErrorCode}'
              -- A message of the person's that never started closed nothing.
              AND (stopped.started_at IS NOT NULL OR stopped.origin = 'delegation')
         )
    ) THEN 'went_on'
    ELSE 'stopped'
  END AS closed_by`;

const readClosedBy = (row: SqlRow): StudioThreadQuestion["closedBy"] =>
  row.closed_by === "went_on" || row.closed_by === "stopped" ? row.closed_by : null;

export interface AnswerAsThreadInput extends Pick<AddThreadMessageInput, "body" | "payload"> {
  /** The same for every try of one call: it is saved once. */
  readonly id: string;
  readonly questionId: string;
  readonly fromChatId: string;
  readonly fromRunId: string;
  readonly toChatId: string;
  /** What the asker's next run may do; `null` when nothing says yet. */
  readonly readerMode: StudioPermissionMode | null;
}

export type AnswerAsThreadResult =
  | { readonly kind: "answered"; readonly answer: StudioThreadMessage }
  /** The thread may not answer, so the question is the person's now. */
  | { readonly kind: "more_access" | "talk_paused" }
  /** The asker was settled, so it reads nothing; the question stays as it is. */
  | { readonly kind: "asker_settled" };

export const makeQuestionOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly addThreadMessageInTx: (input: AddThreadMessageInput) => StudioThreadMessage;
  readonly askPersonInsteadInTx: (questionId: string) => void;
  readonly talks: ThreadTalkRules;
}) => {
  const { db, dbPath, runOp, addThreadMessageInTx, talks } = args;

  const selectMessageStmt = db.prepare("SELECT * FROM thread_messages WHERE id = ?");
  const selectAskerStmt = db.prepare(
    `SELECT r.chat_id, r.status, c.parent_chat_id
       FROM runs r JOIN chats c ON c.chat_id = r.chat_id
      WHERE r.run_id = ? AND c.deleted_at IS NULL`,
  );
  const selectReaderStmt = db.prepare("SELECT access, status FROM chats WHERE chat_id = ?");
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
  const selectQuestionStmt = db.prepare(
    `SELECT q.*, ${closedBySql} FROM thread_messages q WHERE q.id = ? AND q.kind = 'question'`,
  );
  const listAskedStmt = db.prepare(
    `SELECT q.*, ${closedBySql} FROM thread_messages q
      WHERE q.from_chat_id = ? AND q.kind = 'question'
      ORDER BY q.created_at ASC, q.rowid ASC`,
  );
  const listAnswersStmt = db.prepare(
    `SELECT a.* FROM thread_messages q
       JOIN thread_messages a ON a.in_reply_to = q.id
      WHERE q.from_chat_id = ? AND q.kind = 'question'
        AND a.kind = 'answer' AND a.state <> 'cancelled'`,
  );
  // One a Stop closed names the last run its thread had by then (`closedAfterRunSql`), so only the
  // first to start after that is told. No more can have been open at once than the limit.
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
                JOIN runs before ON before.chat_id = now.chat_id AND before.rowid < now.rowid
               WHERE now.run_id = ?1 AND before.run_id = q.delivered_run_id
                 AND NOT EXISTS (
                   SELECT 1 FROM runs since
                    WHERE since.chat_id = now.chat_id AND since.started_at IS NOT NULL
                      AND since.rowid > before.rowid AND since.rowid < now.rowid
                 )
            )
          )
        )
      ORDER BY q.created_at DESC, q.rowid DESC
      LIMIT ${studioQuestionLimits.open}
     )
     ORDER BY created_at ASC, position ASC`,
  );

  const hasVersionStmt = db.prepare(
    `SELECT 1 FROM library_file_versions v JOIN library_files f ON f.file_id = v.file_id
      WHERE v.file_id = ? AND v.version_number = ? AND f.deleted_at IS NULL`,
  );

  const isInLibrary = (picture: { readonly fileId: string; readonly versionNumber: number }) =>
    hasVersionStmt.get(picture.fileId, picture.versionNumber) !== undefined;

  const readAsker = (runId: string) => {
    const asker = selectAskerStmt.get(runId);
    if (asker === undefined) {
      throw new StudioNotFoundError({ entity: "run", id: runId });
    }
    const chatId = readTextColumn(dbPath, asker.chat_id, "corrupt_run_chat_id");
    const counts = countAskedStmt.get(chatId, runId);
    const status = decodeRunStatus(dbPath, asker.status);
    const refusal: AskRefusal | null =
      isTerminalRunStatus(status) || status === "cancelling"
        ? "run_ended"
        : Number(counts?.in_run) >= studioQuestionLimits.perRun
          ? "too_many_in_run"
          : Number(counts?.open) >= studioQuestionLimits.open
            ? "too_many_open"
            : null;
    return {
      chatId,
      parentChatId: readNullableTextColumn(dbPath, asker.parent_chat_id),
      refusal,
    };
  };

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
          const asker = readAsker(input.fromRunId);
          if (asker.refusal !== null) {
            return { kind: asker.refusal };
          }
          if (!(input.pictures ?? []).every(isInLibrary)) {
            return { kind: "picture_gone" };
          }
          const above = input.onlyPerson ? null : asker.parentChatId;
          // Threads that may not go on telling each other things ask the person instead.
          const mayAsk =
            above !== null &&
            talks.talkStateInTx({ from: asker.chatId, to: above }, input.fromRunId) === "open";
          const question = addThreadMessageInTx({
            id: input.id,
            fromChatId: asker.chatId,
            fromRunId: input.fromRunId,
            toChatId: mayAsk ? above : null,
            kind: "question",
            body: input.body,
            payload: input.payload,
          });
          return { kind: "asked", question };
        });
      }),

    /** Whether `askQuestion` would refuse this run now, to know before its files are taken in. */
    getAskRefusal: (runId: string): AskRefusal | null =>
      runOp("get_ask_refusal", () => readAsker(runId).refusal),

    /**
     * Saves another thread's answer, unless the asker may do more than the run
     * that answers, or the two may not go on. The person is asked then.
     */
    answerQuestionAsThread: (input: AnswerAsThreadInput): AnswerAsThreadResult =>
      runOp("answer_question_as_thread", () =>
        inStudioTransaction(db, (): AnswerAsThreadResult => {
          const { questionId, readerMode, ...answer } = input;
          const pair = { from: input.fromChatId, to: input.toChatId };
          const reader = selectReaderStmt.get(input.toChatId);
          if (reader?.status === "archived") return { kind: "asker_settled" };
          const isBeyond =
            readerMode !== null &&
            !mayStudioThreadReach(
              talks.reachOfRun(input.fromRunId),
              studioThreadReach(reader?.access === "read_only" ? "read_only" : "write", readerMode),
            );
          if (isBeyond || talks.talkStateInTx(pair, input.fromRunId) !== "open") {
            args.askPersonInsteadInTx(questionId);
            return { kind: isBeyond ? "more_access" : "talk_paused" };
          }
          return {
            kind: "answered",
            answer: addThreadMessageInTx({ ...answer, kind: "answer", inReplyTo: questionId }),
          };
        }),
      ),

    /** One question with its answer, or `undefined` when there is no question with that id. */
    getThreadQuestion: (id: string): StudioThreadQuestion | undefined =>
      runOp("get_thread_question", () => {
        const row = selectQuestionStmt.get(id);
        if (row === undefined) {
          return undefined;
        }
        const answer = selectAnswerStmt.get(id);
        return {
          question: decode(row),
          answer: answer === undefined ? null : decode(answer),
          closedBy: readClosedBy(row),
        };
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
          return {
            question,
            answer: answers.get(question.id) ?? null,
            closedBy: readClosedBy(row),
          };
        });
      }),

    /**
     * What this run's thread asked before and will get no answer to: the person's
     * message for this run passes it over, or the thread was stopped since.
     */
    listLostQuestions: (runId: string): ReadonlyArray<StudioThreadMessage> =>
      runOp("list_lost_questions", () => listLostStmt.all(runId).map(decode)),
  };
};
