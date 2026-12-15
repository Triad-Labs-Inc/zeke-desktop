import {
  type ApprovalLifecycleState,
  type ApprovalTransitionResult,
  cancelApprovalState,
  decideApprovalState,
  expireApprovalState,
  isTerminalRunStatus,
  orphanApprovalState,
  settleApprovalState,
  type StudioApproval,
  type StudioApprovalDecision,
  type StudioApprovalKind,
  type StudioArtifact,
  type StudioArtifactVersion,
  type StudioChatStatus,
  studioNonTerminalApprovalStatuses,
  type StudioProvider,
  type StudioProviderSession,
  type StudioProviderSessionStatus,
  type StudioRunStatus,
} from "@zeke/shared";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type StudioPrivateFileFilter,
  studioSnippetCloseSentinel,
  studioSnippetOpenSentinel,
} from "../../../studioIpc.ts";
import {
  decodeApprovalRow,
  decodeArtifactRow,
  decodeArtifactVersionRow,
  decodeChatStatus,
  decodeProviderSessionRow,
  inStudioTransaction,
  readTextColumn,
  requireRow,
  type SqlRow,
} from "./studioRows.ts";
import { StudioInvalidTransitionError, StudioNotFoundError } from "./studioStoreErrors.ts";

/**
 * Approval, provider-session, artifact, and FTS5 operations for a Studio
 * SQLite database.
 */

export interface CreateApprovalInput {
  readonly approvalId?: string;
  readonly runId: string;
  readonly kind: StudioApprovalKind;
  readonly title: string;
  readonly plainSummary: string;
  readonly technicalDetails?: Readonly<Record<string, unknown>> | null;
  readonly targetPath?: string | null;
  readonly requestedAt?: string;
}

export interface RecordApprovalDecisionInput {
  readonly approvalId: string;
  readonly decision: StudioApprovalDecision;
  readonly decisionNote?: string | null;
  readonly decidedAt?: string;
}

export interface UpsertProviderSessionInput {
  readonly providerSessionId?: string;
  readonly chatId: string;
  readonly provider: StudioProvider;
  readonly providerInstanceId: string;
  readonly nativeSessionRef?: string | null;
  readonly configDir?: string | null;
  readonly credentialGeneration?: number;
  readonly status: StudioProviderSessionStatus;
  readonly at?: string;
}

export interface RetireProviderSessionsFilter {
  readonly provider: StudioProvider;
  /** `undefined` matches all profiles; `null` matches default profile (`config_dir IS NULL`). */
  readonly configDir?: string | null;
  readonly belowCredentialGeneration?: number;
  readonly at?: string;
}

export interface UpsertArtifactInput {
  readonly artifactId?: string;
  readonly chatId: string;
  readonly relativePath: string;
  readonly displayName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly at?: string;
}

export interface RecordArtifactVersionInput {
  readonly versionId?: string;
  readonly artifactId: string;
  readonly versionNumber: number;
  readonly runId?: string | null;
  readonly snapshotPath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly pinned?: boolean;
  readonly createdAt?: string;
}

export interface IndexArtifactSearchInput {
  readonly artifactId: string;
  readonly chatId: string;
  readonly displayName: string;
  readonly relativePath: string;
  readonly content: string;
  /** When provided, refuses to write if a newer version has already superseded this one. */
  readonly expectedVersionId?: string;
}

export interface ArtifactSearchHit {
  readonly artifactId: string;
  readonly chatId: string;
  readonly displayName: string;
  readonly relativePath: string;
  readonly snippet: string;
}

export interface ScopeArtifactWithChat {
  readonly artifact: StudioArtifact;
  readonly chatTitle: string;
  readonly chatStatus: StudioChatStatus;
  readonly versions: ReadonlyArray<StudioArtifactVersion>;
}

export interface UnindexedArtifactEntry {
  readonly artifact: StudioArtifact;
  readonly latestVersion: StudioArtifactVersion;
}

export interface UnindexedArtifactCursor {
  readonly updatedAt: string;
  readonly artifactId: string;
}

const nowIso = () => new Date().toISOString();

const nonTerminalApprovalSql = studioNonTerminalApprovalStatuses.map((s) => `'${s}'`).join(", ");

const approvalLifecycleOf = (approval: StudioApproval): ApprovalLifecycleState => ({
  status: approval.status,
  decision: approval.decision,
  decidedAt: approval.decidedAt,
  settledAt: approval.settledAt,
  decisionNote: approval.decisionNote,
});

