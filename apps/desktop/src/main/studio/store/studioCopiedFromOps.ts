import type { DatabaseSync } from "node:sqlite";
import type { StudioCopiedFrom } from "../../../studioPrivateCopyIpc.ts";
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
        if (row === undefined) {
          return null;
        }
        return {
          docId: readTextColumn(dbPath, row.doc_id),
          spaceId: row.space_id === null ? null : readTextColumn(dbPath, row.space_id),
          spaceName: readTextColumn(dbPath, row.space_name),
          title: readTextColumn(dbPath, row.title),
          copiedAt: readTextColumn(dbPath, row.copied_at),
        };
      }),
  };
};
