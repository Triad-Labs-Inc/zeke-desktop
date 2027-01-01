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
  type StudioProvider,
  type StudioProviderSession,
  type StudioProviderSessionStatus,
  type StudioRunStatus,
} from "@zeke/shared";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  decodeApprovalRow,
  decodeProviderSessionRow,
  inStudioTransaction,
  isOpenApprovalSql,
  nowIso,
  readTextColumn,
  requireRow,
} from "./studioRows.ts";
import { StudioInvalidTransitionError, StudioNotFoundError } from "./studioStoreErrors.ts";
import {
  assertBoundedString,
  assertGuard,
  assertIsoTimestamp,
  assertNonEmptyId,
  assertNullableBoundedString,
  assertNullableRecord,
  assertOptionalId,
  assertOptionalIsoTimestamp,
  assertOptionalNonNegativeInt,
  isStudioApprovalDecision,
  isStudioApprovalKind,
  isStudioProvider,
  isStudioProviderSessionStatus,
  stringifyJsonInput,
} from "./studioValidation.ts";

/**
 * Dual-lifetime approval and provider-session operations for one scoped
 * Studio SQLite database.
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

export interface ListApprovalsFilter {
  readonly runId?: string;
  readonly chatId?: string;
  readonly pendingOnly?: boolean;
}

export interface DecideApprovalInput {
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
  readonly accountFingerprint?: string | null;
  readonly credentialGeneration?: number;
  readonly status: StudioProviderSessionStatus;
  /** The folder the session was bound in; `undefined` keeps what an existing row has. */
  readonly workDir?: string | null;
  readonly at?: string;
}

export interface RetireProviderSessionsFilter {
  readonly provider: StudioProvider;
  /** `undefined` matches all profiles; `null` matches default profile (`config_dir IS NULL`). */
  readonly configDir?: string | null;
  readonly belowCredentialGeneration?: number;
  readonly at?: string;
}

const approvalLifecycleOf = (approval: StudioApproval): ApprovalLifecycleState => ({
  status: approval.status,
  decision: approval.decision,
  decidedAt: approval.decidedAt,
  settledAt: approval.settledAt,
  decisionNote: approval.decisionNote,
});

