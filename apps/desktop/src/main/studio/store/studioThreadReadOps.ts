import {
  StudioActivityKind,
  StudioApprovalKind,
  type StudioChatStatus,
  StudioRunOrigin,
  StudioThreadMessageKind,
} from "@zeke/shared";
import { Schema } from "effect";
import type { DatabaseSync } from "node:sqlite";
import {
  isOpenApprovalSql,
  clampSqlLimit,
  readNullableTextColumn,
  readTextColumn,
  type SqlRow,
} from "./studioRows.ts";
import { isOpenQuestionSql } from "./studioThreadMessageOps.ts";

/**
 * Bounded reads of projects and threads, for agents that look around in this
 * Studio (`studioThreadReading.ts`). Each reads one page through an index, and
 * at most `maxCharacters` of any text, so neither a long history nor one huge
 * message is ever loaded whole. Rows are picked column by column: a draft, a
 * folder or a session never leaves the store this way.
 */

/** Where a page ended: the last row's own sort key, so rows that move on don't repeat or skip. */
export interface ActivityCursor {
  readonly at: string;
  readonly id: string;
}

export interface ProjectOverview {
  readonly projectId: string;
  readonly name: string;
  readonly threadCount: number;
  /** When one of its threads was last active, else when the project itself changed. */
  readonly lastActivityAt: string;
}

export interface ThreadOverview {
  readonly chatId: string;
  readonly title: string;
  /** Its project; `null` for none, or an archived one, which counts as none. */
  readonly project: { readonly projectId: string; readonly name: string } | null;
  readonly parentChatId: string | null;
  readonly parentTitle: string | null;
  readonly model: string | null;
  readonly branch: string | null;
  readonly messageCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PageThreadsOptions {
  readonly projectId?: string;
  readonly parentChatId?: string;
  /** Settled threads only, or none of them; missing for both. */
  readonly chatStatus?: StudioChatStatus;
  readonly after?: ActivityCursor;
  readonly limit: number;
}

/** Part of a text, counted in Unicode characters, as SQLite counts them. */
export interface TextPart {
  readonly text: string;
  readonly offset: number;
  readonly totalCharacters: number;
}

export interface ReceivedThreadMessage extends TextPart {
  readonly id: string;
  readonly kind: StudioThreadMessageKind;
  readonly fromChatId: string | null;
  /** Empty when the person sent it. */
  readonly fromLabel: string;
  /** The start of the question an answer is to, while that is still there. */
  readonly question: { readonly id: string; readonly text: string } | null;
}

export interface ReadThreadMessage extends TextPart {
  readonly position: number;
  readonly role: "user" | "assistant" | "system";
  readonly finished: boolean;
  /** How the run it belongs to was started. */
  readonly origin: StudioRunOrigin | null;
  readonly attachmentNames: ReadonlyArray<string>;
  /** What other threads, or the person answering one, sent for the same run, newest first. */
  readonly received: ReadonlyArray<ReceivedThreadMessage>;
  /** How many of those there are, which may be more than were read. */
  readonly receivedInAll: number;
  readonly createdAt: string;
}

export interface ReadThreadMessagesOptions {
  /** The newest position to read; missing for the end of the thread. */
  readonly from?: number;
  /** Where in each text to start; for one message at a time. */
  readonly offset?: number;
  readonly limit: number;
  readonly maxCharacters: number;
}

export interface ThreadStep {
  /** The position of the message it was a step of. */
  readonly position: number;
  readonly seq: number;
  readonly kind: StudioActivityKind;
  /** As the harness wrote it, so it may hold a whole command: never pass it on as it is. */
  readonly title: string;
  readonly status: string;
  readonly finishedAt: string | null;
}

export interface ThreadDocument {
  readonly fileId: string;
  readonly name: string;
  readonly updatedAt: string;
}

/** Enough of a question to know what a "Yes" is to, and one character more that says it was cut. */
export const answeredQuestionLength = 600;
/** What a message in `thread_messages m` answers. */
const questionColumns = `q.id AS question_id, substr(q.body, 1, ${answeredQuestionLength + 1}) AS question`;
const questionJoin =
  "LEFT JOIN thread_messages q ON q.id = m.in_reply_to AND m.kind = 'answer' AND q.kind = 'question'";

/** How many of the messages that came with one turn are read. */
const maxReceivedRead = 50;

const threadColumns = `c.chat_id, c.title, p.project_id AS live_project_id, p.name AS project_name,
  (SELECT max(m.seq) FROM messages m WHERE m.chat_id = c.chat_id) AS last_position,
  c.parent_chat_id, above.title AS parent_title, c.worktree_branch, c.created_at, c.updated_at,
  json_extract(c.last_target_json, '$.model') AS model`;
const threadJoins = `LEFT JOIN projects p ON p.project_id = c.project_id AND p.archived_at IS NULL
  LEFT JOIN chats above ON above.chat_id = c.parent_chat_id`;

const pageThreadsSql = (options: PageThreadsOptions): string =>
  [
    `SELECT ${threadColumns} FROM chats c ${threadJoins}`,
    // `+` keeps SQLite off the index by time when there is a narrower one: with that, a small or
    // old project would read every newer thread there is.
    options.projectId === undefined && options.parentChatId === undefined
      ? "WHERE c.deleted_at IS NULL"
      : "WHERE +c.deleted_at IS NULL",
    options.projectId === undefined ? "" : "AND c.project_id = :project",
    options.parentChatId === undefined ? "" : "AND c.parent_chat_id = :parent",
    options.chatStatus === undefined ? "" : "AND c.status = :status",
    options.after === undefined ? "" : "AND (c.updated_at, c.chat_id) < (:at, :id)",
    "ORDER BY c.updated_at DESC, c.chat_id DESC LIMIT :limit",
  ].join("\n");

const decodeKind = Schema.decodeUnknownSync(StudioThreadMessageKind);
const decodeApprovalKind = Schema.decodeUnknownSync(StudioApprovalKind);
const isActivityKind = Schema.is(StudioActivityKind);
const decodeOrigin = Schema.decodeUnknownSync(StudioRunOrigin);

/** How many of a thread's turns one page of steps looks through. */
const maxTurnsForSteps = 40;
/** More steps than any one turn has; `limit` ends the reading long before. */
const maxStepRows = 100_000;

const count = (value: SqlRow[string] | undefined): number =>
  typeof value === "number" ? value : 0;

const attachmentNamesOf = (value: SqlRow[string] | undefined): ReadonlyArray<string> => {
  const names: unknown = typeof value === "string" ? JSON.parse(value) : [];
  return Array.isArray(names) ? names.filter((name) => typeof name === "string") : [];
};

export const makeThreadReadOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = args;

