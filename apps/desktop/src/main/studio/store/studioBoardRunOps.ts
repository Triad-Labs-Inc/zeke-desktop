import {
  readStudioBoardRunChanges,
  type StudioBoardRunChanges,
  summarizeStudioBoardRunChanges,
} from "@zeke/doc-format/studioBoardAgents";
import { isTerminalRunStatus } from "@zeke/shared";
import type { StudioBoardRunSummary } from "@zeke/shared/studioBoardRuns";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { StudioBoardRun } from "../../../studioIpc.ts";
import { decodeRunRow, inStudioTransaction, nowIso, readTextColumn } from "./studioRows.ts";
import { assertNonEmptyId } from "./studioValidation.ts";

/**
 * What each agent run changed on each whiteboard, for the person to keep or
 * take back. A row goes once they did, once a later run of the same chat
 * began (carrying on keeps what is there), and with its run or its file.
 */

/** The most runs whose changes are kept for one workspace, and how much they may take in all. */
export const studioMaxBoardRunRecords = 60;
export const studioMaxBoardRunRecordBytes = 48 * 1024 * 1024;

export interface RecordBoardRunInput {
  readonly runId: string;
  readonly fileId: string;
  /** All the run changed so far; `null` when nothing of it is left. */
  readonly changes: StudioBoardRunChanges | null;
  readonly shownIds: ReadonlyArray<string>;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isSummary = (value: unknown): value is StudioBoardRunSummary =>
  isRecord(value) &&
  ["added", "moved", "changed", "deleted"].every((verb) => isRecord(value[verb])) &&
  typeof value["renamed"] === "boolean";

/** A run's row is of use while no later run of its chat has begun. */
const isCurrentSql = `NOT EXISTS (
  SELECT 1 FROM runs later
   WHERE later.chat_id = r.chat_id
     AND later.started_at IS NOT NULL
     AND (later.created_at > r.created_at
          OR (later.created_at = r.created_at AND later.rowid > r.rowid))
)`;

export const makeBoardRunOps = (deps: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = deps;
  const upsertStmt = db.prepare(`
    INSERT INTO board_run_changes
      (run_id, file_id, changes_json, summary_json, shown_ids_json, size_bytes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (run_id, file_id) DO UPDATE SET
      changes_json = excluded.changes_json,
      summary_json = excluded.summary_json,
      shown_ids_json = excluded.shown_ids_json,
      size_bytes = excluded.size_bytes,
      updated_at = excluded.updated_at
  `);
  const deleteStmt = db.prepare("DELETE FROM board_run_changes WHERE run_id = ? AND file_id = ?");
  const getStmt = db.prepare(
    "SELECT changes_json FROM board_run_changes WHERE run_id = ? AND file_id = ?",
  );
  const listStmt = db.prepare(`
    SELECT r.*, b.summary_json, b.shown_ids_json
      FROM board_run_changes b
      JOIN runs r ON r.run_id = b.run_id
      JOIN chats c ON c.chat_id = r.chat_id
     WHERE b.file_id = ? AND c.deleted_at IS NULL AND ${isCurrentSql}
     ORDER BY r.created_at DESC, r.rowid DESC
  `);
  const pruneSettledStmt = db.prepare(`
    DELETE FROM board_run_changes
     WHERE run_id IN (
       SELECT b.run_id FROM board_run_changes b JOIN runs r ON r.run_id = b.run_id
        WHERE NOT ${isCurrentSql}
     )
  `);
  const sizesStmt = db.prepare(
    "SELECT run_id, file_id, size_bytes FROM board_run_changes ORDER BY updated_at DESC, rowid DESC",
  );

  const fromRow = (row: Record<string, SQLOutputValue>): StudioBoardRun | null => {
    const summary = parseJson(readTextColumn(dbPath, row.summary_json));
    const shownIds = parseJson(readTextColumn(dbPath, row.shown_ids_json));
    const run = decodeRunRow(dbPath, row);
    return isSummary(summary)
      ? {
          runId: run.runId,
          provider: run.target.provider,
          isActive: !isTerminalRunStatus(run.status),
          summary,
          shownIds: Array.isArray(shownIds)
            ? shownIds.filter((id): id is string => typeof id === "string")
            : [],
        }
      : null;
  };

  const prune = () => {
    pruneSettledStmt.run();
    let [count, bytes] = [0, 0];
    for (const row of sizesStmt.all()) {
      count += 1;
      bytes += Number(row.size_bytes);
      // The newest always stays: it is the one being written.
      const isOver = count > studioMaxBoardRunRecords || bytes > studioMaxBoardRunRecordBytes;
      if (count > 1 && isOver) {
        deleteStmt.run(readTextColumn(dbPath, row.run_id), readTextColumn(dbPath, row.file_id));
      }
    }
  };

  return {
    recordBoardRun: ({ runId, fileId, changes, shownIds }: RecordBoardRunInput): void =>
      runOp("record_board_run", () => {
        assertNonEmptyId("run", "runId", runId);
        assertNonEmptyId("library_file", "fileId", fileId);
        if (changes === null) {
          deleteStmt.run(runId, fileId);
          return;
        }
        const json = JSON.stringify(changes);
        inStudioTransaction(db, () => {
          upsertStmt.run(
            runId,
            fileId,
            json,
            JSON.stringify(summarizeStudioBoardRunChanges(changes)),
            JSON.stringify(shownIds),
            Buffer.byteLength(json, "utf8"),
            nowIso(),
          );
          prune();
        });
      }),
    getBoardRunChanges: (runId: string, fileId: string): StudioBoardRunChanges | null =>
      runOp("get_board_run_changes", () => {
        assertNonEmptyId("run", "runId", runId);
        assertNonEmptyId("library_file", "fileId", fileId);
        const row = getStmt.get(runId, fileId);
        return row === undefined
          ? null
          : readStudioBoardRunChanges(parseJson(readTextColumn(dbPath, row.changes_json)));
      }),
    /** The runs whose changes on this board are not settled, newest first. */
    listBoardRuns: (fileId: string): ReadonlyArray<StudioBoardRun> =>
      runOp("list_board_runs", () => {
        assertNonEmptyId("library_file", "fileId", fileId);
        return listStmt.all(fileId).flatMap((row) => fromRow(row) ?? []);
      }),
    forgetBoardRun: (runId: string, fileId: string): void =>
      runOp("forget_board_run", () => {
        assertNonEmptyId("run", "runId", runId);
        assertNonEmptyId("library_file", "fileId", fileId);
        deleteStmt.run(runId, fileId);
      }),
  };
};
