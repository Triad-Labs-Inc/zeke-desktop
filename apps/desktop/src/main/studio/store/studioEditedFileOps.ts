import type { DatabaseSync } from "node:sqlite";
import { inStudioTransaction, readTextColumn } from "./studioRows.ts";
import { assertNonEmptyId } from "./studioValidation.ts";

/**
 * Which Zeke doc the person edits in place of a Markdown file, for each thread
 * whose agent has to work on that doc from then on (`studioEditMarkdown.ts`).
 * A thread has one doc for a file: the one opened last.
 */

export interface RecordEditedFileInput {
  readonly fileId: string;
  readonly docFileId: string;
  /** The threads to tell; none for a file that belongs to no thread. */
  readonly chatIds: ReadonlyArray<string>;
}

export interface StudioEditedFile {
  readonly relativePath: string;
  readonly displayName: string;
  readonly docFileId: string;
  readonly docDisplayName: string;
  readonly docRelativePath: string;
}

/** The most files a thread is told of, the last ones edited. */
const maxEditedFiles = 20;

export const makeEditedFileOps = (deps: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = deps;
  const forgetStmt = db.prepare("DELETE FROM edited_files WHERE file_id = ? AND chat_id IS ?");
  const insertStmt = db.prepare(
    "INSERT INTO edited_files (file_id, chat_id, doc_file_id) VALUES (?, ?, ?)",
  );
  const listStmt = db.prepare(`
    SELECT f.relative_path, f.display_name, d.file_id AS doc_file_id, d.display_name AS doc_display_name,
      d.relative_path AS doc_relative_path
    FROM edited_files e
    JOIN library_files f ON f.file_id = e.file_id
    JOIN library_files d ON d.file_id = e.doc_file_id AND d.deleted_at IS NULL
    WHERE e.chat_id = ?
    ORDER BY e.edit_id DESC
    LIMIT ${maxEditedFiles}
  `);
  const otherDocStmt = db.prepare(`
    SELECT 1
    FROM edited_files e
    JOIN library_files d ON d.file_id = e.doc_file_id AND d.deleted_at IS NULL
    WHERE e.file_id = ? AND e.doc_file_id <> ?
    LIMIT 1
  `);

  return {
    recordEditedFile: ({ fileId, docFileId, chatIds }: RecordEditedFileInput): void =>
      runOp("record_edited_file", () => {
        assertNonEmptyId("library_file", "fileId", fileId);
        assertNonEmptyId("library_file", "docFileId", docFileId);
        inStudioTransaction(db, () => {
          for (const chatId of chatIds.length === 0 ? [null] : new Set(chatIds)) {
            forgetStmt.run(fileId, chatId);
            insertStmt.run(fileId, chatId, docFileId);
          }
        });
      }),
    /** The files `chatId` works on as docs that are still there, the last one edited first. */
    listEditedFiles: (chatId: string): ReadonlyArray<StudioEditedFile> =>
      runOp("list_edited_files", () =>
        listStmt.all(chatId).map((row) => ({
          relativePath: readTextColumn(dbPath, row.relative_path),
          displayName: readTextColumn(dbPath, row.display_name),
          docFileId: readTextColumn(dbPath, row.doc_file_id),
          docDisplayName: readTextColumn(dbPath, row.doc_display_name),
          docRelativePath: readTextColumn(dbPath, row.doc_relative_path),
        })),
      ),
    /** Whether the file was also edited as another doc than `docFileId`, which is still there. */
    hasOtherEditedDoc: (fileId: string, docFileId: string): boolean =>
      runOp("has_other_edited_doc", () => otherDocStmt.get(fileId, docFileId) !== undefined),
  };
};