export const makeApprovalOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly hasChat: (chatId: string) => boolean;
  readonly runSummaryOf: (
    runId: string,
  ) => { readonly chatId: string; readonly status: StudioRunStatus } | undefined;
}) => {
  const { db, dbPath, runOp, hasChat, runSummaryOf } = args;

  const selectApprovalStmt = db.prepare("SELECT * FROM approvals WHERE approval_id = ?");
  const insertApprovalStmt = db.prepare(
    `INSERT INTO approvals (
       approval_id, run_id, chat_id, kind, title, plain_summary, technical_details_json,
       target_path, status, decision, decision_note, requested_at, decided_at, settled_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL, NULL)
     RETURNING *`,
  );
  const updateApprovalStmt = db.prepare(
    `UPDATE approvals
        SET status = ?, decision = ?, decision_note = ?, decided_at = ?, settled_at = ?
      WHERE approval_id = ?
      RETURNING *`,
  );
  const selectSessionStmt = db.prepare(
    "SELECT * FROM provider_sessions WHERE provider_session_id = ?",
  );
  const insertSessionStmt = db.prepare(
    `INSERT INTO provider_sessions (
       provider_session_id, chat_id, provider, provider_instance_id,
       native_session_ref, config_dir, account_fingerprint, credential_generation, status,
       created_at, updated_at, last_used_at, work_dir
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
  );
  const updateSessionStmt = db.prepare(
    `UPDATE provider_sessions
        SET native_session_ref = ?,
            config_dir = ?,
            account_fingerprint = ?,
            credential_generation = ?,
            status = ?,
            updated_at = ?,
            last_used_at = ?,
            work_dir = ?
      WHERE provider_session_id = ?
      RETURNING *`,
  );
  const listSessionsForChatStmt = db.prepare(
    "SELECT * FROM provider_sessions WHERE chat_id = ? ORDER BY updated_at DESC, rowid DESC",
  );

  const getApprovalSync = (approvalId: string): StudioApproval | undefined => {
    const row = selectApprovalStmt.get(approvalId);
    return row === undefined ? undefined : decodeApprovalRow(dbPath, row);
  };

  const applyApprovalTransition = (
    operation: string,
    approvalId: string,
    at: string,
    transform: (state: ApprovalLifecycleState) => ApprovalTransitionResult,
  ): StudioApproval =>
    runOp(operation, () => {
      assertNonEmptyId("approval", "approvalId", approvalId);
      assertIsoTimestamp("approval", "at", at);
      return inStudioTransaction(db, () => {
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
        const row = updateApprovalStmt.get(
          next.state.status,
          next.state.decision,
          next.state.decisionNote,
          next.state.decidedAt,
          next.state.settledAt,
          approvalId,
        );
        return decodeApprovalRow(dbPath, requireRow(dbPath, row, "missing_approval_after_update"));
      });
    });

  return {
    createApproval: (input: CreateApprovalInput): StudioApproval =>
      runOp("create_approval", () => {
        assertOptionalId("approval", "approvalId", input.approvalId);
        assertNonEmptyId("approval", "runId", input.runId);
        assertGuard("approval", "kind", "invalid_approval_kind", isStudioApprovalKind, input.kind);
        assertBoundedString("approval", "title", input.title, 1, 500);
        assertNullableRecord("approval", "technicalDetails", input.technicalDetails);
        assertOptionalIsoTimestamp("approval", "requestedAt", input.requestedAt);
        const technicalDetailsJson =
          input.technicalDetails === undefined || input.technicalDetails === null
            ? null
            : stringifyJsonInput("approval", "technicalDetails", input.technicalDetails);
        return inStudioTransaction(db, () => {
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
          const row = insertApprovalStmt.get(
            approvalId,
            input.runId,
            run.chatId,
            input.kind,
            input.title,
            input.plainSummary,
            technicalDetailsJson,
            input.targetPath ?? null,
            requestedAt,
          );
          return decodeApprovalRow(
            dbPath,
            requireRow(dbPath, row, "missing_approval_after_insert"),
          );
        });
      }),

    getApproval: (approvalId: string): StudioApproval | undefined =>
      runOp("get_approval", () => getApprovalSync(approvalId)),

    listApprovals: (filter?: ListApprovalsFilter): ReadonlyArray<StudioApproval> =>
      runOp("list_approvals", () => {
        const conditions: Array<string> = [];
        const params: Array<string> = [];
        if (filter?.runId !== undefined) {
          conditions.push("run_id = ?");
          params.push(filter.runId);
        }
        if (filter?.chatId !== undefined) {
          conditions.push("chat_id = ?");
          params.push(filter.chatId);
        }
        if (filter?.pendingOnly) {
          conditions.push(isOpenApprovalSql("approvals"));
        }
        const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
        return db
          .prepare(`SELECT * FROM approvals ${where} ORDER BY requested_at ASC, approval_id ASC`)
          .all(...params)
          .map((row) => decodeApprovalRow(dbPath, row));
      }),

    decideApproval: ({
      approvalId,
      decision,
      decisionNote,
      decidedAt = nowIso(),
    }: DecideApprovalInput): StudioApproval => {
      assertGuard(
        "approval",
        "decision",
        "invalid_approval_decision",
        isStudioApprovalDecision,
        decision,
      );
      return applyApprovalTransition("decide_approval", approvalId, decidedAt, (state) =>
        decideApprovalState(state, decision, decidedAt, decisionNote),
      );
    },

    settleApproval: (approvalId: string, settledAt = nowIso()): StudioApproval =>
      applyApprovalTransition("settle_approval", approvalId, settledAt, (state) =>
        settleApprovalState(state, settledAt),
      ),

    orphanApproval: (approvalId: string, orphanedAt = nowIso()): StudioApproval =>
      applyApprovalTransition("orphan_approval", approvalId, orphanedAt, (state) =>
        orphanApprovalState(state, orphanedAt),
      ),

    cancelApproval: (approvalId: string, cancelledAt = nowIso()): StudioApproval =>
      applyApprovalTransition("cancel_approval", approvalId, cancelledAt, (state) =>
        cancelApprovalState(state, cancelledAt),
      ),

    expireApproval: (
      approvalId: string,
      note: string | null = null,
      expiredAt = nowIso(),
    ): StudioApproval =>
      applyApprovalTransition("expire_approval", approvalId, expiredAt, (state) =>
        expireApprovalState(state, expiredAt, note),
      ),

    upsertProviderSession: (input: UpsertProviderSessionInput): StudioProviderSession =>
      runOp("upsert_provider_session", () => {
        assertOptionalId("provider_session", "providerSessionId", input.providerSessionId);
        assertNonEmptyId("provider_session", "chatId", input.chatId);
        assertGuard(
          "provider_session",
          "provider",
          "invalid_provider",
          isStudioProvider,
          input.provider,
        );
        assertNonEmptyId("provider_session", "providerInstanceId", input.providerInstanceId);
        assertNullableBoundedString(
          "provider_session",
          "accountFingerprint",
          input.accountFingerprint,
          0,
          64,
        );
        assertNullableBoundedString("provider_session", "workDir", input.workDir, 1, 4_096);
        assertOptionalNonNegativeInt(
          "provider_session",
          "credentialGeneration",
          input.credentialGeneration,
        );
        assertGuard(
          "provider_session",
          "status",
          "invalid_provider_session_status",
          isStudioProviderSessionStatus,
          input.status,
        );
        assertOptionalIsoTimestamp("provider_session", "at", input.at);
        return inStudioTransaction(db, () => {
          const at = input.at ?? nowIso();
          const providerSessionId = input.providerSessionId ?? randomUUID();
          const existing = selectSessionStmt.get(providerSessionId);

          if (existing === undefined) {
            if (!hasChat(input.chatId)) {
              throw new StudioNotFoundError({ entity: "chat", id: input.chatId });
            }
            const row = insertSessionStmt.get(
              providerSessionId,
              input.chatId,
              input.provider,
              input.providerInstanceId,
              input.nativeSessionRef ?? null,
              input.configDir ?? null,
              input.accountFingerprint ?? null,
              input.credentialGeneration ?? 0,
              input.status,
              at,
              at,
              input.status === "busy" || input.status === "warm" ? at : null,
              input.workDir ?? null,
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
          const row = updateSessionStmt.get(
            input.nativeSessionRef === undefined
              ? decoded.nativeSessionRef
              : input.nativeSessionRef,
            input.configDir === undefined ? decoded.configDir : input.configDir,
            input.accountFingerprint === undefined
              ? (decoded.accountFingerprint ?? null)
              : input.accountFingerprint,
            input.credentialGeneration ?? decoded.credentialGeneration,
            input.status,
            at,
            input.status === "busy" || input.status === "warm" ? at : decoded.lastUsedAt,
            input.workDir === undefined ? (decoded.workDir ?? null) : input.workDir,
            providerSessionId,
          );
          return decodeProviderSessionRow(
            dbPath,
            requireRow(dbPath, row, "missing_provider_session_after_update"),
          );
        });
      }),

    getProviderSession: (providerSessionId: string): StudioProviderSession | undefined =>
      runOp("get_provider_session", () => {
        const row = selectSessionStmt.get(providerSessionId);
        return row === undefined ? undefined : decodeProviderSessionRow(dbPath, row);
      }),

    listProviderSessionsForChat: (chatId: string): ReadonlyArray<StudioProviderSession> =>
      runOp("list_provider_sessions_for_chat", () =>
        listSessionsForChatStmt.all(chatId).map((row) => decodeProviderSessionRow(dbPath, row)),
      ),

    retireProviderSessions: (filter: RetireProviderSessionsFilter): ReadonlyArray<string> =>
      runOp("retire_provider_sessions", () => {
        assertGuard(
          "provider_session",
          "provider",
          "invalid_provider",
          isStudioProvider,
          filter.provider,
        );
        assertOptionalNonNegativeInt(
          "provider_session",
          "belowCredentialGeneration",
          filter.belowCredentialGeneration,
        );
        assertOptionalIsoTimestamp("provider_session", "at", filter.at);
        return inStudioTransaction(db, () => {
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
          return db
            .prepare(
              `UPDATE provider_sessions
                  SET status = 'retired', updated_at = ?
                WHERE ${where}
                RETURNING provider_session_id`,
            )
            .all(at, ...params)
            .map((row) =>
              readTextColumn(dbPath, row.provider_session_id, "corrupt_provider_session_id"),
            );
        });
      }),
  };
};
