import {
  renameStudioDocChanges,
  type StudioDocChanges,
  type StudioDocPlace,
} from "@zeke/doc-format/studioDocAgents";
import { isTerminalRunStatus, type StudioRun, studioTerminalRunStatuses } from "@zeke/shared";
import type { StudioDocRunLimit, StudioDocRunSummary } from "@zeke/shared/studioDocRuns";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { StudioDocMark, StudioDocUndone } from "../../../studioIpc.ts";
import { shownDocChanges } from "../studioDocRuns.ts";
import { decodeRunRow, inStudioTransaction, nowIso, readTextColumn } from "./studioRows.ts";
import { assertNonEmptyId } from "./studioValidation.ts";

/**
 * What each agent run changed on each private doc, call by call, for the
 * person to see and take back. A row stays after its line over the doc is
 * closed, since the run's reply in the thread still offers Undo. It goes with
 * its run or its file, and for room. The window lists the runs with every
 * version and whenever one begins or ends, so what it shows of the calls is
 * kept beside them, and only Undo reads the calls themselves.
 */

/** The most runs whose changes are kept for one workspace, and how much they may take in all. */
export const studioMaxDocRunRecords = 60;
export const studioMaxDocRunRecordBytes = 48 * 1024 * 1024;
/** How much one run's changes of one doc may take; past that they are not kept at all. */
export const studioMaxDocRunBytes = 12 * 1024 * 1024;
/** How many calls are remembered as traces for one workspace, and how much those may take in all. */
export const studioMaxDocTraces = 5000;
export const studioMaxDocTraceBytes = 16 * 1024 * 1024;

/**
 * What a new version of a doc's file means for the runs that changed it. A
 * version saved without one may hold anything, such as what another app
 * wrote, so what the runs changed is no longer there to take back.
 */
export type DocRunWrite =
  /** The person's own edits, merged in. */
  | { readonly kind: "kept" }
  /** One call of an agent's run. */
  | {
      readonly kind: "changed";
      readonly runId: string;
      readonly changes: StudioDocChanges;
      readonly trace: DocCallTrace["steps"];
    }
  /** The doc reads as an earlier version again: brought back by a run, or by the person (`null`). */
  | { readonly kind: "restored"; readonly runId: string | null }
  | ({ readonly kind: "undone"; readonly runId: string } & DocRunUndone);

/** What Undo made of a run. */
export interface DocRunUndone {
  readonly undone: StudioDocUndone;
  /** What the run's calls changed and still stands: the rest is as if it never was. */
  readonly standing: ReadonlyArray<DocBlockTrace>;
  /** The ids of blocks that are back as new ones, each with the one it has now. */
  readonly renamed: ReadonlyMap<string, string>;
  /** Where blocks that other runs removed were, by their ids, with this one's changes gone. */
  readonly places: ReadonlyMap<string, StudioDocPlace>;
}

/** That a call changed a block, told by hashes of it (`docBlockMark`). */
export interface DocBlockTrace {
  /** `null` for a block the call added. */
  readonly wasId: string | null;
  readonly before: string | null;
  /** `null` for a block the call removed. */
  readonly id: string | null;
  readonly after: string | null;
}

/** One call of any agent's run, of a thread that is deleted too. */
export interface DocCallTrace {
  readonly runId: string;
  readonly steps: ReadonlyArray<DocBlockTrace>;
}

/** A run's calls on a doc as one change, as the window shows it. */
export interface ShownDocChanges {
  readonly summary: StudioDocRunSummary;
  readonly marks: ReadonlyArray<StudioDocMark>;
}

