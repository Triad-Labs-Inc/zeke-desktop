import type { DatabaseSync } from "node:sqlite";
import type { StudioThreadMail } from "../../../studioIpc.ts";
import { readNullableTextColumn, readTextColumn, type SqlRow } from "./studioRows.ts";
import { isOpenQuestionSql, waitsForRunSql } from "./studioThreadMessageOps.ts";
import { holdsUpSenderSql, isHeldByStopSql } from "./studioThreadTalkOps.ts";

/**
 * What the mailbox (`studioThreadMessageOps.ts`) says about each thread, for
 * its row in the window: counts only, so no message is read for it.
 *
 * One change often reaches other threads: a run that ends hands a question
 * to the person, a deleted thread takes back what it asked. So the database
 * itself notes whose mail changed, whichever statement did it. Everything a
 * thread's mail is made of is in rows from it or to it, answers to its
 * questions included. The notes belong to this connection alone, and roll back
 * with the change.
 */

// No `OR IGNORE`: a foreign key's own change fires these with its rule for conflicts instead.
const noteSql = (ids: string): string => `
  INSERT INTO thread_mail_changes
  SELECT chat_id FROM (${ids})
   WHERE chat_id IS NOT NULL AND chat_id NOT IN (SELECT chat_id FROM thread_mail_changes);`;
const newIds = "SELECT NEW.from_chat_id AS chat_id UNION SELECT NEW.to_chat_id";
const oldIds = "SELECT OLD.from_chat_id AS chat_id UNION SELECT OLD.to_chat_id";
/**
 * A question reads differently once it is asked, moved, closed or opened again, or once an
 * answer to it comes or is dropped: not when either is merely delivered.
 */
const isAboutQuestion =
  "(NEW.kind = 'question' OR (NEW.kind = 'answer' AND NEW.in_reply_to IS NOT NULL))";
/** With the thread that asked, which a question deleted by then could not name any more. */
const noteQuestionSql = (row: "NEW" | "OLD"): string => `
  INSERT INTO thread_question_changes (question_id, asked_by)
  SELECT question_id, asked_by FROM (
    SELECT CASE ${row}.kind WHEN 'question' THEN ${row}.id ELSE ${row}.in_reply_to END AS question_id,
           CASE ${row}.kind WHEN 'question' THEN ${row}.from_chat_id ELSE ${row}.to_chat_id END AS asked_by
  ) WHERE question_id NOT IN (SELECT question_id FROM thread_question_changes);`;
const noteChangesSql = `
  CREATE TEMP TABLE thread_mail_changes (chat_id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TRIGGER note_thread_mail_added
    AFTER INSERT ON main.thread_messages BEGIN ${noteSql(newIds)} END;
  CREATE TEMP TRIGGER note_thread_mail_changed
    AFTER UPDATE OF state, from_chat_id, to_chat_id ON main.thread_messages
    BEGIN ${noteSql(`${newIds} UNION ${oldIds}`)} END;
  CREATE TEMP TRIGGER note_thread_mail_removed
    AFTER DELETE ON main.thread_messages BEGIN ${noteSql(oldIds)} END;

  -- What waits for a thread waits for the person once they stop it, and no longer when they go on.
  CREATE TEMP TRIGGER note_thread_stopped
    AFTER INSERT ON main.thread_wakes WHEN NEW.is_tree_stopped <> 0
    BEGIN ${noteSql("SELECT NEW.chat_id AS chat_id")} END;
  CREATE TEMP TRIGGER note_thread_stop_changed
    AFTER UPDATE OF is_tree_stopped ON main.thread_wakes
    WHEN NEW.is_tree_stopped <> OLD.is_tree_stopped
    BEGIN ${noteSql("SELECT NEW.chat_id AS chat_id")} END;

  CREATE TEMP TABLE thread_question_changes (
    question_id TEXT PRIMARY KEY, asked_by TEXT
  ) WITHOUT ROWID;
  CREATE TEMP TRIGGER note_question_added
    AFTER INSERT ON main.thread_messages WHEN ${isAboutQuestion}
    BEGIN ${noteQuestionSql("NEW")} END;
  CREATE TEMP TRIGGER note_question_changed
    AFTER UPDATE OF state, to_chat_id ON main.thread_messages
    WHEN ${isAboutQuestion} AND (
      (OLD.state = 'cancelled') <> (NEW.state = 'cancelled')
      OR (NEW.kind = 'question' AND OLD.to_chat_id IS NOT NEW.to_chat_id)
    )
    BEGIN ${noteQuestionSql("NEW")} END;
  CREATE TEMP TRIGGER note_answer_removed
    AFTER DELETE ON main.thread_messages WHEN OLD.kind = 'answer' AND OLD.in_reply_to IS NOT NULL
    BEGIN ${noteQuestionSql("OLD")} END;
  CREATE TEMP TRIGGER note_question_removed
    AFTER DELETE ON main.thread_messages WHEN OLD.kind = 'question'
    BEGIN ${noteQuestionSql("OLD")} END;
  -- What the person wrote never reached the agent, so it is not what closed these.
  CREATE TEMP TRIGGER note_question_not_passed
    AFTER UPDATE OF started_at ON main.runs
    WHEN OLD.started_at IS NOT NULL AND NEW.started_at IS NULL
    BEGIN
      INSERT INTO thread_question_changes (question_id, asked_by)
      SELECT id, from_chat_id FROM main.thread_messages
       WHERE from_chat_id = NEW.chat_id AND kind = 'question' AND state = 'cancelled'
         AND id NOT IN (SELECT question_id FROM thread_question_changes);
    END;
`;

