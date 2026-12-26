import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  corruptRow,
  inStudioTransaction,
  nowIso,
  readNullableTextColumn,
  readTextColumn,
} from "./studioRows.ts";
import {
  assertBoundedString,
  assertGuard,
  assertIsoTimestamp,
  assertNonEmptyId,
  assertNonNegativeInt,
  assertNullableBoundedString,
  assertNullableId,
  assertOptionalIsoTimestamp,
  assertPositiveInt,
} from "./studioValidation.ts";

/**
 * Silent compressed checkpoints of library files, and the Git trees coding
 * turns started from and ended at. A checkpoint's payload is read only by
 * {@link getLibraryCheckpointPayload}; listings never load it.
 */

export type StudioCheckpointEncoding = "br" | "gzip";

export interface StudioLibraryCheckpoint {
  readonly checkpointId: string;
  readonly fileId: string;
  readonly seq: number;
  readonly sha256: string;
  readonly encoding: StudioCheckpointEncoding;
  readonly uncompressedBytes: number;
  readonly compressedBytes: number;
  readonly summary: string | null;
  readonly sourceRunId: string | null;
  readonly createdAt: string;
}

export interface RecordLibraryCheckpointInput {
  readonly fileId: string;
  readonly sha256: string;
  readonly encoding: StudioCheckpointEncoding;
  readonly uncompressedBytes: number;
  readonly payload: Uint8Array;
  readonly summary: string | null;
  readonly sourceRunId: string | null;
  readonly createdAt?: string;
  /**
   * Takes the place of the newest point when the same run left that under the
   * same summary, so a run that saves often never pushes out the person's
   * points. Once anything else is saved after it, a run's point stays.
   */
  readonly onePerRun?: boolean;
}

export interface RecordLibraryCheckpointResult {
  readonly checkpoint: StudioLibraryCheckpoint;
  /** `false` when the newest checkpoint already held these exact bytes. */
  readonly inserted: boolean;
}

export interface PruneLibraryCheckpointsOptions {
  readonly maxCount: number;
  readonly maxCompressedBytes: number;
  /** The newest checkpoints always kept, whatever their size. */
  readonly minKeep: number;
}

export interface StudioCodingTurnSnapshot {
  readonly runId: string;
  readonly chatId: string;
  readonly codebaseId: string;
  readonly workDir: string;
  readonly preTreeOid: string;
  readonly postTreeOid: string | null;
  readonly restoredAt: string | null;
  readonly createdAt: string;
}

export interface RecordTurnSnapshotInput {
  readonly runId: string;
  readonly chatId: string;
  readonly codebaseId: string;
  readonly workDir: string;
  readonly preTreeOid: string;
  readonly createdAt?: string;
}

const sha256Pattern = /^[0-9a-f]{64}$/;
/** A Git object id: SHA-1 (40 hex) or SHA-256 (64 hex) repositories. */
const gitOidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const isSha256 = (value: unknown): boolean =>
  typeof value === "string" && sha256Pattern.test(value);
export const isGitTreeOid = (value: unknown): value is string =>
  typeof value === "string" && gitOidPattern.test(value);
const isEncoding = (value: unknown): value is StudioCheckpointEncoding =>
  value === "br" || value === "gzip";

const readIntColumn = (dbPath: string, value: SQLOutputValue | undefined): number => {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return corruptRow(dbPath, "invalid_integer_column");
};