  const text = (value: SqlRow[string] | undefined): string => readTextColumn(dbPath, value);
  const nullableText = (value: SqlRow[string] | undefined): string | null =>
    readNullableTextColumn(dbPath, value);

  const pageProjectsStmt = db.prepare(
    `WITH active AS MATERIALIZED (
       SELECT p.project_id, p.name,
              COALESCE(
                (SELECT max(c.updated_at) FROM chats c
                  WHERE c.project_id = p.project_id AND +c.deleted_at IS NULL),
                p.updated_at
              ) AS last_activity_at
         FROM projects p WHERE p.archived_at IS NULL
     )
     SELECT a.*,
            (SELECT count(*) FROM chats c
              WHERE c.project_id = a.project_id AND +c.deleted_at IS NULL) AS thread_count
       FROM active a
      WHERE ?1 IS NULL OR (a.last_activity_at, a.project_id) < (?1, ?2)
      ORDER BY a.last_activity_at DESC, a.project_id DESC
      LIMIT ?3`,
  );
  const selectThreadStmt = db.prepare(
    `SELECT ${threadColumns} FROM chats c ${threadJoins}
      WHERE c.chat_id = ? AND c.deleted_at IS NULL`,
  );
  const listMessagesStmt = db.prepare(
    `SELECT m.seq, m.run_id, m.role, m.finalized, m.created_at, r.origin,
            substr(m.content, ?3 + 1, ?4) AS part, length(m.content) AS total,
            (SELECT json_group_array(json_extract(a.value, '$.name'))
               FROM json_each(m.attachments_json) a) AS attachment_names
       FROM messages m LEFT JOIN runs r ON r.run_id = m.run_id
      WHERE m.chat_id = ?1 AND m.seq <= ?2
      ORDER BY m.seq DESC
      LIMIT ?5`,
  );
  const listReceivedStmt = db.prepare(
    `SELECT m.id, m.kind, m.from_chat_id, m.from_label, substr(m.body, 1, ?2) AS part,
            length(m.body) AS total, count(*) OVER () AS in_all, ${questionColumns}
       FROM thread_messages m ${questionJoin}
      WHERE m.delivered_run_id = ?1 AND m.state = 'delivered'
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT ${maxReceivedRead}`,
  );
  const selectLatestAnswerStmt = db.prepare(
    `SELECT seq, created_at, substr(content, 1, ?2) AS part, length(content) AS total
       FROM messages
      WHERE chat_id = ?1 AND role = 'assistant' AND finalized = 1 AND content <> ''
      ORDER BY seq DESC LIMIT 1`,
  );
  const selectBriefStmt = db.prepare(
    `SELECT b.id, b.from_chat_id, b.from_label, b.kind, substr(b.body, 1, ?2) AS part,
            length(b.body) AS total
       FROM thread_messages b
      WHERE b.to_chat_id = ?1 AND b.kind = 'brief' AND b.state <> 'cancelled'
      ORDER BY b.created_at DESC, b.rowid DESC LIMIT 1`,
  );
  const selectBetweenStmt = db.prepare(
    `SELECT m.id, m.kind, m.from_chat_id, m.from_label, substr(m.body, ?3 + 1, ?4) AS part,
            length(m.body) AS total, ${questionColumns}
       FROM thread_messages m ${questionJoin}
      WHERE m.id = ?1 AND (m.to_chat_id = ?2 OR m.from_chat_id = ?2) AND m.state <> 'cancelled'`,
  );
  const selectQuestionStmt = db.prepare(
    `SELECT q.id, substr(q.body, 1, ?2) AS part, length(q.body) AS total
       FROM thread_messages q
      WHERE q.from_chat_id = ?1 AND q.kind = 'question' AND ${isOpenQuestionSql("q")}
      ORDER BY q.created_at DESC, q.rowid DESC LIMIT 1`,
  );
  const selectApprovalStmt = db.prepare(
    `SELECT a.kind FROM approvals a
      WHERE a.chat_id = ? AND a.status = 'pending' AND ${isOpenApprovalSql("a")}
      ORDER BY a.requested_at DESC LIMIT 1`,
  );
  const listDocumentsStmt = db.prepare(
    `SELECT file_id, display_name, updated_at, count(*) OVER () AS total
       FROM library_files
      WHERE source_chat_id = ? AND deleted_at IS NULL
        AND origin IN ('generated', 'native_document')
      ORDER BY updated_at DESC, file_id ASC LIMIT ?`,
  );
  const listTurnsStmt = db.prepare(
    `SELECT seq, run_id FROM messages
      WHERE chat_id = ? AND seq <= ? AND role = 'user' AND run_id IS NOT NULL
      ORDER BY seq DESC LIMIT ?`,
  );
  // A step is saved again whenever it changes, so only its end is worth listing.
  const listStepsStmt = db.prepare(
    `SELECT seq, json_extract(payload_json, '$.id') AS step_id,
            substr(json_extract(payload_json, '$.title'), 1, 300) AS title,
            json_extract(payload_json, '$.kind') AS kind,
            json_extract(payload_json, '$.status') AS status,
            json_extract(payload_json, '$.finishedAt') AS finished_at
       FROM run_events
      WHERE run_id = ? AND seq < ? AND kind = 'activity'
        AND json_extract(payload_json, '$.status') <> 'running'
      ORDER BY seq DESC LIMIT ?`,
  );
  const listStepIdsFromStmt = db.prepare(
    `SELECT json_extract(payload_json, '$.id') AS step_id FROM run_events
      WHERE run_id = ? AND seq >= ? AND kind = 'activity'
        AND json_extract(payload_json, '$.status') <> 'running'`,
  );

