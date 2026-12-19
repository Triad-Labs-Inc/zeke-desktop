import type {
  RunTarget,
  StudioAttachmentRef,
  StudioChat,
  StudioChatStatus,
  StudioMessage,
} from "@zeke/shared";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  decodeChatRow,
  decodeMessageRow,
  inStudioTransaction,
  nextSeq,
  nowIso,
  readTextColumn,
  requireRow,
} from "./studioRows.ts";
import { StudioInvalidTransitionError, StudioNotFoundError } from "./studioStoreErrors.ts";
import {
  assertAttachments,
  assertGuard,
  assertNonEmptyId,
  assertNullableId,
  assertOptionalId,
  assertOptionalIsoTimestamp,
  isRunTarget,
  isStudioChatStatus,
} from "./studioValidation.ts";

/**
 * Chat CRUD, atomic chat deletion (detaching scope-owned library files), and
 * message reads/finalization for one scoped Studio SQLite database.
 */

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

export interface AppendUserMessageInput {
  readonly messageId?: string;
  readonly chatId: string;
  readonly content: string;
  readonly attachments?: ReadonlyArray<StudioAttachmentRef>;
  readonly runId?: string | null;
  readonly createdAt?: string;
}

export interface FinalizeMessageOptions {
  readonly content?: string;
  readonly at?: string;
}

export interface FinalizeAssistantMessageResult {
  readonly message: StudioMessage;
  readonly compactedChunkCount: number;
}

