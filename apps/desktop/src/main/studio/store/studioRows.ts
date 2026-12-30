import {
  canonicalJsonStringify,
  StudioApproval,
  StudioChat,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioMessage,
  StudioMessageChunk,
  studioNonTerminalApprovalStatuses,
  StudioProject,
  StudioPrivateFilesChoice,
  StudioProjectCodebase,
  studioNonTerminalRunStatuses,
  studioTerminalRunStatuses,
  StudioProviderSession,
  StudioRun,
  StudioRunEvent,
  StudioRunStatus,
  StudioThreadMessage,
  studioSnippetCloseSentinel,
  studioSnippetOpenSentinel,
} from "@zeke/shared";
import { Schema } from "effect";
import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue, StatementSync } from "node:sqlite";
import {
  StudioIdempotencyConflictError,
  StudioInvalidInputError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
  StudioStoreCorruptError,
  type StudioStoreError,
  StudioStoreIOError,
  StudioStoreVersionError,
} from "./studioStoreErrors.ts";

/**
 * Low-level SQL helpers, deterministic request hashing, strict Schema row
 * decoders, and SQLite error classification for `apps/desktop/src/main/studio/store/`.
 * Never quotes stored column values in error messages.
 */

export type SqlRow = Record<string, SQLOutputValue>;

/** Only genuine corruption / non-database primary result codes map to corruption. */
const corruptSqliteCodes = new Set([
  // SQLITE_CORRUPT
  11,
  // SQLITE_NOTADB
  26,
]);

export const nowIso = (): string => new Date().toISOString();

/**
 * An instant as every row keeps it, now when missing: always with
 * milliseconds, since SQLite orders them as text and `…00Z` sorts after
 * `…00.500Z`. Callers check the text first.
 */
export const storedInstant = (text: string | undefined): string =>
  text === undefined ? nowIso() : new Date(text).toISOString();

export const nonTerminalRunSql = studioNonTerminalRunStatuses.map((s) => `'${s}'`).join(", ");

export const terminalRunSql = studioTerminalRunStatuses.map((s) => `'${s}'`).join(", ");

export const nonTerminalApprovalSql = studioNonTerminalApprovalStatuses
  .map((s) => `'${s}'`)
  .join(", ");

/**
 * Approval `alias` still waits, for the person or for its run to go on. Not once that run has
 * ended: its approvals are settled only after that (`finalizeRunInStore`).
 */
export const isOpenApprovalSql = (alias: string): string => `(
  ${alias}.status IN (${nonTerminalApprovalSql})
  AND EXISTS (
    SELECT 1 FROM runs asking
     WHERE asking.run_id = ${alias}.run_id AND asking.status IN (${nonTerminalRunSql})
  )
)`;

export const nextSeq = (maxSeqStmt: StatementSync, key: string): number => {
  const row = maxSeqStmt.get(key);
  return typeof row?.max_seq === "number" ? row.max_seq + 1 : 0;
};

export const stripSearchSentinels = (text: string): string =>
  text
    .replaceAll(studioSnippetOpenSentinel, "")
    .replaceAll(studioSnippetCloseSentinel, "")
    .replaceAll("\0", " ");

const decodeChat = Schema.decodeUnknownSync(StudioChat);
const decodeMessage = Schema.decodeUnknownSync(StudioMessage);
const decodeMessageChunk = Schema.decodeUnknownSync(StudioMessageChunk);
const decodeRun = Schema.decodeUnknownSync(StudioRun);
const decodeRunStatusSchema = Schema.decodeUnknownSync(StudioRunStatus);
const decodeRunEvent = Schema.decodeUnknownSync(StudioRunEvent);
const decodeApproval = Schema.decodeUnknownSync(StudioApproval);
const decodeProviderSession = Schema.decodeUnknownSync(StudioProviderSession);
const decodeLibraryFile = Schema.decodeUnknownSync(StudioLibraryFile);
const decodeLibraryFileVersion = Schema.decodeUnknownSync(StudioLibraryFileVersion);
const decodeProject = Schema.decodeUnknownSync(StudioProject);
const decodeProjectCodebase = Schema.decodeUnknownSync(StudioProjectCodebase);
const isPrivateFilesChoice = Schema.is(StudioPrivateFilesChoice);
const decodeThreadMessage = Schema.decodeUnknownSync(StudioThreadMessage);

