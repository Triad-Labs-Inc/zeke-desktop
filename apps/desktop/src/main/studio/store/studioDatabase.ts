import {
  canonicalJsonStringify,
  isTerminalRunStatus,
  type RunTarget,
  type StudioAttachmentRef,
  type StudioChat,
  type StudioChatStatus,
  type StudioMessage,
  type StudioMessageChunk,
  studioNonTerminalApprovalStatuses,
  studioNonTerminalRunStatuses,
  type StudioPlan,
  type StudioRun,
  type StudioRunEvent,
  type StudioRunOrigin,
  type StudioRunStatus,
  type StudioScope,
  transitionRunStatus,
} from "@zeke/shared";
import { Schema } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  type ArtifactSearchHit,
  type CreateApprovalInput,
  type IndexArtifactSearchInput,
  makeApprovalsAndArtifactsOps,
  type RecordApprovalDecisionInput,
  type RecordArtifactVersionInput,
  type RetireProviderSessionsFilter,
  type ScopeArtifactWithChat,
  type UnindexedArtifactEntry,
  type UpsertArtifactInput,
  type UpsertProviderSessionInput,
} from "./studioApprovalsAndArtifacts.ts";
import { studioExpectedTables, studioMigrations, studioSchemaVersion } from "./studioMigrations.ts";
import {
  clampSqlLimit,
  classifyStudioSqliteError,
  decodeChatRow,
  decodeMessageChunkRow,
  decodeMessageRow,
  decodeRunEventRow,
  decodeRunRow,
  decodeRunStatus,
  inStudioTransaction,
  readTextColumn,
  requireRow,
} from "./studioRows.ts";
import {
  StudioIdempotencyConflictError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
  StudioStoreCorruptError,
  StudioStoreVersionError,
} from "./studioStoreErrors.ts";
import { prepareStudioDbFile, tightenStudioSideFiles } from "./studioStoreFiles.ts";

/**
 * Synchronous, transactional SQLite engine for one `(accountId, workspaceId)`
 * Studio database. Wrapped by `StudioStore.ts` as an Effect 4 service.
 */

export type {
  ArtifactSearchHit,
  CreateApprovalInput,
  IndexArtifactSearchInput,
  RecordApprovalDecisionInput,
  RecordArtifactVersionInput,
  RetireProviderSessionsFilter,
  ScopeArtifactWithChat,
  UnindexedArtifactEntry,
  UpsertArtifactInput,
  UpsertProviderSessionInput,
};

export interface StartupReconciliationReport {
  readonly interruptedRunIds: ReadonlyArray<string>;
  readonly orphanedApprovalIds: ReadonlyArray<string>;
  readonly idledSessionIds: ReadonlyArray<string>;
}

export interface CreateChatInput {
  readonly chatId?: string;
  readonly title?: string;
  readonly workDir?: string | null;
  readonly lastTarget?: RunTarget | null;
  readonly createdAt?: string;
}

export interface UpdateChatInput {
  readonly chatId: string;
  readonly title?: string;
  readonly status?: StudioChatStatus;
  readonly workDir?: string | null;
  readonly draftText?: string;
  readonly lastTarget?: RunTarget | null;
  readonly updatedAt?: string;
}

export interface StartRunInput {
  readonly chatId: string;
  readonly clientRequestId: string;
  readonly prompt: string;
  readonly attachments?: ReadonlyArray<StudioAttachmentRef>;
  readonly target: RunTarget;
  readonly origin?: StudioRunOrigin;
  readonly parentRunId?: string | null;
  readonly recoveryOfRunId?: string | null;
  readonly clearDraft?: boolean;
  readonly runId?: string;
  readonly userMessageId?: string;
  readonly createdAt?: string;
}

export interface StartRunResult {
  readonly run: StudioRun;
  readonly userMessage: StudioMessage;
  readonly replayed: boolean;
}

export interface AppendMessageChunkInput {
  readonly runId: string;
  readonly delta: string;
  readonly seq?: number;
  readonly assistantMessageId?: string;
  readonly createdAt?: string;
}

export interface AppendMessageChunkResult {
  readonly messageId: string;
  readonly chunk: StudioMessageChunk;
}

