import {
  StudioApproval,
  StudioArtifact,
  StudioArtifactVersion,
  StudioChat,
  StudioChatStatus,
  StudioMessage,
  StudioMessageChunk,
  StudioProviderSession,
  StudioRun,
  StudioRunEvent,
  StudioRunStatus,
} from "@zeke/shared";
import { Schema } from "effect";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  StudioIdempotencyConflictError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
  StudioStoreCorruptError,
  type StudioStoreError,
  StudioStoreIOError,
  StudioStoreVersionError,
} from "./studioStoreErrors.ts";

/**
 * Low-level SQL helpers, row decoders, and SQLite error classification for
 * `studioDatabase.ts`. Never quotes stored column values in error messages.
 */

export type SqlRow = Record<string, SQLOutputValue>;

/** Only genuine corruption / non-database primary result codes map to corruption. */
const corruptSqliteCodes = new Set([
  // SQLITE_CORRUPT
  11,
  // SQLITE_NOTADB
  26,
]);

const decodeChat = Schema.decodeUnknownSync(StudioChat);
const decodeChatStatusSchema = Schema.decodeUnknownSync(StudioChatStatus);
const decodeMessage = Schema.decodeUnknownSync(StudioMessage);
const decodeMessageChunk = Schema.decodeUnknownSync(StudioMessageChunk);
const decodeRun = Schema.decodeUnknownSync(StudioRun);
const decodeRunStatusSchema = Schema.decodeUnknownSync(StudioRunStatus);
const decodeRunEvent = Schema.decodeUnknownSync(StudioRunEvent);
const decodeApproval = Schema.decodeUnknownSync(StudioApproval);
const decodeProviderSession = Schema.decodeUnknownSync(StudioProviderSession);
const decodeArtifact = Schema.decodeUnknownSync(StudioArtifact);
const decodeArtifactVersion = Schema.decodeUnknownSync(StudioArtifactVersion);

const corruptRow = (dbPath: string, reason: string): never => {
  throw new StudioStoreCorruptError({ dbPath, reason });
};

export const requireRow = (dbPath: string, row: SqlRow | undefined, reason: string): SqlRow => {
  if (row === undefined) {
    return corruptRow(dbPath, reason);
  }
  return row;
};

export const readTextColumn = (
  dbPath: string,
  value: SQLOutputValue | undefined,
  reason = "invalid_text_column",
): string => {
  if (typeof value !== "string") {
    return corruptRow(dbPath, reason);
  }
  return value;
};

export const readBoolColumn = (
  dbPath: string,
  value: SQLOutputValue | undefined,
  reason = "invalid_bool_column",
): boolean => {
  if (value === 0) {
    return false;
  }
  if (value === 1) {
    return true;
  }
  return corruptRow(dbPath, reason);
};

const parseJsonColumn = (dbPath: string, value: SQLOutputValue | undefined): unknown => {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    return corruptRow(dbPath, "invalid_json_column_type");
  }
  try {
    return JSON.parse(value);
  } catch {
    return corruptRow(dbPath, "invalid_json_column");
  }
};

const decodeSafe = <A>(
  dbPath: string,
  reason: string,
  decode: (u: unknown) => A,
  value: unknown,
): A => {
  try {
    return decode(value);
  } catch {
    return corruptRow(dbPath, reason);
  }
};

export const decodeChatStatus = (
  dbPath: string,
  value: SQLOutputValue | undefined,
): StudioChatStatus => decodeSafe(dbPath, "corrupt_chat_status", decodeChatStatusSchema, value);