export interface StartRunHashPayload {
  readonly chatId: string;
  readonly prompt: string;
  readonly attachments: unknown;
  readonly target: unknown;
  readonly origin: string;
  readonly parentRunId: string | null;
  readonly recoveryOfRunId: string | null;
  readonly board?: unknown;
}

/**
 * Deterministic SHA-256 hash over the canonical `start_run` payload. Used both
 * for `runs.request_hash` idempotency checks and for backfilling legacy v1
 * runs during schema migration.
 */
export const computeStartRunRequestHash = (payload: StartRunHashPayload): string =>
  createHash("sha256")
    .update(
      canonicalJsonStringify({
        commandKind: "start_run",
        chatId: payload.chatId,
        prompt: payload.prompt,
        attachments: payload.attachments,
        target: payload.target,
        origin: payload.origin,
        parentRunId: payload.parentRunId,
        recoveryOfRunId: payload.recoveryOfRunId,
        ...(payload.board === undefined ? {} : { board: payload.board }),
      }),
    )
    .digest("hex");

export const corruptRow = (dbPath: string, reason: string): never => {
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

export const readNullableTextColumn = (
  dbPath: string,
  value: SQLOutputValue | undefined,
  reason = "invalid_nullable_text_column",
): string | null => {
  if (value === null || value === undefined) {
    return null;
  }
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

export const parseJsonColumn = (dbPath: string, value: SQLOutputValue | undefined): unknown => {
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

export const decodeSafe = <A>(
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

export const decodeChatRow = (dbPath: string, row: SqlRow): StudioChat =>
  decodeSafe(dbPath, "corrupt_chat_row", decodeChat, {
    chatId: row.chat_id,
    title: row.title,
    titleSource: row.title_source,
    projectId: row.project_id ?? null,
    // A thread whose codebase went (detached, or its project deleted) works in the project only.
    ...(row.codebase_id === null || row.codebase_id === undefined
      ? {
          codebaseId: null,
          executionMode: "project_only",
          worktreePath: null,
          worktreeBranch: null,
        }
      : {
          codebaseId: row.codebase_id,
          executionMode: row.execution_mode,
          worktreePath: row.worktree_path ?? null,
          worktreeBranch: row.worktree_branch ?? null,
        }),
    parentChatId: row.parent_chat_id,
    rootChatId: row.root_chat_id,
    createdBy: row.created_by,
    spawnedByRunId: row.spawned_by_run_id,
    access: row.access,
    readsChatId: row.reads_chat_id,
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
    ...(row.board_json == null ? {} : { board: parseJsonColumn(dbPath, row.board_json) }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

export const decodeThreadMessageRow = (dbPath: string, row: SqlRow): StudioThreadMessage =>
  decodeSafe(dbPath, "corrupt_thread_message_row", decodeThreadMessage, {
    id: row.id,
    fromChatId: row.from_chat_id,
    fromLabel: row.from_label,
    fromRunId: row.from_run_id,
    toChatId: row.to_chat_id,
    kind: row.kind,
    body: row.body,
    payload: parseJsonColumn(dbPath, row.payload_json),
    inReplyTo: row.in_reply_to,
    state: row.state,
    ...(row.to_label === null ? {} : { toLabel: row.to_label }),
    ...(row.state_reason === null ? {} : { stateReason: row.state_reason }),
    createdAt: row.created_at,
    deliveredRunId: row.delivered_run_id,
    deliveredAt: row.delivered_at,
  });

export const decodeMessageChunkRow = (dbPath: string, row: SqlRow): StudioMessageChunk =>
  decodeSafe(dbPath, "corrupt_message_chunk_row", decodeMessageChunk, {
    messageId: row.message_id,
    seq: row.seq,
    delta: row.delta,
    createdAt: row.created_at,
  });

export const decodeRunStatus = (
  dbPath: string,
  value: SQLOutputValue | undefined,
): StudioRunStatus => decodeSafe(dbPath, "corrupt_run_status", decodeRunStatusSchema, value);

export const decodeRunRow = (dbPath: string, row: SqlRow): StudioRun =>
  decodeSafe(dbPath, "corrupt_run_row", decodeRun, {
    runId: row.run_id,
    chatId: row.chat_id,
    userMessageId: row.user_message_id,
    assistantMessageId: row.assistant_message_id,
    clientRequestId: row.client_request_id,
    requestHash: row.request_hash,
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
    accountFingerprint: row.account_fingerprint ?? null,
    credentialGeneration: row.credential_generation,
    status: row.status,
    workDir: row.work_dir ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
  });

export const decodeLibraryFileRow = (dbPath: string, row: SqlRow): StudioLibraryFile =>
  decodeSafe(dbPath, "corrupt_library_file_row", decodeLibraryFile, {
    fileId: row.file_id,
    sourceChatId: row.source_chat_id,
    projectId: row.project_id ?? null,
    sourceChatTitle: row.source_chat_title,
    origin: row.origin,
    relativePath: row.relative_path,
    storagePath: row.storage_path,
    originalPath: row.original_path,
    displayName: row.display_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    latestVersionId: row.latest_version_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  });

export const decodeProjectRow = (dbPath: string, row: SqlRow): StudioProject =>
  decodeSafe(dbPath, "corrupt_project_row", decodeProject, {
    projectId: row.project_id,
    name: row.name,
    tintIndex: row.tint_index,
    instructions: row.instructions,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  });

/**
 * A damaged choice reads as "copy nothing" rather than "not chosen yet", which
 * `copyPrivateFiles` could turn into copying a file the person left out.
 */
const readPrivateFilesChoice = (value: unknown): StudioPrivateFilesChoice | null => {
  if (value === null || value === undefined) {
    return null;
  }
  try {
    const parsed: unknown = typeof value === "string" ? JSON.parse(value) : undefined;
    if (isPrivateFilesChoice(parsed)) {
      return parsed;
    }
  } catch {
    // Not JSON: handled below.
  }
  return { files: [], skipped: [], addsNew: false };
};

export const decodeProjectCodebaseRow = (dbPath: string, row: SqlRow): StudioProjectCodebase =>
  decodeSafe(dbPath, "corrupt_project_codebase_row", decodeProjectCodebase, {
    codebaseId: row.codebase_id,
    projectId: row.project_id,
    name: row.name,
    rootPath: row.root_path,
    origin: row.origin ?? "attached",
    isGitRepo: readBoolColumn(dbPath, row.is_git_repo, "corrupt_project_codebase_git"),
    hasRemote:
      row.has_remote === undefined
        ? false
        : readBoolColumn(dbPath, row.has_remote, "corrupt_project_codebase_remote"),
    defaultBranch: row.default_branch,
    gitCommonDir: row.git_common_dir,
    // Saved before threads always got a worktree; new ones start in one now.
    defaultMode: row.default_mode === "main" ? "worktree" : row.default_mode,
    setupCommand: row.setup_command,
    setupApprovedAt: row.setup_approved_at,
    privateFiles: readPrivateFilesChoice(row.private_files_json),
    sourceChatId: row.source_chat_id ?? null,
    sourceRunId: row.source_run_id ?? null,
    trustedAt: row.trusted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

export const decodeLibraryFileVersionRow = (
  dbPath: string,
  row: SqlRow,
): StudioLibraryFileVersion =>
  decodeSafe(dbPath, "corrupt_library_file_version_row", decodeLibraryFileVersion, {
    versionId: row.version_id,
    fileId: row.file_id,
    versionNumber: row.version_number,
    runId: row.run_id,
    snapshotPath: row.snapshot_path,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    pinned: readBoolColumn(dbPath, row.pinned, "corrupt_library_file_version_pinned"),
    createdAt: row.created_at,
  });

export const isStudioStoreError = (error: unknown): error is StudioStoreError =>
  error instanceof StudioStoreCorruptError ||
  error instanceof StudioStoreVersionError ||
  error instanceof StudioStoreIOError ||
  error instanceof StudioIdempotencyConflictError ||
  error instanceof StudioInvalidInputError ||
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
