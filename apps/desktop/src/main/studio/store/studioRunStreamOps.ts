import {
  isTerminalRunStatus,
  type StudioMessage,
  type StudioMessageChunk,
  type StudioRun,
  type StudioRunEvent,
  type StudioRunStatus,
} from "@zeke/shared";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  clampSqlLimit,
  decodeMessageChunkRow,
  decodeRunEventRow,
  inStudioTransaction,
  nextSeq,
  nowIso,
  requireRow,
} from "./studioRows.ts";
import {
  StudioInvalidTransitionError,
  StudioNotFoundError,
  StudioStoreCorruptError,
} from "./studioStoreErrors.ts";
import {
  assertNonEmptyId,
  assertOptionalId,
  assertOptionalIsoTimestamp,
  assertOptionalNonNegativeInt,
  stringifyJsonInput,
} from "./studioValidation.ts";

/**
 * High-frequency streaming chunk and run-event append/read operations for one
 * scoped Studio SQLite database. All static SQL statements are pre-compiled on
 * open.
 */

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

export const makeRunStreamOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly getRun: (runId: string) => StudioRun | undefined;
  readonly runSummaryOf: (
    runId: string,
  ) => { readonly chatId: string; readonly status: StudioRunStatus } | undefined;
  readonly getMessage: (messageId: string) => StudioMessage | undefined;
  readonly readChunksText: (messageId: string) => string;
  readonly streamingMessageLengths: Map<string, number>;
  readonly nextMessageSeq: (chatId: string) => number;
}) => {
  const {
    db,
    dbPath,
    runOp,
    getRun,
    runSummaryOf,
    getMessage,
    readChunksText,
    streamingMessageLengths,
    nextMessageSeq,
  } = args;

  const insertStreamingAssistantMsgStmt = db.prepare(
    `INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, attachments_json, finalized, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'assistant', '', '[]', 0, ?, ?)`,
  );
  const setRunAssistantMsgStmt = db.prepare(
    "UPDATE runs SET assistant_message_id = ? WHERE run_id = ?",
  );
  const maxChunkSeqStmt = db.prepare(
    "SELECT MAX(seq) AS max_seq FROM message_chunks WHERE message_id = ?",
  );
  const insertChunkStmt = db.prepare(
    "INSERT INTO message_chunks (message_id, seq, delta, created_at) VALUES (?, ?, ?, ?) RETURNING *",
  );
  const touchMessageStmt = db.prepare("UPDATE messages SET updated_at = ? WHERE message_id = ?");
  const touchChatStmt = db.prepare("UPDATE chats SET updated_at = ? WHERE chat_id = ?");
  const listMessageChunksStmt = db.prepare(
    "SELECT * FROM message_chunks WHERE message_id = ? AND seq > ? ORDER BY seq ASC",
  );
  const maxRunEventSeqStmt = db.prepare(
    "SELECT MAX(seq) AS max_seq FROM run_events WHERE run_id = ?",
  );
  const insertRunEventStmt = db.prepare(
    `INSERT INTO run_events (event_id, run_id, seq, kind, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     RETURNING *`,
  );
  const listRunEventsStmt = db.prepare(
    "SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC",
  );
  const listRecentRunEventsByKindStmt = db.prepare(
    `SELECT * FROM run_events
      WHERE run_id = ? AND kind = ?
      ORDER BY seq DESC
      LIMIT ?`,
  );

  const ensureStreamingAssistantMessage = (
    run: StudioRun,
    assistantMessageId: string | undefined,
    createdAt: string,
  ): { readonly messageId: string; readonly created: boolean } => {
    if (run.assistantMessageId === null) {
      const messageId = assistantMessageId ?? randomUUID();
      insertStreamingAssistantMsgStmt.run(
        messageId,
        run.chatId,
        nextMessageSeq(run.chatId),
        run.runId,
        createdAt,
        createdAt,
      );
      setRunAssistantMsgStmt.run(messageId, run.runId);
      return { messageId, created: true };
    }
    const existingMsg = getMessage(run.assistantMessageId);
    if (existingMsg === undefined) {
      throw new StudioStoreCorruptError({ dbPath, reason: "dangling_assistant_message" });
    }
    if (existingMsg.finalized) {
      throw new StudioInvalidTransitionError({
        entity: "message",
        id: run.assistantMessageId,
        from: "finalized",
        to: "streaming",
        reason: "already_finalized",
      });
    }
    return { messageId: run.assistantMessageId, created: false };
  };

  return {
    appendMessageChunk: (input: AppendMessageChunkInput): AppendMessageChunkResult =>
      runOp("append_message_chunk", () => {
        assertNonEmptyId("message", "runId", input.runId);
        assertOptionalId("message", "assistantMessageId", input.assistantMessageId);
        assertOptionalNonNegativeInt("message", "seq", input.seq);
        assertOptionalIsoTimestamp("message", "createdAt", input.createdAt);
        const committed = inStudioTransaction(db, () => {
          const run = getRun(input.runId);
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
          const createdAt = input.createdAt ?? nowIso();
          const { messageId, created } = ensureStreamingAssistantMessage(
            run,
            input.assistantMessageId,
            createdAt,
          );
          const seq = input.seq ?? nextSeq(maxChunkSeqStmt, messageId);
          const chunkRow = insertChunkStmt.get(messageId, seq, input.delta, createdAt);
          touchMessageStmt.run(createdAt, messageId);
          touchChatStmt.run(createdAt, run.chatId);

          return {
            created,
            result: {
              messageId,
              chunk: decodeMessageChunkRow(
                dbPath,
                requireRow(dbPath, chunkRow, "missing_chunk_after_insert"),
              ),
            },
          };
        });
        if (committed.created) {
          streamingMessageLengths.set(committed.result.messageId, input.delta.length);
        } else {
          const prev = streamingMessageLengths.get(committed.result.messageId);
          if (prev !== undefined) {
            streamingMessageLengths.set(committed.result.messageId, prev + input.delta.length);
          }
        }
        return committed.result;
      }),

    /**
     * UTF-16 code-unit length of the run's assistant message so far.
     * Cached in memory per open streaming message and lazily seeded once on
     * cache miss (e.g. after store reopen), avoiding O(N) chunk scans on every
     * activity event.
     */
    getAssistantContentLength: (runId: string): number =>
      runOp("get_assistant_content_length", () => {
        assertNonEmptyId("run", "runId", runId);
        const run = getRun(runId);
        if (run?.assistantMessageId === null || run?.assistantMessageId === undefined) {
          return 0;
        }
        const cached = streamingMessageLengths.get(run.assistantMessageId);
        if (cached !== undefined) {
          return cached;
        }
        const message = getMessage(run.assistantMessageId);
        if (message === undefined) {
          return 0;
        }
        if (message.finalized) {
          return message.content.length;
        }
        const length = message.content.length + readChunksText(message.messageId).length;
        streamingMessageLengths.set(message.messageId, length);
        return length;
      }),

    getMessageChunks: (messageId: string, afterSeq = -1): ReadonlyArray<StudioMessageChunk> =>
      runOp("get_message_chunks", () =>
        listMessageChunksStmt
          .all(messageId, afterSeq)
          .map((row) => decodeMessageChunkRow(dbPath, row)),
      ),

    appendRunEvent: (input: AppendRunEventInput): StudioRunEvent =>
      runOp("append_run_event", () => {
        assertOptionalId("run_event", "eventId", input.eventId);
        assertNonEmptyId("run_event", "runId", input.runId);
        assertOptionalNonNegativeInt("run_event", "seq", input.seq);
        assertNonEmptyId("run_event", "kind", input.kind);
        assertOptionalIsoTimestamp("run_event", "createdAt", input.createdAt);
        const payloadJson = stringifyJsonInput("run_event", "payload", input.payload ?? null);
        return inStudioTransaction(db, () => {
          if (runSummaryOf(input.runId) === undefined) {
            throw new StudioNotFoundError({ entity: "run", id: input.runId });
          }
          const eventId = input.eventId ?? randomUUID();
          const createdAt = input.createdAt ?? nowIso();
          const seq = input.seq ?? nextSeq(maxRunEventSeqStmt, input.runId);
          const row = insertRunEventStmt.get(
            eventId,
            input.runId,
            seq,
            input.kind,
            payloadJson,
            createdAt,
          );
          return decodeRunEventRow(dbPath, requireRow(dbPath, row, "missing_event_after_insert"));
        });
      }),

    listRunEvents: (runId: string, afterSeq = -1): ReadonlyArray<StudioRunEvent> =>
      runOp("list_run_events", () =>
        listRunEventsStmt.all(runId, afterSeq).map((row) => decodeRunEventRow(dbPath, row)),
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
        return listRecentRunEventsByKindStmt
          .all(runId, kind, clampedLimit)
          .toReversed()
          .map((row) => decodeRunEventRow(dbPath, row));
      }),
  };
};