export interface DocRunRecord extends ShownDocChanges {
  readonly run: StudioRun;
  readonly isActive: boolean;
  readonly limit: StudioDocRunLimit | null;
  readonly undone: StudioDocUndone | null;
  /**
   * The person closed its line, or wrote in its thread since. A run the app starts itself is no such thing.
   * Its marks are left out then, as they are once it is undone.
   */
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
const isSummary = (value: unknown): value is StudioDocRunSummary =>
  isRecord(value) && typeof value["added"] === "number" && typeof value["noun"] === "string";
const isUndone = (value: unknown): value is StudioDocUndone =>
  isRecord(value) && typeof value["restored"] === "number" && Array.isArray(value["marks"]);

const isTrace = (value: unknown): value is DocBlockTrace =>
  isRecord(value) &&
  ["wasId", "before", "id", "after"].every(
    (key) => value[key] === null || typeof value[key] === "string",
  );

/** For `summary_json` and `marks_json`. */
const shownJson = (calls: ReadonlyArray<StudioDocChanges>) => {
  const { summary, marks } = shownDocChanges(calls);
  return [JSON.stringify(summary), JSON.stringify(marks)] as const;
};

const pairOf = ({ wasId, id }: DocBlockTrace) => `${wasId} ${id}`;

const hasEndedSql = `r.status IN (${studioTerminalRunStatuses.map((status) => `'${status}'`).join()})`;

export const makeDocRunOps = (deps: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = deps;
  const text = (value: SQLOutputValue | undefined) => readTextColumn(dbPath, value);

  const madeByStmt = db.prepare("SELECT created_run_id FROM library_files WHERE file_id = ?");
  const rowStmt = db.prepare(`
    SELECT calls_json, size_bytes, limited_by FROM doc_run_changes WHERE run_id = ? AND file_id = ?
  `);
  const writeStmt = db.prepare(`
    INSERT INTO doc_run_changes
      (run_id, file_id, size_bytes, changed_at, summary_json, marks_json, calls_json)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
    ON CONFLICT (run_id, file_id) DO UPDATE SET
      size_bytes = ?3, changed_at = ?4, summary_json = ?5, marks_json = ?6, calls_json = ?7
  `);
  const nothingShown = JSON.stringify(shownDocChanges([]).summary);
  const limitStmt = db.prepare(`
    INSERT INTO doc_run_changes
      (run_id, file_id, limited_by, changed_at, summary_json, calls_json, marks_json, size_bytes)
    VALUES (?1, ?2, ?3, ?4, ?5, '[]', '[]', 0)
    ON CONFLICT (run_id, file_id) DO UPDATE SET
      limited_by = ?3, changed_at = ?4,
      summary_json = ?5, calls_json = '[]', marks_json = '[]', size_bytes = 0
  `);
  const undoneStmt = db.prepare(`
    UPDATE doc_run_changes SET undone_json = ?, undone_at = ?, closed_at = NULL
     WHERE run_id = ? AND file_id = ?
  `);
  const callsStmt = db.prepare(
    "SELECT run_id, calls_json, undone_json FROM doc_run_changes WHERE file_id = ?",
  );
  const setRowStmt = db.prepare(`
    UPDATE doc_run_changes
       SET calls_json = ?, size_bytes = ?, undone_json = ?, summary_json = ?, marks_json = ?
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
    UPDATE doc_run_changes
       SET calls_json = '[]', marks_json = '[]', summary_json = ?, size_bytes = 0, limited_by = NULL
     WHERE file_id = ?
  `);
  const addTraceStmt = db.prepare(
    "INSERT INTO doc_call_traces (file_id, run_id, steps_json, size_bytes) VALUES (?, ?, ?, ?)",
  );
  const pruneTracesStmt = db.prepare(`
    DELETE FROM doc_call_traces WHERE seq IN (
      SELECT seq FROM (
        SELECT seq, row_number() OVER newest AS place, sum(size_bytes) OVER newest AS total
          FROM doc_call_traces
        WINDOW newest AS (ORDER BY seq DESC)
      ) WHERE place > 1 AND (place > ${studioMaxDocTraces} OR total > ${studioMaxDocTraceBytes})
    )
  `);
  const tracesStmt = db.prepare(
    "SELECT seq, run_id, steps_json FROM doc_call_traces WHERE file_id = ? ORDER BY seq",
  );
  const setTraceStmt = db.prepare(
    "UPDATE doc_call_traces SET steps_json = ?, size_bytes = ? WHERE seq = ?",
  );
  const deleteTraceStmt = db.prepare("DELETE FROM doc_call_traces WHERE seq = ?");
  const forgetTracesStmt = db.prepare("DELETE FROM doc_call_traces WHERE file_id = ?");
  const listStmt = db.prepare(`
    WITH listed AS (
      SELECT d.rowid AS place, d.changed_at AS doc_changed_at, r.*,
             (d.closed_at IS NOT NULL OR EXISTS (
               SELECT 1 FROM runs later
                WHERE later.chat_id = r.chat_id AND later.origin <> 'delegation'
                  AND later.created_at > COALESCE(d.undone_at, r.finished_at)
             )) AS is_closed
        FROM doc_run_changes d
        JOIN runs r ON r.run_id = d.run_id
        JOIN chats c ON c.chat_id = r.chat_id
       WHERE d.file_id = ? AND c.deleted_at IS NULL
    )
    SELECT listed.*, d.summary_json, d.limited_by, d.undone_json,
           CASE WHEN is_closed OR d.undone_at IS NOT NULL THEN '[]' ELSE d.marks_json END AS marks_json
      FROM listed JOIN doc_run_changes d ON d.rowid = listed.place
     ORDER BY doc_changed_at DESC, place DESC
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
    forgetCallsStmt.run(nothingShown, fileId);
    forgetTracesStmt.run(fileId);
  };

  /** `null` for a newer app's record, which says nothing here that could be relied on. */
  const callsIn = (json: SQLOutputValue | undefined): ReadonlyArray<StudioDocChanges> | null => {
    const calls = parseJson(text(json));
    return Array.isArray(calls) && calls.every(isChanges) ? calls : null;
  };
  const undoneIn = (json: SQLOutputValue | undefined): StudioDocUndone | null => {
    const undone = json === null ? null : parseJson(text(json));
    return isUndone(undone) ? undone : null;
  };

  const tracesOf = (fileId: string) =>
    tracesStmt.all(fileId).map((row) => {
      const steps = parseJson(text(row.steps_json));
      return {
        seq: Number(row.seq),
        runId: text(row.run_id),
        steps: Array.isArray(steps) ? steps.filter(isTrace) : [],
      };
    });

  /**
   * Has what is on record of the other runs follow an Undo: they name the
   * blocks it made anew by their new ids, and what they removed was beside
   * those that are back.
   */
  const followInOthers = (
    fileId: string,
    runId: string,
    { renamed, places }: Pick<DocRunUndone, "renamed" | "places">,
  ) => {
    if (renamed.size === 0 && places.size === 0) return;
    const idNow = (id: string) => renamed.get(id) ?? id;
    const markNow = (mark: StudioDocMark): StudioDocMark => ({
      ...mark,
      blockId: mark.blockId === null ? null : idNow(mark.blockId),
      above: mark.above.map(idNow),
      below: mark.below.map(idNow),
    });
    for (const row of callsStmt.all(fileId)) {
      const before = row.run_id === runId ? null : callsIn(row.calls_json);
      if (before === null) continue;
      const undone = undoneIn(row.undone_json);
      const calls = renameStudioDocChanges(before, renamed, places);
      const isSame = calls.every((call, at) => call === before[at]);
      if (isSame && undone === null) continue;
      const json = JSON.stringify(calls);
      const undoneNow =
        undone === null ? null : JSON.stringify({ ...undone, marks: undone.marks.map(markNow) });
      const size = Buffer.byteLength(json, "utf8");
      setRowStmt.run(json, size, undoneNow, ...shownJson(calls), text(row.run_id), fileId);
    }
  };

  const undo = (
    fileId: string,
    runId: string,
    { undone, standing, renamed, places }: DocRunUndone,
  ): void => {
    undoneStmt.run(JSON.stringify(undone), nowIso(), runId, fileId);
    followInOthers(fileId, runId, { renamed, places });
    const stands = new Set(standing.map(pairOf));
    const idNow = (id: string | null) => (id === null ? null : (renamed.get(id) ?? id));
    for (const { seq, runId: by, steps } of tracesOf(fileId)) {
      const left = by === runId ? steps.filter((step) => stands.has(pairOf(step))) : steps;
      if (left.length === 0) {
        deleteTraceStmt.run(seq);
        continue;
      }
      if (left.length === steps.length && renamed.size === 0) continue;
      const json = JSON.stringify(
        left.map((step) => ({ ...step, wasId: idNow(step.wasId), id: idNow(step.id) })),
      );
      setTraceStmt.run(json, Buffer.byteLength(json, "utf8"), seq);
    }
  };

  const append = (runId: string, fileId: string, changes: StudioDocChanges) => {
    const row = rowStmt.get(runId, fileId);
    if (row?.limited_by === "too-much") return;
    const json = JSON.stringify(changes);
    const size = Number(row?.size_bytes ?? 0) + Buffer.byteLength(json, "utf8");
    const jsonBefore = row === undefined ? "[]" : text(row.calls_json);
    const calls = size > studioMaxDocRunBytes ? null : callsIn(jsonBefore);
    if (calls === null) {
      limitStmt.run(runId, fileId, "too-much", nowIso(), nothingShown);
      return;
    }
    // Near the limit, SQLite's own JSON functions would take several times as long.
    const all = calls.length === 0 ? `[${json}]` : `${jsonBefore.slice(0, -1)},${json}]`;
    writeStmt.run(runId, fileId, size, nowIso(), ...shownJson([...calls, changes]), all);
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
        undo(fileId, write.runId, write);
        return;
      case "restored":
        forget(fileId);
        if (write.runId !== null && !isMaker(write.runId, fileId)) {
          limitStmt.run(write.runId, fileId, "restored", nowIso(), nothingShown);
          prune();
        }
        return;
      case "changed": {
        const { runId, changes, trace } = write;
        if (trace.length > 0) {
          const steps = JSON.stringify(trace);
          addTraceStmt.run(fileId, runId, steps, Buffer.byteLength(steps, "utf8"));
          pruneTracesStmt.run();
        }
        const isNothing = changes.blocks.length === 0 && changes.title === null;
        if (isNothing || isMaker(runId, fileId)) return;
        append(runId, fileId, changes);
        prune();
      }
    }
  };

  const fromRow = (row: Record<string, SQLOutputValue>): DocRunRecord | null => {
    const summary = parseJson(text(row.summary_json));
    const marks = parseJson(text(row.marks_json));
    if (!isSummary(summary) || !Array.isArray(marks)) return null;
    const run = decodeRunRow(dbPath, row);
    return {
      run,
      isActive: !isTerminalRunStatus(run.status),
      summary,
      marks: marks as ReadonlyArray<StudioDocMark>,
      undone: undoneIn(row.undone_json),
      limit: row.limited_by === "restored" || row.limited_by === "too-much" ? row.limited_by : null,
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
      /** Each run's calls on this doc, oldest first, to take one back; without those that do not read. */
      listDocRunCalls: (fileId: string): ReadonlyMap<string, ReadonlyArray<StudioDocChanges>> =>
        runOp("list_doc_run_calls", () => {
          assertNonEmptyId("library_file", "fileId", fileId);
          return new Map(
            callsStmt.all(fileId).flatMap((row) => {
              const calls = callsIn(row.calls_json);
              return calls === null ? [] : [[text(row.run_id), calls] as const];
            }),
          );
        }),
      /** What every agent's call changed in this doc, oldest first, as far back as is remembered. */
      listDocTraces: (fileId: string): ReadonlyArray<DocCallTrace> =>
        runOp("list_doc_traces", () => {
          assertNonEmptyId("library_file", "fileId", fileId);
          return tracesOf(fileId);
        }),
      /** The person needs its line no more. Its reply still offers Undo. */
      closeDocRun: (runId: string, fileId: string): void =>
        runOp("close_doc_run", () => {
          assertNonEmptyId("run", "runId", runId);
          assertNonEmptyId("library_file", "fileId", fileId);
          closeStmt.run(nowIso(), runId, fileId);
        }),
      /** For an Undo that had nothing to save: `undone` otherwise goes with its version. */
      noteDocRunUndone: (runId: string, fileId: string, what: DocRunUndone): void =>
        runOp("note_doc_run_undone", () => {
          assertNonEmptyId("run", "runId", runId);
          assertNonEmptyId("library_file", "fileId", fileId);
          inStudioTransaction(db, () => writeInTx(fileId, { kind: "undone", runId, ...what }));
        }),
    },
  };
};
