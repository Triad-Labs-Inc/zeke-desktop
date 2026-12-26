import type { StudioDocChanges } from "@zeke/doc-format/studioDocAgents";
import { isTerminalRunStatus, type StudioRun, studioTerminalRunStatuses } from "@zeke/shared";
import type { StudioDocRunLimit } from "@zeke/shared/studioDocRuns";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { StudioDocUndone } from "../../../studioIpc.ts";
import { decodeRunRow, nowIso, readTextColumn } from "./studioRows.ts";
import { assertNonEmptyId } from "./studioValidation.ts";

/**
 * What each agent run changed on each private doc, call by call, for the
 * person to see and take back. A row stays after its line over the doc is
 * closed, since the run's reply in the thread still offers Undo. It goes with
 * its run or its file, and for room.
 */

/** The most runs whose changes are kept for one workspace, and how much they may take in all. */
export const studioMaxDocRunRecords = 60;
export const studioMaxDocRunRecordBytes = 48 * 1024 * 1024;
/** How much one run's changes of one doc may take; past that they are not kept at all. */
export const studioMaxDocRunBytes = 12 * 1024 * 1024;

/**
 * What a new version of a doc's file means for the runs that changed it. A
 * version saved without one may hold anything, such as what another app
 * wrote, so what the runs changed is no longer there to take back.
 */
export type DocRunWrite =
  /** The person's own edits, merged in. */
  | { readonly kind: "kept" }
  /** One call of an agent's run. */
  | { readonly kind: "changed"; readonly runId: string; readonly changes: StudioDocChanges }
  /** The doc reads as an earlier version again: brought back by a run, or by the person (`null`). */
  | { readonly kind: "restored"; readonly runId: string | null }
  | { readonly kind: "undone"; readonly runId: string; readonly undone: StudioDocUndone };

export interface DocRunRecord {
  readonly run: StudioRun;
  readonly isActive: boolean;
  /** Oldest first. */
  readonly calls: ReadonlyArray<StudioDocChanges>;
  readonly limit: StudioDocRunLimit | null;
  readonly undone: StudioDocUndone | null;
  /** The person closed its line, or wrote in its thread since. A run the app starts itself is no such thing. */
  readonly isClosed: boolean;
}

