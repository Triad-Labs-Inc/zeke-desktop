import {
  ConnectionActivityEntry,
  type ConnectionActivityOutcome,
  ConnectionToolView,
} from "@zeke/shared";
import { connectionLimits } from "@zeke/shared/connectionRules";
import { Schema } from "effect";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { connectionApprovalOf } from "../../../connectionApproval.ts";
import {
  decodeSafe,
  inStudioTransaction,
  nowIso,
  parseJsonColumn,
  readBoolColumn,
  readTextColumn,
  type SqlRow,
  storedInstant,
} from "./studioRows.ts";
import { StudioInvalidInputError, StudioNotFoundError } from "./studioStoreErrors.ts";
import { assertIsoTimestamp, assertNonEmptyId } from "./studioValidation.ts";

/**
 * What belongs to this workspace about the person's connected apps: the projects each is used in,
 * which are on in a thread, what the person allowed for a thread, and the last 30 days of what
 * agents did with them. The connections themselves, with their sign-ins, belong to the account
 * (`main/connections/ConnectionStore.ts`), so an ID in here may name one that is gone.
 */

export interface ConnectionActivityCursor {
  readonly startedAt: string;
  readonly activityId: string;
}

export interface ListConnectionActivityOptions {
  /** Every connection's when missing. */
  readonly connectionId?: string;
  /** Only one thread's. */
  readonly chatId?: string;
  /** The last entry of the page before. */
  readonly before?: ConnectionActivityCursor;
  readonly limit: number;
}

export interface FinishConnectionActivityInput {
  readonly activityId: string;
  readonly outcome: ConnectionActivityOutcome;
  /** What the app answered can say more than the call did; what is missing stays as it was. */
  readonly title?: string;
  readonly details?: ConnectionActivityEntry["details"];
  readonly link?: string | null;
  readonly finishedAt?: string;
}

const maxPage = 200;
const dayMillis = 24 * 60 * 60 * 1000;

const decodeActivity = Schema.decodeUnknownSync(ConnectionActivityEntry);
const isActivity = Schema.is(ConnectionActivityEntry);
const decodeProjectIds = Schema.decodeUnknownSync(Schema.Array(Schema.String));
const isToolName = Schema.is(ConnectionToolView.fields.name);
const isFingerprint = Schema.is(ConnectionToolView.fields.fingerprint);

const pageSql = (where: string) => `
  SELECT * FROM connection_activity
   WHERE ${where} started_at >= ? AND (started_at, activity_id) < (?, ?)
   ORDER BY started_at DESC, activity_id DESC LIMIT ?`;

const invalid = (entity: "connection" | "connection_activity", field: string): never => {
  throw new StudioInvalidInputError({ entity, field, reason: "invalid_value" });
};

/** `null` for what is no record: an approval nobody can read must not hold up the start. */
const recordOf = (json: unknown): Readonly<Record<string, unknown>> | null => {
  try {
    const value: unknown = JSON.parse(String(json));
    return typeof value === "object" && value !== null ? { ...value } : null;
  } catch {
    return null;
  }
};

/** `null` for an approval that is not about a connected app, or that can't be read. */
const lineOfClosed = (row: SqlRow): ConnectionActivityEntry | null => {
  const asked = connectionApprovalOf(recordOf(row.technical_details_json));
  if (asked === null) return null;
  const isLetThrough = row.status === "settled" && row.decision === "approved";
  const entry = {
    activityId: randomUUID(),
    connectionId: asked.connection.id,
    appName: asked.connection.name,
    toolName: asked.tool.name,
    title: asked.tool.title,
    group: asked.tool.group,
    outcome: row.decision === "denied" ? "declined" : isLetThrough ? "unknown" : "expired",
    details: [],
    link: null,
    provider: row.provider,
    chatId: row.chat_id,
    runId: row.run_id,
    approvalId: row.approval_id,
    startedAt: row.requested_at,
    finishedAt: row.settled_at,
  };
  return isActivity(entry) ? entry : null;
};

const oldestKept = (now: string): string =>
  new Date(Date.parse(now) - connectionLimits.activityDays * dayMillis).toISOString();

