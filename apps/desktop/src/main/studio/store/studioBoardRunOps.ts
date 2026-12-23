import {
  emptyStudioBoardRunChanges,
  isEmptyStudioBoardRun,
  readStudioBoardRunChanges,
  type StudioBoardRunChanges,
  summarizeStudioBoardRunChanges,
} from "@zeke/doc-format/studioBoardAgents";
import { isTerminalRunStatus, studioTerminalRunStatuses } from "@zeke/shared";
import { studioBoardJobIds } from "@zeke/shared/studioBoardJobs";
import type { StudioBoardRunSummary } from "@zeke/shared/studioBoardRuns";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { StudioBoardRun } from "../../../studioIpc.ts";
import { decodeRunRow, nowIso, readTextColumn } from "./studioRows.ts";
import { assertNonEmptyId } from "./studioValidation.ts";

/**
 * The agent runs at work on each whiteboard, from the moment they are asked
 * about it or first change it, and what each changed, for the person to keep
 * or take back. A row goes once they did, once they asked for more in the
 * same chat after it ended (carrying on keeps what is there), and with its
 * run or its file.
 */

/** The most runs whose changes are kept for one workspace, and how much they may take in all. */
export const studioMaxBoardRunRecords = 60;
export const studioMaxBoardRunRecordBytes = 48 * 1024 * 1024;

/** How much of the person's words goes with a run. */
const studioMaxBoardRunWords = 200;
/** The most files a run is said to have made. */
const studioMaxBoardRunFiles = 5;

/** What a run's row says once the board changed: written with the version that changed it, or not at all. */
export type BoardRunWrite =
  | {
      /** The run whose change it is. */
      readonly kind: "own";
      readonly runId: string;
      /** All it changed so far. */
      readonly changes: StudioBoardRunChanges;
      readonly shownIds: ReadonlyArray<string>;
    }
  /** Another run, whose changes someone made theirs. What it is said to have done stays. */
  | { readonly kind: "beside"; readonly runId: string; readonly changes: StudioBoardRunChanges }
  | { readonly kind: "settled"; readonly runId: string };

/** A board's rows just before a version changed them, for when that version turns out not to be the board. */
export interface BoardRunRows {
  readonly fileId: string;
  readonly rows: ReadonlyArray<Readonly<Record<string, SQLOutputValue>>>;
  /** Runs the version wrote a row for that had none. */
  readonly without: ReadonlyArray<string>;
}

