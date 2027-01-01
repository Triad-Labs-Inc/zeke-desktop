import {
  isTerminalRunStatus,
  type RunTarget,
  type StudioAttachmentRef,
  type StudioBoardAsk,
  type StudioChat,
  type StudioChatStatus,
  type StudioMessage,
  type StudioPlan,
  type StudioRun,
  type StudioRunOrigin,
  type StudioRunStatus,
  type StudioTerminalRunStatus,
  type StudioThreadMessage,
  transitionRunStatus,
} from "@zeke/shared";
import { studioUserStopErrorCode } from "@zeke/shared/studioState";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FinalizeAssistantMessageResult } from "./studioChatOps.ts";
import {
  computeStartRunRequestHash,
  decodeMessageRow,
  decodeRunEventRow,
  decodeRunRow,
  decodeRunStatus,
  inStudioTransaction,
  nonTerminalRunSql,
  nowIso,
  readTextColumn,
  requireRow,
  storedInstant,
} from "./studioRows.ts";
import type { DueReportsScope } from "./studioReportOps.ts";
import type { SettledRunMessages } from "./studioThreadMessageOps.ts";
import { makeSaveLimitOf, type SavedProviderLimit } from "./studioHeldRunOps.ts";
import {
  isCutOffSql,
  isTracelessRunSql,
  makeReadPausedRun,
  narrowsMode,
  mayLeavePausedWork,
} from "./studioThreadStates.ts";
import {
  StudioIdempotencyConflictError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
  StudioStoreCorruptError,
} from "./studioStoreErrors.ts";
import {
  assertAttachments,
  assertGuard,
  assertNonEmptyId,
  assertNullableId,
  assertNullableIsoTimestamp,
  assertOptionalId,
  assertOptionalIsoTimestamp,
  isRunTarget,
  isStudioChatStatus,
  isStudioPlan,
  isStudioRunOrigin,
  isStudioRunStatus,
  isStudioTerminalRunStatus,
} from "./studioValidation.ts";

/**
 * Run lifecycle, idempotent start, atomic completion + chunk compaction, and
 * run metadata updates for one scoped Studio SQLite database.
 */

/** A run event that keeps the `lastTarget` its message replaced, when it did. */
const replacedTargetEventKind = "replaced_target";

/**
 * How a run may have ended for its times to say how long it worked. One cut
 * off by a quit is ended only when the app comes back, maybe days later.
 */
export const studioMeasuredRunStatuses = ["completed", "failed", "cancelled"] as const;

export interface StartRunInput {
  readonly chatId: string;
  readonly clientRequestId: string;
  readonly prompt: string;
  readonly attachments?: ReadonlyArray<StudioAttachmentRef>;
  /** The private whiteboard it asks about: the run counts as at work there from now on. */
  readonly board?: StudioBoardAsk;
  readonly target: RunTarget;
  /**
   * Original caller-requested target used solely for `clientRequestId` idempotency
   * hashing when Main narrows `target.options.permissionMode` at admission time.
   */
  readonly requestTarget?: RunTarget;
  readonly origin?: StudioRunOrigin;
  readonly parentRunId?: string | null;
  readonly recoveryOfRunId?: string | null;
  readonly clearDraft?: boolean;
  /**
   * Leaves the model and permissions chosen for the thread's next message as
   * they are, for a run the person did not send.
   */
  readonly keepLastTarget?: boolean;
  readonly runId?: string;
  readonly userMessageId?: string;
  readonly createdAt?: string;
}

export interface StartRunResult {
  readonly run: StudioRun;
  readonly userMessage: StudioMessage;
  readonly replayed: boolean;
}

export interface TransitionRunInput {
  readonly runId: string;
  readonly to: StudioRunStatus;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
  readonly at?: string;
}

export interface FinishRunInput {
  readonly runId: string;
  readonly status: StudioTerminalRunStatus;
  readonly assistantContent?: string;
  readonly assistantMessageId?: string;
  readonly plan?: StudioPlan | null;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
  readonly chatStatus?: StudioChatStatus;
  /**
   * The run started, but the caller knows its agent never got the prompt (the
   * runner refused it, say). It counts as not started from then on: its
   * `startedAt` is cleared and the messages it took are given back. One that
   * never started gives them back without this.
   */
  readonly neverReachedAgent?: boolean;
  /** The limit that cut it off, kept for its work to wait by after a restart. */
  readonly limit?: SavedProviderLimit;
  readonly at?: string;
}