export interface DocRunRecords {
  /** The run whose change is newest first. */
  readonly records: ReadonlyArray<DocRunRecord>;
  /** The run that made this doc, while it still works. */
  readonly maker: StudioRun | null;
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
const isChanges = (value: unknown): value is StudioDocChanges =>
  isRecord(value) && value["version"] === 1 && Array.isArray(value["blocks"]);
const isUndone = (value: unknown): value is StudioDocUndone =>
  isRecord(value) && typeof value["restored"] === "number" && Array.isArray(value["marks"]);

const hasEndedSql = `r.status IN (${studioTerminalRunStatuses.map((status) => `'${status}'`).join()})`;

export const makeDocRunOps = (deps: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = deps;
  const text = (value: SQLOutputValue | undefined) => readTextColumn(dbPath, value);

  const madeByStmt = db.prepare("SELECT created_run_id FROM library_files WHERE file_id = ?");
  const appendStmt = db.prepare(`
    INSERT INTO doc_run_changes (run_id, file_id, calls_json, size_bytes, changed_at)
    VALUES (?1, ?2, json_array(json(?3)), ?4, ?5)
    ON CONFLICT (run_id, file_id) DO UPDATE SET
      calls_json = json_insert(calls_json, '$[#]', json(?3)),
      size_bytes = size_bytes + ?4,
      changed_at = ?5
    WHERE limited_by IS NOT 'too-much'
    RETURNING size_bytes
  `);
  const limitStmt = db.prepare(`
    INSERT INTO doc_run_changes (run_id, file_id, calls_json, size_bytes, limited_by, changed_at)
    VALUES (?1, ?2, '[]', 0, ?3, ?4)
    ON CONFLICT (run_id, file_id) DO UPDATE SET
      calls_json = '[]', size_bytes = 0, limited_by = ?3, changed_at = ?4
  `);
  const undoneStmt = db.prepare(`
    UPDATE doc_run_changes SET undone_json = ?, undone_at = ?, closed_at = NULL
     WHERE run_id = ? AND file_id = ?
  `);
  const closeStmt = db.prepare(
    "UPDATE doc_run_changes SET closed_at = ? WHERE run_id = ? AND file_id = ?",
  );
  const deleteStmt = db.prepare("DELETE FROM doc_run_changes WHERE run_id = ? AND file_id = ?");
  // A run at work goes on being shown as such.
  const forgetEndedStmt = db.prepare(`
    DELETE FROM doc_run_changes
     WHERE file_id = ? AND run_id IN (SELECT r.run_id FROM runs r WHERE ${hasEndedSql})
  `);
  const forgetCallsStmt = db.prepare(`
    UPDATE doc_run_changes SET calls_json = '[]', size_bytes = 0, limited_by = NULL
     WHERE file_id = ?
  `);
  const listStmt = db.prepare(`
    SELECT r.*, d.calls_json, d.limited_by, d.undone_json,
           (d.closed_at IS NOT NULL OR EXISTS (
             SELECT 1 FROM runs later
              WHERE later.chat_id = r.chat_id AND later.origin <> 'delegation'
                AND later.created_at > COALESCE(d.undone_at, r.finished_at)
           )) AS is_closed
      FROM doc_run_changes d
      JOIN runs r ON r.run_id = d.run_id
      JOIN chats c ON c.chat_id = r.chat_id
     WHERE d.file_id = ? AND c.deleted_at IS NULL
     ORDER BY d.changed_at DESC, d.rowid DESC
  `);
  const makerStmt = db.prepare(`
    SELECT r.* FROM library_files f JOIN runs r ON r.run_id = f.created_run_id
     WHERE f.file_id = ? AND NOT ${hasEndedSql}
  `);
  const sizesStmt = db.prepare(`
    SELECT d.run_id, d.file_id, d.size_bytes, ${hasEndedSql} AS has_ended
      FROM doc_run_changes d JOIN runs r ON r.run_id = d.run_id
     ORDER BY d.changed_at DESC, d.rowid DESC
  `);

  const prune = () => {
    let [count, bytes] = [0, 0];
    for (const row of sizesStmt.all()) {
      const size = Number(row.size_bytes);
      const isOver =
        count + 1 > studioMaxDocRunRecords || bytes + size > studioMaxDocRunRecordBytes;
      // The newest is the one being written, and one at work is taken back only once it ended.
      if (isOver && count > 0 && Number(row.has_ended) === 1) {
        deleteStmt.run(text(row.run_id), text(row.file_id));
        continue;
      }
      count += 1;
      bytes += size;
    }
  };

  const forget = (fileId: string) => {
    forgetEndedStmt.run(fileId);
    forgetCallsStmt.run(fileId);
  };

  /** Nothing is kept of a run's changes to a doc it made: all of that is new. */
  const isMaker = (runId: string, fileId: string) =>
    madeByStmt.get(fileId)?.created_run_id === runId;

  const writeInTx = (fileId: string, write: DocRunWrite | undefined): void => {
    if (write === undefined) {
      forget(fileId);
      return;
    }
    switch (write.kind) {
      case "kept":
        return;
      case "undone":
        undoneStmt.run(JSON.stringify(write.undone), nowIso(), write.runId, fileId);
        return;
      case "restored":
        forget(fileId);
        if (write.runId !== null && !isMaker(write.runId, fileId)) {
          limitStmt.run(write.runId, fileId, "restored", nowIso());
          prune();
        }
        return;
      case "changed": {
        const { runId, changes } = write;
        const isNothing = changes.blocks.length === 0 && changes.title === null;
        if (isNothing || isMaker(runId, fileId)) return;
        const json = JSON.stringify(changes);
        const size = Buffer.byteLength(json, "utf8");
        const row = appendStmt.get(runId, fileId, json, size, nowIso());
        if (Number(row?.size_bytes ?? 0) > studioMaxDocRunBytes) {
          limitStmt.run(runId, fileId, "too-much", nowIso());
        }
        prune();
      }
    }
  };

  const fromRow = (row: Record<string, SQLOutputValue>): DocRunRecord | null => {
    const calls = parseJson(text(row.calls_json));
    // A newer app's record says nothing here that could be relied on.
    if (!Array.isArray(calls) || !calls.every(isChanges)) return null;
    const undone = row.undone_json === null ? null : parseJson(text(row.undone_json));
    const run = decodeRunRow(dbPath, row);
    return {
      run,
      isActive: !isTerminalRunStatus(run.status),
      calls,
      limit: row.limited_by === "restored" || row.limited_by === "too-much" ? row.limited_by : null,
      undone: isUndone(undone) ? undone : null,
      isClosed: Number(row.is_closed) === 1,
    };
  };

  return {
    helpers: { writeDocRunInTx: writeInTx },
    ops: {
      listDocRuns: (fileId: string): DocRunRecords =>
        runOp("list_doc_runs", () => {
          assertNonEmptyId("library_file", "fileId", fileId);
          const maker = makerStmt.get(fileId);
          return {
            records: listStmt.all(fileId).flatMap((row) => fromRow(row) ?? []),
            maker: maker === undefined ? null : decodeRunRow(dbPath, maker),
          };
        }),
      /** The person needs its line no more. Its reply still offers Undo. */
      closeDocRun: (runId: string, fileId: string): void =>
        runOp("close_doc_run", () => {
          assertNonEmptyId("run", "runId", runId);
          assertNonEmptyId("library_file", "fileId", fileId);
          closeStmt.run(nowIso(), runId, fileId);
        }),
      /** For an Undo that had nothing to save: `undone` otherwise goes with its version. */
      noteDocRunUndone: (runId: string, fileId: string, undone: StudioDocUndone): void =>
        runOp("note_doc_run_undone", () => {
          assertNonEmptyId("run", "runId", runId);
          assertNonEmptyId("library_file", "fileId", fileId);
          writeInTx(fileId, { kind: "undone", runId, undone });
        }),
    },
  };
};