export interface BoardRunRecord {
  readonly runId: string;
  /** `null` when it does not read. */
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

/**
 * A run's row is of use while no later run of its chat has begun. One that
 * was queued before this run ended says nothing about what this run did,
 * and none does before it ended.
 */
const isCurrentSql = `NOT EXISTS (
  SELECT 1 FROM runs later
   WHERE later.chat_id = r.chat_id
     AND later.started_at IS NOT NULL
     AND later.created_at > r.finished_at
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
  const besideStmt = db.prepare(
    "UPDATE board_run_changes SET changes_json = ?, size_bytes = ? WHERE run_id = ? AND file_id = ?",
  );
  const rowsStmt = db.prepare("SELECT * FROM board_run_changes WHERE file_id = ?");
  const hasRunStmt = db.prepare("SELECT 1 FROM runs WHERE run_id = ?");
  const recordsStmt = db.prepare(
    "SELECT run_id, changes_json, shown_ids_json FROM board_run_changes WHERE file_id = ?",
  );
  const listStmt = db.prepare(`
    SELECT r.*, b.file_id AS board_file_id, b.summary_json, b.shown_ids_json,
           m.content AS asked_words, m.board_json AS asked_json,
           EXISTS (SELECT 1 FROM approvals a WHERE a.run_id = r.run_id AND a.decision = 'denied')
             AS was_refused
      FROM board_run_changes b
      JOIN runs r ON r.run_id = b.run_id
      JOIN chats c ON c.chat_id = r.chat_id
      JOIN messages m ON m.message_id = r.user_message_id
     WHERE b.file_id = ? AND c.deleted_at IS NULL AND ${isCurrentSql}
     ORDER BY r.created_at DESC, r.rowid DESC
  `);
  const madeFilesStmt = db.prepare(`
    SELECT f.file_id, f.display_name
      FROM library_file_versions v
      JOIN library_files f ON f.file_id = v.file_id
     WHERE v.run_id = ? AND v.version_number = 1 AND v.file_id <> ? AND f.deleted_at IS NULL
     ORDER BY v.created_at, f.rowid
     LIMIT ${studioMaxBoardRunFiles}
  `);
  const wasAskedStmt = db.prepare(`
    SELECT 1 FROM runs r JOIN messages m ON m.message_id = r.user_message_id
     WHERE r.run_id = ? AND json_extract(m.board_json, '$.fileId') = ?
  `);
  const pruneSettledStmt = db.prepare(`
    DELETE FROM board_run_changes
     WHERE run_id IN (
       SELECT b.run_id FROM board_run_changes b JOIN runs r ON r.run_id = b.run_id
        WHERE NOT ${isCurrentSql}
     )
  `);
  const sizesStmt = db.prepare(`
    SELECT b.run_id, b.file_id, b.size_bytes,
           r.status IN (${studioTerminalRunStatuses.map((status) => `'${status}'`).join()}) AS has_ended
      FROM board_run_changes b JOIN runs r ON r.run_id = b.run_id
     ORDER BY b.updated_at DESC, b.rowid DESC
  `);

  const askedOf = (row: Record<string, SQLOutputValue>): StudioBoardRun["asked"] => {
    if (row.asked_json === null) return null;
    const ask = parseJson(readTextColumn(dbPath, row.asked_json));
    const words = readTextColumn(dbPath, row.asked_words);
    const job = isRecord(ask) ? studioBoardJobIds.find((id) => id === ask["job"]) : undefined;
    return { words: words.slice(0, studioMaxBoardRunWords), job: job ?? null };
  };

  const shownIdsOf = (json: SQLOutputValue | undefined): ReadonlyArray<string> => {
    const shownIds = parseJson(readTextColumn(dbPath, json));
    return Array.isArray(shownIds)
      ? shownIds.filter((id): id is string => typeof id === "string")
      : [];
  };

  const fromRow = (row: Record<string, SQLOutputValue>): StudioBoardRun | null => {
    const summary = parseJson(readTextColumn(dbPath, row.summary_json));
    const run = decodeRunRow(dbPath, row);
    return isSummary(summary)
      ? {
          runId: run.runId,
          chatId: run.chatId,
          provider: run.target.provider,
          status: run.status,
          isActive: !isTerminalRunStatus(run.status),
          asked: askedOf(row),
          problem: run.status === "failed" ? run.errorMessage : null,
          wasRefused: Number(row.was_refused) === 1,
          made: madeFilesStmt
            .all(run.runId, readTextColumn(dbPath, row.board_file_id))
            .map((file) => ({
              fileId: readTextColumn(dbPath, file.file_id),
              name: readTextColumn(dbPath, file.display_name),
            })),
          summary,
          shownIds: shownIdsOf(row.shown_ids_json),
        }
      : null;
  };

  const prune = () => {
    pruneSettledStmt.run();
    let [count, bytes] = [0, 0];
    for (const row of sizesStmt.all()) {
      const size = Number(row.size_bytes);
      const isOver =
        count + 1 > studioMaxBoardRunRecords || bytes + size > studioMaxBoardRunRecordBytes;
      // A run at work is stopped, and later taken back, by its row. The newest is the one being written.
      if (isOver && count > 0 && Number(row.has_ended) === 1) {
        deleteStmt.run(readTextColumn(dbPath, row.run_id), readTextColumn(dbPath, row.file_id));
        continue;
      }
      count += 1;
      bytes += size;
    }
  };

  const write = (
    runId: string,
    fileId: string,
    changes: StudioBoardRunChanges,
    shownIds: ReadonlyArray<string>,
  ) => {
    const json = JSON.stringify(changes);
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
  };

  /** Answers the rows as they were. */
  const writeInTx = (fileId: string, writes: ReadonlyArray<BoardRunWrite>): BoardRunRows => {
    const rows = rowsStmt.all(fileId);
    const had = new Set(rows.map((row) => row.run_id));
    for (const each of writes) {
      const { runId } = each;
      if (each.kind === "settled") {
        deleteStmt.run(runId, fileId);
      } else if (each.kind === "beside") {
        const json = JSON.stringify(each.changes);
        besideStmt.run(json, Buffer.byteLength(json, "utf8"), runId, fileId);
      } else if (!isEmptyStudioBoardRun(each.changes)) {
        write(runId, fileId, each.changes, each.shownIds);
      } else if (wasAskedStmt.get(runId, fileId) === undefined) {
        deleteStmt.run(runId, fileId);
      } else {
        write(runId, fileId, emptyStudioBoardRunChanges, []);
      }
    }
    const without = writes.flatMap(({ runId }) => (had.has(runId) ? [] : [runId]));
    return { fileId, rows, without };
  };

  /** Puts the rows back to the letter; one of a run that went meanwhile is not wanted any more. */
  const putBackInTx = ({ fileId, rows, without }: BoardRunRows): void => {
    for (const runId of without) deleteStmt.run(runId, fileId);
    for (const row of rows) {
      const runId = readTextColumn(dbPath, row.run_id);
      if (hasRunStmt.get(runId) === undefined) continue;
      upsertStmt.run(
        runId,
        fileId,
        readTextColumn(dbPath, row.changes_json),
        readTextColumn(dbPath, row.summary_json),
        readTextColumn(dbPath, row.shown_ids_json),
        Number(row.size_bytes),
        readTextColumn(dbPath, row.updated_at),
      );
    }
  };

  return {
    helpers: {
      writeBoardRunsInTx: writeInTx,
      putBoardRunsBackInTx: putBackInTx,
      /** Counts a run just asked about a board as at work on it, before it changes anything. */
      joinBoardInTx: (runId: string, fileId: string): void =>
        write(runId, fileId, emptyStudioBoardRunChanges, []),
    },
    ops: {
      /** What each run changed on this board, the settled ones left out. */
      listBoardRunRecords: (fileId: string): ReadonlyArray<BoardRunRecord> =>
        runOp("list_board_run_records", () => {
          assertNonEmptyId("library_file", "fileId", fileId);
          return recordsStmt.all(fileId).map((row) => ({
            runId: readTextColumn(dbPath, row.run_id),
            changes: readStudioBoardRunChanges(parseJson(readTextColumn(dbPath, row.changes_json))),
            shownIds: shownIdsOf(row.shown_ids_json),
          }));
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
    },
  };
};