  const decodeThread = (row: SqlRow): ThreadOverview => {
    const projectId = nullableText(row.live_project_id);
    return {
      chatId: text(row.chat_id),
      title: text(row.title),
      project: projectId === null ? null : { projectId, name: text(row.project_name) },
      parentChatId: nullableText(row.parent_chat_id),
      parentTitle: nullableText(row.parent_title),
      model: nullableText(row.model),
      branch: nullableText(row.worktree_branch),
      messageCount: row.last_position === null ? 0 : count(row.last_position) + 1,
      createdAt: text(row.created_at),
      updatedAt: text(row.updated_at),
    };
  };

  const decodeQuestion = (row: SqlRow): ReceivedThreadMessage["question"] => {
    const id = nullableText(row.question_id ?? null);
    return id === null ? null : { id, text: text(row.question) };
  };
  const decodeReceived = (row: SqlRow, offset = 0): ReceivedThreadMessage => ({
    id: text(row.id),
    kind: decodeKind(row.kind),
    fromChatId: nullableText(row.from_chat_id),
    fromLabel: text(row.from_label),
    question: decodeQuestion(row),
    text: text(row.part),
    offset,
    totalCharacters: count(row.total),
  });

  return {
    /** Active projects, the one last worked in first. */
    pageProjects: (options: {
      readonly after?: ActivityCursor;
      readonly limit: number;
    }): ReadonlyArray<ProjectOverview> =>
      runOp("page_projects", () =>
        pageProjectsStmt
          .all(
            options.after?.at ?? null,
            options.after?.id ?? null,
            clampSqlLimit(options.limit, 0, 200),
          )
          .map((row) => ({
            projectId: text(row.project_id),
            name: text(row.name),
            threadCount: count(row.thread_count),
            lastActivityAt: text(row.last_activity_at),
          })),
      ),

    /** Threads that aren't deleted, settled ones too, the last active first. */
    pageThreads: (options: PageThreadsOptions): ReadonlyArray<ThreadOverview> =>
      runOp("page_threads", () =>
        db
          .prepare(pageThreadsSql(options))
          .all({
            limit: clampSqlLimit(options.limit, 0, 200),
            ...(options.projectId === undefined ? {} : { project: options.projectId }),
            ...(options.parentChatId === undefined ? {} : { parent: options.parentChatId }),
            ...(options.chatStatus === undefined ? {} : { status: options.chatStatus }),
            ...(options.after === undefined ? {} : { at: options.after.at, id: options.after.id }),
          })
          .map(decodeThread),
      ),

    getThreadOverview: (chatId: string): ThreadOverview | undefined =>
      runOp("get_thread_overview", () => {
        const row = selectThreadStmt.get(chatId);
        return row === undefined ? undefined : decodeThread(row);
      }),

    /** What was said, newest first. An answer still being written has no text yet. */
    readThreadMessages: (
      chatId: string,
      options: ReadThreadMessagesOptions,
    ): ReadonlyArray<ReadThreadMessage> =>
      runOp("read_thread_messages", () => {
        const offset = options.offset ?? 0;
        return listMessagesStmt
          .all(
            chatId,
            options.from ?? Number.MAX_SAFE_INTEGER,
            offset,
            options.maxCharacters,
            clampSqlLimit(options.limit, 0, 100),
          )
          .map((row): ReadThreadMessage => {
            const runId = nullableText(row.run_id);
            const role = text(row.role);
            const received =
              role === "user" && runId !== null && offset === 0
                ? listReceivedStmt.all(runId, options.maxCharacters)
                : [];
            return {
              position: count(row.seq),
              role: role === "user" || role === "assistant" ? role : "system",
              finished: row.finalized === 1,
              origin: row.origin === null ? null : decodeOrigin(row.origin),
              text: text(row.part),
              offset,
              totalCharacters: count(row.total),
              attachmentNames: attachmentNamesOf(row.attachment_names),
              received: received.map((each) => decodeReceived(each)),
              receivedInAll: count(received[0]?.in_all),
              createdAt: text(row.created_at),
            };
          });
      }),

    /** The newest finished answer that says anything. */
    getLatestAnswer: (
      chatId: string,
      maxCharacters: number,
    ): (TextPart & { readonly position: number; readonly createdAt: string }) | undefined =>
      runOp("get_latest_answer", () => {
        const row = selectLatestAnswerStmt.get(chatId, maxCharacters);
        return row === undefined
          ? undefined
          : {
              position: count(row.seq),
              createdAt: text(row.created_at),
              text: text(row.part),
              offset: 0,
              totalCharacters: count(row.total),
            };
      }),

    /** What a thread was started to do, when another one started it. */
    getThreadBrief: (chatId: string, maxCharacters: number): ReceivedThreadMessage | undefined =>
      runOp("get_thread_brief", () => {
        const row = selectBriefStmt.get(chatId, maxCharacters);
        return row === undefined ? undefined : decodeReceived(row);
      }),

    /** One message between threads, from `offset` on, when `chatId` got or sent it. */
    readMessageBetweenThreads: (
      chatId: string,
      messageId: string,
      options: { readonly offset: number; readonly maxCharacters: number },
    ): ReceivedThreadMessage | undefined =>
      runOp("read_message_between_threads", () => {
        const { offset, maxCharacters } = options;
        const row = selectBetweenStmt.get(messageId, chatId, offset, maxCharacters);
        return row === undefined ? undefined : decodeReceived(row, offset);
      }),

    /**
     * What the thread waits to hear. Of an approval only its kind: its title
     * and summary hold the command or path it is about, secrets included.
     */
    getOpenQuestion: (
      chatId: string,
      maxCharacters: number,
    ):
      | { readonly kind: "approval"; readonly approval: StudioApprovalKind }
      | ({ readonly kind: "question"; readonly id: string } & TextPart)
      | undefined =>
      runOp("get_open_question", () => {
        const approval = selectApprovalStmt.get(chatId);
        if (approval !== undefined) {
          return { kind: "approval", approval: decodeApprovalKind(approval.kind) };
        }
        const question = selectQuestionStmt.get(chatId, maxCharacters);
        return question === undefined
          ? undefined
          : {
              kind: "question",
              id: text(question.id),
              text: text(question.part),
              offset: 0,
              totalCharacters: count(question.total),
            };
      }),

    /** The documents and files its agent made, the last changed first, and how many there are. */
    listThreadDocuments: (
      chatId: string,
      limit: number,
    ): { readonly total: number; readonly documents: ReadonlyArray<ThreadDocument> } =>
      runOp("list_thread_documents", () => {
        const rows = listDocumentsStmt.all(chatId, clampSqlLimit(limit, 0, 100));
        return {
          total: count(rows[0]?.total),
          documents: rows.map((row) => ({
            fileId: text(row.file_id),
            name: text(row.display_name),
            updatedAt: text(row.updated_at),
          })),
        };
      }),

    /**
     * The finished steps of a thread's agent, newest first, from just before
     * `before`. `more` is where to go on: a page may be short, or empty, with
     * older steps still to come.
     */
    readThreadSteps: (
      chatId: string,
      options: {
        readonly before?: { readonly position: number; readonly seq: number };
        readonly limit: number;
      },
    ): {
      readonly steps: ReadonlyArray<ThreadStep>;
      readonly more: { readonly position: number; readonly seq: number } | null;
    } =>
      runOp("read_thread_steps", () => {
        const limit = clampSqlLimit(options.limit, 0, 100);
        const steps: Array<ThreadStep> = [];
        const seen = new Set<string>();
        const turns = listTurnsStmt.all(
          chatId,
          options.before?.position ?? Number.MAX_SAFE_INTEGER,
          maxTurnsForSteps,
        );
        for (const turn of turns) {
          const position = count(turn.seq);
          const runId = text(turn.run_id);
          const before =
            options.before?.position === position ? options.before.seq : Number.MAX_SAFE_INTEGER;
          // A step's earlier saves can lie on this page while its end was on one before it.
          for (const row of listStepIdsFromStmt.iterate(runId, before)) {
            seen.add(`${position}:${nullableText(row.step_id) ?? ""}`);
          }
          for (const row of listStepsStmt.iterate(runId, before, maxStepRows)) {
            const stepId = `${position}:${nullableText(row.step_id) ?? count(row.seq)}`;
            if (seen.has(stepId)) continue;
            const previous = steps.at(-1);
            if (steps.length === limit && previous !== undefined) {
              return { steps, more: { position: previous.position, seq: previous.seq } };
            }
            seen.add(stepId);
            steps.push({
              position,
              seq: count(row.seq),
              kind: isActivityKind(row.kind) ? row.kind : "tool",
              title: nullableText(row.title) ?? "",
              status: nullableText(row.status) ?? "",
              finishedAt: nullableText(row.finished_at),
            });
          }
        }
        const oldest = turns.length === maxTurnsForSteps ? count(turns.at(-1)?.seq) : 0;
        return {
          steps,
          more: oldest > 0 ? { position: oldest - 1, seq: Number.MAX_SAFE_INTEGER } : null,
        };
      }),
  };
};