export const makeConnectionOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly hasChat: (chatId: string) => boolean;
}) => {
  const { db, dbPath, runOp } = args;

  const selectProjectsStmt = db.prepare(
    "SELECT project_ids_json FROM connection_projects WHERE connection_id = ?",
  );
  const upsertProjectsStmt = db.prepare(`
    INSERT INTO connection_projects (connection_id, project_ids_json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (connection_id) DO UPDATE SET
      project_ids_json = excluded.project_ids_json, updated_at = excluded.updated_at`);
  const openProjectStmt = db.prepare(
    "SELECT 1 FROM projects WHERE project_id = ? AND archived_at IS NULL",
  );
  const deleteProjectsStmt = db.prepare("DELETE FROM connection_projects WHERE connection_id = ?");

  const listChoicesStmt = db.prepare(
    `SELECT connection_id, is_on FROM connection_thread_choices
      WHERE chat_id = ? ORDER BY connection_id`,
  );
  const upsertChoiceStmt = db.prepare(`
    INSERT INTO connection_thread_choices (chat_id, connection_id, is_on) VALUES (?, ?, ?)
    ON CONFLICT (chat_id, connection_id) DO UPDATE SET is_on = excluded.is_on`);
  const deleteChoicesStmt = db.prepare(
    "DELETE FROM connection_thread_choices WHERE connection_id = ?",
  );

  const listAllowancesStmt = db.prepare(
    `SELECT connection_id, tool_name, fingerprint FROM connection_thread_allowances
      WHERE chat_id = ? ORDER BY connection_id, tool_name`,
  );
  const upsertAllowanceStmt = db.prepare(`
    INSERT INTO connection_thread_allowances
      (chat_id, connection_id, tool_name, fingerprint, allowed_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (chat_id, connection_id, tool_name) DO UPDATE SET
      fingerprint = excluded.fingerprint, allowed_at = excluded.allowed_at`);
  const deleteAllowancesStmt = db.prepare(
    "DELETE FROM connection_thread_allowances WHERE connection_id = ?",
  );

  const selectActivityStmt = db.prepare("SELECT * FROM connection_activity WHERE activity_id = ?");
  const insertActivityStmt = db.prepare(`
    INSERT INTO connection_activity
      (activity_id, connection_id, app_name, tool_name, title, tool_group, outcome, details_json,
       link, provider, chat_id, run_id, approval_id, started_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (activity_id) DO NOTHING`);
  const finishActivityStmt = db.prepare(`
    UPDATE connection_activity
       SET outcome = ?, title = ?, details_json = ?, link = ?, finished_at = ?
     WHERE activity_id = ? AND finished_at IS NULL`);
  const listAllActivityStmt = db.prepare(pageSql(""));
  const listActivityStmt = db.prepare(pageSql("connection_id = ? AND"));
  const listChatActivityStmt = db.prepare(pageSql("chat_id = ? AND"));
  const listChatConnectionActivityStmt = db.prepare(
    pageSql("chat_id = ? AND connection_id = ? AND"),
  );
  // A call under way keeps its line in both: without it, a crash could not say that nobody knows.
  const pruneActivityStmt = db.prepare(
    "DELETE FROM connection_activity WHERE started_at < ? AND finished_at IS NOT NULL",
  );
  const clearActivityStmt = db.prepare(
    "DELETE FROM connection_activity WHERE connection_id = ? AND finished_at IS NOT NULL",
  );
  const deleteActivityStmt = db.prepare("DELETE FROM connection_activity WHERE connection_id = ?");
  const listConnectionIdsStmt = db.prepare(
    `SELECT connection_id FROM connection_projects
      UNION SELECT connection_id FROM connection_thread_choices
      UNION SELECT connection_id FROM connection_thread_allowances
      UNION SELECT connection_id FROM connection_activity`,
  );
  const lineGoneStmt = db.prepare(`
    INSERT OR IGNORE INTO connection_activity_gone (approval_id, gone_at)
    SELECT approval_id, ? FROM connection_activity
     WHERE connection_id = ? AND finished_at IS NOT NULL AND approval_id IS NOT NULL`);
  /** Also those that never had a line; with 1 for the third, only those that closed. */
  const questionsGoneStmt = db.prepare(`
    INSERT OR IGNORE INTO connection_activity_gone (approval_id, gone_at)
    SELECT approval_id, ? FROM approvals
     WHERE requested_at >= ? AND (settled_at IS NOT NULL OR ? = 0)
       AND CASE WHEN json_valid(technical_details_json)
                THEN json_extract(technical_details_json, '$.connection.id') END = ?`);
  const oldLineGoneStmt = db.prepare(`
    INSERT OR IGNORE INTO connection_activity_gone (approval_id, gone_at)
    SELECT approval_id, ? FROM connection_activity
     WHERE started_at < ? AND finished_at IS NOT NULL AND approval_id IS NOT NULL`);
  const pruneGoneStmt = db.prepare("DELETE FROM connection_activity_gone WHERE gone_at < ?");
  const closedWithoutLineStmt = db.prepare(`
    SELECT a.approval_id, a.run_id, a.chat_id, a.technical_details_json, a.requested_at,
           a.settled_at, a.status, a.decision, json_extract(r.target_json, '$.provider') AS provider
      FROM approvals a JOIN runs r ON r.run_id = a.run_id
     WHERE a.settled_at IS NOT NULL AND a.requested_at >= ?
       AND a.technical_details_json IS NOT NULL
       AND a.approval_id NOT IN
           (SELECT approval_id FROM connection_activity WHERE approval_id IS NOT NULL)
       AND a.approval_id NOT IN (SELECT approval_id FROM connection_activity_gone)`);
  const loseUnfinishedStmt = db.prepare(
    "UPDATE connection_activity SET outcome = 'unknown', finished_at = ? WHERE finished_at IS NULL",
  );

  /** Answers how many lines went. */
  const dropOldInTx = (now: string): number => {
    const oldest = oldestKept(now);
    // A call starts a little before its question is asked, so its line gets too old first.
    oldLineGoneStmt.run(now, oldest);
    pruneGoneStmt.run(oldest);
    return Number(pruneActivityStmt.run(oldest).changes);
  };

  const assertChat = (chatId: string): void => {
    assertNonEmptyId("chat", "chatId", chatId);
    if (!args.hasChat(chatId)) throw new StudioNotFoundError({ entity: "chat", id: chatId });
  };

  const decode = (row: SqlRow): ConnectionActivityEntry =>
    decodeSafe(dbPath, "corrupt_connection_activity_row", decodeActivity, {
      activityId: row.activity_id,
      connectionId: row.connection_id,
      appName: row.app_name,
      toolName: row.tool_name,
      title: row.title,
      group: row.tool_group,
      outcome: row.outcome,
      details: parseJsonColumn(dbPath, row.details_json),
      link: row.link,
      provider: row.provider,
      chatId: row.chat_id,
      runId: row.run_id,
      approvalId: row.approval_id,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    });

  const findActivity = (activityId: string): ConnectionActivityEntry | undefined => {
    const row = selectActivityStmt.get(activityId);
    return row === undefined ? undefined : decode(row);
  };

  const insertActivity = (entry: ConnectionActivityEntry): void => {
    insertActivityStmt.run(
      entry.activityId,
      entry.connectionId,
      entry.appName,
      entry.toolName,
      entry.title,
      entry.group,
      entry.outcome,
      JSON.stringify(entry.details),
      entry.link,
      entry.provider,
      entry.chatId,
      entry.runId,
      entry.approvalId,
      storedInstant(entry.startedAt),
      entry.finishedAt === null ? null : storedInstant(entry.finishedAt),
    );
  };

  return {
    helpers: {
      /**
       * For the start, when no call can be under way. One that had left ends as `unknown`. A call
       * writes its line only after its question closed, so Zeke can have quit in between: such a
       * question gets its line here, unless the person cleared the one it had.
       */
      reconcileActivityInTx: (now: string): void => {
        for (const row of closedWithoutLineStmt.all(oldestKept(now))) {
          const entry = lineOfClosed(row);
          if (entry !== null) insertActivity(entry);
        }
        loseUnfinishedStmt.run(now);
        dropOldInTx(now);
      },
    },

    ops: {
      /** `null` is every project of the workspace, and threads without one. */
      getConnectionProjects: (connectionId: string): ReadonlyArray<string> | null =>
        runOp("get_connection_projects", () => {
          const row = selectProjectsStmt.get(connectionId);
          return row === undefined
            ? null
            : decodeSafe(
                dbPath,
                "corrupt_connection_projects",
                decodeProjectIds,
                parseJsonColumn(dbPath, row.project_ids_json),
              );
        }),

      /** Not for a project that is gone or archived: archiving took it out of every list. */
      setConnectionProjects: (
        connectionId: string,
        projectIds: ReadonlyArray<string> | null,
      ): void =>
        runOp("set_connection_projects", () => {
          assertNonEmptyId("connection", "connectionId", connectionId);
          if (projectIds === null) {
            deleteProjectsStmt.run(connectionId);
            return;
          }
          // As it is typed: the check below leaves it an array of anything.
          const wanted = projectIds;
          if (!Array.isArray(projectIds)) invalid("connection", "projectIds");
          for (const id of projectIds) assertNonEmptyId("project", "projectId", id);
          inStudioTransaction(db, () => {
            const gone = wanted.find((id) => openProjectStmt.get(id) === undefined);
            if (gone !== undefined) throw new StudioNotFoundError({ entity: "project", id: gone });
            upsertProjectsStmt.run(
              connectionId,
              JSON.stringify(Array.from(new Set(projectIds))),
              nowIso(),
            );
          });
        }),

      /** Only what the person chose in this thread; the rest goes by "On in new threads". */
      listConnectionChoices: (
        chatId: string,
      ): ReadonlyArray<{ readonly connectionId: string; readonly isOn: boolean }> =>
        runOp("list_connection_choices", () =>
          listChoicesStmt.all(chatId).map((row) => ({
            connectionId: readTextColumn(dbPath, row.connection_id),
            isOn: readBoolColumn(dbPath, row.is_on),
          })),
        ),

      setConnectionChoice: (chatId: string, connectionId: string, isOn: boolean): void =>
        runOp("set_connection_choice", () => {
          assertChat(chatId);
          assertNonEmptyId("connection", "connectionId", connectionId);
          upsertChoiceStmt.run(chatId, connectionId, isOn ? 1 : 0);
        }),

      /** "Allow this for the thread". It counts only while the tool still has this fingerprint. */
      listConnectionAllowances: (
        chatId: string,
      ): ReadonlyArray<{
        readonly connectionId: string;
        readonly toolName: string;
        readonly fingerprint: string;
      }> =>
        runOp("list_connection_allowances", () =>
          listAllowancesStmt.all(chatId).map((row) => ({
            connectionId: readTextColumn(dbPath, row.connection_id),
            toolName: readTextColumn(dbPath, row.tool_name),
            fingerprint: readTextColumn(dbPath, row.fingerprint),
          })),
        ),

      allowConnectionTool: (input: {
        readonly chatId: string;
        readonly connectionId: string;
        readonly toolName: string;
        readonly fingerprint: string;
      }): void =>
        runOp("allow_connection_tool", () => {
          assertChat(input.chatId);
          assertNonEmptyId("connection", "connectionId", input.connectionId);
          if (!isToolName(input.toolName)) invalid("connection", "toolName");
          if (!isFingerprint(input.fingerprint)) invalid("connection", "fingerprint");
          upsertAllowanceStmt.run(
            input.chatId,
            input.connectionId,
            input.toolName,
            input.fingerprint,
            nowIso(),
          );
        }),

      /**
       * Saves one, once: the same `activityId` again changes nothing. With no `finishedAt` its call
       * is under way, and a crash then leaves it `unknown`, so save such a one only right before the
       * call leaves, never while the person is still being asked.
       */
      recordConnectionActivity: (entry: ConnectionActivityEntry): ConnectionActivityEntry =>
        runOp("record_connection_activity", () => {
          if (!isActivity(entry)) invalid("connection_activity", "entry");
          if (entry.chatId !== null) assertChat(entry.chatId);
          return inStudioTransaction(db, () => {
            dropOldInTx(nowIso());
            insertActivity(entry);
            return findActivity(entry.activityId) ?? entry;
          });
        }),

      /** The first end counts. `undefined` when the connection was removed meanwhile. */
      finishConnectionActivity: (
        input: FinishConnectionActivityInput,
      ): ConnectionActivityEntry | undefined =>
        runOp("finish_connection_activity", () => {
          if (input.finishedAt !== undefined) {
            assertIsoTimestamp("connection_activity", "finishedAt", input.finishedAt);
          }
          return inStudioTransaction(db, () => {
            const before = findActivity(input.activityId);
            if (before === undefined || before.finishedAt !== null) return before;
            const after: ConnectionActivityEntry = {
              ...before,
              outcome: input.outcome,
              title: input.title ?? before.title,
              details: input.details ?? before.details,
              link: input.link === undefined ? before.link : input.link,
              finishedAt: storedInstant(input.finishedAt),
            };
            if (!isActivity(after)) invalid("connection_activity", "entry");
            finishActivityStmt.run(
              after.outcome,
              after.title,
              JSON.stringify(after.details),
              after.link,
              after.finishedAt,
              after.activityId,
            );
            return after;
          });
        }),

      /** Newest first. `next` is the `before` of the page after it, `null` on the last one. */
      listConnectionActivity: (
        options: ListConnectionActivityOptions,
      ): {
        readonly entries: ReadonlyArray<ConnectionActivityEntry>;
        readonly next: ConnectionActivityCursor | null;
      } =>
        runOp("list_connection_activity", () => {
          const { chatId, connectionId, before } = options;
          if (!Number.isInteger(options.limit) || options.limit < 1) {
            invalid("connection_activity", "limit");
          }
          if (before !== undefined) {
            assertIsoTimestamp("connection_activity", "before", before.startedAt);
          }
          const limit = Math.min(options.limit, maxPage);
          const page = [
            oldestKept(nowIso()),
            // Sorts after every instant.
            before === undefined ? "~" : storedInstant(before.startedAt),
            before?.activityId ?? "",
            limit + 1,
          ] as const;
          const rows =
            chatId === undefined
              ? connectionId === undefined
                ? listAllActivityStmt.all(...page)
                : listActivityStmt.all(connectionId, ...page)
              : connectionId === undefined
                ? listChatActivityStmt.all(chatId, ...page)
                : listChatConnectionActivityStmt.all(chatId, connectionId, ...page);
          const entries = rows.slice(0, limit).map(decode);
          const last = entries.at(-1);
          return {
            entries,
            next:
              rows.length > limit && last !== undefined
                ? { startedAt: last.startedAt, activityId: last.activityId }
                : null,
          };
        }),

      /** Drops what is older than 30 days, and answers how many. Saving one does this too. */
      pruneConnectionActivity: (now: string = nowIso()): number =>
        runOp("prune_connection_activity", () => {
          assertIsoTimestamp("connection_activity", "now", now);
          return inStudioTransaction(db, () => dropOldInTx(now));
        }),

      /** All but the calls under way. */
      clearConnectionActivity: (connectionId: string): void =>
        runOp("clear_connection_activity", () => {
          inStudioTransaction(db, () => {
            const now = nowIso();
            lineGoneStmt.run(now, connectionId);
            // One that is open can still have a line, for what comes after this.
            questionsGoneStmt.run(now, oldestKept(now), 1, connectionId);
            clearActivityStmt.run(connectionId);
          });
        }),

      /** Every connection this workspace keeps anything about, those that are gone too. */
      listKnownConnectionIds: (): ReadonlyArray<string> =>
        runOp("list_known_connection_ids", () =>
          listConnectionIdsStmt.all().map((row) => readTextColumn(dbPath, row.connection_id)),
        ),

      /** Everything this workspace keeps about a connection, its activity too. */
      removeConnection: (connectionId: string): void =>
        runOp("remove_connection", () => {
          inStudioTransaction(db, () => {
            deleteProjectsStmt.run(connectionId);
            deleteChoicesStmt.run(connectionId);
            deleteAllowancesStmt.run(connectionId);
            const now = nowIso();
            // What closes one that is open must not bring back an app that is gone.
            questionsGoneStmt.run(now, oldestKept(now), 0, connectionId);
            deleteActivityStmt.run(connectionId);
          });
        }),
    },
  };
};
