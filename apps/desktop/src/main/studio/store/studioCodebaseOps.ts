import type {
  StudioChat,
  StudioCodebaseDefaultMode,
  StudioCodebaseOrigin,
  StudioExecutionMode,
  StudioProjectCodebase,
} from "@zeke/shared";
import {
  isStudioCodebaseDefaultMode,
  isStudioCodebaseOrigin,
  isStudioExecutionMode,
  studioCodebaseSetupCommandMaxLength,
} from "@zeke/shared/studioState";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  decodeChatRow,
  decodeProjectCodebaseRow,
  inStudioTransaction,
  nowIso,
  requireRow,
} from "./studioRows.ts";
import { StudioInvalidInputError, StudioNotFoundError } from "./studioStoreErrors.ts";
import {
  assertBoundedString,
  assertGuard,
  assertNonEmptyId,
  assertNullableBoundedString,
  assertNullableId,
  assertOptionalId,
  assertOptionalIsoTimestamp,
} from "./studioValidation.ts";

/**
 * Folders and Git checkouts attached to projects, for one scoped Studio
 * SQLite database, and which of them each thread works in. The store keeps
 * only what the person chose and what Git said; it never reads or writes the
 * folder itself (`studioCodebases.ts` checks the folder before anything here).
 */

export interface AttachCodebaseInput {
  readonly codebaseId?: string;
  /** `null` creates a Personal (unscoped) codebase outside any project. */
  readonly projectId: string | null;
  readonly name: string;
  /** The folder's canonical absolute path. */
  readonly rootPath: string;
  readonly origin?: StudioCodebaseOrigin;
  readonly isGitRepo: boolean;
  readonly hasRemote?: boolean;
  readonly defaultBranch: string | null;
  readonly gitCommonDir: string | null;
  readonly defaultMode: StudioCodebaseDefaultMode;
  readonly setupCommand?: string | null;
  /** Saves `setupCommand` as approved to run; it never runs unless approved. */
  readonly setupApproved?: boolean;
  readonly sourceChatId?: string | null;
  readonly sourceRunId?: string | null;
  readonly at?: string;
}

export interface UpdateCodebaseInput {
  readonly codebaseId: string;
  readonly defaultMode?: StudioCodebaseDefaultMode;
  /** `null` clears the command. A changed command needs approving again. */
  readonly setupCommand?: string | null;
  readonly setupApproved?: boolean;
  readonly at?: string;
}

export interface MoveCodebaseToProjectResult {
  readonly codebase: StudioProjectCodebase;
  /** Threads whose execution target was reset because they belong to another project. */
  readonly chats: ReadonlyArray<StudioChat>;
}

export interface DetachCodebaseResult {
  readonly codebase: StudioProjectCodebase;
  /** Threads that worked in it; each now works in the project only. */
  readonly chats: ReadonlyArray<StudioChat>;
}

const invalid = (field: string, reason: string): never => {
  throw new StudioInvalidInputError({ entity: "project_codebase", field, reason });
};

/** The execution modes a codebase allows: a plain folder runs in place, a Git checkout in place or in a worktree. */
export const allowedExecutionModesFor = (
  codebase: Pick<StudioProjectCodebase, "isGitRepo">,
): ReadonlyArray<StudioExecutionMode> => (codebase.isGitRepo ? ["worktree", "main"] : ["folder"]);

const assertDefaultModeFits = (isGitRepo: boolean, mode: StudioCodebaseDefaultMode): void => {
  if (!allowedExecutionModesFor({ isGitRepo }).includes(mode)) {
    invalid("defaultMode", isGitRepo ? "expected_git_mode" : "expected_folder_mode");
  }
};

const normalizeSetupCommand = (value: string | null | undefined): string | null | undefined => {
  if (value === undefined || value === null) {
    return value;
  }
  const trimmed = typeof value === "string" ? value.trim() : value;
  if (trimmed === "") {
    return null;
  }
  assertBoundedString(
    "project_codebase",
    "setupCommand",
    trimmed,
    1,
    studioCodebaseSetupCommandMaxLength,
  );
  if (trimmed.includes("\0")) {
    invalid("setupCommand", "unexpected_nul");
  }
  return trimmed;
};

/**
 * Checks a thread's execution target against the codebase it names: the
 * codebase must be in the thread's own project, and the mode one it allows.
 */