const maxFtsQueryTokens = 16;
const versionLookupChunkSize = 200;

/**
 * Turns arbitrary user search text into safe quoted FTS5 literal phrase tokens
 * so punctuation (`.`, `-`, `/`, `"`, `:`, `(`, `*`), NUL bytes, or bare
 * boolean operators can never trigger FTS5 syntax errors or column injection.
 */
const sanitizeFtsQuery = (raw: string): string | undefined => {
  const tokens = raw
    .replaceAll("\0", " ")
    .trim()
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token))
    .slice(0, maxFtsQueryTokens)
    .map((token) => `"${token.replaceAll('"', '""')}"*`);
  return tokens.length === 0 ? undefined : tokens.join(" ");
};

const clampSqlLimit = (limit: number, fallback: number, max: number): number =>
  Number.isFinite(limit) ? Math.max(0, Math.min(Math.trunc(limit), max)) : fallback;

const sqlExtMatch = (alias: string, exts: ReadonlyArray<string>): string =>
  `(${exts
    .map(
      (ext) =>
        `(lower(${alias}.relative_path) LIKE '%_.${ext}' AND lower(${alias}.relative_path) NOT LIKE '%/.${ext}')`,
    )
    .join(" OR ")})`;

const filterExtensionsByCategory: Readonly<
  Record<Exclude<StudioPrivateFileFilter, "all" | "other">, ReadonlyArray<string>>
> = {
  pdf: ["pdf"],
  spreadsheet: ["xlsx", "xls", "csv", "tsv"],
  presentation: ["pptx", "ppt"],
  markdown: ["md", "markdown"],
  image: ["png", "jpg", "jpeg", "gif", "webp"],
};

const knownNonOtherExts: ReadonlyArray<string> = Object.values(filterExtensionsByCategory).flat();

const sqlFilterBuilders: Readonly<Record<StudioPrivateFileFilter, (alias: string) => string>> = {
  all: () => "1 = 1",
  pdf: (alias) => sqlExtMatch(alias, filterExtensionsByCategory.pdf),
  spreadsheet: (alias) => sqlExtMatch(alias, filterExtensionsByCategory.spreadsheet),
  presentation: (alias) => sqlExtMatch(alias, filterExtensionsByCategory.presentation),
  markdown: (alias) => sqlExtMatch(alias, filterExtensionsByCategory.markdown),
  image: (alias) => sqlExtMatch(alias, filterExtensionsByCategory.image),
  other: (alias) => `NOT ${sqlExtMatch(alias, knownNonOtherExts)}`,
};

const sqlFilterClauseForPrivateFileFilter = (
  filter: StudioPrivateFileFilter,
  alias: string,
): string => sqlFilterBuilders[filter](alias);

const stripSearchSentinels = (text: string): string =>
  text
    .replaceAll(studioSnippetOpenSentinel, "")
    .replaceAll(studioSnippetCloseSentinel, "")
    .replaceAll("\0", " ");

export const makeApprovalsAndArtifactsOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly hasChat: (chatId: string) => boolean;
  readonly runSummaryOf: (
    runId: string,
  ) => { readonly chatId: string; readonly status: StudioRunStatus } | undefined;
}) => {
  const { db, dbPath, runOp, hasChat, runSummaryOf } = args;

  const getApprovalSync = (approvalId: string): StudioApproval | undefined => {
    const row = db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
    return row === undefined ? undefined : decodeApprovalRow(dbPath, row);
  };

  const hydrateScopeArtifactRows = (
    artifactRows: ReadonlyArray<SqlRow>,
  ): ReadonlyArray<ScopeArtifactWithChat> => {
    if (artifactRows.length === 0) {
      return [];
    }
    const decodedItems = artifactRows.map((row) => ({
      artifact: decodeArtifactRow(dbPath, row),
      chatTitle: readTextColumn(dbPath, row.chat_title, "corrupt_chat_title"),
      chatStatus: decodeChatStatus(dbPath, row.chat_status),
    }));
    const artifactIds = decodedItems.map((item) => item.artifact.artifactId);
    const versionsByArtifact = new Map<string, Array<StudioArtifactVersion>>();
    for (let i = 0; i < artifactIds.length; i += versionLookupChunkSize) {
      const chunk = artifactIds.slice(i, i + versionLookupChunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const versionRows = db
        .prepare(
          `SELECT *
             FROM artifact_versions
            WHERE artifact_id IN (${placeholders})
            ORDER BY artifact_id ASC, version_number DESC`,
        )
        .all(...chunk);
      for (const row of versionRows) {
        const decoded = decodeArtifactVersionRow(dbPath, row);
        const list = versionsByArtifact.get(decoded.artifactId);
        if (list === undefined) {
          versionsByArtifact.set(decoded.artifactId, [decoded]);
        } else {
          list.push(decoded);
        }
      }
    }
    return decodedItems.map((item) => ({
      ...item,
      versions: versionsByArtifact.get(item.artifact.artifactId) ?? [],
    }));
  };

  const applyApprovalTransition = (
    operation: string,
    approvalId: string,
    transform: (state: ApprovalLifecycleState) => ApprovalTransitionResult,
  ): StudioApproval =>
    runOp(operation, () =>
      inStudioTransaction(db, () => {
        const existing = getApprovalSync(approvalId);
        if (existing === undefined) {
          throw new StudioNotFoundError({ entity: "approval", id: approvalId });
        }
        const next = transform(approvalLifecycleOf(existing));
        if (!next.ok) {
          throw new StudioInvalidTransitionError({
            entity: "approval",
            id: approvalId,
            from: next.from,
            to: next.to,
            reason: next.reason,
          });
        }
        const row = db
          .prepare(
            `UPDATE approvals
                SET status = ?, decision = ?, decision_note = ?, decided_at = ?, settled_at = ?
              WHERE approval_id = ?
              RETURNING *`,
          )
          .get(
            next.state.status,
            next.state.decision,
            next.state.decisionNote,
            next.state.decidedAt,
            next.state.settledAt,
            approvalId,
          );
        return decodeApprovalRow(dbPath, requireRow(dbPath, row, "missing_approval_after_update"));
      }),
    );

  return {
    createApproval: (input: CreateApprovalInput): StudioApproval =>
      runOp("create_approval", () =>
        inStudioTransaction(db, () => {
          const run = runSummaryOf(input.runId);
          if (run === undefined) {
            throw new StudioNotFoundError({ entity: "run", id: input.runId });
          }
          if (isTerminalRunStatus(run.status)) {
            throw new StudioInvalidTransitionError({
              entity: "run",
              id: input.runId,
              from: run.status,
              to: "waiting_approval",
              reason: "terminal_immutable",
            });
          }
          const approvalId = input.approvalId ?? randomUUID();
          const requestedAt = input.requestedAt ?? nowIso();
          const row = db
            .prepare(
              `INSERT INTO approvals (
                 approval_id, run_id, chat_id, kind, title, plain_summary, technical_details_json,
                 target_path, status, decision, decision_note, requested_at, decided_at, settled_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL, NULL)
               RETURNING *`,
            )
            .get(
              approvalId,
              input.runId,
              run.chatId,
              input.kind,
              input.title,
              input.plainSummary,
              input.technicalDetails === undefined || input.technicalDetails === null
                ? null
                : JSON.stringify(input.technicalDetails),
              input.targetPath ?? null,
              requestedAt,
            );
          return decodeApprovalRow(
            dbPath,
            requireRow(dbPath, row, "missing_approval_after_insert"),
          );
        }),
      ),

    getApproval: (approvalId: string): StudioApproval | undefined =>
      runOp("get_approval", () => getApprovalSync(approvalId)),

    listApprovalsForRun: (runId: string): ReadonlyArray<StudioApproval> =>
      runOp("list_approvals_for_run", () =>
        db
          .prepare("SELECT * FROM approvals WHERE run_id = ? ORDER BY requested_at ASC")
          .all(runId)
          .map((row) => decodeApprovalRow(dbPath, row)),
      ),

    listPendingApprovalsForChat: (chatId: string): ReadonlyArray<StudioApproval> =>
      runOp("list_pending_approvals_for_chat", () =>
        db
          .prepare(
            `SELECT * FROM approvals
             WHERE chat_id = ? AND status IN (${nonTerminalApprovalSql})
             ORDER BY requested_at ASC`,
          )
          .all(chatId)
          .map((row) => decodeApprovalRow(dbPath, row)),
      ),

    recordApprovalDecision: ({
      approvalId,
      decision,
      decisionNote,
      decidedAt = nowIso(),
    }: RecordApprovalDecisionInput): StudioApproval =>
      applyApprovalTransition("record_approval_decision", approvalId, (state) =>
        decideApprovalState(state, decision, decidedAt, decisionNote),
      ),

    settleApproval: (approvalId: string, settledAt = nowIso()): StudioApproval =>
      applyApprovalTransition("settle_approval", approvalId, (state) =>
        settleApprovalState(state, settledAt),
      ),

    orphanApproval: (approvalId: string, orphanedAt = nowIso()): StudioApproval =>
      applyApprovalTransition("orphan_approval", approvalId, (state) =>
        orphanApprovalState(state, orphanedAt),
      ),

    cancelApproval: (approvalId: string, cancelledAt = nowIso()): StudioApproval =>
      applyApprovalTransition("cancel_approval", approvalId, (state) =>
        cancelApprovalState(state, cancelledAt),
      ),

    expireApproval: (approvalId: string, expiredAt = nowIso()): StudioApproval =>
      applyApprovalTransition("expire_approval", approvalId, (state) =>
        expireApprovalState(state, expiredAt),
      ),

    upsertProviderSession: (input: UpsertProviderSessionInput): StudioProviderSession =>
      runOp("upsert_provider_session", () =>
        inStudioTransaction(db, () => {
          const at = input.at ?? nowIso();
          const providerSessionId = input.providerSessionId ?? randomUUID();
          const existing = db
            .prepare("SELECT * FROM provider_sessions WHERE provider_session_id = ?")
            .get(providerSessionId);

          if (existing === undefined) {
            if (!hasChat(input.chatId)) {
              throw new StudioNotFoundError({ entity: "chat", id: input.chatId });
            }
            const row = db
              .prepare(
                `INSERT INTO provider_sessions (
                   provider_session_id, chat_id, provider, provider_instance_id,
                   native_session_ref, config_dir, credential_generation, status,
                   created_at, updated_at, last_used_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 RETURNING *`,
              )
              .get(
                providerSessionId,
                input.chatId,
                input.provider,
                input.providerInstanceId,
                input.nativeSessionRef ?? null,
                input.configDir ?? null,
                input.credentialGeneration ?? 0,
                input.status,
                at,
                at,
                input.status === "busy" || input.status === "warm" ? at : null,
              );
            return decodeProviderSessionRow(
              dbPath,
              requireRow(dbPath, row, "missing_provider_session_after_insert"),
            );
          }

          const decoded = decodeProviderSessionRow(dbPath, existing);
          if (
            decoded.chatId !== input.chatId ||
            decoded.provider !== input.provider ||
            decoded.providerInstanceId !== input.providerInstanceId
          ) {
            throw new StudioNotFoundError({
              entity: "provider_session",
              id: providerSessionId,
            });
          }
          const row = db
            .prepare(
              `UPDATE provider_sessions
                  SET native_session_ref = ?,
                      config_dir = ?,
                      credential_generation = ?,
                      status = ?,
                      updated_at = ?,
                      last_used_at = ?
                WHERE provider_session_id = ?
                RETURNING *`,
            )
            .get(
              input.nativeSessionRef === undefined
                ? decoded.nativeSessionRef
                : input.nativeSessionRef,
              input.configDir === undefined ? decoded.configDir : input.configDir,
              input.credentialGeneration ?? decoded.credentialGeneration,
              input.status,
              at,
              input.status === "busy" || input.status === "warm" ? at : decoded.lastUsedAt,
              providerSessionId,
            );
          return decodeProviderSessionRow(
            dbPath,
            requireRow(dbPath, row, "missing_provider_session_after_update"),
          );
        }),
      ),

    getProviderSession: (providerSessionId: string): StudioProviderSession | undefined =>
      runOp("get_provider_session", () => {
        const row = db
          .prepare("SELECT * FROM provider_sessions WHERE provider_session_id = ?")
          .get(providerSessionId);
        return row === undefined ? undefined : decodeProviderSessionRow(dbPath, row);
      }),

    listProviderSessionsForChat: (chatId: string): ReadonlyArray<StudioProviderSession> =>
      runOp("list_provider_sessions_for_chat", () =>
        db
          .prepare(
            "SELECT * FROM provider_sessions WHERE chat_id = ? ORDER BY updated_at DESC, rowid DESC",
          )
          .all(chatId)
          .map((row) => decodeProviderSessionRow(dbPath, row)),
      ),

    retireProviderSessions: (filter: RetireProviderSessionsFilter): ReadonlyArray<string> =>
      runOp("retire_provider_sessions", () =>
        inStudioTransaction(db, () => {
          const at = filter.at ?? nowIso();
          const conditions = ["provider = ?", "status != 'retired'"];
          const params: Array<string | number> = [filter.provider];
          if (filter.configDir === null) {
            conditions.push("config_dir IS NULL");
          } else if (filter.configDir !== undefined) {
            conditions.push("config_dir = ?");
            params.push(filter.configDir);
          }
          if (filter.belowCredentialGeneration !== undefined) {
            conditions.push("credential_generation < ?");
            params.push(filter.belowCredentialGeneration);
          }
          const where = conditions.join(" AND ");
          const rows = db
            .prepare(
              `UPDATE provider_sessions
                  SET status = 'retired', updated_at = ?
                WHERE ${where}
                RETURNING provider_session_id`,
            )
            .all(at, ...params);
          return rows.map((row) =>
            readTextColumn(dbPath, row.provider_session_id, "corrupt_provider_session_id"),
          );
        }),
      ),

    upsertArtifact: (input: UpsertArtifactInput): StudioArtifact =>
      runOp("upsert_artifact", () =>
        inStudioTransaction(db, () => {
          const at = input.at ?? nowIso();
          const existing = db
            .prepare("SELECT artifact_id FROM artifacts WHERE chat_id = ? AND relative_path = ?")
            .get(input.chatId, input.relativePath);
          if (existing === undefined) {
            if (!hasChat(input.chatId)) {
              throw new StudioNotFoundError({ entity: "chat", id: input.chatId });
            }
            const artifactId = input.artifactId ?? randomUUID();
            const row = db
              .prepare(
                `INSERT INTO artifacts (
                   artifact_id, chat_id, relative_path, display_name, mime_type,
                   size_bytes, latest_version_id, created_at, updated_at, deleted_at
                 ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)
                 RETURNING *`,
              )
              .get(
                artifactId,
                input.chatId,
                input.relativePath,
                input.displayName,
                input.mimeType,
                input.sizeBytes,
                at,
                at,
              );
            return decodeArtifactRow(
              dbPath,
              requireRow(dbPath, row, "missing_artifact_after_insert"),
            );
          }
          const artifactId = readTextColumn(dbPath, existing.artifact_id, "corrupt_artifact_id");
          const row = db
            .prepare(
              `UPDATE artifacts
                  SET display_name = ?, mime_type = ?, size_bytes = ?, updated_at = ?, deleted_at = NULL
                WHERE artifact_id = ?
                RETURNING *`,
            )
            .get(input.displayName, input.mimeType, input.sizeBytes, at, artifactId);
          return decodeArtifactRow(
            dbPath,
            requireRow(dbPath, row, "missing_artifact_after_update"),
          );
        }),
      ),

    recordArtifactVersion: (input: RecordArtifactVersionInput): StudioArtifactVersion =>
      runOp("record_artifact_version", () =>
        inStudioTransaction(db, () => {
          const artifact = db
            .prepare("SELECT artifact_id FROM artifacts WHERE artifact_id = ?")
            .get(input.artifactId);
          if (artifact === undefined) {
            throw new StudioNotFoundError({ entity: "artifact", id: input.artifactId });
          }
          if (
            input.runId !== undefined &&
            input.runId !== null &&
            runSummaryOf(input.runId) === undefined
          ) {
            throw new StudioNotFoundError({ entity: "run", id: input.runId });
          }
          const maxVersionRow = db
            .prepare(
              "SELECT MAX(version_number) AS max_version FROM artifact_versions WHERE artifact_id = ?",
            )
            .get(input.artifactId);
          const currentMaxVersion =
            typeof maxVersionRow?.max_version === "number" ? maxVersionRow.max_version : 0;

          const versionId = input.versionId ?? randomUUID();
          const createdAt = input.createdAt ?? nowIso();
          const row = db
            .prepare(
              `INSERT INTO artifact_versions (
                 version_id, artifact_id, version_number, run_id, snapshot_path,
                 sha256, size_bytes, pinned, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               RETURNING *`,
            )
            .get(
              versionId,
              input.artifactId,
              input.versionNumber,
              input.runId ?? null,
              input.snapshotPath,
              input.sha256,
              input.sizeBytes,
              input.pinned ? 1 : 0,
              createdAt,
            );
          if (input.versionNumber > currentMaxVersion) {
            db.prepare(
              "UPDATE artifacts SET latest_version_id = ?, size_bytes = ?, updated_at = ? WHERE artifact_id = ?",
            ).run(versionId, input.sizeBytes, createdAt, input.artifactId);
            // Invalidate any stale FTS5 row from an older version atomically so
            // searches never serve superseded contents and restart backfill always
            // re-indexes if the app exits before background extraction finishes.
            db.prepare("DELETE FROM artifact_search_fts WHERE artifact_id = ?").run(
              input.artifactId,
            );
          }
          return decodeArtifactVersionRow(
            dbPath,
            requireRow(dbPath, row, "missing_artifact_version_after_insert"),
          );
        }),
      ),

    listArtifacts: (chatId?: string): ReadonlyArray<StudioArtifact> =>
      runOp("list_artifacts", () => {
        const rows =
          chatId === undefined
            ? db
                .prepare(
                  `SELECT a.*
                   FROM artifacts AS a
                   INNER JOIN chats AS c ON c.chat_id = a.chat_id
                   WHERE a.deleted_at IS NULL AND c.deleted_at IS NULL
                   ORDER BY a.updated_at DESC`,
                )
                .all()
            : db
                .prepare(
                  `SELECT a.*
                   FROM artifacts AS a
                   INNER JOIN chats AS c ON c.chat_id = a.chat_id
                   WHERE a.chat_id = ? AND a.deleted_at IS NULL AND c.deleted_at IS NULL
                   ORDER BY a.updated_at DESC`,
                )
                .all(chatId);
        return rows.map((row) => decodeArtifactRow(dbPath, row));
      }),

    getArtifact: (artifactId: string): StudioArtifact | undefined =>
      runOp("get_artifact", () => {
        const row = db
          .prepare(
            `SELECT a.*
             FROM artifacts AS a
             INNER JOIN chats AS c ON c.chat_id = a.chat_id
             WHERE a.artifact_id = ? AND a.deleted_at IS NULL AND c.deleted_at IS NULL`,
          )
          .get(artifactId);
        return row === undefined ? undefined : decodeArtifactRow(dbPath, row);
      }),

    getArtifactVersion: (
      artifactId: string,
      versionNumber: number,
    ): StudioArtifactVersion | undefined =>
      runOp("get_artifact_version", () => {
        const row = db
          .prepare("SELECT * FROM artifact_versions WHERE artifact_id = ? AND version_number = ?")
          .get(artifactId, versionNumber);
        return row === undefined ? undefined : decodeArtifactVersionRow(dbPath, row);
      }),

    deleteArtifactVersions: (
      artifactId: string,
      versionIds: ReadonlyArray<string>,
    ): ReadonlyArray<StudioArtifactVersion> =>
      runOp("delete_artifact_versions", () =>
        inStudioTransaction(db, () => {
          if (versionIds.length === 0) {
            return [];
          }
          const artifactRow = db
            .prepare("SELECT latest_version_id FROM artifacts WHERE artifact_id = ?")
            .get(artifactId);
          const latestVersionId =
            artifactRow !== undefined && typeof artifactRow.latest_version_id === "string"
              ? artifactRow.latest_version_id
              : null;
          const deleted: Array<StudioArtifactVersion> = [];
          const selectStmt = db.prepare(
            "SELECT * FROM artifact_versions WHERE artifact_id = ? AND version_id = ?",
          );
          const deleteStmt = db.prepare(
            `DELETE FROM artifact_versions
              WHERE artifact_id = ? AND version_id = ? AND version_number > 1 AND pinned = 0`,
          );
          for (const versionId of versionIds) {
            if (versionId === latestVersionId) {
              continue;
            }
            const existing = selectStmt.get(artifactId, versionId);
            if (existing === undefined) {
              continue;
            }
            const decoded = decodeArtifactVersionRow(dbPath, existing);
            if (decoded.versionNumber <= 1 || decoded.pinned) {
              continue;
            }
            const res = deleteStmt.run(artifactId, versionId);
            if (res.changes > 0) {
              deleted.push(decoded);
            }
          }
          return deleted;
        }),
      ),

    listArtifactVersions: (artifactId: string): ReadonlyArray<StudioArtifactVersion> =>
      runOp("list_artifact_versions", () =>
        db
          .prepare(
            "SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY version_number DESC",
          )
          .all(artifactId)
          .map((row) => decodeArtifactVersionRow(dbPath, row)),
      ),

    listArtifactVersionsForChat: (chatId: string): ReadonlyArray<StudioArtifactVersion> =>
      runOp("list_artifact_versions_for_chat", () =>
        db
          .prepare(
            `SELECT av.*
             FROM artifact_versions AS av
             INNER JOIN artifacts AS a ON a.artifact_id = av.artifact_id
             INNER JOIN chats AS c ON c.chat_id = a.chat_id
             WHERE a.chat_id = ? AND a.deleted_at IS NULL AND c.deleted_at IS NULL
             ORDER BY av.artifact_id ASC, av.version_number DESC`,
          )
          .all(chatId)
          .map((row) => decodeArtifactVersionRow(dbPath, row)),
      ),

    listScopeArtifactsWithChats: (
      limit = 500,
      filter: StudioPrivateFileFilter = "all",
    ): ReadonlyArray<ScopeArtifactWithChat> =>
      runOp("list_scope_artifacts_with_chats", () => {
        const safeLimit = clampSqlLimit(limit, 500, 1_000);
        if (safeLimit === 0) {
          return [];
        }
        const filterSql = sqlFilterClauseForPrivateFileFilter(filter, "a");
        const artifactRows = db
          .prepare(
            `SELECT a.*, c.title AS chat_title, c.status AS chat_status
               FROM artifacts AS a
               INNER JOIN chats AS c ON c.chat_id = a.chat_id
              WHERE a.deleted_at IS NULL
                AND c.deleted_at IS NULL
                AND ${filterSql}
              ORDER BY a.updated_at DESC
              LIMIT ?`,
          )
          .all(safeLimit);
        return hydrateScopeArtifactRows(artifactRows);
      }),

    listScopeArtifactsByIds: (
      artifactIds: ReadonlyArray<string>,
    ): ReadonlyArray<ScopeArtifactWithChat> =>
      runOp("list_scope_artifacts_by_ids", () => {
        const uniqueIds = Array.from(new Set(artifactIds)).filter((id) => id.length > 0);
        if (uniqueIds.length === 0) {
          return [];
        }
        const artifactRows: Array<SqlRow> = [];
        for (let i = 0; i < uniqueIds.length; i += versionLookupChunkSize) {
          const chunk = uniqueIds.slice(i, i + versionLookupChunkSize);
          const placeholders = chunk.map(() => "?").join(", ");
          const rows = db
            .prepare(
              `SELECT a.*, c.title AS chat_title, c.status AS chat_status
                 FROM artifacts AS a
                 INNER JOIN chats AS c ON c.chat_id = a.chat_id
                WHERE a.artifact_id IN (${placeholders})
                  AND a.deleted_at IS NULL
                  AND c.deleted_at IS NULL`,
            )
            .all(...chunk);
          artifactRows.push(...rows);
        }
        return hydrateScopeArtifactRows(artifactRows);
      }),

    listUnindexedArtifacts: (
      limit = 200,
      after?: UnindexedArtifactCursor,
    ): ReadonlyArray<UnindexedArtifactEntry> =>
      runOp("list_unindexed_artifacts", () => {
        const safeLimit = clampSqlLimit(limit, 200, 500);
        if (safeLimit === 0) {
          return [];
        }
        const rows =
          after === undefined
            ? db
                .prepare(
                  `SELECT a.*,
                          av.version_id AS v_version_id,
                          av.artifact_id AS v_artifact_id,
                          av.version_number AS v_version_number,
                          av.run_id AS v_run_id,
                          av.snapshot_path AS v_snapshot_path,
                          av.sha256 AS v_sha256,
                          av.size_bytes AS v_size_bytes,
                          av.pinned AS v_pinned,
                          av.created_at AS v_created_at
                     FROM artifacts AS a
                     INNER JOIN chats AS c ON c.chat_id = a.chat_id
                     INNER JOIN artifact_versions AS av ON av.version_id = a.latest_version_id
                    WHERE a.deleted_at IS NULL
                      AND c.deleted_at IS NULL
                      AND a.latest_version_id IS NOT NULL
                      AND NOT EXISTS (
                        SELECT 1 FROM artifact_search_fts AS fts WHERE fts.artifact_id = a.artifact_id
                      )
                    ORDER BY a.updated_at DESC, a.artifact_id ASC
                    LIMIT ?`,
                )
                .all(safeLimit)
            : db
                .prepare(
                  `SELECT a.*,
                          av.version_id AS v_version_id,
                          av.artifact_id AS v_artifact_id,
                          av.version_number AS v_version_number,
                          av.run_id AS v_run_id,
                          av.snapshot_path AS v_snapshot_path,
                          av.sha256 AS v_sha256,
                          av.size_bytes AS v_size_bytes,
                          av.pinned AS v_pinned,
                          av.created_at AS v_created_at
                     FROM artifacts AS a
                     INNER JOIN chats AS c ON c.chat_id = a.chat_id
                     INNER JOIN artifact_versions AS av ON av.version_id = a.latest_version_id
                    WHERE a.deleted_at IS NULL
                      AND c.deleted_at IS NULL
                      AND a.latest_version_id IS NOT NULL
                      AND (a.updated_at < ? OR (a.updated_at = ? AND a.artifact_id > ?))
                      AND NOT EXISTS (
                        SELECT 1 FROM artifact_search_fts AS fts WHERE fts.artifact_id = a.artifact_id
                      )
                    ORDER BY a.updated_at DESC, a.artifact_id ASC
                    LIMIT ?`,
                )
                .all(after.updatedAt, after.updatedAt, after.artifactId, safeLimit);
        return rows.map((row) => ({
          artifact: decodeArtifactRow(dbPath, row),
          latestVersion: decodeArtifactVersionRow(dbPath, {
            version_id: row.v_version_id ?? null,
            artifact_id: row.v_artifact_id ?? null,
            version_number: row.v_version_number ?? null,
            run_id: row.v_run_id ?? null,
            snapshot_path: row.v_snapshot_path ?? null,
            sha256: row.v_sha256 ?? null,
            size_bytes: row.v_size_bytes ?? null,
            pinned: row.v_pinned ?? null,
            created_at: row.v_created_at ?? null,
          }),
        }));
      }),

    indexArtifactSearch: (input: IndexArtifactSearchInput): void =>
      runOp("index_artifact_search", () =>
        inStudioTransaction(db, () => {
          // Refuse to write if the chat/artifact was deleted OR superseded by a newer version while indexing ran.
          const expectedVersionId = input.expectedVersionId ?? null;
          const active = db
            .prepare(
              `SELECT 1
                 FROM artifacts AS a
                 INNER JOIN chats AS c ON c.chat_id = a.chat_id
                WHERE a.artifact_id = ? AND a.chat_id = ?
                  AND a.deleted_at IS NULL AND c.deleted_at IS NULL
                  AND (? IS NULL OR a.latest_version_id = ?)`,
            )
            .get(input.artifactId, input.chatId, expectedVersionId, expectedVersionId);
          if (active === undefined) {
            return;
          }
          db.prepare("DELETE FROM artifact_search_fts WHERE artifact_id = ?").run(input.artifactId);
          db.prepare(
            `INSERT INTO artifact_search_fts (artifact_id, chat_id, display_name, relative_path, content)
             VALUES (?, ?, ?, ?, ?)`,
          ).run(
            input.artifactId,
            input.chatId,
            stripSearchSentinels(input.displayName),
            stripSearchSentinels(input.relativePath),
            stripSearchSentinels(input.content),
          );
        }),
      ),

    deleteArtifactSearchForChat: (chatId: string): void =>
      runOp("delete_artifact_search_for_chat", () => {
        db.prepare("DELETE FROM artifact_search_fts WHERE chat_id = ?").run(chatId);
      }),

    searchArtifacts: (
      query: string,
      limit = 50,
      filter: StudioPrivateFileFilter = "all",
    ): ReadonlyArray<ArtifactSearchHit> =>
      runOp("search_artifacts", () => {
        const sanitized = sanitizeFtsQuery(query);
        const safeLimit = clampSqlLimit(limit, 50, 500);
        if (sanitized === undefined || safeLimit === 0) {
          return [];
        }
        const filterSql = sqlFilterClauseForPrivateFileFilter(filter, "a");
        return db
          .prepare(
            `SELECT fts.artifact_id, fts.chat_id, fts.display_name, fts.relative_path,
                    snippet(artifact_search_fts, 4, ?, ?, '...', 18) AS snippet
             FROM artifact_search_fts AS fts
             INNER JOIN artifacts AS a ON a.artifact_id = fts.artifact_id
             INNER JOIN chats AS c ON c.chat_id = a.chat_id
             WHERE artifact_search_fts MATCH ?
               AND a.deleted_at IS NULL
               AND c.deleted_at IS NULL
               AND ${filterSql}
             ORDER BY bm25(artifact_search_fts)
             LIMIT ?`,
          )
          .all(studioSnippetOpenSentinel, studioSnippetCloseSentinel, sanitized, safeLimit)
          .map((row) => ({
            artifactId: readTextColumn(dbPath, row.artifact_id, "corrupt_fts_artifact_id"),
            chatId: readTextColumn(dbPath, row.chat_id, "corrupt_fts_chat_id"),
            displayName: readTextColumn(dbPath, row.display_name, "corrupt_fts_display_name"),
            relativePath: readTextColumn(dbPath, row.relative_path, "corrupt_fts_relative_path"),
            snippet: typeof row.snippet === "string" ? row.snippet : "",
          }));
      }),
  };
};