export interface ChangedQuestion {
  readonly questionId: string;
  /** The thread that asked; `null` when that is gone. */
  readonly askedBy: string | null;
}

/** Each part uses a partial index: what is pending, what is paused, and the questions threads asked. */
const mailSql = (only: "one" | "all"): string => {
  const of = (column: string) => (only === "one" ? `AND ${column} = ?1` : "");
  return `
    SELECT chat_id, SUM(for_person) AS questions_for_person,
           MAX(is_pending) AS has_pending, MAX(awaits_thread) AS awaits_thread,
           MAX(is_paused) AS has_paused,
           MAX(is_pending) AND ${isHeldByStopSql("mail.chat_id")} AS is_held_by_stop
      FROM (
        SELECT to_chat_id AS chat_id, 0 AS for_person, 1 AS is_pending, 0 AS awaits_thread,
               0 AS is_paused
          FROM thread_messages
         WHERE ${waitsForRunSql} AND to_chat_id IS NOT NULL ${of("to_chat_id")}
        UNION ALL
        SELECT p.from_chat_id, 0, 0, 0, 1
          FROM thread_messages p
         WHERE ${holdsUpSenderSql("p")} AND p.from_chat_id IS NOT NULL ${of("p.from_chat_id")}
        UNION ALL
        SELECT q.from_chat_id, q.to_chat_id IS NULL, 0, q.to_chat_id IS NOT NULL, 0
          FROM thread_messages q
         WHERE q.kind = 'question' AND q.from_chat_id IS NOT NULL ${of("q.from_chat_id")}
           AND ${isOpenQuestionSql("q")}
      ) mail
     GROUP BY chat_id`;
};

const decodeMail = (row: SqlRow): StudioThreadMail => ({
  questionsForPerson: Number(row.questions_for_person),
  hasPending: row.has_pending === 1,
  awaitsThread: row.awaits_thread === 1,
  hasPausedMessage: row.has_paused === 1,
  ...(row.is_held_by_stop === 1 ? { isHeldByStop: true } : {}),
});

export const makeThreadMailOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = args;
  db.exec(noteChangesSql);
  const takeChangedStmt = db.prepare("DELETE FROM temp.thread_mail_changes RETURNING chat_id");
  const takeQuestionsStmt = db.prepare(
    "DELETE FROM temp.thread_question_changes RETURNING question_id, asked_by",
  );
  const listStmt = db.prepare(mailSql("all"));
  const getStmt = db.prepare(mailSql("one"));

  return {
    /** Every thread something waits for, settled ones too; one with nothing has no entry. */
    listThreadMail: (): ReadonlyMap<string, StudioThreadMail> =>
      runOp(
        "list_thread_mail",
        () =>
          new Map(
            listStmt
              .all()
              .map((row) => [
                readTextColumn(dbPath, row.chat_id, "corrupt_thread_message_chat"),
                decodeMail(row),
              ]),
          ),
      ),

    /** The same for one thread; `undefined` when nothing waits. */
    getThreadMail: (chatId: string): StudioThreadMail | undefined =>
      runOp("get_thread_mail", () => {
        const row = getStmt.get(chatId);
        return row === undefined ? undefined : decodeMail(row);
      }),

    /**
     * The threads whose mail may have changed since this was last asked, each
     * told once. Some may be settled or gone by now.
     */
    takeChangedThreadMail: (): ReadonlyArray<string> =>
      runOp("take_changed_thread_mail", () =>
        takeChangedStmt
          .all()
          .map((row) => readTextColumn(dbPath, row.chat_id, "corrupt_thread_message_chat")),
      ),

    /** The questions that read differently since this was last asked, or are gone, each told once. */
    takeChangedQuestions: (): ReadonlyArray<ChangedQuestion> =>
      runOp("take_changed_questions", () =>
        takeQuestionsStmt.all().map((row) => ({
          questionId: readTextColumn(dbPath, row.question_id, "corrupt_thread_message_id"),
          askedBy: readNullableTextColumn(dbPath, row.asked_by),
        })),
      ),
  };
};