export interface AppendRunEventInput {
  readonly eventId?: string;
  readonly runId: string;
  readonly seq?: number;
  readonly kind: string;
  readonly payload: unknown;
  readonly createdAt?: string;
}

export interface TransitionRunInput {
  readonly runId: string;
  readonly to: StudioRunStatus;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
  readonly at?: string;
}

const StartRunReceiptPayload = Schema.Struct({
  runId: Schema.String,
  userMessageId: Schema.String,
});
const decodeStartRunReceipt = Schema.decodeUnknownSync(StartRunReceiptPayload);

const nonTerminalRunSql = studioNonTerminalRunStatuses.map((s) => `'${s}'`).join(", ");
const nonTerminalApprovalSql = studioNonTerminalApprovalStatuses.map((s) => `'${s}'`).join(", ");

const nowIso = () => new Date().toISOString();

const computeStartRunHash = (input: StartRunInput): string =>
  createHash("sha256")
    .update(
      canonicalJsonStringify({
        commandKind: "start_run",
        chatId: input.chatId,
        prompt: input.prompt,
        attachments: input.attachments ?? [],
        target: input.target,
        origin: input.origin ?? "studio",
        parentRunId: input.parentRunId ?? null,
        recoveryOfRunId: input.recoveryOfRunId ?? null,
      }),
    )
    .digest("hex");

const readUserVersion = (database: DatabaseSync, dbPath: string): number => {
  const row = database.prepare("PRAGMA user_version").get();
  const version = row?.user_version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
    throw new StudioStoreCorruptError({ dbPath, reason: "invalid_user_version" });
  }
  return version;
};

const verifyQuickCheck = (database: DatabaseSync, dbPath: string): void => {
  const row = database.prepare("PRAGMA quick_check(1)").get();
  if (row?.quick_check !== "ok") {
    throw new StudioStoreCorruptError({ dbPath, reason: "quick_check_failed" });
  }
};

const verifyExpectedTables = (database: DatabaseSync, dbPath: string): void => {
  const existingTables = new Set(
    database
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((row) => (typeof row.name === "string" ? row.name : "")),
  );
  for (const expected of studioExpectedTables) {
    if (!existingTables.has(expected)) {
      throw new StudioStoreCorruptError({ dbPath, reason: "missing_expected_tables" });
    }
  }
};

/**
 * Inspects an existing non-empty database file in read-only mode so corrupt,
 * foreign (`user_version = 0` with existing tables), or future-version WAL
 * databases are never modified or checkpointed on disk.
 */
const preflightExistingDatabase = (dbPath: string): void => {
  const probe = new DatabaseSync(dbPath, { readOnly: true });
  try {
    probe.exec("PRAGMA busy_timeout = 5000;");
    const foundVersion = readUserVersion(probe, dbPath);
    if (foundVersion > studioSchemaVersion) {
      throw new StudioStoreVersionError({
        dbPath,
        foundVersion,
        supportedVersion: studioSchemaVersion,
      });
    }
    verifyQuickCheck(probe, dbPath);
    if (foundVersion === 0) {
      const countRow = probe.prepare("SELECT count(*) AS count FROM sqlite_schema").get();
      if (typeof countRow?.count === "number" && countRow.count > 0) {
        throw new StudioStoreCorruptError({ dbPath, reason: "unknown_layout" });
      }
      return;
    }
    if (foundVersion === studioSchemaVersion) {
      verifyExpectedTables(probe, dbPath);
    }
  } finally {
    if (probe.isOpen) {
      probe.close();
    }
  }
};

export type StudioDatabase = ReturnType<typeof openStudioDatabase>;

/**
 * Opens an authoritative local Studio SQLite database. Never deletes, renames,
 * or overwrites a corrupt or future-schema database file.
 */