export const assertExecutionTarget = (args: {
  readonly chatProjectId: string | null;
  readonly codebaseId: string | null;
  readonly executionMode: StudioExecutionMode;
  readonly getCodebase: (codebaseId: string) => StudioProjectCodebase | undefined;
}): void => {
  assertGuard(
    "chat",
    "executionMode",
    "invalid_execution_mode",
    isStudioExecutionMode,
    args.executionMode,
  );
  if (args.codebaseId === null) {
    if (args.executionMode !== "project_only") {
      throw new StudioInvalidInputError({
        entity: "chat",
        field: "executionMode",
        reason: "codebase_required",
      });
    }
    return;
  }
  const codebase = args.getCodebase(args.codebaseId);
  if (codebase === undefined) {
    throw new StudioNotFoundError({ entity: "project_codebase", id: args.codebaseId });
  }
  if (codebase.projectId !== args.chatProjectId) {
    throw new StudioInvalidInputError({
      entity: "chat",
      field: "codebaseId",
      reason: "codebase_not_in_chat_project",
    });
  }
  if (!allowedExecutionModesFor(codebase).includes(args.executionMode)) {
    throw new StudioInvalidInputError({
      entity: "chat",
      field: "executionMode",
      reason: "mode_not_allowed_for_codebase",
    });
  }
};

