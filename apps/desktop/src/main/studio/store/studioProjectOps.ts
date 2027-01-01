import type { StudioProject } from "@zeke/shared";
import { studioProjectTintCount } from "@zeke/shared/studioState";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { decodeProjectRow, inStudioTransaction, nowIso, requireRow } from "./studioRows.ts";
import { StudioNotFoundError } from "./studioStoreErrors.ts";
import {
  assertGuard,
  assertNonEmptyId,
  assertOptionalId,
  assertOptionalIsoTimestamp,
  isStudioProjectInstructions,
  isStudioProjectName,
  isStudioProjectTintIndex,
} from "./studioValidation.ts";

/**
 * Projects for one scoped Studio SQLite database: private groups of chats and
 * library files, each with instructions added to every run in its chats.
 * Archiving keeps the row, its chats, and its files; the window shows an
 * archived project's chats and files as in no project.
 */

export interface CreateProjectInput {
  readonly projectId?: string;
  readonly name: string;
  /** Missing picks the next of the six tints after the projects already made. */
  readonly tintIndex?: number;
  readonly instructions?: string;
  readonly createdAt?: string;
}

export interface UpdateProjectInput {
  readonly projectId: string;
  readonly name?: string;
  readonly tintIndex?: number;
  readonly instructions?: string;
  readonly updatedAt?: string;
}

const assertName = (name: unknown): void =>
  assertGuard("project", "name", "invalid_project_name", isStudioProjectName, name);

const assertInstructions = (instructions: unknown): void =>
  assertGuard(
    "project",
    "instructions",
    "invalid_project_instructions",
    isStudioProjectInstructions,
    instructions,
  );

const assertTint = (tintIndex: unknown): void =>
  assertGuard("project", "tintIndex", "invalid_project_tint", isStudioProjectTintIndex, tintIndex);

