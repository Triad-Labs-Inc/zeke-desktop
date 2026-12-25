import type { StudioRunStatus } from "@zeke/shared";
import { studioUserStopErrorCode } from "@zeke/shared/studioState";
import {
  addStudioThreadToCounts,
  needsStudioApproval,
  type MutableStudioThreadCounts,
  noStudioThreadCounts,
  studioSpentWakeErrorCodes,
  type StudioThreadState,
  studioThreadStateOf,
} from "@zeke/shared/studioThreadProgress";
import type { DatabaseSync } from "node:sqlite";
import {
  decodeRunStatus,
  nonTerminalApprovalSql,
  nonTerminalRunSql,
  readNullableTextColumn,
  readTextColumn,
} from "./studioRows.ts";
import { isOpenQuestionSql, waitsForRunSql } from "./studioThreadMessageOps.ts";
import { holdsUpSenderSql, isHeldByStopSql } from "./studioThreadTalkOps.ts";

/**
 * How threads are doing, read from their runs and messages in two queries
 * however many there are. What the facts mean is `studioThreadProgress.ts`'s
 * to say.
 */

const spentWakeCodesSql = studioSpentWakeErrorCodes.map((code) => `'${code}'`).join(", ");

/** `isTracelessStudioRun` for run `alias`. */
export const isTracelessRunSql = (alias: string): string => `(
  COALESCE(${alias}.error_code, '') IN (${spentWakeCodesSql})
  OR (${alias}.origin <> 'delegation' AND ${alias}.started_at IS NULL
    AND COALESCE(${alias}.error_code, '') = '${studioUserStopErrorCode}')
)`;

export interface ReadThread {
  readonly chatId: string;
  readonly parentId: string | null;
  state: StudioThreadState;
  readonly lastRunId: string | null;
  readonly lastRunStatus: StudioRunStatus | null;
  readonly lastRunErrorCode: string | null;
  readonly needsApproval: boolean;
  readonly hasPending: boolean;
  /** What is pending waits for the person, who stopped the thread. */
  readonly isHeldByStop: boolean;
  readonly hasOpenQuestion: boolean;
  readonly inside: MutableStudioThreadCounts;
  /** Direct sub-threads not counted yet. */
  childrenLeft: number;
}

/**
 * The threads asked about and all inside them, each with how the ones inside it
 * are doing. `onCounted` hears of each once everything inside it is counted, the
 * deepest first, and before it counts into the thread above, whose state it may
 * still change.
 */
export type ReadThreads = (
  chatIds: ReadonlyArray<string>,
  onCounted?: (thread: ReadThread, above: ReadThread | undefined) => void,
) => ReadonlyMap<string, ReadThread>;

