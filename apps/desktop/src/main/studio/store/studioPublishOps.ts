import type { DatabaseSync } from "node:sqlite";
import type { StudioPublishedCopy } from "../../../studioPublishIpc.ts";
import { readTextColumn } from "./studioRows.ts";
import { assertBoundedString, assertIsoTimestamp, assertNonEmptyId } from "./studioValidation.ts";

/**
 * Where a library file was published, kept here and nowhere else: the
 * Space's copy never learns of it, and nothing syncs between the two. One
 * row per publish request, so a retry that answered the same document
 * records it once.
 *
 * Beside it, the request id of a publish of a file into a Space whose
 * outcome is not known yet (the server unreachable, or Cancel after it was
 * sent): the next publish of that file into that Space reuses it, so the
 * server answers the copy it may already have made instead of a second
 * one. It is forgotten once the server answers for sure.
 */

export interface RecordPublishedCopyInput extends StudioPublishedCopy {
  readonly fileId: string;
}

/** A file and the Space it is published into. */
export interface PendingPublishKey {
  readonly fileId: string;
  readonly spaceId: string;
}

export interface RememberPendingPublishInput extends PendingPublishKey {
  readonly requestId: string;
  /** ISO 8601, UTC. */
  readonly startedAt: string;
}

const assertKey = (key: PendingPublishKey) => {
  assertNonEmptyId("library_file", "fileId", key.fileId);
  assertNonEmptyId("library_file", "spaceId", key.spaceId);
};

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
  const pendingStmt = db.prepare(`
    SELECT request_id FROM pending_publishes WHERE file_id = ? AND space_id = ?
  `);
  // The first request id stays until it is forgotten: a later one never replaces it.
  const rememberStmt = db.prepare(`
    INSERT INTO pending_publishes (file_id, space_id, request_id, started_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (file_id, space_id) DO NOTHING
  `);
  const forgetStmt = db.prepare(`
    DELETE FROM pending_publishes WHERE file_id = ? AND space_id = ? AND request_id = ?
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
    pendingPublishOf: (key: PendingPublishKey): string | null =>
      runOp("pending_publish_of", () => {
        assertKey(key);
        const row = pendingStmt.get(key.fileId, key.spaceId);
        return row === undefined ? null : readTextColumn(dbPath, row.request_id);
      }),
    rememberPendingPublish: (input: RememberPendingPublishInput): void =>
      runOp("remember_pending_publish", () => {
        assertKey(input);
        assertNonEmptyId("library_file", "requestId", input.requestId);
        assertIsoTimestamp("library_file", "startedAt", input.startedAt);
        rememberStmt.run(input.fileId, input.spaceId, input.requestId, input.startedAt);
      }),
    /** Forgets the pending publish, only while it is still `requestId`'s. */
    forgetPendingPublish: (input: PendingPublishKey & { readonly requestId: string }): void =>
      runOp("forget_pending_publish", () => {
        assertKey(input);
        forgetStmt.run(input.fileId, input.spaceId, input.requestId);
      }),
  };
};