export const makeCodebaseOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = args;

  const selectActiveProjectStmt = db.prepare(
    "SELECT 1 FROM projects WHERE project_id = ? AND archived_at IS NULL",
  );
  const selectCodebaseStmt = db.prepare("SELECT * FROM project_codebases WHERE codebase_id = ?");
  const selectCodebaseByRootStmt = db.prepare(
    "SELECT 1 FROM project_codebases WHERE project_id = ? AND root_path = ?",
  );
  const selectPersonalCodebaseByRootStmt = db.prepare(
    "SELECT 1 FROM project_codebases WHERE project_id IS NULL AND root_path = ?",
  );
  const listAllCodebasesStmt = db.prepare(
    `SELECT * FROM project_codebases
      ORDER BY (project_id IS NOT NULL) ASC, project_id ASC, created_at ASC, codebase_id ASC`,
  );
  const listActiveCodebasesStmt = db.prepare(
    `SELECT c.* FROM project_codebases c
       LEFT JOIN projects p ON p.project_id = c.project_id
      WHERE c.project_id IS NULL OR p.archived_at IS NULL
      ORDER BY (c.project_id IS NOT NULL) ASC, c.project_id ASC, c.created_at ASC, c.codebase_id ASC`,
  );
  const listPersonalCodebasesStmt = db.prepare(
    `SELECT * FROM project_codebases
      WHERE project_id IS NULL
      ORDER BY created_at ASC, codebase_id ASC`,
  );
  const listProjectCodebasesStmt = db.prepare(
    `SELECT * FROM project_codebases
      WHERE project_id = ?
      ORDER BY created_at ASC, codebase_id ASC`,
  );
  const insertCodebaseStmt = db.prepare(
    `INSERT INTO project_codebases (
       codebase_id, project_id, name, root_path, origin, is_git_repo, has_remote,
       default_branch, git_common_dir, default_mode, setup_command, setup_approved_at,
       source_chat_id, source_run_id, trusted_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
  );
  const updateCodebaseStmt = db.prepare(
    `UPDATE project_codebases
        SET default_mode = ?, setup_command = ?, setup_approved_at = ?, updated_at = ?
      WHERE codebase_id = ?
      RETURNING *`,
  );
  const moveCodebaseProjectStmt = db.prepare(
    `UPDATE project_codebases
        SET project_id = ?, updated_at = ?
      WHERE codebase_id = ?
      RETURNING *`,
  );
  const resetChatsForMovedCodebaseStmt = db.prepare(
    `UPDATE chats
        SET codebase_id = NULL, execution_mode = 'project_only',
            worktree_path = NULL, worktree_branch = NULL
      WHERE codebase_id = ? AND project_id IS NOT ?
      RETURNING *`,
  );
  const resetChatsForCodebaseStmt = db.prepare(
    `UPDATE chats
        SET codebase_id = NULL, execution_mode = 'project_only',
            worktree_path = NULL, worktree_branch = NULL
      WHERE codebase_id = ?
      RETURNING *`,
  );
  const deleteCodebaseStmt = db.prepare("DELETE FROM project_codebases WHERE codebase_id = ?");
  const retireChatSessionsStmt = db.prepare(
    `UPDATE provider_sessions
        SET status = 'retired', updated_at = ?
      WHERE chat_id = ? AND status != 'retired'`,
  );
  const selectChatStmt = db.prepare("SELECT * FROM chats WHERE chat_id = ?");
  const setChatTargetStmt = db.prepare(
    `UPDATE chats
        SET codebase_id = ?, execution_mode = ?, worktree_path = ?, worktree_branch = ?
      WHERE chat_id = ? AND deleted_at IS NULL
      RETURNING *`,
  );

  const setChatWorktreeStmt = db.prepare(
    `UPDATE chats
        SET worktree_path = ?, worktree_branch = ?
      WHERE chat_id = ? AND deleted_at IS NULL
        AND codebase_id = ? AND execution_mode = 'worktree'
      RETURNING *`,
  );

  const getCodebaseSync = (codebaseId: string): StudioProjectCodebase | undefined => {
    const row = selectCodebaseStmt.get(codebaseId);
    return row === undefined ? undefined : decodeProjectCodebaseRow(dbPath, row);
  };

  const requireCodebase = (codebaseId: string): StudioProjectCodebase => {
    const codebase = getCodebaseSync(codebaseId);
    if (codebase === undefined) {
      throw new StudioNotFoundError({ entity: "project_codebase", id: codebaseId });
    }
    return codebase;
  };

  return {
    helpers: { getCodebase: getCodebaseSync },

    ops: {
      attachCodebase: (input: AttachCodebaseInput): StudioProjectCodebase =>
        runOp("attach_codebase", () => {
          assertOptionalId("project_codebase", "codebaseId", input.codebaseId);
          assertNullableId("project_codebase", "projectId", input.projectId);
          assertNullableId("project_codebase", "sourceChatId", input.sourceChatId);
          assertNullableId("project_codebase", "sourceRunId", input.sourceRunId);
          assertOptionalIsoTimestamp("project_codebase", "at", input.at);
          const name = typeof input.name === "string" ? input.name.trim() : input.name;
          assertBoundedString("project_codebase", "name", name, 1, 255);
          assertBoundedString("project_codebase", "rootPath", input.rootPath, 1, 4_096);
          if (input.rootPath.includes("\0") || !path.isAbsolute(input.rootPath)) {
            invalid("rootPath", "expected_absolute_path");
          }
          const origin: StudioCodebaseOrigin = input.origin ?? "attached";
          assertGuard(
            "project_codebase",
            "origin",
            "invalid_origin",
            isStudioCodebaseOrigin,
            origin,
          );
          if (typeof input.isGitRepo !== "boolean") {
            invalid("isGitRepo", "expected_boolean");
          }
          if (input.hasRemote !== undefined && typeof input.hasRemote !== "boolean") {
            invalid("hasRemote", "expected_boolean");
          }
          assertNullableBoundedString(
            "project_codebase",
            "defaultBranch",
            input.defaultBranch,
            1,
            255,
          );
          assertNullableBoundedString(
            "project_codebase",
            "gitCommonDir",
            input.gitCommonDir,
            1,
            4_096,
          );
          assertGuard(
            "project_codebase",
            "defaultMode",
            "invalid_default_mode",
            isStudioCodebaseDefaultMode,
            input.defaultMode,
          );
          assertDefaultModeFits(input.isGitRepo, input.defaultMode);
          const setupCommand = normalizeSetupCommand(input.setupCommand) ?? null;
          return inStudioTransaction(db, () => {
            if (input.projectId !== null) {
              if (selectActiveProjectStmt.get(input.projectId) === undefined) {
                throw new StudioNotFoundError({ entity: "project", id: input.projectId });
              }
              if (selectCodebaseByRootStmt.get(input.projectId, input.rootPath) !== undefined) {
                invalid("rootPath", "already_attached");
              }
            } else if (selectPersonalCodebaseByRootStmt.get(input.rootPath) !== undefined) {
              invalid("rootPath", "already_attached");
            }
            const at = input.at ?? nowIso();
            const row = insertCodebaseStmt.get(
              input.codebaseId ?? randomUUID(),
              input.projectId,
              name,
              input.rootPath,
              origin,
              input.isGitRepo ? 1 : 0,
              input.isGitRepo && input.hasRemote === true ? 1 : 0,
              input.isGitRepo ? input.defaultBranch : null,
              input.isGitRepo ? input.gitCommonDir : null,
              input.defaultMode,
              setupCommand,
              setupCommand !== null && input.setupApproved === true ? at : null,
              input.sourceChatId ?? null,
              input.sourceRunId ?? null,
              at,
              at,
              at,
            );
            return decodeProjectCodebaseRow(
              dbPath,
              requireRow(dbPath, row, "missing_codebase_after_insert"),
            );
          });
        }),

      getCodebase: (codebaseId: string): StudioProjectCodebase | undefined =>
        runOp("get_codebase", () => getCodebaseSync(codebaseId)),

      /**
       * Codebases of active projects plus Personal (`projectId: null`) codebases,
       * or of one project (`string`) or Personal only (`null`) when named.
       */
      listCodebases: (options?: {
        readonly projectId?: string | null;
        readonly includeArchived?: boolean;
      }): ReadonlyArray<StudioProjectCodebase> =>
        runOp("list_codebases", () =>
          (options?.includeArchived === true
            ? listAllCodebasesStmt.all()
            : options?.projectId === undefined
              ? listActiveCodebasesStmt.all()
              : options.projectId === null
                ? listPersonalCodebasesStmt.all()
                : listProjectCodebasesStmt.all(options.projectId)
          ).map((row) => decodeProjectCodebaseRow(dbPath, row)),
        ),

      updateCodebase: (input: UpdateCodebaseInput): StudioProjectCodebase =>
        runOp("update_codebase", () => {
          assertNonEmptyId("project_codebase", "codebaseId", input.codebaseId);
          assertOptionalIsoTimestamp("project_codebase", "at", input.at);
          if (input.defaultMode !== undefined) {
            assertGuard(
              "project_codebase",
              "defaultMode",
              "invalid_default_mode",
              isStudioCodebaseDefaultMode,
              input.defaultMode,
            );
          }
          const nextCommand = normalizeSetupCommand(input.setupCommand);
          return inStudioTransaction(db, () => {
            const existing = requireCodebase(input.codebaseId);
            if (
              existing.projectId !== null &&
              selectActiveProjectStmt.get(existing.projectId) === undefined
            ) {
              throw new StudioNotFoundError({ entity: "project", id: existing.projectId });
            }
            const defaultMode = input.defaultMode ?? existing.defaultMode;
            assertDefaultModeFits(existing.isGitRepo, defaultMode);
            const at = input.at ?? nowIso();
            const setupCommand = nextCommand === undefined ? existing.setupCommand : nextCommand;
            const commandChanged = setupCommand !== existing.setupCommand;
            // A command runs only once the person approved that exact text.
            const setupApprovedAt =
              setupCommand === null || input.setupApproved === false
                ? null
                : input.setupApproved === true
                  ? commandChanged || existing.setupApprovedAt === null
                    ? at
                    : existing.setupApprovedAt
                  : commandChanged
                    ? null
                    : existing.setupApprovedAt;
            const row = updateCodebaseStmt.get(
              defaultMode,
              setupCommand,
              setupApprovedAt,
              at,
              input.codebaseId,
            );
            return decodeProjectCodebaseRow(
              dbPath,
              requireRow(dbPath, row, "missing_codebase_after_update"),
            );
          });
        }),

      moveCodebaseToProject: (input: {
        readonly codebaseId: string;
        readonly projectId: string | null;
        readonly at?: string;
      }): MoveCodebaseToProjectResult =>
        runOp("move_codebase_to_project", () => {
          assertNonEmptyId("project_codebase", "codebaseId", input.codebaseId);
          assertNullableId("project_codebase", "projectId", input.projectId);
          assertOptionalIsoTimestamp("project_codebase", "at", input.at);
          return inStudioTransaction(db, () => {
            const existing = requireCodebase(input.codebaseId);
            if (existing.projectId === input.projectId) {
              return { codebase: existing, chats: [] };
            }
            if (input.projectId !== null) {
              if (selectActiveProjectStmt.get(input.projectId) === undefined) {
                throw new StudioNotFoundError({ entity: "project", id: input.projectId });
              }
              if (selectCodebaseByRootStmt.get(input.projectId, existing.rootPath) !== undefined) {
                invalid("rootPath", "already_attached");
              }
            } else if (selectPersonalCodebaseByRootStmt.get(existing.rootPath) !== undefined) {
              invalid("rootPath", "already_attached");
            }
            const at = input.at ?? nowIso();
            const updatedRow = moveCodebaseProjectStmt.get(input.projectId, at, input.codebaseId);
            const codebase = decodeProjectCodebaseRow(
              dbPath,
              requireRow(dbPath, updatedRow, "missing_codebase_after_move"),
            );
            const chats = resetChatsForMovedCodebaseStmt
              .all(input.codebaseId, input.projectId)
              .map((row) => decodeChatRow(dbPath, row));
            for (const chat of chats) {
              retireChatSessionsStmt.run(at, chat.chatId);
            }
            return { codebase, chats };
          });
        }),

      /**
       * Removes a codebase from its project. Its threads move to the project
       * only; the folder on disk is never touched.
       */
      detachCodebase: (codebaseId: string): DetachCodebaseResult =>
        runOp("detach_codebase", () => {
          assertNonEmptyId("project_codebase", "codebaseId", codebaseId);
          return inStudioTransaction(db, () => {
            const codebase = requireCodebase(codebaseId);
            const chats = resetChatsForCodebaseStmt
              .all(codebaseId)
              .map((row) => decodeChatRow(dbPath, row));
            const retiredAt = nowIso();
            for (const chat of chats) {
              retireChatSessionsStmt.run(retiredAt, chat.chatId);
            }
            deleteCodebaseStmt.run(codebaseId);
            return { codebase, chats };
          });
        }),

      /**
       * Records the worktree made for a thread. Refused (not found) unless the
       * thread still works in `codebaseId` in `worktree` mode, so a thread
       * switched elsewhere while its worktree was being made keeps its new target.
       */
      setChatWorktree: (input: {
        readonly chatId: string;
        readonly codebaseId: string;
        readonly worktreePath: string;
        readonly worktreeBranch: string | null;
      }): StudioChat =>
        runOp("set_chat_worktree", () => {
          assertNonEmptyId("chat", "chatId", input.chatId);
          assertNonEmptyId("chat", "codebaseId", input.codebaseId);
          assertBoundedString("chat", "worktreePath", input.worktreePath, 1, 4_096);
          if (input.worktreePath.includes("\0") || !path.isAbsolute(input.worktreePath)) {
            throw new StudioInvalidInputError({
              entity: "chat",
              field: "worktreePath",
              reason: "expected_absolute_path",
            });
          }
          assertNullableBoundedString("chat", "worktreeBranch", input.worktreeBranch, 1, 255);
          return inStudioTransaction(db, () => {
            const row = setChatWorktreeStmt.get(
              input.worktreePath,
              input.worktreeBranch,
              input.chatId,
              input.codebaseId,
            );
            if (row === undefined) {
              throw new StudioNotFoundError({ entity: "chat", id: input.chatId });
            }
            return decodeChatRow(dbPath, row);
          });
        }),

      /**
       * Points a thread at one of its project's codebases, or at none. A
       * different codebase or mode forgets the thread's old worktree record.
       */
      setChatExecutionTarget: (input: {
        readonly chatId: string;
        readonly codebaseId: string | null;
        readonly executionMode: StudioExecutionMode;
      }): StudioChat =>
        runOp("set_chat_execution_target", () => {
          assertNonEmptyId("chat", "chatId", input.chatId);
          if (input.codebaseId !== null) {
            assertNonEmptyId("chat", "codebaseId", input.codebaseId);
          }
          return inStudioTransaction(db, () => {
            const row = selectChatStmt.get(input.chatId);
            const existing = row === undefined ? undefined : decodeChatRow(dbPath, row);
            if (existing === undefined || existing.deletedAt !== null) {
              throw new StudioNotFoundError({ entity: "chat", id: input.chatId });
            }
            if (
              existing.projectId !== null &&
              input.codebaseId !== null &&
              selectActiveProjectStmt.get(existing.projectId) === undefined
            ) {
              throw new StudioNotFoundError({ entity: "project", id: existing.projectId });
            }
            assertExecutionTarget({
              chatProjectId: existing.projectId,
              codebaseId: input.codebaseId,
              executionMode: input.executionMode,
              getCodebase: getCodebaseSync,
            });
            const keepsWorktree =
              existing.codebaseId === input.codebaseId &&
              existing.executionMode === input.executionMode;
            if (!keepsWorktree) {
              retireChatSessionsStmt.run(nowIso(), input.chatId);
            }
            const updated = setChatTargetStmt.get(
              input.codebaseId,
              input.executionMode,
              keepsWorktree ? existing.worktreePath : null,
              keepsWorktree ? existing.worktreeBranch : null,
              input.chatId,
            );
            return decodeChatRow(
              dbPath,
              requireRow(dbPath, updated, "missing_chat_after_target_update"),
            );
          });
        }),
    },
  };
};