export const makeCheckpointOps = (deps: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = deps;
  const metaColumns = `checkpoint_id, file_id, seq, sha256, encoding, uncompressed_bytes,
    compressed_bytes, summary, source_run_id, created_at`;

  const latestStmt = db.prepare(`
    SELECT ${metaColumns} FROM library_file_checkpoints
    WHERE file_id = ? ORDER BY seq DESC LIMIT 1
  `);
  const insertStmt = db.prepare(`
    INSERT INTO library_file_checkpoints (
      checkpoint_id, file_id, seq, sha256, encoding, uncompressed_bytes, compressed_bytes,
      payload, summary, source_run_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const deleteStmt = db.prepare(`
    DELETE FROM library_file_checkpoints WHERE file_id = ? AND checkpoint_id = ?
  `);
  const listStmt = db.prepare(`
    SELECT ${metaColumns} FROM library_file_checkpoints
    WHERE file_id = ? ORDER BY seq DESC LIMIT ?
  `);
  const getStmt = db.prepare(`
    SELECT ${metaColumns} FROM library_file_checkpoints
    WHERE file_id = ? AND checkpoint_id = ?
  `);
  const getPayloadStmt = db.prepare(`
    SELECT ${metaColumns}, payload FROM library_file_checkpoints
    WHERE file_id = ? AND checkpoint_id = ?
  `);
  const pruneScanStmt = db.prepare(`
    SELECT seq, compressed_bytes FROM library_file_checkpoints
    WHERE file_id = ? ORDER BY seq DESC
  `);
  const deleteOlderStmt = db.prepare(`
    DELETE FROM library_file_checkpoints WHERE file_id = ? AND seq <= ?
  `);
  const countStmt = db.prepare(`
    SELECT COUNT(*) AS n FROM library_file_checkpoints WHERE file_id = ?
  `);

  const upsertTurnStmt = db.prepare(`
    INSERT INTO coding_turn_snapshots (
      run_id, chat_id, codebase_id, work_dir, pre_tree_oid, post_tree_oid, restored_at, created_at
    ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)
    ON CONFLICT (run_id) DO UPDATE SET
      chat_id = excluded.chat_id,
      codebase_id = excluded.codebase_id,
      work_dir = excluded.work_dir,
      pre_tree_oid = excluded.pre_tree_oid,
      post_tree_oid = NULL,
      restored_at = NULL,
      created_at = excluded.created_at
    RETURNING *
  `);
  const completeTurnStmt = db.prepare(`
    UPDATE coding_turn_snapshots SET post_tree_oid = ? WHERE run_id = ? RETURNING *
  `);
  const getTurnStmt = db.prepare(`SELECT * FROM coding_turn_snapshots WHERE run_id = ?`);
  const listTurnsStmt = db.prepare(`
    SELECT * FROM coding_turn_snapshots
    WHERE chat_id = ? ORDER BY created_at DESC, run_id DESC LIMIT ?
  `);
  const markRestoredStmt = db.prepare(`
    UPDATE coding_turn_snapshots SET restored_at = ? WHERE run_id = ? RETURNING *
  `);

  const checkpointOf = (row: Record<string, SQLOutputValue>): StudioLibraryCheckpoint => {
    const encoding = row.encoding;
    if (!isEncoding(encoding)) {
      return corruptRow(dbPath, "invalid_checkpoint_encoding");
    }
    return {
      checkpointId: readTextColumn(dbPath, row.checkpoint_id),
      fileId: readTextColumn(dbPath, row.file_id),
      seq: readIntColumn(dbPath, row.seq),
      sha256: readTextColumn(dbPath, row.sha256),
      encoding,
      uncompressedBytes: readIntColumn(dbPath, row.uncompressed_bytes),
      compressedBytes: readIntColumn(dbPath, row.compressed_bytes),
      summary: readNullableTextColumn(dbPath, row.summary),
      sourceRunId: readNullableTextColumn(dbPath, row.source_run_id),
      createdAt: readTextColumn(dbPath, row.created_at),
    };
  };

  const turnOf = (row: Record<string, SQLOutputValue>): StudioCodingTurnSnapshot => {
    const preTreeOid = readTextColumn(dbPath, row.pre_tree_oid);
    const postTreeOid = readNullableTextColumn(dbPath, row.post_tree_oid);
    if (!isGitTreeOid(preTreeOid) || (postTreeOid !== null && !isGitTreeOid(postTreeOid))) {
      return corruptRow(dbPath, "invalid_turn_snapshot_oid");
    }
    return {
      runId: readTextColumn(dbPath, row.run_id),
      chatId: readTextColumn(dbPath, row.chat_id),
      codebaseId: readTextColumn(dbPath, row.codebase_id),
      workDir: readTextColumn(dbPath, row.work_dir),
      preTreeOid,
      postTreeOid,
      restoredAt: readNullableTextColumn(dbPath, row.restored_at),
      createdAt: readTextColumn(dbPath, row.created_at),
    };
  };

  return {
    recordLibraryCheckpoint: (input: RecordLibraryCheckpointInput): RecordLibraryCheckpointResult =>
      runOp("record_library_checkpoint", () => {
        assertNonEmptyId("library_file_checkpoint", "fileId", input.fileId);
        assertGuard("library_file_checkpoint", "sha256", "expected_sha256", isSha256, input.sha256);
        assertGuard(
          "library_file_checkpoint",
          "encoding",
          "expected_br_or_gzip",
          isEncoding,
          input.encoding,
        );
        assertNonNegativeInt(
          "library_file_checkpoint",
          "uncompressedBytes",
          input.uncompressedBytes,
        );
        assertGuard(
          "library_file_checkpoint",
          "payload",
          "expected_bytes",
          (value) => value instanceof Uint8Array && value.byteLength > 0,
          input.payload,
        );
        assertNullableBoundedString("library_file_checkpoint", "summary", input.summary, 1, 200);
        assertNullableId("library_file_checkpoint", "sourceRunId", input.sourceRunId);
        assertOptionalIsoTimestamp("library_file_checkpoint", "createdAt", input.createdAt);
        return inStudioTransaction(db, () => {
          const latestRow = latestStmt.get(input.fileId);
          const latest = latestRow === undefined ? undefined : checkpointOf(latestRow);
          if (latest !== undefined && latest.sha256 === input.sha256) {
            return { checkpoint: latest, inserted: false };
          }
          const checkpoint: StudioLibraryCheckpoint = {
            checkpointId: randomUUID(),
            fileId: input.fileId,
            seq: (latest?.seq ?? 0) + 1,
            sha256: input.sha256,
            encoding: input.encoding,
            uncompressedBytes: input.uncompressedBytes,
            compressedBytes: input.payload.byteLength,
            summary: input.summary,
            sourceRunId: input.sourceRunId,
            createdAt: input.createdAt ?? nowIso(),
          };
          if (
            input.onePerRun === true &&
            input.sourceRunId !== null &&
            latest?.sourceRunId === input.sourceRunId &&
            latest.summary === input.summary
          ) {
            deleteStmt.run(input.fileId, latest.checkpointId);
          }
          insertStmt.run(
            checkpoint.checkpointId,
            checkpoint.fileId,
            checkpoint.seq,
            checkpoint.sha256,
            checkpoint.encoding,
            checkpoint.uncompressedBytes,
            checkpoint.compressedBytes,
            input.payload,
            checkpoint.summary,
            checkpoint.sourceRunId,
            checkpoint.createdAt,
          );
          return { checkpoint, inserted: true };
        });
      }),

    listLibraryCheckpoints: (
      fileId: string,
      limit: number,
    ): ReadonlyArray<StudioLibraryCheckpoint> =>
      runOp("list_library_checkpoints", () => {
        assertNonEmptyId("library_file_checkpoint", "fileId", fileId);
        assertPositiveInt("library_file_checkpoint", "limit", limit);
        return listStmt.all(fileId, Math.min(limit, 1_000)).map(checkpointOf);
      }),

    countLibraryCheckpoints: (fileId: string): number =>
      runOp("count_library_checkpoints", () => {
        assertNonEmptyId("library_file_checkpoint", "fileId", fileId);
        return readIntColumn(dbPath, countStmt.get(fileId)?.n);
      }),

    getLibraryCheckpoint: (
      fileId: string,
      checkpointId: string,
    ): StudioLibraryCheckpoint | undefined =>
      runOp("get_library_checkpoint", () => {
        assertNonEmptyId("library_file_checkpoint", "fileId", fileId);
        assertNonEmptyId("library_file_checkpoint", "checkpointId", checkpointId);
        const row = getStmt.get(fileId, checkpointId);
        return row === undefined ? undefined : checkpointOf(row);
      }),

    getLibraryCheckpointPayload: (
      fileId: string,
      checkpointId: string,
    ): { readonly checkpoint: StudioLibraryCheckpoint; readonly payload: Uint8Array } | undefined =>
      runOp("get_library_checkpoint_payload", () => {
        assertNonEmptyId("library_file_checkpoint", "fileId", fileId);
        assertNonEmptyId("library_file_checkpoint", "checkpointId", checkpointId);
        const row = getPayloadStmt.get(fileId, checkpointId);
        if (row === undefined) {
          return undefined;
        }
        const payload = row.payload;
        if (!(payload instanceof Uint8Array)) {
          return corruptRow(dbPath, "invalid_checkpoint_payload");
        }
        return { checkpoint: checkpointOf(row), payload };
      }),

    /**
     * Keeps the newest `maxCount` checkpoints whose compressed sizes fit in
     * `maxCompressedBytes` (the newest `minKeep` always stay), and deletes
     * every older one, so what is kept is always the most recent.
     */
    pruneLibraryCheckpoints: (fileId: string, options: PruneLibraryCheckpointsOptions): number =>
      runOp("prune_library_checkpoints", () => {
        assertNonEmptyId("library_file_checkpoint", "fileId", fileId);
        assertPositiveInt("library_file_checkpoint", "maxCount", options.maxCount);
        assertPositiveInt(
          "library_file_checkpoint",
          "maxCompressedBytes",
          options.maxCompressedBytes,
        );
        assertNonNegativeInt("library_file_checkpoint", "minKeep", options.minKeep);
        return inStudioTransaction(db, () => {
          const rows = pruneScanStmt.all(fileId);
          let total = 0;
          let cutoffSeq: number | null = null;
          for (const [index, row] of rows.entries()) {
            const bytes = readIntColumn(dbPath, row.compressed_bytes);
            total += bytes;
            const kept =
              index < options.minKeep ||
              (index < options.maxCount && total <= options.maxCompressedBytes);
            if (!kept) {
              cutoffSeq = readIntColumn(dbPath, row.seq);
              break;
            }
          }
          if (cutoffSeq === null) {
            return 0;
          }
          return Number(deleteOlderStmt.run(fileId, cutoffSeq).changes);
        });
      }),

    recordTurnSnapshot: (input: RecordTurnSnapshotInput): StudioCodingTurnSnapshot =>
      runOp("record_turn_snapshot", () => {
        assertNonEmptyId("coding_turn_snapshot", "runId", input.runId);
        assertNonEmptyId("coding_turn_snapshot", "chatId", input.chatId);
        assertNonEmptyId("coding_turn_snapshot", "codebaseId", input.codebaseId);
        assertBoundedString("coding_turn_snapshot", "workDir", input.workDir, 1, 4_096);
        assertGuard(
          "coding_turn_snapshot",
          "preTreeOid",
          "expected_git_oid",
          isGitTreeOid,
          input.preTreeOid,
        );
        assertOptionalIsoTimestamp("coding_turn_snapshot", "createdAt", input.createdAt);
        const row = upsertTurnStmt.get(
          input.runId,
          input.chatId,
          input.codebaseId,
          input.workDir,
          input.preTreeOid,
          input.createdAt ?? nowIso(),
        );
        return row === undefined ? corruptRow(dbPath, "turn_snapshot_not_written") : turnOf(row);
      }),

    completeTurnSnapshot: (
      runId: string,
      postTreeOid: string,
    ): StudioCodingTurnSnapshot | undefined =>
      runOp("complete_turn_snapshot", () => {
        assertNonEmptyId("coding_turn_snapshot", "runId", runId);
        assertGuard(
          "coding_turn_snapshot",
          "postTreeOid",
          "expected_git_oid",
          isGitTreeOid,
          postTreeOid,
        );
        const row = completeTurnStmt.get(postTreeOid, runId);
        return row === undefined ? undefined : turnOf(row);
      }),

    getTurnSnapshot: (runId: string): StudioCodingTurnSnapshot | undefined =>
      runOp("get_turn_snapshot", () => {
        assertNonEmptyId("coding_turn_snapshot", "runId", runId);
        const row = getTurnStmt.get(runId);
        return row === undefined ? undefined : turnOf(row);
      }),

    listChatTurnSnapshots: (
      chatId: string,
      limit: number,
    ): ReadonlyArray<StudioCodingTurnSnapshot> =>
      runOp("list_chat_turn_snapshots", () => {
        assertNonEmptyId("coding_turn_snapshot", "chatId", chatId);
        assertPositiveInt("coding_turn_snapshot", "limit", limit);
        return listTurnsStmt.all(chatId, Math.min(limit, 1_000)).map(turnOf);
      }),

    markTurnSnapshotRestored: (
      runId: string,
      restoredAt: string | null,
    ): StudioCodingTurnSnapshot | undefined =>
      runOp("mark_turn_snapshot_restored", () => {
        assertNonEmptyId("coding_turn_snapshot", "runId", runId);
        if (restoredAt !== null) {
          assertIsoTimestamp("coding_turn_snapshot", "restoredAt", restoredAt);
        }
        const row = markRestoredStmt.get(restoredAt, runId);
        return row === undefined ? undefined : turnOf(row);
      }),
  };
};
