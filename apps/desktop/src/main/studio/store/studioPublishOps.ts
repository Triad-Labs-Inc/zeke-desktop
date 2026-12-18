import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { StudioPublishedCopy } from "../../../studioPublishIpc.ts";
import { readTextColumn } from "./studioRows.ts";
import {
  assertBoundedString,
  assertGuard,
  assertIsoTimestamp,
  assertNonEmptyId,
} from "./studioValidation.ts";

/**
 * Where a library file was published, kept here and nowhere else: the
 * Space's copy never learns of it, and nothing syncs between the two. One
 * row per publish request, so a retry that answered the same document
 * records it once.
 *
 * Beside it, the request id of a publish of a file into a Space whose
 * outcome is not known yet (the server unreachable, or Cancel after it was
 * sent), with the title and the seed's fingerprint it sent: the next
 * publish of that file into that Space with the same title and content
 * reuses it, so the server answers the copy it may already have made
 * instead of a second one. A changed title or content is a new copy, under
 * an id minted here: the window sends the same id on Try again, and the
 * server would answer that id with the copy of the old content. It is
 * forgotten once the server answers for sure, and not reused after a day
 * (`pendingPublishReusedForMs`).
 */

export interface RecordPublishedCopyInput extends StudioPublishedCopy {
  readonly fileId: string;
}

/** A file and the Space it is published into. */
export interface PendingPublishKey {
  readonly fileId: string;
  readonly spaceId: string;
}

export interface ClaimPendingPublishInput extends PendingPublishKey {
  /**
   * The id to keep when none is kept for this file and Space, or the kept
   * one is too old. A kept id for another title or seed is replaced by a
   * fresh one instead, since this id may be the one that was sent with it.
   */
  readonly requestId: string;
  readonly title: string;
  /** SHA-256 hex of what the seed holds (`studioPublishSeeds.ts`). */
  readonly seedSha256: string;
  /** ISO 8601, UTC: when this attempt starts. */
  readonly startedAt: string;
  /** ISO 8601, UTC: a kept id that started before this is not reused. */
  readonly keptSince: string;
}

const assertKey = (key: PendingPublishKey) => {
  assertNonEmptyId("pending_publish", "fileId", key.fileId);
  assertNonEmptyId("pending_publish", "spaceId", key.spaceId);
};

const sha256Hex = /^[0-9a-f]{64}$/;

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
  // Keeps the row when its title and seed match and it is recent enough;
  // otherwise this attempt's title and seed replace it, under a fresh id
  // when they changed (the window's id may be the kept one, sent with the
  // old content). No row comes back when the kept one stays: it is read
  // next, in the same operation.
  const claimStmt = db.prepare(`
    INSERT INTO pending_publishes
      (file_id, space_id, request_id, title, seed_sha256, started_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (file_id, space_id) DO UPDATE SET
      request_id = CASE
        WHEN pending_publishes.title IS NOT excluded.title
          OR pending_publishes.seed_sha256 IS NOT excluded.seed_sha256
        THEN ?
        ELSE excluded.request_id
      END,
      title = excluded.title,
      seed_sha256 = excluded.seed_sha256,
      started_at = excluded.started_at
    WHERE pending_publishes.title IS NOT excluded.title
      OR pending_publishes.seed_sha256 IS NOT excluded.seed_sha256
      OR pending_publishes.started_at < ?
    RETURNING request_id
  `);
  const pendingStmt = db.prepare(`
    SELECT request_id FROM pending_publishes WHERE file_id = ? AND space_id = ?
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
    /**
     * The request id to send for this attempt: the kept one when it was
     * sent with the same title and seed since `keptSince`, a fresh one when
     * the kept one was sent with another title or seed, otherwise
     * `requestId`; kept from now on. One synchronous operation, so two
     * attempts at once with the same title and seed send the same id.
     */
    claimPendingPublish: (input: ClaimPendingPublishInput): string =>
      runOp("claim_pending_publish", () => {
        assertKey(input);
        assertNonEmptyId("pending_publish", "requestId", input.requestId);
        assertBoundedString("pending_publish", "title", input.title, 0, 1_000);
        assertGuard(
          "pending_publish",
          "seedSha256",
          "expected_sha256_hex",
          (value) => typeof value === "string" && sha256Hex.test(value),
          input.seedSha256,
        );
        assertIsoTimestamp("pending_publish", "startedAt", input.startedAt);
        assertIsoTimestamp("pending_publish", "keptSince", input.keptSince);
        const claimed = claimStmt.get(
          input.fileId,
          input.spaceId,
          input.requestId,
          input.title,
          input.seedSha256,
          input.startedAt,
          randomUUID(),
          input.keptSince,
        );
        const row = claimed ?? pendingStmt.get(input.fileId, input.spaceId);
        return row === undefined ? input.requestId : readTextColumn(dbPath, row.request_id);
      }),
    /** Forgets the pending publish, only while it is still `requestId`'s. */
    forgetPendingPublish: (input: PendingPublishKey & { readonly requestId: string }): void =>
      runOp("forget_pending_publish", () => {
        assertKey(input);
        assertNonEmptyId("pending_publish", "requestId", input.requestId);
        forgetStmt.run(input.fileId, input.spaceId, input.requestId);
      }),
  };
};