export const makeReadThreads = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
}): ReadThreads => {
  const { db, dbPath } = args;
  // The last run is the one of the last message that has one, as in
  // `listLatestRunStatusByChat`, read from the end of the thread's messages.
  const listThreadStatesStmt = db.prepare(
    `WITH RECURSIVE inside(chat_id) AS (
       SELECT value FROM json_each(?)
       UNION
       SELECT c.chat_id FROM inside JOIN chats c ON c.parent_chat_id = inside.chat_id
     ),
     threads AS (
       SELECT c.chat_id, c.parent_chat_id, c.status AS chat_status,
              (SELECT r.run_id FROM messages m JOIN runs r ON r.run_id = m.run_id
                WHERE m.chat_id = c.chat_id AND m.role = 'user' AND m.run_id IS NOT NULL
                  AND NOT ${isTracelessRunSql("r")}
                ORDER BY m.seq DESC LIMIT 1) AS last_run_id
         FROM inside CROSS JOIN chats c ON c.chat_id = inside.chat_id
        WHERE c.deleted_at IS NULL
     )
     SELECT t.chat_id, t.parent_chat_id, t.chat_status, t.last_run_id,
            r.status AS last_run_status, r.error_code AS last_run_error_code,
            EXISTS (
              SELECT 1 FROM approvals a
               WHERE a.chat_id = t.chat_id AND a.status IN (${nonTerminalApprovalSql})
            ) AS has_open_approval,
            EXISTS (
              SELECT 1 FROM thread_messages p
               WHERE p.to_chat_id = t.chat_id AND ${waitsForRunSql}
            ) AS has_pending,
            ${isHeldByStopSql("t.chat_id")} AS is_stopped,
            EXISTS (
              SELECT 1 FROM thread_messages q
               WHERE q.from_chat_id = t.chat_id AND q.kind = 'question'
                 AND ${isOpenQuestionSql("q")}
            ) AS has_open_question,
            EXISTS (
              SELECT 1 FROM thread_messages s
               WHERE s.from_chat_id = t.chat_id AND ${holdsUpSenderSql("s")}
            ) AS has_paused
       FROM threads t LEFT JOIN runs r ON r.run_id = t.last_run_id`,
  );
  // Few runs are unfinished at once, so all of them are cheaper to read than each thread's.
  const listUnfinishedRunsStmt = db.prepare(
    `SELECT DISTINCT chat_id, status FROM runs WHERE status IN (${nonTerminalRunSql})`,
  );
  const noStatuses: ReadonlySet<StudioRunStatus> = new Set();

  return (chatIds, onCounted) => {
    const activeByChat = new Map<string, Set<StudioRunStatus>>();
    for (const row of listUnfinishedRunsStmt.all()) {
      const chatId = readTextColumn(dbPath, row.chat_id, "corrupt_run_chat_id");
      const statuses = activeByChat.get(chatId) ?? new Set<StudioRunStatus>();
      statuses.add(decodeRunStatus(dbPath, row.status));
      activeByChat.set(chatId, statuses);
    }
    const threads = new Map<string, ReadThread>();
    for (const row of listThreadStatesStmt.all(JSON.stringify(chatIds))) {
      const chatId = readTextColumn(dbPath, row.chat_id, "corrupt_chat_id");
      const active = activeByChat.get(chatId) ?? noStatuses;
      const lastRunStatus =
        row.last_run_status === null ? null : decodeRunStatus(dbPath, row.last_run_status);
      const needsApproval = needsStudioApproval([...active], row.has_open_approval === 1);
      const hasPending = row.has_pending === 1;
      const isHeldByStop = hasPending && row.is_stopped === 1;
      const hasOpenQuestion = row.has_open_question === 1;
      threads.set(chatId, {
        chatId,
        parentId: readNullableTextColumn(dbPath, row.parent_chat_id),
        state: studioThreadStateOf({
          isSettled: row.chat_status === "archived",
          needsApproval,
          isAtWork: active.has("running") || active.has("starting") || active.has("cancelling"),
          hasWorkWaiting: active.has("queued") || (hasPending && !isHeldByStop),
          isHeldByStop,
          hasOpenQuestion,
          hasPausedMessage: row.has_paused === 1,
          lastRunStatus,
        }),
        lastRunId: readNullableTextColumn(dbPath, row.last_run_id),
        lastRunStatus,
        lastRunErrorCode: readNullableTextColumn(dbPath, row.last_run_error_code),
        needsApproval,
        hasPending,
        isHeldByStop,
        hasOpenQuestion,
        inside: { ...noStudioThreadCounts },
        childrenLeft: 0,
      });
    }
    const aboveOf = (thread: ReadThread): ReadThread | undefined =>
      thread.parentId === null ? undefined : threads.get(thread.parentId);
    for (const thread of threads.values()) {
      const above = aboveOf(thread);
      if (above !== undefined) above.childrenLeft += 1;
    }

    // From the deepest up: a thread counts into its parent once all of its own did.
    const ready = [...threads.values()].filter((thread) => thread.childrenLeft === 0);
    for (let thread = ready.pop(); thread !== undefined; thread = ready.pop()) {
      const above = aboveOf(thread);
      onCounted?.(thread, above);
      if (above === undefined) continue;
      addStudioThreadToCounts(above.inside, thread.state, thread.inside);
      above.childrenLeft -= 1;
      if (above.childrenLeft === 0) ready.push(above);
    }
    return threads;
  };
};
