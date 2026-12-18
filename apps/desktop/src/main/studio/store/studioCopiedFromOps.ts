import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { StudioCopiedFrom, StudioCopiedFromEntry } from "../../../studioPrivateCopyIpc.ts";
import { readTextColumn } from "./studioRows.ts";
import { assertBoundedString, assertIsoTimestamp, assertNonEmptyId } from "./studioValidation.ts";

/**
 * Which Space document a library file is a private copy of, kept here and
 * nowhere else: the Space never learns a copy was taken. One row per file;
 * it goes with the file.
 */

export interface RecordCopiedFromInput extends StudioCopiedFrom {
  readonly fileId: string;
}

export const makeCopiedFromOps = (deps: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = deps;
  const insertStmt = db.prepare(`
    INSERT INTO copied_from (file_id, doc_id, space_id, space_name, title, copied_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (file_id) DO NOTHING
  `);
  const getStmt = db.prepare(`
    SELECT doc_id, space_id, space_name, title, copied_at
    FROM copied_from
    WHERE file_id = ?
  `);
  // Every live library file's origin at once, for the Files list's rows.
  const listStmt = db.prepare(`
    SELECT c.file_id, c.doc_id, c.space_id, c.space_name, c.title, c.copied_at
    FROM copied_from c
    JOIN library_files f ON f.file_id = c.file_id
    WHERE f.deleted_at IS NULL
    ORDER BY c.copied_at DESC
    LIMIT ?
  `);
  const fromRow = (row: Record<string, SQLOutputValue>): StudioCopiedFrom => ({
    docId: readTextColumn(dbPath, row.doc_id),
    spaceId: row.space_id === null ? null : readTextColumn(dbPath, row.space_id),
    spaceName: readTextColumn(dbPath, row.space_name),
    title: readTextColumn(dbPath, row.title),
    copiedAt: readTextColumn(dbPath, row.copied_at),
  });

  return {
    recordCopiedFrom: (input: RecordCopiedFromInput): void =>
      runOp("record_copied_from", () => {
        assertNonEmptyId("library_file", "fileId", input.fileId);
        assertNonEmptyId("library_file", "docId", input.docId);
        if (input.spaceId !== null) {
          assertNonEmptyId("library_file", "spaceId", input.spaceId);
        }
        assertBoundedString("library_file", "spaceName", input.spaceName, 0, 1_000);
        assertBoundedString("library_file", "title", input.title, 0, 1_000);
        assertIsoTimestamp("library_file", "copiedAt", input.copiedAt);
        insertStmt.run(
          input.fileId,
          input.docId,
          input.spaceId,
          input.spaceName,
          input.title,
          input.copiedAt,
        );
      }),
    getCopiedFrom: (fileId: string): StudioCopiedFrom | null =>
      runOp("get_copied_from", () => {
        assertNonEmptyId("library_file", "fileId", fileId);
        const row = getStmt.get(fileId);
        return row === undefined ? null : fromRow(row);
      }),
    listCopiedFrom: (limit: number): ReadonlyArray<StudioCopiedFromEntry> =>
      runOp("list_copied_from", () =>
        listStmt
          .all(limit)
          .map((row) => ({ fileId: readTextColumn(dbPath, row.file_id), ...fromRow(row) })),
      ),
  };
};
