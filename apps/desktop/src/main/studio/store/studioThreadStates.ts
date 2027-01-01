import type { RunTarget, StudioRun, StudioRunStatus } from "@zeke/shared";
import {
  doesPermissionWiden,
  studioProviderLimitErrorCode,
  studioUserStopErrorCode,
} from "@zeke/shared/studioState";
import {
  addStudioThreadToCounts,
  chatArchivedErrorCode,
  needsStudioApproval,
  type MutableStudioThreadCounts,
  noStudioThreadCounts,
  studioSpentWakeErrorCodes,
  type StudioThreadState,
  studioThreadStateOf,
} from "@zeke/shared/studioThreadProgress";
import type { DatabaseSync } from "node:sqlite";
import { pausedRunOf } from "../studioWakeRules.ts";
import {
  decodeRunRow,
  decodeRunStatus,
  isOpenApprovalSql,
  nonTerminalRunSql,
  readNullableTextColumn,
  readTextColumn,
} from "./studioRows.ts";
import { isOpenQuestionSql, waitsForRunSql } from "./studioThreadMessageOps.ts";
import { holdsUpSenderSql, isHeldByStopSql } from "./studioThreadTalkOps.ts";

const modeOf = (target: RunTarget | null) => target?.options.permissionMode ?? "supervised";

/** Whether a thread or run may do less with its new target than with the one before. */
export const narrowsMode = (before: RunTarget | null, after: RunTarget | null): boolean =>
  doesPermissionWiden(modeOf(after), modeOf(before));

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

/** Whether a usage limit cut a run off. */
export const isCutOffSql =
  `status = 'interrupted' AND error_code = '${studioProviderLimitErrorCode}'` as const;

/** Reads the work a usage limit paused in a thread and that is still to do (`pausedRunOf`). */
export const makeReadPausedRun = (args: { readonly db: DatabaseSync; readonly dbPath: string }) => {
  const listRunsStmt = args.db.prepare(
    `SELECT r.* FROM runs r LEFT JOIN messages m ON m.message_id = r.user_message_id
      WHERE r.chat_id = ?1
        AND EXISTS (SELECT 1 FROM runs WHERE chat_id = ?1 AND ${isCutOffSql})
      ORDER BY COALESCE(m.seq, 0) ASC, r.rowid ASC`,
  );
  return (chatId: string): StudioRun | null =>
    pausedRunOf(listRunsStmt.all(chatId).map((row) => decodeRunRow(args.dbPath, row)));
};

/**
 * Ends the wait of a thread that is settled. The thread above hears that it was put away, so
 * once it is reopened that work waits for the person, as any other interrupted work does.
 */
export const makeEndPausedWork = (args: { readonly db: DatabaseSync; readonly dbPath: string }) => {
  const readPausedRun = makeReadPausedRun(args);
  const endStmt = args.db.prepare(
    `UPDATE runs SET error_code = '${chatArchivedErrorCode}' WHERE run_id = ?`,
  );
  return (chatId: string): void => {
    const paused = readPausedRun(chatId);
    if (paused !== null) endStmt.run(paused.runId);
  };
};

/**
 * Whether a thread that ended so may still have paused work. That says how it is doing then,
 * not its last run: a message that failed meanwhile changes nothing, for the work goes on.
 */
export const mayLeavePausedWork = (last: StudioRunStatus | null): boolean =>
  last === "failed" || last === "cancelled" || last === "interrupted";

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
  /** The run a usage limit cut off, while its work is still to do. */
  readonly pausedRun: StudioRun | null;
  /** It goes on by itself once its account's usage limit is over. */
  readonly waitsForLimit: boolean;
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
  const readPausedRun = makeReadPausedRun(args);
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
               WHERE a.chat_id = t.chat_id AND ${isOpenApprovalSql("a")}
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
            ) AS has_paused,
            EXISTS (
              SELECT 1 FROM held_runs h JOIN runs w ON w.run_id = h.run_id
               WHERE w.chat_id = t.chat_id AND w.status = 'queued'
            ) AS has_held_run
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
      const endedWith =
        row.last_run_status === null ? null : decodeRunStatus(dbPath, row.last_run_status);
      const pausedRun = mayLeavePausedWork(endedWith) ? readPausedRun(chatId) : null;
      const lastRunStatus = pausedRun?.status ?? endedWith;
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
        lastRunId: pausedRun?.runId ?? readNullableTextColumn(dbPath, row.last_run_id),
        lastRunStatus,
        lastRunErrorCode:
          pausedRun?.errorCode ?? readNullableTextColumn(dbPath, row.last_run_error_code),
        needsApproval,
        hasPending,
        isHeldByStop,
        hasOpenQuestion,
        pausedRun,
        waitsForLimit: row.has_held_run === 1 || (pausedRun !== null && row.is_stopped !== 1),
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
