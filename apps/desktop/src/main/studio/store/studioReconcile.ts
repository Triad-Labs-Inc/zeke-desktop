import { studioUserStopErrorCode } from "@zeke/shared/studioState";
import type { DatabaseSync } from "node:sqlite";
import {
  inStudioTransaction,
  nonTerminalApprovalSql,
  nonTerminalRunSql,
  nowIso,
  readTextColumn,
} from "./studioRows.ts";
import { cutOffRunsSql } from "./studioHeldRunOps.ts";
import type { SettledRunMessages } from "./studioThreadMessageOps.ts";
import { assertIsoTimestamp } from "./studioValidation.ts";

/**
 * Startup crash-reconciliation pass for one scoped Studio SQLite database.
 *
 * Runs once per scope on first open (before any run dispatch): interrupts
 * stale nonterminal runs, recovers & compacts unfinalized assistant messages
 * from `message_chunks`, orphans unsettled approvals (preserving recorded
 * decisions), and idles `warm`/`busy` provider sessions (preserving
 * `native_session_ref`). Messages taken by a run whose agent never got them are
 * given back as when a run ends (`studioThreadMessageOps.ts`), and sub-threads
 * report what they had not (`studioReportOps.ts`). A run that waits for its
 * account's limit stays queued (`studioHeldRunOps.ts`), except on Antigravity,
 * which never goes on without the person (`mayWake`). A call to a connected app
 * that was under way may or may not have happened, one the person was still
 * asked about never left, and the activity says which
 * (`studioConnectionOps.ts`).
 */

export interface StartupReconciliationReport {
  readonly interruptedRunIds: ReadonlyArray<string>;
  readonly recoveredMessageIds: ReadonlyArray<string>;
  readonly orphanedApprovalIds: ReadonlyArray<string>;
  readonly idledSessionIds: ReadonlyArray<string>;
  /** Messages between threads that wait to be delivered again. */
  readonly releasedThreadMessageIds: ReadonlyArray<string>;
  /** Messages an unstarted run held that went with a run somebody stopped on purpose. */
  readonly cancelledThreadMessageIds: ReadonlyArray<string>;
  /** Questions no thread will answer any more, now for the person. */
  readonly questionForPersonIds: ReadonlyArray<string>;
}

export const makeReconcileOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly readChunksText: (messageId: string) => string;
  readonly settleEndedRunsInTx: () => SettledRunMessages;
  readonly saveAllDueReportsInTx: (at: string) => unknown;
  readonly reconcileConnectionActivityInTx: (at: string) => void;
}) => {
  const { db, dbPath, runOp, readChunksText, settleEndedRunsInTx } = args;

  const forgetHeldRunsStmt = db.prepare(
    `DELETE FROM held_runs
      WHERE provider = 'antigravity'
         OR run_id NOT IN (
           SELECT r.run_id FROM runs r JOIN chats c ON c.chat_id = r.chat_id
            WHERE r.status = 'queued' AND c.status = 'active' AND c.deleted_at IS NULL
           UNION SELECT r.run_id ${cutOffRunsSql}
         )`,
  );
  // A run that was being stopped is stopped: nobody has to go on with it.
  const interruptRunsStmt = db.prepare(
    `UPDATE runs
        SET status = CASE status WHEN 'cancelling' THEN 'cancelled' ELSE 'interrupted' END,
            finished_at = COALESCE(finished_at, ?),
            error_code = COALESCE(
              error_code,
              CASE status WHEN 'cancelling' THEN '${studioUserStopErrorCode}' ELSE 'app_restarted' END
            )
      WHERE status IN (${nonTerminalRunSql}) AND run_id NOT IN (SELECT run_id FROM held_runs)
      RETURNING run_id`,
  );

  const selectUnfinalizedMessagesStmt = db.prepare(
    `SELECT message_id, content
       FROM messages
      WHERE role = 'assistant' AND finalized = 0
      ORDER BY seq ASC, message_id ASC`,
  );

  const finalizeMessageStmt = db.prepare(
    "UPDATE messages SET content = ?, finalized = 1, updated_at = ? WHERE message_id = ?",
  );

  const deleteMessageChunksStmt = db.prepare("DELETE FROM message_chunks WHERE message_id = ?");

  const deleteFinalizedChunksStmt = db.prepare(
    `DELETE FROM message_chunks
      WHERE EXISTS (
        SELECT 1 FROM messages m
         WHERE m.message_id = message_chunks.message_id
           AND m.finalized = 1
      )`,
  );

  const orphanApprovalsStmt = db.prepare(
    `UPDATE approvals
        SET status = 'orphaned',
            settled_at = COALESCE(settled_at, ?)
      WHERE status IN (${nonTerminalApprovalSql})
      RETURNING approval_id`,
  );

  const idleSessionsStmt = db.prepare(
    `UPDATE provider_sessions
        SET status = 'idle',
            updated_at = ?
      WHERE status IN ('warm', 'busy')
      RETURNING provider_session_id`,
  );

  return {
    reconcileStartup: (now = nowIso()): StartupReconciliationReport =>
      runOp("reconcile_startup", () => {
        assertIsoTimestamp("run", "at", now);
        return inStudioTransaction(db, () => {
          forgetHeldRunsStmt.run();
          const interruptedRunIds = interruptRunsStmt
            .all(now)
            .map((row) => readTextColumn(dbPath, row.run_id, "corrupt_run_id"));

          const recoveredMessageIds: Array<string> = [];
          for (const row of selectUnfinalizedMessagesStmt.all()) {
            const messageId = readTextColumn(dbPath, row.message_id, "corrupt_message_id");
            const existingContent = readTextColumn(dbPath, row.content, "corrupt_message_content");
            finalizeMessageStmt.run(
              `${existingContent}${readChunksText(messageId)}`,
              now,
              messageId,
            );
            deleteMessageChunksStmt.run(messageId);
            recoveredMessageIds.push(messageId);
          }

          // Compact any leftover chunks belonging to already-finalized messages (e.g. from v1).
          deleteFinalizedChunksStmt.run();

          // Preserves any recorded `decision`, `decided_at`, and `decision_note`.
          const orphanedApprovalIds = orphanApprovalsStmt
            .all(now)
            .map((row) => readTextColumn(dbPath, row.approval_id, "corrupt_approval_id"));

          // Preserves `native_session_ref` for later session resume.
          const idledSessionIds = idleSessionsStmt
            .all(now)
            .map((row) =>
              readTextColumn(dbPath, row.provider_session_id, "corrupt_provider_session_id"),
            );

          // Also for a run that ended just before the app did.
          const { returnedThreadMessages: returned, questionsForPerson } = settleEndedRunsInTx();
          args.saveAllDueReportsInTx(now);
          args.reconcileConnectionActivityInTx(now);

          return {
            interruptedRunIds,
            recoveredMessageIds,
            orphanedApprovalIds,
            idledSessionIds,
            releasedThreadMessageIds: returned
              .filter((message) => message.state === "pending" && message.toChatId !== null)
              .map((message) => message.id),
            cancelledThreadMessageIds: returned
              .filter((message) => message.state === "cancelled")
              .map((message) => message.id),
            questionForPersonIds: questionsForPerson.map((message) => message.id),
          };
        });
      }),
  };
};