export const openStudioDatabase = (storageRoot: string, scope: StudioScope) => {
  const { dbPath, existingSize } = prepareStudioDbFile(storageRoot, scope);
  let db: DatabaseSync | undefined;

  try {
    if (existingSize > 0) {
      preflightExistingDatabase(dbPath);
    }

    const opened = new DatabaseSync(dbPath);
    db = opened;
    opened.exec("PRAGMA busy_timeout = 5000;");

    const foundVersion = readUserVersion(opened, dbPath);
    if (foundVersion > studioSchemaVersion) {
      throw new StudioStoreVersionError({
        dbPath,
        foundVersion,
        supportedVersion: studioSchemaVersion,
      });
    }

    if (foundVersion === 0) {
      const countRow = opened.prepare("SELECT count(*) AS count FROM sqlite_schema").get();
      if (typeof countRow?.count === "number" && countRow.count > 0) {
        throw new StudioStoreCorruptError({ dbPath, reason: "unknown_layout" });
      }
    }

    opened.exec("PRAGMA journal_mode = WAL;");
    opened.exec("PRAGMA synchronous = FULL;");
    opened.exec("PRAGMA checkpoint_fullfsync = ON;");
    opened.exec("PRAGMA foreign_keys = ON;");

    for (let version = foundVersion; version < studioSchemaVersion; version += 1) {
      const migrate = studioMigrations[version];
      if (migrate === undefined) {
        throw new StudioStoreCorruptError({ dbPath, reason: "missing_migration" });
      }
      const nextVersion = version + 1;
      inStudioTransaction(opened, () => {
        migrate(opened);
        opened.exec(`PRAGMA user_version = ${nextVersion};`);
      });
    }

    verifyExpectedTables(opened, dbPath);
    tightenStudioSideFiles(dbPath);
  } catch (error) {
    if (db !== undefined && db.isOpen) {
      try {
        db.close();
      } catch {
        // Keep the original error.
      }
    }
    throw classifyStudioSqliteError(dbPath, "open", error);
  }

  const database = db;

  const runOp = <A>(operation: string, work: () => A): A => {
    try {
      return work();
    } catch (error) {
      throw classifyStudioSqliteError(dbPath, operation, error);
    }
  };

  const hasChatSync = (chatId: string): boolean =>
    database.prepare("SELECT 1 FROM chats WHERE chat_id = ?").get(chatId) !== undefined;

  const getChatSync = (chatId: string): StudioChat | undefined => {
    const row = database.prepare("SELECT * FROM chats WHERE chat_id = ?").get(chatId);
    return row === undefined ? undefined : decodeChatRow(dbPath, row);
  };

  const getRunSync = (runId: string): StudioRun | undefined => {
    const row = database.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId);
    return row === undefined ? undefined : decodeRunRow(dbPath, row);
  };

  const runSummaryOf = (
    runId: string,
  ): { readonly chatId: string; readonly status: StudioRunStatus } | undefined => {
    const row = database.prepare("SELECT chat_id, status FROM runs WHERE run_id = ?").get(runId);
    if (row === undefined) {
      return undefined;
    }
    return {
      chatId: readTextColumn(dbPath, row.chat_id, "corrupt_run_chat_id"),
      status: decodeRunStatus(dbPath, row.status),
    };
  };

  const nextMessageSeq = (chatId: string): number => {
    const maxRow = database
      .prepare("SELECT MAX(seq) AS max_seq FROM messages WHERE chat_id = ?")
      .get(chatId);
    return typeof maxRow?.max_seq === "number" ? maxRow.max_seq + 1 : 0;
  };

  const getMessageSync = (messageId: string): StudioMessage | undefined => {
    const row = database.prepare("SELECT * FROM messages WHERE message_id = ?").get(messageId);
    return row === undefined ? undefined : decodeMessageRow(dbPath, row);
  };

  const readChunksText = (messageId: string): string =>
    database
      .prepare("SELECT delta FROM message_chunks WHERE message_id = ? ORDER BY seq ASC")
      .all(messageId)
      .map((row) => readTextColumn(dbPath, row.delta, "corrupt_chunk_delta"))
      .join("");

  const extras = makeApprovalsAndArtifactsOps({
    db: database,
    dbPath,
    runOp,
    hasChat: hasChatSync,
    runSummaryOf,
  });

  return {
    dbPath,
    isOpen: () => database.isOpen,
    close: () => {
      if (database.isOpen) {
        database.close();
      }
    },
    checkpoint: () =>
      runOp("checkpoint", () => {
        if (!database.isOpen) {
          return;
        }
        database.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      }),

    reconcileStartup: (now = nowIso()): StartupReconciliationReport =>
      runOp("reconcile_startup", () =>
        inStudioTransaction(database, () => {
          const interruptedRunIds = database
            .prepare(
              `UPDATE runs
                  SET status = 'interrupted',
                      finished_at = COALESCE(finished_at, ?),
                      error_code = COALESCE(error_code, 'app_restarted')
                WHERE status IN (${nonTerminalRunSql})
                RETURNING run_id`,
            )
            .all(now)
            .map((row) => readTextColumn(dbPath, row.run_id, "corrupt_run_id"));

          // Preserves any recorded `decision`, `decided_at`, and `decision_note`.
          const orphanedApprovalIds = database
            .prepare(
              `UPDATE approvals
                  SET status = 'orphaned',
                      settled_at = COALESCE(settled_at, ?)
                WHERE status IN (${nonTerminalApprovalSql})
                RETURNING approval_id`,
            )
            .all(now)
            .map((row) => readTextColumn(dbPath, row.approval_id, "corrupt_approval_id"));

          // Preserves `native_session_ref` for later session resume.
          const idledSessionIds = database
            .prepare(
              `UPDATE provider_sessions
                  SET status = 'idle',
                      updated_at = ?
                WHERE status IN ('warm', 'busy')
                RETURNING provider_session_id`,
            )
            .all(now)
            .map((row) =>
              readTextColumn(dbPath, row.provider_session_id, "corrupt_provider_session_id"),
            );

          return { interruptedRunIds, orphanedApprovalIds, idledSessionIds };
        }),
      ),

    createChat: (input: CreateChatInput = {}): StudioChat =>
      runOp("create_chat", () =>
        inStudioTransaction(database, () => {
          const chatId = input.chatId ?? randomUUID();
          const createdAt = input.createdAt ?? nowIso();
          const title = input.title ?? "";
          const workDir = input.workDir ?? null;
          const lastTargetJson =
            input.lastTarget === undefined || input.lastTarget === null
              ? null
              : JSON.stringify(input.lastTarget);
          const row = database
            .prepare(
              `INSERT INTO chats (chat_id, title, status, work_dir, draft_text, last_target_json, created_at, updated_at, deleted_at)
               VALUES (?, ?, 'active', ?, '', ?, ?, ?, NULL)
               RETURNING *`,
            )
            .get(chatId, title, workDir, lastTargetJson, createdAt, createdAt);
          return decodeChatRow(dbPath, requireRow(dbPath, row, "missing_chat_after_insert"));
        }),
      ),

    getChat: (chatId: string): StudioChat | undefined =>
      runOp("get_chat", () => getChatSync(chatId)),

    listChats: (options?: { readonly includeDeleted?: boolean }): ReadonlyArray<StudioChat> =>
      runOp("list_chats", () => {
        const sql = options?.includeDeleted
          ? "SELECT * FROM chats ORDER BY updated_at DESC, chat_id ASC"
          : "SELECT * FROM chats WHERE deleted_at IS NULL ORDER BY updated_at DESC, chat_id ASC";
        return database
          .prepare(sql)
          .all()
          .map((row) => decodeChatRow(dbPath, row));
      }),

    updateChat: (input: UpdateChatInput): StudioChat =>
      runOp("update_chat", () =>
        inStudioTransaction(database, () => {
          const existing = getChatSync(input.chatId);
          if (existing === undefined) {
            throw new StudioNotFoundError({ entity: "chat", id: input.chatId });
          }
          const updatedAt = input.updatedAt ?? nowIso();
          const title = input.title ?? existing.title;
          const status = input.status ?? existing.status;
          const workDir = input.workDir === undefined ? existing.workDir : input.workDir;
          const draftText = input.draftText ?? existing.draftText;
          const lastTarget =
            input.lastTarget === undefined ? existing.lastTarget : input.lastTarget;
          const row = database
            .prepare(
              `UPDATE chats
                  SET title = ?, status = ?, work_dir = ?, draft_text = ?, last_target_json = ?, updated_at = ?
                WHERE chat_id = ?
                RETURNING *`,
            )
            .get(
              title,
              status,
              workDir,
              draftText,
              lastTarget === null ? null : JSON.stringify(lastTarget),
              updatedAt,
              input.chatId,
            );
          return decodeChatRow(dbPath, requireRow(dbPath, row, "missing_chat_after_update"));
        }),
      ),

    softDeleteChat: (chatId: string, deletedAt = nowIso()): StudioChat =>
      runOp("soft_delete_chat", () =>
        inStudioTransaction(database, () => {
          if (!hasChatSync(chatId)) {
            throw new StudioNotFoundError({ entity: "chat", id: chatId });
          }
          database.prepare("DELETE FROM artifact_search_fts WHERE chat_id = ?").run(chatId);
          const row = database
            .prepare(
              "UPDATE chats SET deleted_at = ?, updated_at = ? WHERE chat_id = ? RETURNING *",
            )
            .get(deletedAt, deletedAt, chatId);
          return decodeChatRow(dbPath, requireRow(dbPath, row, "missing_chat_after_delete"));
        }),
      ),

    startRun: (input: StartRunInput): StartRunResult =>
      runOp("start_run", () =>
        inStudioTransaction(database, () => {
          const requestHash = computeStartRunHash(input);
          const existingReceipt = database
            .prepare(
              "SELECT command_kind, request_hash, response_json FROM command_receipts WHERE client_request_id = ?",
            )
            .get(input.clientRequestId);

          if (existingReceipt !== undefined) {
            if (
              existingReceipt.command_kind !== "start_run" ||
              existingReceipt.request_hash !== requestHash
            ) {
              throw new StudioIdempotencyConflictError({
                clientRequestId: input.clientRequestId,
              });
            }
            const responseJson = readTextColumn(
              dbPath,
              existingReceipt.response_json,
              "corrupt_command_receipt",
            );
            let parsed: { readonly runId: string; readonly userMessageId: string };
            try {
              parsed = decodeStartRunReceipt(JSON.parse(responseJson));
            } catch {
              throw new StudioStoreCorruptError({ dbPath, reason: "corrupt_command_receipt" });
            }
            const run = getRunSync(parsed.runId);
            const userMessage = getMessageSync(parsed.userMessageId);
            if (run === undefined || userMessage === undefined) {
              throw new StudioStoreCorruptError({ dbPath, reason: "dangling_command_receipt" });
            }
            return { run, userMessage, replayed: true };
          }

          const chat = getChatSync(input.chatId);
          if (chat === undefined || chat.deletedAt !== null) {
            throw new StudioNotFoundError({ entity: "chat", id: input.chatId });
          }

          const parentRunId = input.parentRunId ?? null;
          if (parentRunId !== null && runSummaryOf(parentRunId) === undefined) {
            throw new StudioNotFoundError({ entity: "run", id: parentRunId });
          }
          const recoveryOfRunId = input.recoveryOfRunId ?? null;
          if (recoveryOfRunId !== null && runSummaryOf(recoveryOfRunId) === undefined) {
            throw new StudioNotFoundError({ entity: "run", id: recoveryOfRunId });
          }

          const createdAt = input.createdAt ?? nowIso();
          const runId = input.runId ?? randomUUID();
          const userMessageId = input.userMessageId ?? randomUUID();
          const attachments = input.attachments ?? [];
          const origin = input.origin ?? "studio";
          const targetJson = JSON.stringify(input.target);

          const messageSeq = nextMessageSeq(input.chatId);
          const messageRow = database
            .prepare(
              `INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, attachments_json, finalized, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'user', ?, ?, 1, ?, ?)
               RETURNING *`,
            )
            .get(
              userMessageId,
              input.chatId,
              messageSeq,
              runId,
              input.prompt,
              JSON.stringify(attachments),
              createdAt,
              createdAt,
            );

          const runRow = database
            .prepare(
              `INSERT INTO runs (
                 run_id, chat_id, user_message_id, assistant_message_id, client_request_id,
                 target_json, origin, parent_run_id, recovery_of_run_id, provider_session_id,
                 status, plan_json, error_code, error_message, created_at, started_at, finished_at, suspended_at
               ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, 'queued', NULL, NULL, NULL, ?, NULL, NULL, NULL)
               RETURNING *`,
            )
            .get(
              runId,
              input.chatId,
              userMessageId,
              input.clientRequestId,
              targetJson,
              origin,
              parentRunId,
              recoveryOfRunId,
              createdAt,
            );

          const nextDraft = input.clearDraft ? "" : chat.draftText;
          database
            .prepare(
              "UPDATE chats SET last_target_json = ?, draft_text = ?, updated_at = ? WHERE chat_id = ?",
            )
            .run(targetJson, nextDraft, createdAt, input.chatId);

          database
            .prepare(
              `INSERT INTO command_receipts (client_request_id, command_kind, request_hash, response_json, created_at)
               VALUES (?, 'start_run', ?, ?, ?)`,
            )
            .run(
              input.clientRequestId,
              requestHash,
              JSON.stringify({ runId, userMessageId }),
              createdAt,
            );

          return {
            run: decodeRunRow(dbPath, requireRow(dbPath, runRow, "missing_run_after_insert")),
            userMessage: decodeMessageRow(
              dbPath,
              requireRow(dbPath, messageRow, "missing_message_after_insert"),
            ),
            replayed: false,
          };
        }),
      ),

    getRun: (runId: string): StudioRun | undefined => runOp("get_run", () => getRunSync(runId)),

    listRunsForChat: (chatId: string): ReadonlyArray<StudioRun> =>
      runOp("list_runs_for_chat", () =>
        database
          .prepare("SELECT * FROM runs WHERE chat_id = ? ORDER BY created_at ASC, run_id ASC")
          .all(chatId)
          .map((row) => decodeRunRow(dbPath, row)),
      ),

    listActiveRuns: (): ReadonlyArray<StudioRun> =>
      runOp("list_active_runs", () =>
        database
          .prepare(
            `SELECT * FROM runs
             WHERE status IN (${nonTerminalRunSql})
             ORDER BY created_at ASC, run_id ASC`,
          )
          .all()
          .map((row) => decodeRunRow(dbPath, row)),
      ),

    transitionRun: (input: TransitionRunInput): StudioRun =>
      runOp("transition_run", () =>
        inStudioTransaction(database, () => {
          const existing = getRunSync(input.runId);
          if (existing === undefined) {
            throw new StudioNotFoundError({ entity: "run", id: input.runId });
          }
          const result = transitionRunStatus(existing.status, input.to);
          if (!result.ok) {
            throw new StudioInvalidTransitionError({
              entity: "run",
              id: input.runId,
              from: result.from,
              to: result.to,
              reason: result.reason,
            });
          }
          const at = input.at ?? nowIso();
          const startedAt =
            existing.startedAt ?? (input.to === "starting" || input.to === "running" ? at : null);
          const finishedAt = isTerminalRunStatus(input.to) ? (existing.finishedAt ?? at) : null;
          const errorCode = input.errorCode === undefined ? existing.errorCode : input.errorCode;
          const errorMessage =
            input.errorMessage === undefined ? existing.errorMessage : input.errorMessage;
          const row = database
            .prepare(
              `UPDATE runs
                  SET status = ?, started_at = ?, finished_at = ?, error_code = ?, error_message = ?
                WHERE run_id = ?
                RETURNING *`,
            )
            .get(input.to, startedAt, finishedAt, errorCode, errorMessage, input.runId);
          return decodeRunRow(dbPath, requireRow(dbPath, row, "missing_run_after_update"));
        }),
      ),

    updateRunPlan: (runId: string, plan: StudioPlan | null): StudioRun =>
      runOp("update_run_plan", () =>
        inStudioTransaction(database, () => {
          const row = database
            .prepare("UPDATE runs SET plan_json = ? WHERE run_id = ? RETURNING *")
            .get(plan === null ? null : JSON.stringify(plan), runId);
          if (row === undefined) {
            throw new StudioNotFoundError({ entity: "run", id: runId });
          }
          return decodeRunRow(dbPath, row);
        }),
      ),

    updateRunSuspendedAt: (runId: string, suspendedAt: string | null): StudioRun =>
      runOp("update_run_suspended_at", () =>
        inStudioTransaction(database, () => {
          const row = database
            .prepare("UPDATE runs SET suspended_at = ? WHERE run_id = ? RETURNING *")
            .get(suspendedAt, runId);
          if (row === undefined) {
            throw new StudioNotFoundError({ entity: "run", id: runId });
          }
          return decodeRunRow(dbPath, row);
        }),
      ),

    bindRunProviderSession: (runId: string, providerSessionId: string): StudioRun =>
      runOp("bind_run_provider_session", () =>
        inStudioTransaction(database, () => {
          const run = runSummaryOf(runId);
          if (run === undefined) {
            throw new StudioNotFoundError({ entity: "run", id: runId });
          }
          const session = database
            .prepare("SELECT chat_id FROM provider_sessions WHERE provider_session_id = ?")
            .get(providerSessionId);
          if (
            session === undefined ||
            readTextColumn(dbPath, session.chat_id, "corrupt_session_chat_id") !== run.chatId
          ) {
            throw new StudioNotFoundError({ entity: "provider_session", id: providerSessionId });
          }
          const row = database
            .prepare("UPDATE runs SET provider_session_id = ? WHERE run_id = ? RETURNING *")
            .get(providerSessionId, runId);
          return decodeRunRow(dbPath, requireRow(dbPath, row, "missing_run_after_bind"));
        }),
      ),

    listMessages: (chatId: string): ReadonlyArray<StudioMessage> =>
      runOp("list_messages", () =>
        database
          .prepare("SELECT * FROM messages WHERE chat_id = ? ORDER BY seq ASC")
          .all(chatId)
          .map((row) => {
            const message = decodeMessageRow(dbPath, row);
            return message.finalized
              ? message
              : { ...message, content: readChunksText(message.messageId) };
          }),
      ),

    appendMessageChunk: (input: AppendMessageChunkInput): AppendMessageChunkResult =>
      runOp("append_message_chunk", () =>
        inStudioTransaction(database, () => {
          const run = getRunSync(input.runId);
          if (run === undefined) {
            throw new StudioNotFoundError({ entity: "run", id: input.runId });
          }
          if (isTerminalRunStatus(run.status)) {
            throw new StudioInvalidTransitionError({
              entity: "run",
              id: run.runId,
              from: run.status,
              to: "running",
              reason: "terminal_immutable",
            });
          }
          if (input.seq !== undefined && (!Number.isInteger(input.seq) || input.seq < 0)) {
            throw new StudioInvalidTransitionError({
              entity: "message",
              id: run.assistantMessageId ?? run.runId,
              from: "streaming",
              to: "streaming",
              reason: "invalid_chunk_seq",
            });
          }
          const createdAt = input.createdAt ?? nowIso();
          let messageId = run.assistantMessageId;
          if (messageId === null) {
            messageId = input.assistantMessageId ?? randomUUID();
            const messageSeq = nextMessageSeq(run.chatId);
            database
              .prepare(
                `INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, attachments_json, finalized, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 'assistant', '', '[]', 0, ?, ?)`,
              )
              .run(messageId, run.chatId, messageSeq, run.runId, createdAt, createdAt);
            database
              .prepare("UPDATE runs SET assistant_message_id = ? WHERE run_id = ?")
              .run(messageId, run.runId);
          } else {
            const existingMsg = getMessageSync(messageId);
            if (existingMsg === undefined) {
              throw new StudioStoreCorruptError({ dbPath, reason: "dangling_assistant_message" });
            }
            if (existingMsg.finalized) {
              throw new StudioInvalidTransitionError({
                entity: "message",
                id: messageId,
                from: "finalized",
                to: "streaming",
                reason: "already_finalized",
              });
            }
          }

          let seq = input.seq;
          if (seq === undefined) {
            const maxRow = database
              .prepare("SELECT MAX(seq) AS max_seq FROM message_chunks WHERE message_id = ?")
              .get(messageId);
            seq = typeof maxRow?.max_seq === "number" ? maxRow.max_seq + 1 : 0;
          }

          const chunkRow = database
            .prepare(
              "INSERT INTO message_chunks (message_id, seq, delta, created_at) VALUES (?, ?, ?, ?) RETURNING *",
            )
            .get(messageId, seq, input.delta, createdAt);
          database
            .prepare("UPDATE messages SET updated_at = ? WHERE message_id = ?")
            .run(createdAt, messageId);
          database
            .prepare("UPDATE chats SET updated_at = ? WHERE chat_id = ?")
            .run(createdAt, run.chatId);

          return {
            messageId,
            chunk: decodeMessageChunkRow(
              dbPath,
              requireRow(dbPath, chunkRow, "missing_chunk_after_insert"),
            ),
          };
        }),
      ),

    readMessageChunks: (messageId: string, afterSeq = -1): ReadonlyArray<StudioMessageChunk> =>
      runOp("read_message_chunks", () =>
        database
          .prepare("SELECT * FROM message_chunks WHERE message_id = ? AND seq > ? ORDER BY seq ASC")
          .all(messageId, afterSeq)
          .map((row) => decodeMessageChunkRow(dbPath, row)),
      ),

    finalizeAssistantMessage: (messageId: string, at = nowIso()): StudioMessage =>
      runOp("finalize_assistant_message", () =>
        inStudioTransaction(database, () => {
          const existing = getMessageSync(messageId);
          if (existing === undefined) {
            throw new StudioNotFoundError({ entity: "message", id: messageId });
          }
          if (existing.role !== "assistant") {
            throw new StudioInvalidTransitionError({
              entity: "message",
              id: messageId,
              from: existing.role,
              to: "finalized",
              reason: "not_assistant_message",
            });
          }
          if (existing.finalized) {
            return existing;
          }
          const content = readChunksText(messageId);
          const row = database
            .prepare(
              "UPDATE messages SET content = ?, finalized = 1, updated_at = ? WHERE message_id = ? RETURNING *",
            )
            .get(content, at, messageId);
          return decodeMessageRow(
            dbPath,
            requireRow(dbPath, row, "missing_message_after_finalize"),
          );
        }),
      ),

    appendRunEvent: (input: AppendRunEventInput): StudioRunEvent =>
      runOp("append_run_event", () =>
        inStudioTransaction(database, () => {
          if (runSummaryOf(input.runId) === undefined) {
            throw new StudioNotFoundError({ entity: "run", id: input.runId });
          }
          if (input.seq !== undefined && (!Number.isInteger(input.seq) || input.seq < 0)) {
            throw new StudioInvalidTransitionError({
              entity: "run",
              id: input.runId,
              from: "active",
              to: "active",
              reason: "invalid_event_seq",
            });
          }
          if (input.kind.length === 0 || input.kind.length > 128) {
            throw new StudioInvalidTransitionError({
              entity: "run",
              id: input.runId,
              from: "active",
              to: "active",
              reason: "invalid_event_kind",
            });
          }
          const eventId = input.eventId ?? randomUUID();
          const createdAt = input.createdAt ?? nowIso();
          let seq = input.seq;
          if (seq === undefined) {
            const maxRow = database
              .prepare("SELECT MAX(seq) AS max_seq FROM run_events WHERE run_id = ?")
              .get(input.runId);
            seq = typeof maxRow?.max_seq === "number" ? maxRow.max_seq + 1 : 0;
          }
          const row = database
            .prepare(
              `INSERT INTO run_events (event_id, run_id, seq, kind, payload_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?)
               RETURNING *`,
            )
            .get(
              eventId,
              input.runId,
              seq,
              input.kind,
              JSON.stringify(input.payload ?? null),
              createdAt,
            );
          return decodeRunEventRow(dbPath, requireRow(dbPath, row, "missing_event_after_insert"));
        }),
      ),

    listRunEvents: (runId: string, afterSeq = -1): ReadonlyArray<StudioRunEvent> =>
      runOp("list_run_events", () =>
        database
          .prepare("SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC")
          .all(runId, afterSeq)
          .map((row) => decodeRunEventRow(dbPath, row)),
      ),

    listRecentRunEventsByKind: (
      runId: string,
      kind: string,
      limit: number,
    ): ReadonlyArray<StudioRunEvent> =>
      runOp("list_recent_run_events_by_kind", () => {
        const clampedLimit = clampSqlLimit(limit, 0, 256);
        if (clampedLimit === 0) {
          return [];
        }
        return database
          .prepare(
            `SELECT * FROM run_events
             WHERE run_id = ? AND kind = ?
             ORDER BY seq DESC
             LIMIT ?`,
          )
          .all(runId, kind, clampedLimit)
          .toReversed()
          .map((row) => decodeRunEventRow(dbPath, row));
      }),

    ...extras,
  };
};
