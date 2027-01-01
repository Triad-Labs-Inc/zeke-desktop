import type {
  RunTarget,
  StudioAttachmentRef,
  StudioChat,
  StudioChatPlace,
  StudioChatStatus,
  StudioExecutionMode,
  StudioLibraryFile,
  StudioMessage,
  StudioProjectCodebase,
  StudioThreadMessage,
  StudioTitleSource,
} from "@zeke/shared";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type StudioSettledChatsView, studioSettledLimitMax } from "../../../studioIpc.ts";
import { studioTitleHas } from "../../../studio/threadTitles.ts";
import {
  clampSqlLimit,
  decodeChatRow,
  decodeLibraryFileRow,
  decodeMessageRow,
  inStudioTransaction,
  nextSeq,
  nowIso,
  readTextColumn,
  requireRow,
  storedInstant,
} from "./studioRows.ts";
import {
  StudioInvalidInputError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
} from "./studioStoreErrors.ts";
import { makeEndPausedWork, narrowsMode } from "./studioThreadStates.ts";
import {
  assertAttachments,
  assertBoundedString,
  assertGuard,
  assertNonEmptyId,
  assertNullableId,
  assertOptionalId,
  assertOptionalIsoTimestamp,
  isRunTarget,
  isStudioChatStatus,
} from "./studioValidation.ts";
import { isStudioTitleSource, topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { assertExecutionTarget } from "./studioCodebaseOps.ts";
import type { DueReportsScope } from "./studioReportOps.ts";

/**
 * Chat CRUD, atomic chat deletion (detaching scope-owned library files), and
 * message reads/finalization for one scoped Studio SQLite database.
 */

export interface CreateChatInput {
  readonly chatId?: string;
  readonly title?: string;
  /** Who titled it; `auto` unless a caller names the chat itself. */
  readonly titleSource?: StudioTitleSource;
  /** An active project's id; `null` or missing for a chat in no project. */
  readonly projectId?: string | null;
  /** One of the project's codebases to work in; missing or `null` for the project only. */
  readonly codebaseId?: string | null;
  /** Missing picks `project_only`, or the codebase's default mode when one is named. */
  readonly executionMode?: StudioExecutionMode;
  readonly workDir?: string | null;
  readonly lastTarget?: RunTarget | null;
  /** The run that starts it, when an agent and not the person does. */
  readonly spawnedByRunId?: string | null;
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

export interface MoveChatToProjectResult {
  readonly chat: StudioChat;
  /** The chat's files that moved with it (those that were in its old project, or in none). */
  readonly files: ReadonlyArray<StudioLibraryFile>;
}

export interface DeleteChatResult {
  /** The threads that were inside it, whose parent or root changed. */
  readonly movedChats: ReadonlyArray<StudioChat>;
  /** What others had asked it and still wait to hear, now for the person to answer. */
  readonly questionsForPerson: ReadonlyArray<StudioThreadMessage>;
  /** What agents of other threads had sent it, which those still show. */
  readonly sentToIt: ReadonlyArray<StudioThreadMessage>;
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
  readonly getCodebase: (codebaseId: string) => StudioProjectCodebase | undefined;
  readonly promoteChildrenInTx: (chatId: string) => ReadonlyArray<StudioChat>;
  readonly keepTreeCountInTx: (chatId: string) => () => void;
  readonly keepTalksOfDeletedInTx: (chatId: string) => ReadonlyArray<StudioThreadMessage>;
  readonly handQuestionsToPersonInTx: (askedChatId: string, fromChatId: string | null) => unknown;
  readonly settleQuestionsOfDeletedInTx: (chatId: string) => ReadonlyArray<StudioThreadMessage>;
  readonly reportDeletedInTx: (chatId: string) => unknown;
  readonly saveDueReportsInTx: (scope: DueReportsScope) => unknown;
  /** Called right after a save that `onThreadLimitsChanged` is about (`StudioStore.ts`). */
  readonly onThreadLimitsChanged: () => void;
}) => {
  const { db, dbPath, runOp, streamingMessageLengths, getCodebase } = args;

  const selectActiveProjectStmt = db.prepare(
    "SELECT 1 FROM projects WHERE project_id = ? AND archived_at IS NULL",
  );
  const isActiveProject = (projectId: string): boolean =>
    selectActiveProjectStmt.get(projectId) !== undefined;
  const assertActiveProject = (projectId: string): void => {
    if (!isActiveProject(projectId)) {
      throw new StudioNotFoundError({ entity: "project", id: projectId });
    }
  };

  const hasRunStmt = db.prepare("SELECT 1 FROM runs WHERE run_id = ?");
  const hasChatStmt = db.prepare("SELECT 1 FROM chats WHERE chat_id = ?");
  const selectChatStmt = db.prepare("SELECT * FROM chats WHERE chat_id = ?");
  const listActiveChatsStmt = db.prepare(
    "SELECT * FROM chats WHERE deleted_at IS NULL ORDER BY updated_at DESC, chat_id ASC",
  );
  const listAllChatsStmt = db.prepare("SELECT * FROM chats ORDER BY updated_at DESC, chat_id ASC");
  const insertChatStmt = db.prepare(
    `INSERT INTO chats (chat_id, title, title_source, project_id, codebase_id, execution_mode, status, work_dir, draft_text, last_target_json, created_at, updated_at, deleted_at, parent_chat_id, root_chat_id, created_by, spawned_by_run_id, access, reads_chat_id)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, '', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
  );
  const renameChatStmt = db.prepare(
    `UPDATE chats
        SET title = ?, title_source = 'user'
      WHERE chat_id = ? AND deleted_at IS NULL
      RETURNING *`,
  );
  // One statement, so a rename that lands first always wins over a late generated title.
  const setGeneratedTitleStmt = db.prepare(
    `UPDATE chats
        SET title = ?, title_source = 'generated'
      WHERE chat_id = ? AND deleted_at IS NULL AND title_source <> 'user'
      RETURNING *`,
  );
  const reopenChatStmt = db.prepare(
    `UPDATE chats
        SET status = 'active', updated_at = ?
      WHERE chat_id = ? AND deleted_at IS NULL AND status = 'archived'
      RETURNING *`,
  );
  const listArchivedChatsStmt = db.prepare(
    `SELECT * FROM chats
      WHERE status = 'archived' AND deleted_at IS NULL AND (? IS NULL OR project_id = ?)
      ORDER BY updated_at DESC, chat_id ASC
      LIMIT ?`,
  );
  const countArchivedChatsStmt = db.prepare(
    `SELECT count(*) AS count FROM chats
      WHERE status = 'archived' AND deleted_at IS NULL AND (? IS NULL OR project_id = ?)`,
  );
  // A codebase belongs to one project, so a thread leaving it works in the project only.
  const moveChatStmt = db.prepare(
    `UPDATE chats
        SET project_id = ?, codebase_id = NULL, execution_mode = 'project_only',
            worktree_path = NULL, worktree_branch = NULL
      WHERE chat_id = ? AND deleted_at IS NULL
      RETURNING *`,
  );
  const moveChatFilesStmt = db.prepare(
    `UPDATE library_files
        SET project_id = ?
      WHERE source_chat_id = ? AND deleted_at IS NULL AND project_id IS ?
      RETURNING *`,
  );
  const endPausedWorkInTx = makeEndPausedWork({ db, dbPath });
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
  const retireChatSessionsStmt = db.prepare(
    `UPDATE provider_sessions
        SET status = 'retired', updated_at = ?
      WHERE chat_id = ? AND status != 'retired'`,
  );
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

  /** Saves a new chat in the caller's transaction; whoever calls checked its parent. */
  const insertChatInTx = (input: CreateChatInput, place: StudioChatPlace): StudioChat => {
    assertOptionalId("chat", "chatId", input.chatId);
    assertOptionalIsoTimestamp("chat", "createdAt", input.createdAt);
    if (input.lastTarget !== undefined && input.lastTarget !== null) {
      assertGuard("chat", "lastTarget", "invalid_run_target", isRunTarget, input.lastTarget);
    }
    assertNullableId("chat", "projectId", input.projectId);
    assertNullableId("chat", "codebaseId", input.codebaseId);
    assertNullableId("chat", "spawnedByRunId", place.spawnedByRunId);
    if (input.titleSource !== undefined) {
      assertGuard(
        "chat",
        "titleSource",
        "invalid_title_source",
        isStudioTitleSource,
        input.titleSource,
      );
    }
    const projectId = input.projectId ?? null;
    if (projectId !== null) {
      assertActiveProject(projectId);
    }
    if (place.spawnedByRunId !== null && hasRunStmt.get(place.spawnedByRunId) === undefined) {
      throw new StudioNotFoundError({ entity: "run", id: place.spawnedByRunId });
    }
    const codebaseId = input.codebaseId ?? null;
    const executionMode =
      input.executionMode ??
      (codebaseId === null
        ? "project_only"
        : (getCodebase(codebaseId)?.defaultMode ?? "project_only"));
    assertExecutionTarget({ chatProjectId: projectId, codebaseId, executionMode, getCodebase });
    const createdAt = storedInstant(input.createdAt);
    const row = insertChatStmt.get(
      input.chatId ?? randomUUID(),
      input.title ?? "",
      input.titleSource ?? "auto",
      projectId,
      codebaseId,
      executionMode,
      input.workDir ?? null,
      input.lastTarget === undefined || input.lastTarget === null
        ? null
        : JSON.stringify(input.lastTarget),
      createdAt,
      createdAt,
      place.parentChatId,
      place.rootChatId,
      place.createdBy,
      place.spawnedByRunId,
      place.access,
      place.readsChatId,
    );
    return decodeChatRow(dbPath, requireRow(dbPath, row, "missing_chat_after_insert"));
  };

  return {
    helpers: {
      insertChatInTx,
      isActiveProject,
      hasChat: hasChatSync,
      getChat: getChatSync,
      getMessage: getMessageSync,
      nextMessageSeq,
      readChunksText,
      finalizeAssistantMessageInTx,
    },

    ops: {
      createChat: (input: CreateChatInput = {}): StudioChat =>
        runOp("create_chat", () =>
          inStudioTransaction(db, () => {
            const spawnedByRunId = input.spawnedByRunId ?? null;
            return insertChatInTx(input, {
              ...topLevelStudioChatPlace,
              createdBy: spawnedByRunId === null ? "user" : "agent",
              spawnedByRunId,
            });
          }),
        ),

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
          let isNarrowed = false;
          const updated = inStudioTransaction(db, () => {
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
            isNarrowed = narrowsMode(existing.lastTarget, lastTarget);
            const row = updateChatStmt.get(
              title,
              status,
              workDir,
              draftText,
              lastTarget === null ? null : JSON.stringify(lastTarget),
              updatedAt,
              input.chatId,
            );
            if (input.status === "archived") {
              // A settled thread reads nothing until it is reopened.
              args.handQuestionsToPersonInTx(input.chatId, null);
              endPausedWorkInTx(input.chatId);
              args.saveDueReportsInTx({ treeOf: input.chatId });
            }
            return decodeChatRow(dbPath, requireRow(dbPath, row, "missing_chat_after_update"));
          });
          if (isNarrowed) args.onThreadLimitsChanged();
          return updated;
        }),

      /** Names the chat as the person wrote it; no generated title replaces it after. */
      renameChat: (chatId: string, title: string): StudioChat =>
        runOp("rename_chat", () => {
          assertNonEmptyId("chat", "chatId", chatId);
          const trimmed = typeof title === "string" ? title.trim() : title;
          assertBoundedString("chat", "title", trimmed, 1, 200);
          return inStudioTransaction(db, () => {
            const row = renameChatStmt.get(trimmed, chatId);
            if (row === undefined) {
              throw new StudioNotFoundError({ entity: "chat", id: chatId });
            }
            return decodeChatRow(dbPath, row);
          });
        }),

      /**
       * Saves a model's title, unless the person renamed the chat first:
       * answers the chat when it was saved, `undefined` when it was not.
       */
      setGeneratedTitle: (chatId: string, title: string): StudioChat | undefined =>
        runOp("set_generated_title", () => {
          assertNonEmptyId("chat", "chatId", chatId);
          const trimmed = typeof title === "string" ? title.trim() : title;
          assertBoundedString("chat", "title", trimmed, 1, 200);
          return inStudioTransaction(db, () => {
            const row = setGeneratedTitleStmt.get(trimmed, chatId);
            return row === undefined ? undefined : decodeChatRow(dbPath, row);
          });
        }),

      /**
       * Brings a settled (archived) chat back to the active list. Like
       * settling, it touches only this chat, never the threads inside it.
       */
      reopenChat: (chatId: string, at?: string): StudioChat =>
        runOp("reopen_chat", () => {
          assertNonEmptyId("chat", "chatId", chatId);
          assertOptionalIsoTimestamp("chat", "at", at);
          return inStudioTransaction(db, () => {
            const existing = getChatSync(chatId);
            if (existing === undefined || existing.deletedAt !== null) {
              throw new StudioNotFoundError({ entity: "chat", id: chatId });
            }
            if (existing.status === "active") {
              return existing;
            }
            const row = reopenChatStmt.get(at ?? nowIso(), chatId);
            return decodeChatRow(dbPath, requireRow(dbPath, row, "missing_chat_after_reopen"));
          });
        }),

      /** The newest settled chats: of one project, with `text` in their title, or all. */
      listArchivedChats: (options?: StudioSettledChatsView): ReadonlyArray<StudioChat> =>
        runOp("list_archived_chats", () => {
          const projectId = options?.projectId ?? null;
          const text = options?.text ?? "";
          const limit = clampSqlLimit(options?.limit ?? 500, 500, studioSettledLimitMax);
          // SQLite folds the case of ASCII letters only, so titles are searched here, before the limit.
          const rows =
            text.trim().length === 0
              ? listArchivedChatsStmt.all(projectId, projectId, limit)
              : listArchivedChatsStmt
                  .all(projectId, projectId, -1)
                  .filter((row) => studioTitleHas({ title: String(row.title) }, text))
                  .slice(0, limit);
          return rows.map((row) => decodeChatRow(dbPath, row));
        }),

      countArchivedChats: (projectId: string | null = null): number =>
        runOp("count_archived_chats", () => {
          const row = countArchivedChatsStmt.get(projectId, projectId);
          return typeof row?.count === "number" ? row.count : 0;
        }),

      /**
       * Moves a chat into an active project, or out of any (`null`). The
       * chat's files that sat in its old project (or in none) move with it.
       * Its sub-threads stay in their own project, still inside it: moving
       * one would take its codebase and worktree away.
       */
      moveChatToProject: (chatId: string, projectId: string | null): MoveChatToProjectResult =>
        runOp("move_chat_to_project", () => {
          assertNonEmptyId("chat", "chatId", chatId);
          assertNullableId("chat", "projectId", projectId);
          let isMoved = false;
          const result = inStudioTransaction(db, () => {
            const existing = getChatSync(chatId);
            if (existing === undefined || existing.deletedAt !== null) {
              throw new StudioNotFoundError({ entity: "chat", id: chatId });
            }
            if (projectId !== null) {
              assertActiveProject(projectId);
            }
            if (existing.projectId === projectId) {
              return { chat: existing, files: [] };
            }
            if (existing.worktreePath !== null) {
              throw new StudioInvalidInputError({
                entity: "chat",
                field: "projectId",
                reason: "worktree_bound",
              });
            }
            if (existing.codebaseId !== null || existing.executionMode !== "project_only") {
              retireChatSessionsStmt.run(nowIso(), chatId);
            }
            const row = moveChatStmt.get(projectId, chatId);
            isMoved = true;
            const files = moveChatFilesStmt
              .all(projectId, chatId, existing.projectId)
              .map((fileRow) => decodeLibraryFileRow(dbPath, fileRow));
            return {
              chat: decodeChatRow(dbPath, requireRow(dbPath, row, "missing_chat_after_move")),
              files,
            };
          });
          if (isMoved) args.onThreadLimitsChanged();
          return result;
        }),

      /**
       * Atomically deletes a chat and its transient execution records while
       * preserving all scope-owned library files, versions, and FTS5 search
       * entries with `source_chat_id` detached. Its direct sub-threads become
       * top-level and keep all of theirs. What it sent others stays, but for
       * its own unanswered questions. What was sent to it goes with it, but
       * for unanswered questions, which the person gets instead.
       */
      deleteChat: (chatId: string): DeleteChatResult =>
        runOp("delete_chat", () => {
          assertNonEmptyId("chat", "chatId", chatId);
          const result = inStudioTransaction(db, () => {
            if (!hasChatSync(chatId)) {
              throw new StudioNotFoundError({ entity: "chat", id: chatId });
            }

            // 1. Detach scope-owned library files and version run links while keeping metadata, versions, and FTS5 intact.
            detachLibraryFilesStmt.run(chatId);
            detachVersionRunsStmt.run(chatId);

            const parentChatId = getChatSync(chatId)?.parentChatId ?? null;
            args.reportDeletedInTx(chatId);
            const keepTreeCount = args.keepTreeCountInTx(chatId);
            const sentToIt = args.keepTalksOfDeletedInTx(chatId);
            const movedChats = args.promoteChildrenInTx(chatId);
            const questionsForPerson = args.settleQuestionsOfDeletedInTx(chatId);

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
            keepTreeCount();
            if (parentChatId !== null) args.saveDueReportsInTx({ treeOf: parentChatId });
            return { movedChats, questionsForPerson, sentToIt };
          });
          streamingMessageLengths?.clear();
          // Also for the threads its agents started, which now have nothing to go by.
          args.onThreadLimitsChanged();
          return result;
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