export const makeChatOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly streamingMessageLengths?: Map<string, number>;
}) => {
  const { db, dbPath, runOp, streamingMessageLengths } = args;

  const hasChatStmt = db.prepare("SELECT 1 FROM chats WHERE chat_id = ?");
  const selectChatStmt = db.prepare("SELECT * FROM chats WHERE chat_id = ?");
  const listActiveChatsStmt = db.prepare(
    "SELECT * FROM chats WHERE deleted_at IS NULL ORDER BY updated_at DESC, chat_id ASC",
  );
  const listAllChatsStmt = db.prepare("SELECT * FROM chats ORDER BY updated_at DESC, chat_id ASC");
  const insertChatStmt = db.prepare(
    `INSERT INTO chats (chat_id, title, status, work_dir, draft_text, last_target_json, created_at, updated_at, deleted_at)
     VALUES (?, ?, 'active', ?, '', ?, ?, ?, NULL)
     RETURNING *`,
  );
  const updateChatStmt = db.prepare(
    `UPDATE chats
        SET title = ?, status = ?, work_dir = ?, draft_text = ?, last_target_json = ?, updated_at = ?
      WHERE chat_id = ?
      RETURNING *`,
  );
  const touchChatStmt = db.prepare("UPDATE chats SET updated_at = ? WHERE chat_id = ?");

  const detachLibraryFilesStmt = db.prepare(
    "UPDATE library_files SET source_chat_id = NULL WHERE source_chat_id = ?",
  );
  const detachVersionRunsStmt = db.prepare(
    `UPDATE library_file_versions
        SET run_id = NULL
      WHERE run_id IN (SELECT run_id FROM runs WHERE chat_id = ?)`,
  );
  const deleteChatChunksStmt = db.prepare(
    `DELETE FROM message_chunks
      WHERE message_id IN (SELECT message_id FROM messages WHERE chat_id = ?)`,
  );
  const deleteChatRunEventsStmt = db.prepare(
    `DELETE FROM run_events
      WHERE run_id IN (SELECT run_id FROM runs WHERE chat_id = ?)`,
  );
  const deleteChatApprovalsStmt = db.prepare(
    `DELETE FROM approvals
      WHERE chat_id = ?
         OR run_id IN (SELECT run_id FROM runs WHERE chat_id = ?)`,
  );
  const clearParentRunFkStmt = db.prepare(
    `UPDATE runs
        SET parent_run_id = NULL
      WHERE parent_run_id IN (SELECT run_id FROM runs WHERE chat_id = ?)`,
  );
  const clearRecoveryRunFkStmt = db.prepare(
    `UPDATE runs
        SET recovery_of_run_id = NULL
      WHERE recovery_of_run_id IN (SELECT run_id FROM runs WHERE chat_id = ?)`,
  );
  const deleteChatRunsStmt = db.prepare("DELETE FROM runs WHERE chat_id = ?");
  const deleteChatSessionsStmt = db.prepare("DELETE FROM provider_sessions WHERE chat_id = ?");
  const deleteChatMessagesStmt = db.prepare("DELETE FROM messages WHERE chat_id = ?");
  const deleteChatStmt = db.prepare("DELETE FROM chats WHERE chat_id = ?");

  const maxMessageSeqStmt = db.prepare(
    "SELECT MAX(seq) AS max_seq FROM messages WHERE chat_id = ?",
  );
  const selectMessageStmt = db.prepare("SELECT * FROM messages WHERE message_id = ?");
  const listMessagesStmt = db.prepare("SELECT * FROM messages WHERE chat_id = ? ORDER BY seq ASC");
  const insertUserMessageStmt = db.prepare(
    `INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, attachments_json, finalized, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'user', ?, ?, 1, ?, ?)
     RETURNING *`,
  );
  const finalizeMessageStmt = db.prepare(
    "UPDATE messages SET content = ?, finalized = 1, updated_at = ? WHERE message_id = ? RETURNING *",
  );
  const selectChunksStmt = db.prepare(
    "SELECT delta FROM message_chunks WHERE message_id = ? ORDER BY seq ASC",
  );
  const deleteMessageChunksStmt = db.prepare("DELETE FROM message_chunks WHERE message_id = ?");

  const hasChatSync = (chatId: string): boolean => hasChatStmt.get(chatId) !== undefined;

  const getChatSync = (chatId: string): StudioChat | undefined => {
    const row = selectChatStmt.get(chatId);
    return row === undefined ? undefined : decodeChatRow(dbPath, row);
  };

  const nextMessageSeq = (chatId: string): number => nextSeq(maxMessageSeqStmt, chatId);

  const getMessageSync = (messageId: string): StudioMessage | undefined => {
    const row = selectMessageStmt.get(messageId);
    return row === undefined ? undefined : decodeMessageRow(dbPath, row);
  };

  const readChunksText = (messageId: string): string =>
    selectChunksStmt
      .all(messageId)
      .map((row) => readTextColumn(dbPath, row.delta, "corrupt_chunk_delta"))
      .join("");

  const finalizeAssistantMessageInTx = (
    existing: StudioMessage,
    options: { readonly content?: string | undefined; readonly at: string },
  ): FinalizeAssistantMessageResult => {
    if (existing.finalized) {
      if (options.content !== undefined && options.content !== existing.content) {
        throw new StudioInvalidTransitionError({
          entity: "message",
          id: existing.messageId,
          from: "finalized",
          to: "finalized",
          reason: "already_finalized",
        });
      }
      return { message: existing, compactedChunkCount: 0 };
    }
    const finalContent =
      options.content ?? `${existing.content}${readChunksText(existing.messageId)}`;
    const row = finalizeMessageStmt.get(finalContent, options.at, existing.messageId);
    const compacted = deleteMessageChunksStmt.run(existing.messageId);
    streamingMessageLengths?.delete(existing.messageId);
    return {
      message: decodeMessageRow(dbPath, requireRow(dbPath, row, "missing_message_after_finalize")),
      compactedChunkCount: Number(compacted.changes),
    };
  };

  return {
    helpers: {
      hasChat: hasChatSync,
      getChat: getChatSync,
      getMessage: getMessageSync,
      nextMessageSeq,
      readChunksText,
      finalizeAssistantMessageInTx,
    },

    ops: {
      createChat: (input: CreateChatInput = {}): StudioChat =>
        runOp("create_chat", () => {
          assertOptionalId("chat", "chatId", input.chatId);
          assertOptionalIsoTimestamp("chat", "createdAt", input.createdAt);
          if (input.lastTarget !== undefined && input.lastTarget !== null) {
            assertGuard("chat", "lastTarget", "invalid_run_target", isRunTarget, input.lastTarget);
          }
          return inStudioTransaction(db, () => {
            const chatId = input.chatId ?? randomUUID();
            const createdAt = input.createdAt ?? nowIso();
            const title = input.title ?? "";
            const workDir = input.workDir ?? null;
            const lastTargetJson =
              input.lastTarget === undefined || input.lastTarget === null
                ? null
                : JSON.stringify(input.lastTarget);
            const row = insertChatStmt.get(
              chatId,
              title,
              workDir,
              lastTargetJson,
              createdAt,
              createdAt,
            );
            return decodeChatRow(dbPath, requireRow(dbPath, row, "missing_chat_after_insert"));
          });
        }),

      getChat: (chatId: string): StudioChat | undefined =>
        runOp("get_chat", () => getChatSync(chatId)),

      listChats: (options?: { readonly includeDeleted?: boolean }): ReadonlyArray<StudioChat> =>
        runOp("list_chats", () =>
          (options?.includeDeleted ? listAllChatsStmt : listActiveChatsStmt)
            .all()
            .map((row) => decodeChatRow(dbPath, row)),
        ),

      updateChat: (input: UpdateChatInput): StudioChat =>
        runOp("update_chat", () => {
          assertNonEmptyId("chat", "chatId", input.chatId);
          assertOptionalIsoTimestamp("chat", "updatedAt", input.updatedAt);
          if (input.status !== undefined) {
            assertGuard("chat", "status", "invalid_chat_status", isStudioChatStatus, input.status);
          }
          if (input.lastTarget !== undefined && input.lastTarget !== null) {
            assertGuard("chat", "lastTarget", "invalid_run_target", isRunTarget, input.lastTarget);
          }
          return inStudioTransaction(db, () => {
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
            const row = updateChatStmt.get(
              title,
              status,
              workDir,
              draftText,
              lastTarget === null ? null : JSON.stringify(lastTarget),
              updatedAt,
              input.chatId,
            );
            return decodeChatRow(dbPath, requireRow(dbPath, row, "missing_chat_after_update"));
          });
        }),

      /**
       * Atomically deletes a chat and its transient execution records while
       * preserving all scope-owned library files, versions, and FTS5 search
       * entries with `source_chat_id` detached.
       */
      deleteChat: (chatId: string): void =>
        runOp("delete_chat", () => {
          assertNonEmptyId("chat", "chatId", chatId);
          inStudioTransaction(db, () => {
            if (!hasChatSync(chatId)) {
              throw new StudioNotFoundError({ entity: "chat", id: chatId });
            }

            // 1. Detach scope-owned library files and version run links while keeping metadata, versions, and FTS5 intact.
            detachLibraryFilesStmt.run(chatId);
            detachVersionRunsStmt.run(chatId);

            // 2. Delete transient chat execution data in FK-safe order, then delete the chat row.
            deleteChatChunksStmt.run(chatId);
            deleteChatRunEventsStmt.run(chatId);
            deleteChatApprovalsStmt.run(chatId, chatId);
            clearParentRunFkStmt.run(chatId);
            clearRecoveryRunFkStmt.run(chatId);
            deleteChatRunsStmt.run(chatId);
            deleteChatSessionsStmt.run(chatId);
            deleteChatMessagesStmt.run(chatId);
            deleteChatStmt.run(chatId);
          });
          streamingMessageLengths?.clear();
        }),

      appendUserMessage: (input: AppendUserMessageInput): StudioMessage =>
        runOp("append_user_message", () => {
          assertOptionalId("message", "messageId", input.messageId);
          assertNonEmptyId("message", "chatId", input.chatId);
          assertNullableId("message", "runId", input.runId);
          assertOptionalIsoTimestamp("message", "createdAt", input.createdAt);
          if (input.attachments !== undefined) {
            assertAttachments("message", "attachments", input.attachments);
          }
          return inStudioTransaction(db, () => {
            const chat = getChatSync(input.chatId);
            if (chat === undefined || chat.deletedAt !== null) {
              throw new StudioNotFoundError({ entity: "chat", id: input.chatId });
            }
            const messageId = input.messageId ?? randomUUID();
            const createdAt = input.createdAt ?? nowIso();
            const seq = nextMessageSeq(input.chatId);
            const row = insertUserMessageStmt.get(
              messageId,
              input.chatId,
              seq,
              input.runId ?? null,
              input.content,
              JSON.stringify(input.attachments ?? []),
              createdAt,
              createdAt,
            );
            touchChatStmt.run(createdAt, input.chatId);
            return decodeMessageRow(
              dbPath,
              requireRow(dbPath, row, "missing_message_after_insert"),
            );
          });
        }),

      getMessage: (messageId: string): StudioMessage | undefined =>
        runOp("get_message", () => {
          const message = getMessageSync(messageId);
          if (message === undefined || message.finalized) {
            return message;
          }
          return { ...message, content: `${message.content}${readChunksText(message.messageId)}` };
        }),

      listMessages: (chatId: string): ReadonlyArray<StudioMessage> =>
        runOp("list_messages", () =>
          listMessagesStmt.all(chatId).map((row) => {
            const message = decodeMessageRow(dbPath, row);
            return message.finalized
              ? message
              : { ...message, content: `${message.content}${readChunksText(message.messageId)}` };
          }),
        ),

      finalizeMessage: (messageId: string, options?: FinalizeMessageOptions): StudioMessage =>
        runOp("finalize_message", () => {
          assertNonEmptyId("message", "messageId", messageId);
          assertOptionalIsoTimestamp("message", "at", options?.at);
          return inStudioTransaction(db, () => {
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
            return finalizeAssistantMessageInTx(existing, {
              content: options?.content,
              at: options?.at ?? nowIso(),
            }).message;
          });
        }),
    },
  };
};