export interface FinishRunResult extends SettledRunMessages {
  readonly run: StudioRun;
  readonly assistantMessage: StudioMessage | null;
  readonly compactedChunkCount: number;
  /**
   * What sub-threads have to tell their parents now (`studioReportOps.ts`): this
   * thread, or one above it that waited only for this one.
   */
  readonly reports: ReadonlyArray<StudioThreadMessage>;
  /** Saved because this one no longer says that its thread was stopped (`keepStopOfInTx`). */
  readonly stoppedRun: StudioRun | null;
}

/**
 * Only a stop on purpose takes a run through `cancelling`, and neither the
 * runner confirming one nor its death on the way says so, so the row does: it
 * ends as stopped, never as interrupted or failed, which would ask for the
 * person or tell the thread above that something went wrong.
 */
const endOf = <Status extends StudioRunStatus>(
  from: StudioRunStatus,
  to: Status,
  given: string | null,
): { readonly status: Status | "cancelled"; readonly errorCode: string | null } =>
  from === "cancelling" && isTerminalRunStatus(to) && to !== "completed"
    ? { status: "cancelled", errorCode: studioUserStopErrorCode }
    : { status: to, errorCode: given };

/** Whether a message was stopped before its agent got anything. */
const isTakenBack = (run: StudioRun): boolean =>
  run.startedAt === null && run.errorCode === studioUserStopErrorCode;

