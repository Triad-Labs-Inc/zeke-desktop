import type {
  StudioChat,
  StudioCodebaseDefaultMode,
  StudioCodebaseOrigin,
  StudioExecutionMode,
  StudioProjectCodebase,
} from "@zeke/shared";
import {
  isStudioCodebaseOrigin,
  isStudioExecutionMode,
  studioBranchNameMaxLength,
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
  readonly setupCommand?: string | null;
  /** Saves `setupCommand` as approved to run; it never runs unless approved. */
  readonly setupApproved?: boolean;
  readonly sourceChatId?: string | null;
  readonly sourceRunId?: string | null;
  readonly at?: string;
}

export interface UpdateCodebaseInput {
  readonly codebaseId: string;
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

/** The one mode a thread may be given in a codebase: a Git checkout's own worktree, or the plain folder itself. */
const newThreadModeFor = (
  codebase: Pick<StudioProjectCodebase, "isGitRepo">,
): StudioCodebaseDefaultMode => (codebase.isGitRepo ? "worktree" : "folder");

/** Where a codebase's default remote is kept in `studio_settings`. */
const defaultRemoteKey = (codebaseId: string): string => `codebase_default_remote:${codebaseId}`;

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
 * Checks an execution target a thread is about to get: its codebase must be in
 * the thread's own project, and the mode the one that codebase gives threads.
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
  if (args.executionMode !== newThreadModeFor(codebase)) {
    throw new StudioInvalidInputError({
      entity: "chat",
      field: "executionMode",
      reason: codebase.isGitRepo ? "worktree_required" : "mode_not_allowed_for_codebase",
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
        SET setup_command = ?, setup_approved_at = ?, updated_at = ?
      WHERE codebase_id = ?
      RETURNING *`,
  );
  const setCodebaseDefaultBranchStmt = db.prepare(
    `UPDATE project_codebases
        SET default_branch = ?, updated_at = ?
      WHERE codebase_id = ? AND is_git_repo = 1
      RETURNING *`,
  );
  const selectDefaultRemoteStmt = db.prepare(
    "SELECT value_json FROM studio_settings WHERE setting_key = ?",
  );
  const upsertDefaultRemoteStmt = db.prepare(
    `INSERT INTO studio_settings (setting_key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT (setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  );
  const deleteDefaultRemoteStmt = db.prepare("DELETE FROM studio_settings WHERE setting_key = ?");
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
        SET codebase_id = ?, execution_mode = ?, worktree_path = NULL, worktree_branch = NULL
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
            studioBranchNameMaxLength,
          );
          assertNullableBoundedString(
            "project_codebase",
            "gitCommonDir",
            input.gitCommonDir,
            1,
            4_096,
          );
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
              newThreadModeFor(input),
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
          const nextCommand = normalizeSetupCommand(input.setupCommand);
          return inStudioTransaction(db, () => {
            const existing = requireCodebase(input.codebaseId);
            if (
              existing.projectId !== null &&
              selectActiveProjectStmt.get(existing.projectId) === undefined
            ) {
              throw new StudioNotFoundError({ entity: "project", id: existing.projectId });
            }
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
            const row = updateCodebaseStmt.get(setupCommand, setupApprovedAt, at, input.codebaseId);
            return decodeProjectCodebaseRow(
              dbPath,
              requireRow(dbPath, row, "missing_codebase_after_update"),
            );
          });
        }),

      /** Records the default branch the codebase's remote names now, and which remote that is. */
      setCodebaseDefaultBranch: (input: {
        readonly codebaseId: string;
        readonly defaultBranch: string;
        readonly defaultRemote: string;
      }): StudioProjectCodebase =>
        runOp("set_codebase_default_branch", () => {
          assertNonEmptyId("project_codebase", "codebaseId", input.codebaseId);
          for (const field of ["defaultBranch", "defaultRemote"] as const) {
            assertBoundedString(
              "project_codebase",
              field,
              input[field],
              1,
              studioBranchNameMaxLength,
            );
          }
          return inStudioTransaction(db, () => {
            const at = nowIso();
            const row = setCodebaseDefaultBranchStmt.get(input.defaultBranch, at, input.codebaseId);
            if (row === undefined) {
              throw new StudioNotFoundError({ entity: "project_codebase", id: input.codebaseId });
            }
            upsertDefaultRemoteStmt.run(
              defaultRemoteKey(input.codebaseId),
              JSON.stringify(input.defaultRemote),
              at,
            );
            return decodeProjectCodebaseRow(dbPath, row);
          });
        }),

      /** The remote saved with the codebase's default branch, or `null` when that never changed. */
      getCodebaseDefaultRemote: (codebaseId: string): string | null =>
        runOp("get_codebase_default_remote", () => {
          const raw = selectDefaultRemoteStmt.get(defaultRemoteKey(codebaseId))?.value_json;
          try {
            const remote: unknown = typeof raw === "string" ? JSON.parse(raw) : null;
            return typeof remote === "string" ? remote : null;
          } catch {
            return null;
          }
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
            deleteDefaultRemoteStmt.run(defaultRemoteKey(codebaseId));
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
       * Points a thread at one of its project's codebases, or at none. Once a
       * thread has its own worktree it stays there: another target is refused.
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
              existing.codebaseId === input.codebaseId &&
              existing.executionMode === input.executionMode
            ) {
              return existing;
            }
            if (existing.worktreePath !== null) {
              throw new StudioInvalidInputError({
                entity: "chat",
                field: "codebaseId",
                reason: "worktree_bound",
              });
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
            retireChatSessionsStmt.run(nowIso(), input.chatId);
            const updated = setChatTargetStmt.get(
              input.codebaseId,
              input.executionMode,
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
