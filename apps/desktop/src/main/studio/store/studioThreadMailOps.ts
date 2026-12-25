import type { DatabaseSync } from "node:sqlite";
import type { StudioThreadMail } from "../../../studioIpc.ts";
import { readTextColumn, type SqlRow } from "./studioRows.ts";
import { isOpenQuestionSql } from "./studioThreadMessageOps.ts";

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
const noteChangesSql = `
  CREATE TEMP TABLE thread_mail_changes (chat_id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TRIGGER note_thread_mail_added
    AFTER INSERT ON main.thread_messages BEGIN ${noteSql(newIds)} END;
  CREATE TEMP TRIGGER note_thread_mail_changed
    AFTER UPDATE OF state, from_chat_id, to_chat_id ON main.thread_messages
    BEGIN ${noteSql(`${newIds} UNION ${oldIds}`)} END;
  CREATE TEMP TRIGGER note_thread_mail_removed
    AFTER DELETE ON main.thread_messages BEGIN ${noteSql(oldIds)} END;
`;

/** Both halves use a partial index: what is pending, and the questions threads asked. */
const mailSql = (only: "one" | "all"): string => {
  const of = (column: string) => (only === "one" ? `AND ${column} = ?1` : "");
  return `
    SELECT chat_id, SUM(for_person) AS questions_for_person,
           MAX(is_pending) AS has_pending, MAX(awaits_thread) AS awaits_thread
      FROM (
        SELECT to_chat_id AS chat_id, 0 AS for_person, 1 AS is_pending, 0 AS awaits_thread
          FROM thread_messages
         WHERE state = 'pending' AND to_chat_id IS NOT NULL ${of("to_chat_id")}
        UNION ALL
        SELECT q.from_chat_id, q.to_chat_id IS NULL, 0, q.to_chat_id IS NOT NULL
          FROM thread_messages q
         WHERE q.kind = 'question' AND q.from_chat_id IS NOT NULL ${of("q.from_chat_id")}
           AND ${isOpenQuestionSql("q")}
      )
     GROUP BY chat_id`;
};

const decodeMail = (row: SqlRow): StudioThreadMail => ({
  questionsForPerson: Number(row.questions_for_person),
  hasPending: row.has_pending === 1,
  awaitsThread: row.awaits_thread === 1,
});

export const makeThreadMailOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = args;
  db.exec(noteChangesSql);
  const takeChangedStmt = db.prepare("DELETE FROM temp.thread_mail_changes RETURNING chat_id");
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
  };
};