export const makeRunOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly getChat: (chatId: string) => StudioChat | undefined;
  readonly getMessage: (messageId: string) => StudioMessage | undefined;
  readonly nextMessageSeq: (chatId: string) => number;
  readonly joinBoardInTx: (runId: string, fileId: string) => void;
  readonly saveDueReportsInTx: (
    scope: DueReportsScope,
    at: string,
  ) => ReadonlyArray<StudioThreadMessage>;
  readonly moveHeldBackInTx: (fromRunId: string, toRunId: string) => void;
  readonly settleRunInTx: (runId: string, neverReachedAgent: boolean) => SettledRunMessages;
  readonly closePassedQuestionsInTx: (runId: string) => void;
  readonly noteRunStartedInTx: (runId: string) => void;
  readonly personSpokeInTx: (chatId: string) => void;
  readonly handQuestionsToPersonInTx: (
    askedChatId: string,
    fromChatId: string | null,
  ) => ReadonlyArray<StudioThreadMessage>;
  readonly finalizeAssistantMessageInTx: (
    existing: StudioMessage,
    options: { readonly content?: string | undefined; readonly at: string },
  ) => FinalizeAssistantMessageResult;
  /** Called right after a save that `onThreadLimitsChanged` is about (`StudioStore.ts`). */
  readonly onThreadLimitsChanged: () => void;
}) => {
  const {
    db,
    dbPath,
    runOp,
    getChat,
    getMessage,
    nextMessageSeq,
    joinBoardInTx,
    saveDueReportsInTx,
    settleRunInTx,
    closePassedQuestionsInTx,
    handQuestionsToPersonInTx,
    finalizeAssistantMessageInTx,
  } = args;

  const selectRunStmt = db.prepare("SELECT * FROM runs WHERE run_id = ?");
  const selectRunSummaryStmt = db.prepare("SELECT chat_id, status FROM runs WHERE run_id = ?");
  const selectRunByClientReqStmt = db.prepare("SELECT * FROM runs WHERE client_request_id = ?");
  const listRunsStmt = db.prepare(
    `SELECT r.*
       FROM runs r
       LEFT JOIN messages m ON m.message_id = r.user_message_id
      WHERE r.chat_id = ?
      ORDER BY COALESCE(m.seq, 0) ASC, r.rowid ASC, r.created_at ASC, r.run_id ASC`,
  );
  const listActiveRunsStmt = db.prepare(
    `SELECT r.*
       FROM runs r
       LEFT JOIN messages m ON m.message_id = r.user_message_id
      WHERE r.status IN (${nonTerminalRunSql})
      ORDER BY COALESCE(m.seq, 0) ASC, r.rowid ASC, r.created_at ASC, r.run_id ASC`,
  );
  const readPausedRun = makeReadPausedRun({ db, dbPath });
  const saveLimitInTx = makeSaveLimitOf(db, isCutOffSql);
  const listLatestRunStatusByChatStmt = db.prepare(
    `SELECT chat_id, status
       FROM (
         SELECT r.chat_id,
                r.status,
                ROW_NUMBER() OVER (
                  PARTITION BY r.chat_id
                  ORDER BY COALESCE(m.seq, 0) DESC, r.rowid DESC, r.created_at DESC, r.run_id DESC
                ) AS rn
           FROM runs r
           LEFT JOIN messages m ON m.message_id = r.user_message_id
          WHERE NOT ${isTracelessRunSql("r")}
       )
      WHERE rn = 1`,
  );
  // Rounded for each run, as the same sum in JavaScript is (`workedMsOf`).
  const listWorkedMsByChatStmt = db.prepare(
    `SELECT chat_id,
            SUM(MAX(0, CAST(ROUND(
              (unixepoch(finished_at, 'subsec') - unixepoch(started_at, 'subsec')) * 1000
            ) AS INTEGER))) AS worked_ms
       FROM runs
      WHERE started_at IS NOT NULL AND finished_at IS NOT NULL
        AND status IN (${studioMeasuredRunStatuses.map((status) => `'${status}'`).join(", ")})
      GROUP BY chat_id
     HAVING worked_ms > 0`,
  );
  const insertUserMessageStmt = db.prepare(
    `INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, attachments_json, finalized, created_at, updated_at, board_json)
     VALUES (?, ?, ?, ?, 'user', ?, ?, 1, ?, ?, ?)
     RETURNING *`,
  );
  const insertRunStmt = db.prepare(
    `INSERT INTO runs (
       run_id, chat_id, user_message_id, assistant_message_id, client_request_id,
       request_hash, target_json, origin, parent_run_id, recovery_of_run_id,
       provider_session_id, status, plan_json, error_code, error_message,
       created_at, started_at, finished_at, suspended_at
     ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, 'queued', NULL, NULL, NULL, ?, NULL, NULL, NULL)
     RETURNING *`,
  );
  const updateChatOnStartStmt = db.prepare(
    "UPDATE chats SET last_target_json = ?, draft_text = ?, updated_at = ? WHERE chat_id = ?",
  );
  const transitionRunStmt = db.prepare(
    `UPDATE runs
        SET status = ?, started_at = ?, finished_at = ?, error_code = ?, error_message = ?
      WHERE run_id = ?
      RETURNING *`,
  );
  const insertFinalizedAssistantMsgStmt = db.prepare(
    `INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, attachments_json, finalized, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'assistant', ?, '[]', 1, ?, ?)
     RETURNING *`,
  );
  const finishRunStmt = db.prepare(
    `UPDATE runs
        SET status = ?,
            assistant_message_id = ?,
            plan_json = ?,
            error_code = ?,
            error_message = ?,
            finished_at = ?
      WHERE run_id = ?
      RETURNING *`,
  );
  const updateChatOnFinishStmt = db.prepare(
    `UPDATE chats
        SET updated_at = ?,
            status = COALESCE(?, status)
      WHERE chat_id = ?`,
  );
  const updateRunPlanStmt = db.prepare(
    "UPDATE runs SET plan_json = ? WHERE run_id = ? RETURNING *",
  );
  const updateRunTargetStmt = db.prepare(
    "UPDATE runs SET target_json = ? WHERE run_id = ? RETURNING *",
  );
  const selectLatestRunIdForChatStmt = db.prepare(
    `SELECT r.run_id
       FROM runs r
       LEFT JOIN messages m ON m.message_id = r.user_message_id
      WHERE r.chat_id = ?
      ORDER BY COALESCE(m.seq, 0) DESC, r.rowid DESC, r.created_at DESC, r.run_id DESC
      LIMIT 1`,
  );
  const updateChatLastTargetStmt = db.prepare(
    "UPDATE chats SET last_target_json = ? WHERE chat_id = ?",
  );
  const updateRunSuspendedAtStmt = db.prepare(
    "UPDATE runs SET suspended_at = ? WHERE run_id = ? RETURNING *",
  );
  const selectSessionChatStmt = db.prepare(
    "SELECT chat_id FROM provider_sessions WHERE provider_session_id = ?",
  );
  const bindRunSessionStmt = db.prepare(
    "UPDATE runs SET provider_session_id = ? WHERE run_id = ? RETURNING *",
  );

  const insertReplacedTargetStmt = db.prepare(
    `INSERT INTO run_events (event_id, run_id, seq, kind, payload_json, created_at)
     VALUES (?, ?, 0, '${replacedTargetEventKind}', ?, ?)`,
  );
  const selectReplacedTargetStmt = db.prepare(
    `SELECT * FROM run_events WHERE run_id = ? AND kind = '${replacedTargetEventKind}'`,
  );
  // One the same Stop ends in the queue says nothing either.
  const selectWentOnSinceStmt = db.prepare(
    `SELECT 1 FROM runs since
      WHERE since.chat_id = ?1 AND since.rowid > (SELECT rowid FROM runs WHERE run_id = ?2)
        AND NOT ${isTracelessRunSql("since")}
        AND NOT (since.status = 'cancelling' AND since.started_at IS NULL)
      LIMIT 1`,
  );
  const listSentRunsStmt = db.prepare(
    `SELECT r.*
       FROM runs r JOIN messages m ON m.message_id = r.user_message_id
      WHERE r.chat_id = ? AND r.origin <> 'delegation'
      ORDER BY m.seq ASC`,
  );

  /** What the chat's `lastTarget` was before a run's message replaced it. */
  const targetBefore = (run: StudioRun): RunTarget | null => {
    const row = selectReplacedTargetStmt.get(run.runId);
    const payload = row === undefined ? run.target : decodeRunEventRow(dbPath, row).payload;
    return isRunTarget(payload) ? payload : null;
  };

  const listSentRuns = (chatId: string): ReadonlyArray<StudioRun> =>
    listSentRunsStmt.all(chatId).map((row) => decodeRunRow(dbPath, row));

  /**
   * A message stopped before its agent got anything was taken back, and leaves
   * the chat with the model and access of the last message that stands, as they
   * are now: they may have been narrowed since. Without one, with several taken
   * back in any order, it is what stood before the first of them. Says whether
   * that is a narrower mode.
   */
  const undoTakenBackTargetInTx = (run: StudioRun): boolean => {
    if (!isTakenBack(run)) return false;
    const sent = listSentRuns(run.chatId);
    const lastStanding = sent.findLastIndex((each) => !isTakenBack(each));
    const at = sent.findIndex(({ runId }) => runId === run.runId);
    const first = sent[lastStanding + 1];
    if (at <= lastStanding || first === undefined) return false;
    const before = sent[lastStanding]?.target ?? targetBefore(first);
    const replaced = getChat(run.chatId)?.lastTarget ?? null;
    updateChatLastTargetStmt.run(before === null ? null : JSON.stringify(before), run.chatId);
    return narrowsMode(replaced, before);
  };

  const getRunSync = (runId: string): StudioRun | undefined => {
    const row = selectRunStmt.get(runId);
    return row === undefined ? undefined : decodeRunRow(dbPath, row);
  };

  const runSummaryOf = (
    runId: string,
  ): { readonly chatId: string; readonly status: StudioRunStatus } | undefined => {
    const row = selectRunSummaryStmt.get(runId);
    if (row === undefined) {
      return undefined;
    }
    return {
      chatId: readTextColumn(dbPath, row.chat_id, "corrupt_run_chat_id"),
      status: decodeRunStatus(dbPath, row.status),
    };
  };

  const resolveFinishAssistantMessage = (
    existing: StudioRun,
    input: FinishRunInput,
    at: string,
  ): {
    readonly assistantMessage: StudioMessage | null;
    readonly nextAssistantMessageId: string | null;
    readonly compactedChunkCount: number;
  } => {
    if (existing.assistantMessageId !== null) {
      const existingMsg = getMessage(existing.assistantMessageId);
      if (existingMsg === undefined) {
        throw new StudioStoreCorruptError({ dbPath, reason: "dangling_assistant_message" });
      }
      const finalized = finalizeAssistantMessageInTx(existingMsg, {
        content: input.assistantContent,
        at,
      });
      return {
        assistantMessage: finalized.message,
        nextAssistantMessageId: existing.assistantMessageId,
        compactedChunkCount: finalized.compactedChunkCount,
      };
    }
    if (input.assistantContent === undefined) {
      return { assistantMessage: null, nextAssistantMessageId: null, compactedChunkCount: 0 };
    }
    const messageId = input.assistantMessageId ?? randomUUID();
    const msgRow = insertFinalizedAssistantMsgStmt.get(
      messageId,
      existing.chatId,
      nextMessageSeq(existing.chatId),
      existing.runId,
      input.assistantContent,
      at,
      at,
    );
    return {
      assistantMessage: decodeMessageRow(
        dbPath,
        requireRow(dbPath, msgRow, "missing_message_after_finish_insert"),
      ),
      nextAssistantMessageId: messageId,
      compactedChunkCount: 0,
    };
  };

  /**
   * Gives a thread that rests, but whose work goes on elsewhere, a run that is
   * stopped already: what stands after it is that somebody stopped the thread.
   */
  const recordStoppedRunInTx = (chatId: string, target: RunTarget, at: string): StudioRun => {
    const runId = randomUUID();
    const userMessageId = randomUUID();
    const targetJson = JSON.stringify(target);
    const origin = "delegation";
    insertUserMessageStmt.get(
      userMessageId,
      chatId,
      nextMessageSeq(chatId),
      runId,
      "",
      "[]",
      at,
      at,
      null,
    );
    const requestHash = computeStartRunRequestHash({
      chatId,
      prompt: "",
      attachments: [],
      target,
      origin,
      parentRunId: null,
      recoveryOfRunId: null,
    });
    insertRunStmt.get(
      runId,
      chatId,
      userMessageId,
      `stopped:${runId}`,
      requestHash,
      targetJson,
      origin,
      null,
      null,
      at,
    );
    const row = finishRunStmt.get(
      "cancelled",
      null,
      null,
      studioUserStopErrorCode,
      null,
      at,
      runId,
    );
    return decodeRunRow(dbPath, requireRow(dbPath, row, "missing_run_after_insert"));
  };

  /**
   * A run that was at work when its thread was stopped says so for the thread. When its agent
   * turns out never to have had it, it leaves no trace, so another run says it from here on,
   * unless the person's next message says how it went on. A Stop, unlike a single run's
   * cancellation, notes when it came (`finishedAt`).
   */
  const keepStopOfInTx = (before: StudioRun, ended: StudioRun): StudioRun | null => {
    const { chatId, runId } = ended;
    const stoppedAt = before.status === "cancelling" ? before.finishedAt : null;
    if (stoppedAt === null || before.startedAt === null) return null;
    if (ended.origin === "delegation" || !isTakenBack(ended)) return null;
    const chat = getChat(chatId);
    if (chat === undefined || chat.parentChatId === null || chat.status === "archived") return null;
    if (selectWentOnSinceStmt.get(chatId, runId) !== undefined) return null;
    const recorded = recordStoppedRunInTx(chatId, chat.lastTarget ?? ended.target, stoppedAt);
    args.moveHeldBackInTx(runId, recorded.runId);
    return recorded;
  };

  return {
    helpers: {
      getRun: getRunSync,
      runSummaryOf,

      recordStoppedRunInTx,
    },

    ops: {
      startRun: (input: StartRunInput): StartRunResult =>
        runOp("start_run", () => {
          assertNonEmptyId("run", "chatId", input.chatId);
          assertNonEmptyId("run", "clientRequestId", input.clientRequestId);
          assertOptionalId("run", "runId", input.runId);
          assertOptionalId("run", "userMessageId", input.userMessageId);
          assertNullableId("run", "parentRunId", input.parentRunId);
          assertNullableId("run", "recoveryOfRunId", input.recoveryOfRunId);
          assertOptionalIsoTimestamp("run", "createdAt", input.createdAt);
          assertGuard("run", "target", "invalid_run_target", isRunTarget, input.target);
          if (input.origin !== undefined) {
            assertGuard("run", "origin", "invalid_run_origin", isStudioRunOrigin, input.origin);
          }
          if (input.attachments !== undefined) {
            assertAttachments("run", "attachments", input.attachments);
          }
          let isNarrowed = false;
          const started = inStudioTransaction(db, () => {
            const attachments = input.attachments ?? [];
            const origin = input.origin ?? "studio";
            const parentRunId = input.parentRunId ?? null;
            const recoveryOfRunId = input.recoveryOfRunId ?? null;
            const requestHash = computeStartRunRequestHash({
              chatId: input.chatId,
              prompt: input.prompt,
              attachments,
              target: input.requestTarget ?? input.target,
              origin,
              parentRunId,
              recoveryOfRunId,
              ...(input.board === undefined ? {} : { board: input.board }),
            });

            const existingRunRow = selectRunByClientReqStmt.get(input.clientRequestId);
            if (existingRunRow !== undefined) {
              const existingRun = decodeRunRow(dbPath, existingRunRow);
              if (existingRun.requestHash !== requestHash) {
                throw new StudioIdempotencyConflictError({
                  clientRequestId: input.clientRequestId,
                });
              }
              const userMessage = getMessage(existingRun.userMessageId);
              if (userMessage === undefined) {
                throw new StudioStoreCorruptError({
                  dbPath,
                  reason: "dangling_run_user_message",
                });
              }
              return { run: existingRun, userMessage, replayed: true };
            }

            const chat = getChat(input.chatId);
            if (chat === undefined || chat.deletedAt !== null) {
              throw new StudioNotFoundError({ entity: "chat", id: input.chatId });
            }
            if (parentRunId !== null && runSummaryOf(parentRunId) === undefined) {
              throw new StudioNotFoundError({ entity: "run", id: parentRunId });
            }
            if (recoveryOfRunId !== null && runSummaryOf(recoveryOfRunId) === undefined) {
              throw new StudioNotFoundError({ entity: "run", id: recoveryOfRunId });
            }

            const createdAt = storedInstant(input.createdAt);
            const runId = input.runId ?? randomUUID();
            const userMessageId = input.userMessageId ?? randomUUID();
            const targetJson = JSON.stringify(input.target);

            const messageRow = insertUserMessageStmt.get(
              userMessageId,
              input.chatId,
              nextMessageSeq(input.chatId),
              runId,
              input.prompt,
              JSON.stringify(attachments),
              createdAt,
              createdAt,
              input.board === undefined ? null : JSON.stringify(input.board),
            );
            const runRow = insertRunStmt.get(
              runId,
              input.chatId,
              userMessageId,
              input.clientRequestId,
              requestHash,
              targetJson,
              origin,
              parentRunId,
              recoveryOfRunId,
              createdAt,
            );
            // In the transaction that saves it, so a crash never counts one without the other.
            if (origin === "studio") args.personSpokeInTx(input.chatId);
            if (input.board !== undefined) joinBoardInTx(runId, input.board.fileId);
            const replaced = JSON.stringify(chat.lastTarget);
            if (origin !== "delegation" && replaced !== targetJson) {
              insertReplacedTargetStmt.run(randomUUID(), runId, replaced, createdAt);
            }
            const lastTarget =
              input.keepLastTarget === true && chat.lastTarget !== null
                ? chat.lastTarget
                : input.target;
            isNarrowed = narrowsMode(chat.lastTarget, lastTarget);
            updateChatOnStartStmt.run(
              JSON.stringify(lastTarget),
              input.clearDraft ? "" : chat.draftText,
              createdAt,
              input.chatId,
            );

            return {
              run: decodeRunRow(dbPath, requireRow(dbPath, runRow, "missing_run_after_insert")),
              userMessage: decodeMessageRow(
                dbPath,
                requireRow(dbPath, messageRow, "missing_message_after_insert"),
              ),
              replayed: false,
            };
          });
          if (isNarrowed) args.onThreadLimitsChanged();
          return started;
        }),

      getRun: (runId: string): StudioRun | undefined => runOp("get_run", () => getRunSync(runId)),

      listRuns: (chatId: string): ReadonlyArray<StudioRun> =>
        runOp("list_runs", () => listRunsStmt.all(chatId).map((row) => decodeRunRow(dbPath, row))),

      listActiveRuns: (): ReadonlyArray<StudioRun> =>
        runOp("list_active_runs", () =>
          listActiveRunsStmt.all().map((row) => decodeRunRow(dbPath, row)),
        ),

      listLatestRunStatusByChat: (): ReadonlyMap<string, StudioRunStatus> =>
        runOp("list_latest_run_status_by_chat", () => {
          const result = new Map<string, StudioRunStatus>();
          for (const row of listLatestRunStatusByChatStmt.all()) {
            const chatId = readTextColumn(dbPath, row.chat_id, "corrupt_run_chat_id");
            const status = decodeRunStatus(dbPath, row.status);
            const paused = mayLeavePausedWork(status) ? readPausedRun(chatId) : null;
            result.set(chatId, paused?.status ?? status);
          }
          return result;
        }),

      /** How long each chat's ended runs worked, together; a chat where none did has no entry. */
      listWorkedMsByChat: (): ReadonlyMap<string, number> =>
        runOp(
          "list_worked_ms_by_chat",
          () =>
            new Map(
              listWorkedMsByChatStmt
                .all()
                .map((row) => [
                  readTextColumn(dbPath, row.chat_id, "corrupt_run_chat_id"),
                  Number(row.worked_ms),
                ]),
            ),
        ),

      /**
       * What a chat was made to run on, before any message chose something
       * else; its `lastTarget` while nobody has sent one.
       */
      getMadeWithTarget: (chatId: string): RunTarget | null =>
        runOp("get_made_with_target", () => {
          const [first] = listSentRuns(chatId);
          return first === undefined ? (getChat(chatId)?.lastTarget ?? null) : targetBefore(first);
        }),

      transitionRun: (input: TransitionRunInput): StudioRun =>
        runOp("transition_run", () => {
          assertNonEmptyId("run", "runId", input.runId);
          assertGuard("run", "to", "invalid_run_status", isStudioRunStatus, input.to);
          assertOptionalIsoTimestamp("run", "at", input.at);
          return inStudioTransaction(db, () => {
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
            const end = endOf(
              existing.status,
              input.to,
              input.errorCode === undefined ? existing.errorCode : input.errorCode,
            );
            const row = transitionRunStmt.get(
              end.status,
              startedAt,
              finishedAt,
              end.errorCode,
              input.errorMessage === undefined ? existing.errorMessage : input.errorMessage,
              input.runId,
            );
            if (existing.startedAt === null && startedAt !== null) {
              args.noteRunStartedInTx(input.runId);
            }
            if (input.to === "running") {
              closePassedQuestionsInTx(input.runId);
            }
            if (isTerminalRunStatus(input.to)) {
              settleRunInTx(input.runId, false);
            }
            return decodeRunRow(dbPath, requireRow(dbPath, row, "missing_run_after_update"));
          });
        }),

      /**
       * Atomically commits terminal run status, creates or finalizes the
       * assistant message, compacts temporary `message_chunks`, and updates the
       * chat in one SQLite transaction.
       */
      finishRun: (input: FinishRunInput): FinishRunResult =>
        runOp("finish_run", () => {
          assertNonEmptyId("run", "runId", input.runId);
          assertGuard(
            "run",
            "status",
            "invalid_terminal_run_status",
            isStudioTerminalRunStatus,
            input.status,
          );
          assertOptionalId("run", "assistantMessageId", input.assistantMessageId);
          assertOptionalIsoTimestamp("run", "at", input.at);
          if (input.plan !== undefined && input.plan !== null) {
            assertGuard("run", "plan", "invalid_plan", isStudioPlan, input.plan);
          }
          if (input.chatStatus !== undefined) {
            assertGuard(
              "run",
              "chatStatus",
              "invalid_chat_status",
              isStudioChatStatus,
              input.chatStatus,
            );
          }
          let isNarrowed = false;
          const finished = inStudioTransaction(db, () => {
            const existing = getRunSync(input.runId);
            if (existing === undefined) {
              throw new StudioNotFoundError({ entity: "run", id: input.runId });
            }
            const transition = transitionRunStatus(existing.status, input.status);
            if (!transition.ok) {
              throw new StudioInvalidTransitionError({
                entity: "run",
                id: input.runId,
                from: transition.from,
                to: transition.to,
                reason: transition.reason,
              });
            }

            const at = input.at ?? nowIso();
            const { assistantMessage, nextAssistantMessageId, compactedChunkCount } =
              resolveFinishAssistantMessage(existing, input, at);
            const nextPlan = input.plan === undefined ? existing.plan : input.plan;
            const planJson = nextPlan === null ? null : JSON.stringify(nextPlan);

            const end = endOf(
              existing.status,
              input.status,
              input.errorCode === undefined ? existing.errorCode : input.errorCode,
            );
            finishRunStmt.get(
              end.status,
              nextAssistantMessageId,
              planJson,
              end.errorCode,
              input.errorMessage === undefined ? existing.errorMessage : input.errorMessage,
              existing.finishedAt ?? at,
              input.runId,
            );
            if (input.limit !== undefined) saveLimitInTx(input.runId, input.limit);
            updateChatOnFinishStmt.run(at, input.chatStatus ?? null, existing.chatId);
            if (input.status === "completed") {
              closePassedQuestionsInTx(input.runId);
            }
            const settled = settleRunInTx(input.runId, input.neverReachedAgent === true);
            const run = decodeRunRow(
              dbPath,
              requireRow(dbPath, selectRunStmt.get(input.runId), "missing_run_after_finish"),
            );
            isNarrowed = undoTakenBackTargetInTx(run);
            const stoppedRun = keepStopOfInTx(existing, run);
            const questionsForPerson =
              input.chatStatus === "archived"
                ? [
                    ...settled.questionsForPerson,
                    ...handQuestionsToPersonInTx(existing.chatId, null),
                  ]
                : settled.questionsForPerson;
            const reports = saveDueReportsInTx({ treeOf: existing.chatId }, at);

            return {
              run,
              assistantMessage,
              compactedChunkCount,
              reports,
              stoppedRun,
              ...settled,
              questionsForPerson,
            };
          });
          if (isNarrowed) args.onThreadLimitsChanged();
          return finished;
        }),

      updateRunPlan: (runId: string, plan: StudioPlan | null): StudioRun =>
        runOp("update_run_plan", () => {
          assertNonEmptyId("run", "runId", runId);
          if (plan !== null) {
            assertGuard("run", "plan", "invalid_plan", isStudioPlan, plan);
          }
          return inStudioTransaction(db, () => {
            const row = updateRunPlanStmt.get(plan === null ? null : JSON.stringify(plan), runId);
            if (row === undefined) {
              throw new StudioNotFoundError({ entity: "run", id: runId });
            }
            return decodeRunRow(dbPath, row);
          });
        }),

      updateRunTarget: (
        runId: string,
        target: RunTarget,
        /** Leaves the model and access the thread itself is set to. */
        options?: { readonly keepLastTarget?: boolean },
      ): StudioRun =>
        runOp("update_run_target", () => {
          assertNonEmptyId("run", "runId", runId);
          assertGuard("run", "target", "invalid_run_target", isRunTarget, target);
          let isNarrowed = false;
          const saved = inStudioTransaction(db, () => {
            const targetJson = JSON.stringify(target);
            const before = getRunSync(runId);
            const row = updateRunTargetStmt.get(targetJson, runId);
            if (row === undefined || before === undefined) {
              throw new StudioNotFoundError({ entity: "run", id: runId });
            }
            isNarrowed = narrowsMode(before.target, target);
            const updated = decodeRunRow(dbPath, row);
            const latestRow = selectLatestRunIdForChatStmt.get(updated.chatId);
            if (
              options?.keepLastTarget !== true &&
              latestRow !== undefined &&
              readTextColumn(dbPath, latestRow.run_id, "corrupt_latest_run_id") === updated.runId
            ) {
              isNarrowed ||= narrowsMode(getChat(updated.chatId)?.lastTarget ?? null, target);
              updateChatLastTargetStmt.run(targetJson, updated.chatId);
            }
            return updated;
          });
          if (isNarrowed) args.onThreadLimitsChanged();
          return saved;
        }),

      updateRunSuspendedAt: (runId: string, suspendedAt: string | null): StudioRun =>
        runOp("update_run_suspended_at", () => {
          assertNonEmptyId("run", "runId", runId);
          assertNullableIsoTimestamp("run", "suspendedAt", suspendedAt);
          return inStudioTransaction(db, () => {
            const row = updateRunSuspendedAtStmt.get(suspendedAt, runId);
            if (row === undefined) {
              throw new StudioNotFoundError({ entity: "run", id: runId });
            }
            return decodeRunRow(dbPath, row);
          });
        }),

      bindRunProviderSession: (runId: string, providerSessionId: string): StudioRun =>
        runOp("bind_run_provider_session", () => {
          assertNonEmptyId("run", "runId", runId);
          assertNonEmptyId("run", "providerSessionId", providerSessionId);
          return inStudioTransaction(db, () => {
            const run = runSummaryOf(runId);
            if (run === undefined) {
              throw new StudioNotFoundError({ entity: "run", id: runId });
            }
            const session = selectSessionChatStmt.get(providerSessionId);
            if (
              session === undefined ||
              readTextColumn(dbPath, session.chat_id, "corrupt_session_chat_id") !== run.chatId
            ) {
              throw new StudioNotFoundError({
                entity: "provider_session",
                id: providerSessionId,
              });
            }
            const row = bindRunSessionStmt.get(providerSessionId, runId);
            return decodeRunRow(dbPath, requireRow(dbPath, row, "missing_run_after_bind"));
          });
        }),
    },
  };
};
