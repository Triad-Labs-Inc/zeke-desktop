import type { DatabaseSync } from "node:sqlite";
import type { StudioPublishedCopy } from "../../../studioPublishIpc.ts";
import { readTextColumn } from "./studioRows.ts";
import { assertBoundedString, assertIsoTimestamp, assertNonEmptyId } from "./studioValidation.ts";

/**
 * Where a library file was published, kept here and nowhere else: the
 * Space's copy never learns of it, and nothing syncs between the two. One
 * row per publish request, so a retry that answered the same document
 * records it once.
 */

export interface RecordPublishedCopyInput extends StudioPublishedCopy {
  readonly fileId: string;
}

export const makePublishOps = (deps: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = deps;
  const insertStmt = db.prepare(`
    INSERT INTO published_copies
      (request_id, file_id, space_id, space_name, doc_id, title, published_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (request_id) DO NOTHING
  `);
  const listStmt = db.prepare(`
    SELECT request_id, space_id, space_name, doc_id, title, published_at
    FROM published_copies
    WHERE file_id = ?
    ORDER BY published_at DESC, request_id DESC
    LIMIT 20
  `);

  return {
    recordPublishedCopy: (input: RecordPublishedCopyInput): void =>
      runOp("record_published_copy", () => {
        assertNonEmptyId("library_file", "fileId", input.fileId);
        assertNonEmptyId("library_file", "requestId", input.requestId);
        assertNonEmptyId("library_file", "spaceId", input.spaceId);
        assertNonEmptyId("library_file", "docId", input.docId);
        assertBoundedString("library_file", "spaceName", input.spaceName, 0, 1_000);
        assertBoundedString("library_file", "title", input.title, 0, 1_000);
        assertIsoTimestamp("library_file", "publishedAt", input.publishedAt);
        insertStmt.run(
          input.requestId,
          input.fileId,
          input.spaceId,
          input.spaceName,
          input.docId,
          input.title,
          input.publishedAt,
        );
      }),
    listPublishedCopies: (fileId: string): ReadonlyArray<StudioPublishedCopy> =>
      runOp("list_published_copies", () => {
        assertNonEmptyId("library_file", "fileId", fileId);
        return listStmt.all(fileId).map((row) => ({
          requestId: readTextColumn(dbPath, row.request_id),
          spaceId: readTextColumn(dbPath, row.space_id),
          spaceName: readTextColumn(dbPath, row.space_name),
          docId: readTextColumn(dbPath, row.doc_id),
          title: readTextColumn(dbPath, row.title),
          publishedAt: readTextColumn(dbPath, row.published_at),
        }));
      }),
  };
};