export const makeProjectOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
}) => {
  const { db, dbPath, runOp } = args;

  const selectProjectStmt = db.prepare("SELECT * FROM projects WHERE project_id = ?");
  const listActiveProjectsStmt = db.prepare(
    `SELECT * FROM projects WHERE archived_at IS NULL
      ORDER BY lower(name) ASC, created_at ASC, project_id ASC`,
  );
  const listAllProjectsStmt = db.prepare(
    `SELECT * FROM projects ORDER BY lower(name) ASC, created_at ASC, project_id ASC`,
  );
  const countProjectsStmt = db.prepare("SELECT count(*) AS count FROM projects");
  const insertProjectStmt = db.prepare(
    `INSERT INTO projects (project_id, name, tint_index, instructions, created_at, updated_at, archived_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)
     RETURNING *`,
  );
  const updateProjectStmt = db.prepare(
    `UPDATE projects
        SET name = ?, tint_index = ?, instructions = ?, updated_at = ?
      WHERE project_id = ?
      RETURNING *`,
  );
  const archiveProjectStmt = db.prepare(
    `UPDATE projects
        SET archived_at = ?, updated_at = ?
      WHERE project_id = ? AND archived_at IS NULL
      RETURNING *`,
  );
  const resetProjectChatCodebasesStmt = db.prepare(
    `UPDATE chats
        SET codebase_id = NULL, execution_mode = 'project_only',
            worktree_path = NULL, worktree_branch = NULL
      WHERE project_id = ?
        AND (codebase_id IS NOT NULL OR execution_mode != 'project_only'
             OR worktree_path IS NOT NULL OR worktree_branch IS NOT NULL)
      RETURNING chat_id`,
  );
  /** A list that loses its last project stays an empty one: used nowhere, not everywhere. */
  const takeFromConnectionsStmt = db.prepare(
    `UPDATE connection_projects
        SET project_ids_json = (SELECT json_group_array(value) FROM json_each(project_ids_json)
                                 WHERE value != ?1),
            updated_at = ?2
      WHERE EXISTS (SELECT 1 FROM json_each(project_ids_json) WHERE value = ?1)`,
  );
  const retireChatSessionsStmt = db.prepare(
    `UPDATE provider_sessions
        SET status = 'retired', updated_at = ?
      WHERE chat_id = ? AND status != 'retired'`,
  );

  const getProjectSync = (projectId: string): StudioProject | undefined => {
    const row = selectProjectStmt.get(projectId);
    return row === undefined ? undefined : decodeProjectRow(dbPath, row);
  };

  const requireProject = (projectId: string): StudioProject => {
    const project = getProjectSync(projectId);
    if (project === undefined) {
      throw new StudioNotFoundError({ entity: "project", id: projectId });
    }
    return project;
  };

  return {
    createProject: (input: CreateProjectInput): StudioProject =>
      runOp("create_project", () => {
        assertOptionalId("project", "projectId", input.projectId);
        assertOptionalIsoTimestamp("project", "createdAt", input.createdAt);
        const name = typeof input.name === "string" ? input.name.trim() : input.name;
        assertName(name);
        const instructions = input.instructions ?? "";
        assertInstructions(instructions);
        if (input.tintIndex !== undefined) {
          assertTint(input.tintIndex);
        }
        return inStudioTransaction(db, () => {
          const count = countProjectsStmt.get()?.count;
          const tintIndex =
            input.tintIndex ?? (typeof count === "number" ? count % studioProjectTintCount : 0);
          const createdAt = input.createdAt ?? nowIso();
          const row = insertProjectStmt.get(
            input.projectId ?? randomUUID(),
            name,
            tintIndex,
            instructions,
            createdAt,
            createdAt,
          );
          return decodeProjectRow(dbPath, requireRow(dbPath, row, "missing_project_after_insert"));
        });
      }),

    getProject: (projectId: string): StudioProject | undefined =>
      runOp("get_project", () => getProjectSync(projectId)),

    listProjects: (options?: {
      readonly includeArchived?: boolean;
    }): ReadonlyArray<StudioProject> =>
      runOp("list_projects", () =>
        (options?.includeArchived === true ? listAllProjectsStmt : listActiveProjectsStmt)
          .all()
          .map((row) => decodeProjectRow(dbPath, row)),
      ),

    updateProject: (input: UpdateProjectInput): StudioProject =>
      runOp("update_project", () => {
        assertNonEmptyId("project", "projectId", input.projectId);
        assertOptionalIsoTimestamp("project", "updatedAt", input.updatedAt);
        const name = typeof input.name === "string" ? input.name.trim() : input.name;
        if (name !== undefined) {
          assertName(name);
        }
        if (input.instructions !== undefined) {
          assertInstructions(input.instructions);
        }
        if (input.tintIndex !== undefined) {
          assertTint(input.tintIndex);
        }
        return inStudioTransaction(db, () => {
          const existing = requireProject(input.projectId);
          const row = updateProjectStmt.get(
            name ?? existing.name,
            input.tintIndex ?? existing.tintIndex,
            input.instructions ?? existing.instructions,
            input.updatedAt ?? nowIso(),
            input.projectId,
          );
          return decodeProjectRow(dbPath, requireRow(dbPath, row, "missing_project_after_update"));
        });
      }),

    /** Archives a project; its chats and files keep their place in it. Repeating is harmless. */
    archiveProject: (projectId: string, at?: string): StudioProject =>
      runOp("archive_project", () => {
        assertNonEmptyId("project", "projectId", projectId);
        assertOptionalIsoTimestamp("project", "at", at);
        return inStudioTransaction(db, () => {
          const existing = requireProject(projectId);
          if (existing.archivedAt !== null) {
            return existing;
          }
          const archivedAt = at ?? nowIso();
          const resetRows = resetProjectChatCodebasesStmt.all(projectId);
          for (const resetRow of resetRows) {
            if (typeof resetRow.chat_id === "string") {
              retireChatSessionsStmt.run(archivedAt, resetRow.chat_id);
            }
          }
          takeFromConnectionsStmt.run(projectId, archivedAt);
          const row = archiveProjectStmt.get(archivedAt, archivedAt, projectId);
          return decodeProjectRow(dbPath, requireRow(dbPath, row, "missing_project_after_archive"));
        });
      }),
  };
};