export const decodeChatRow = (dbPath: string, row: SqlRow): StudioChat =>
  decodeSafe(dbPath, "corrupt_chat_row", decodeChat, {
    chatId: row.chat_id,
    title: row.title,
    status: row.status,
    workDir: row.work_dir,
    draftText: row.draft_text,
    lastTarget: parseJsonColumn(dbPath, row.last_target_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  });

export const decodeMessageRow = (dbPath: string, row: SqlRow): StudioMessage =>
  decodeSafe(dbPath, "corrupt_message_row", decodeMessage, {
    messageId: row.message_id,
    chatId: row.chat_id,
    runId: row.run_id,
    role: row.role,
    content: row.content,
    attachments: parseJsonColumn(dbPath, row.attachments_json),
    finalized: readBoolColumn(dbPath, row.finalized, "corrupt_message_finalized"),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

export const decodeMessageChunkRow = (dbPath: string, row: SqlRow): StudioMessageChunk =>
  decodeSafe(dbPath, "corrupt_message_chunk_row", decodeMessageChunk, {
    messageId: row.message_id,
    seq: row.seq,
    delta: row.delta,
    createdAt: row.created_at,
  });

export const decodeRunRow = (dbPath: string, row: SqlRow): StudioRun =>
  decodeSafe(dbPath, "corrupt_run_row", decodeRun, {
    runId: row.run_id,
    chatId: row.chat_id,
    userMessageId: row.user_message_id,
    assistantMessageId: row.assistant_message_id,
    clientRequestId: row.client_request_id,
    target: parseJsonColumn(dbPath, row.target_json),
    origin: row.origin,
    parentRunId: row.parent_run_id,
    recoveryOfRunId: row.recovery_of_run_id,
    providerSessionId: row.provider_session_id,
    status: row.status,
    plan: parseJsonColumn(dbPath, row.plan_json),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    suspendedAt: row.suspended_at,
  });

export const decodeRunStatus = (dbPath: string, value: unknown): StudioRunStatus =>
  decodeSafe(dbPath, "corrupt_run_status", decodeRunStatusSchema, value);

export const decodeRunEventRow = (dbPath: string, row: SqlRow): StudioRunEvent =>
  decodeSafe(dbPath, "corrupt_run_event_row", decodeRunEvent, {
    eventId: row.event_id,
    runId: row.run_id,
    seq: row.seq,
    kind: row.kind,
    payload: parseJsonColumn(dbPath, row.payload_json),
    createdAt: row.created_at,
  });

export const decodeApprovalRow = (dbPath: string, row: SqlRow): StudioApproval =>
  decodeSafe(dbPath, "corrupt_approval_row", decodeApproval, {
    approvalId: row.approval_id,
    runId: row.run_id,
    chatId: row.chat_id,
    kind: row.kind,
    title: row.title,
    plainSummary: row.plain_summary,
    technicalDetails: parseJsonColumn(dbPath, row.technical_details_json),
    targetPath: row.target_path,
    status: row.status,
    decision: row.decision,
    decisionNote: row.decision_note,
    requestedAt: row.requested_at,
    decidedAt: row.decided_at,
    settledAt: row.settled_at,
  });

export const decodeProviderSessionRow = (dbPath: string, row: SqlRow): StudioProviderSession =>
  decodeSafe(dbPath, "corrupt_provider_session_row", decodeProviderSession, {
    providerSessionId: row.provider_session_id,
    chatId: row.chat_id,
    provider: row.provider,
    providerInstanceId: row.provider_instance_id,
    nativeSessionRef: row.native_session_ref,
    configDir: row.config_dir,
    credentialGeneration: row.credential_generation,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
  });

export const decodeArtifactRow = (dbPath: string, row: SqlRow): StudioArtifact =>
  decodeSafe(dbPath, "corrupt_artifact_row", decodeArtifact, {
    artifactId: row.artifact_id,
    chatId: row.chat_id,
    relativePath: row.relative_path,
    displayName: row.display_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    latestVersionId: row.latest_version_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  });

export const decodeArtifactVersionRow = (dbPath: string, row: SqlRow): StudioArtifactVersion =>
  decodeSafe(dbPath, "corrupt_artifact_version_row", decodeArtifactVersion, {
    versionId: row.version_id,
    artifactId: row.artifact_id,
    versionNumber: row.version_number,
    runId: row.run_id,
    snapshotPath: row.snapshot_path,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    pinned: readBoolColumn(dbPath, row.pinned, "corrupt_artifact_version_pinned"),
    createdAt: row.created_at,
  });

export const isStudioStoreError = (error: unknown): error is StudioStoreError =>
  error instanceof StudioStoreCorruptError ||
  error instanceof StudioStoreVersionError ||
  error instanceof StudioStoreIOError ||
  error instanceof StudioIdempotencyConflictError ||
  error instanceof StudioInvalidTransitionError ||
  error instanceof StudioNotFoundError;

/** Maps any raw SQLite / Node exception into a typed `StudioStoreError`. */
export const classifyStudioSqliteError = (
  dbPath: string,
  operation: string,
  error: unknown,
): StudioStoreError => {
  if (isStudioStoreError(error)) {
    return error;
  }
  if (typeof error === "object" && error !== null) {
    const errcode =
      "errcode" in error && typeof error.errcode === "number" ? error.errcode : undefined;
    const errstr = "errstr" in error && typeof error.errstr === "string" ? error.errstr : undefined;
    const code =
      "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,32}$/.test(error.code)
        ? error.code
        : undefined;
    // Prefer numeric SQLite errcode over Node's generic `ERR_SQLITE_ERROR`.
    const resolvedCode = errcode !== undefined ? `SQLITE_${errcode}` : code;
    if (errcode !== undefined && corruptSqliteCodes.has(errcode & 0xff)) {
      return new StudioStoreCorruptError({
        dbPath,
        reason: errstr ?? "sqlite_corrupt",
        ...(resolvedCode !== undefined ? { code: resolvedCode } : {}),
      });
    }
    return new StudioStoreIOError({
      dbPath,
      operation,
      ...(resolvedCode !== undefined ? { code: resolvedCode } : {}),
    });
  }
  return new StudioStoreIOError({ dbPath, operation });
};

export const clampSqlLimit = (limit: number, fallback: number, max: number): number =>
  Number.isFinite(limit) ? Math.max(0, Math.min(Math.trunc(limit), max)) : fallback;

/** Runs `work` atomically inside `BEGIN IMMEDIATE ... COMMIT`. */
export const inStudioTransaction = <A>(database: DatabaseSync, work: () => A): A => {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) {
      try {
        database.exec("ROLLBACK");
      } catch {
        try {
          if (database.isOpen) {
            database.close();
          }
        } catch {
          // Original error takes precedence.
        }
      }
    }
    throw error;
  }
};
