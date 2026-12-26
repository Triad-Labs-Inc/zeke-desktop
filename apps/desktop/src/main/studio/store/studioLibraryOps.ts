import {
  type StudioLibraryFile,
  type StudioLibraryFileFilter,
  type StudioLibraryFileOrigin,
  type StudioLibraryFileVersion,
  type StudioLibrarySearchMatch,
  type StudioRunStatus,
  studioSnippetCloseSentinel,
  studioSnippetOpenSentinel,
} from "@zeke/shared";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BoardRunRows, BoardRunWrite } from "./studioBoardRunOps.ts";
import type { DocRunWrite } from "./studioDocRunOps.ts";
import {
  clampSqlLimit,
  decodeLibraryFileRow,
  decodeLibraryFileVersionRow,
  inStudioTransaction,
  nowIso,
  readNullableTextColumn,
  readTextColumn,
  requireRow,
  stripSearchSentinels,
} from "./studioRows.ts";
import { quoteFtsQuery } from "./studioFtsQuery.ts";
import { StudioNotFoundError } from "./studioStoreErrors.ts";
import { keepsPicturesSql } from "./studioThreadMessageOps.ts";
import {
  assertBoundedString,
  assertGuard,
  assertIsoTimestamp,
  assertNonEmptyId,
  assertNonNegativeInt,
  assertNullableBoundedString,
  assertNullableId,
  assertOptionalBoundedString,
  assertOptionalId,
  assertOptionalIsoTimestamp,
  assertPositiveInt,
  isStudioLibraryFileFilter,
  isStudioLibraryFileOrigin,
} from "./studioValidation.ts";

/**
 * Scope-owned private library file, version history, and FTS5 search operations
 * for one Studio SQLite database. Library files exist independently of chats so
 * deleting a chat detaches `source_chat_id` without removing files or search
 * index entries.
 */

// "No project" also covers files whose project was archived: the sidebar no
// longer lists that project, so its files would otherwise be unreachable.
const noActiveProjectCondition = `(f.project_id IS NULL OR EXISTS (
  SELECT 1 FROM projects p WHERE p.project_id = f.project_id AND p.archived_at IS NOT NULL
))`;

export interface UpsertLibraryFileInput {
  readonly fileId?: string;
  readonly sourceChatId?: string | null;
  readonly sourceChatTitle?: string | null;
  /**
   * The file's project. Missing keeps it, and a new or unassigned file
   * takes its source chat's project; `null` takes it out of any.
   */
  readonly projectId?: string | null;
  readonly origin: StudioLibraryFileOrigin;
  readonly relativePath: string;
  readonly storagePath: string;
  readonly originalPath?: string | null;
  readonly displayName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly at?: string;
  /** When true, refuse updating a soft-deleted library file instead of resurrecting it. */
  readonly rejectDeleted?: boolean;
}

export interface ListLibraryFilesOptions {
  /** String matches a specific source chat, `null` matches detached/standalone files, `undefined` returns all files in the scope. */
  readonly sourceChatId?: string | null;
  /** String matches one project, `null` files in no project, `undefined` every file. */
  readonly projectId?: string | null;
  readonly origin?: StudioLibraryFileOrigin;
  readonly filter?: StudioLibraryFileFilter;
  /** Only files of this name, or at this path, however its accents are put together. */
  readonly named?: string;
  readonly includeDeleted?: boolean;
  readonly limit?: number;
  readonly after?: { readonly updatedAt: string; readonly fileId: string };
}

export interface RecordLibraryFileVersionInput {
  readonly versionId?: string;
  readonly fileId: string;
  readonly versionNumber: number;
  readonly runId?: string | null;
  readonly snapshotPath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly pinned?: boolean;
  readonly createdAt?: string;
  /**
   * When `true` and the file already has a committed `latest_version_id`, inserts
   * the version row into history ONLY without changing `library_files.latest_version_id`,
   * `size_bytes`, `updated_at`, or invalidating FTS5. Makes historical backup and stale-draft
   * archival 100% crash-atomic in one SQLite transaction.
   */
  readonly preserveExistingLatest?: boolean;
}

export interface CommitLibraryFileWithVersionInput {
  readonly file: UpsertLibraryFileInput;
  readonly version: {
    readonly versionId?: string;
    readonly versionNumber: number;
    readonly runId?: string | null;
    readonly snapshotPath: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly pinned?: boolean;
    readonly createdAt?: string;
  };
  /** See `RecordLibraryFileVersionInput.preserveExistingLatest`. */
  readonly preserveExistingLatest?: boolean;
  /** Of a whiteboard: what the agent runs' rows say once this version is there. */
  readonly boardRuns?: ReadonlyArray<BoardRunWrite>;
  /** Of a version that takes the place of one just committed: the rows that one changed. */
  readonly boardRunsBack?: BoardRunRows;
  /** Of a private doc: what the version means for the runs that changed it. Left out, none of that holds. */
  readonly docRun?: DocRunWrite;
}

export interface CommitLibraryFileWithVersionResult {
  /** The rows `boardRuns` changed, as they were. */
  readonly boardRunsBefore?: BoardRunRows;
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion;
}

export interface IndexLibraryFileContentInput {
  readonly fileId: string;
  readonly displayName?: string;
  readonly relativePath?: string;
  readonly content: string;
  /** When provided, refuses to write if a newer version has already superseded this one. */
  readonly expectedVersionId?: string;
}

export interface UnindexedLibraryFileCursor {
  readonly updatedAt: string;
  readonly fileId: string;
}

export interface UnindexedLibraryFileEntry {
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion;
}

export interface SearchLibraryFilesOptions {
  readonly limit?: number;
  readonly filter?: StudioLibraryFileFilter;
  /** String matches a specific source chat, `null` matches detached/standalone files, `undefined` searches all files in the scope. */
  readonly sourceChatId?: string | null;
  /** String matches one project, `null` files in no project, `undefined` every file. */
  readonly projectId?: string | null;
}

const validateUpsertFileInput = (input: UpsertLibraryFileInput): void => {
  assertOptionalId("library_file", "fileId", input.fileId);
  assertNullableId("library_file", "sourceChatId", input.sourceChatId);
  assertNullableId("library_file", "projectId", input.projectId);
  assertGuard(
    "library_file",
    "origin",
    "invalid_library_file_origin",
    isStudioLibraryFileOrigin,
    input.origin,
  );
  assertBoundedString("library_file", "relativePath", input.relativePath, 1, 1024);
  assertBoundedString("library_file", "storagePath", input.storagePath, 1, 1024);
  assertNullableBoundedString("library_file", "originalPath", input.originalPath, 1, 1024);
  assertBoundedString("library_file", "displayName", input.displayName, 1, 255);
  assertBoundedString("library_file", "mimeType", input.mimeType, 1, 255);
  assertNonNegativeInt("library_file", "sizeBytes", input.sizeBytes);
  assertOptionalIsoTimestamp("library_file", "at", input.at);
};

const sqlExtMatch = (alias: string, exts: ReadonlyArray<string>): string =>
  `(${exts
    .map(
      (ext) =>
        `(lower(${alias}.relative_path) LIKE '%_.${ext}' AND lower(${alias}.relative_path) NOT LIKE '%/.${ext}')`,
    )
    .join(" OR ")})`;

const filterExtensionsByCategory: Readonly<
  Record<Exclude<StudioLibraryFileFilter, "all" | "other">, ReadonlyArray<string>>
> = {
  pdf: ["pdf"],
  spreadsheet: ["xlsx", "xls", "csv", "tsv", "sheets.json"],
  presentation: ["pptx", "ppt", "slides.json"],
  whiteboard: ["board.json"],
  markdown: ["md", "markdown", "txt", "docx", "doc", "rtf", "doc.json"],
  image: ["png", "jpg", "jpeg", "gif", "webp", "svg"],
  code: [
    "ts",
    "tsx",
    "js",
    "mjs",
    "cjs",
    "jsx",
    "py",
    "rs",
    "go",
    "rb",
    "java",
    "c",
    "cc",
    "cpp",
    "h",
    "hpp",
    "cs",
    "swift",
    "kt",
    "sql",
    "sh",
    "bash",
    "zsh",
    "json",
    "yaml",
    "yml",
    "toml",
    "css",
    "html",
    "xml",
  ],
};

const knownNonOtherExts: ReadonlyArray<string> = Object.values(filterExtensionsByCategory).flat();

/** Studio's own documents end in `.json` too, but are never code. */
const nativeDocumentExts: ReadonlyArray<string> = [
  "slides.json",
  "sheets.json",
  "doc.json",
  "board.json",
];

const sqlFilterClause = (filter: StudioLibraryFileFilter, alias = "f"): string => {
  assertGuard(
    "library_file",
    "filter",
    "invalid_library_file_filter",
    isStudioLibraryFileFilter,
    filter,
  );
  if (filter === "all") {
    return "1 = 1";
  }
  if (filter === "other") {
    return `NOT ${sqlExtMatch(alias, knownNonOtherExts)}`;
  }
  if (filter === "code") {
    return `(${sqlExtMatch(alias, filterExtensionsByCategory.code)} AND NOT ${sqlExtMatch(alias, nativeDocumentExts)})`;
  }
  return sqlExtMatch(alias, filterExtensionsByCategory[filter]);
};

export const makeLibraryOps = (args: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly runOp: <A>(operation: string, work: () => A) => A;
  readonly runSummaryOf: (
    runId: string,
  ) => { readonly chatId: string; readonly status: StudioRunStatus } | undefined;
  readonly writeBoardRunsInTx: (
    fileId: string,
    writes: ReadonlyArray<BoardRunWrite>,
  ) => BoardRunRows;
  readonly putBoardRunsBackInTx: (rows: BoardRunRows) => void;
  readonly writeDocRunInTx: (fileId: string, write: DocRunWrite | undefined) => void;
}) => {
  const { db, dbPath, runOp, runSummaryOf, writeBoardRunsInTx, putBoardRunsBackInTx } = args;

  const selectChatTitleStmt = db.prepare("SELECT title, project_id FROM chats WHERE chat_id = ?");
  const selectActiveProjectStmt = db.prepare(
    "SELECT 1 FROM projects WHERE project_id = ? AND archived_at IS NULL",
  );
  const moveFileStmt = db.prepare(
    `UPDATE library_files SET project_id = ?
      WHERE file_id = ? AND deleted_at IS NULL
      RETURNING *`,
  );
  const selectFileByIdStmt = db.prepare("SELECT * FROM library_files WHERE file_id = ?");
  const selectActiveFileByIdStmt = db.prepare(
    "SELECT * FROM library_files WHERE file_id = ? AND deleted_at IS NULL",
  );
  const selectActiveFileByChatPathStmt = db.prepare(
    `SELECT * FROM library_files
      WHERE source_chat_id = ? AND relative_path = ? AND deleted_at IS NULL`,
  );
  const selectActivePathsEndingWithStmt = db.prepare(
    `SELECT relative_path FROM library_files
      WHERE deleted_at IS NULL AND relative_path LIKE ? ESCAPE '\\'`,
  );
  // A ref names a file by its path, its shown name, or the name it has on
  // disk, which a Studio document keeps after its title (shown name) changes.
  const selectActiveFilesByChatRefStmt = db.prepare(
    `SELECT * FROM library_files
      WHERE source_chat_id = ?
        AND deleted_at IS NULL
        AND (relative_path = ? OR display_name = ?
             OR storage_path = 'library/' || file_id || '/current/' || ?)
      ORDER BY CASE WHEN relative_path = ? THEN 0 ELSE 1 END ASC, updated_at DESC, file_id ASC
      LIMIT ?`,
  );
  const selectActiveFilesByScopeRefStmt = db.prepare(
    `SELECT * FROM library_files
      WHERE deleted_at IS NULL
        AND (relative_path = ? OR display_name = ?
             OR storage_path = 'library/' || file_id || '/current/' || ?)
      ORDER BY CASE WHEN relative_path = ? THEN 0 ELSE 1 END ASC, updated_at DESC, file_id ASC
      LIMIT ?`,
  );
  const insertFileStmt = db.prepare(
    `INSERT INTO library_files (
       file_id, source_chat_id, source_chat_title, origin, relative_path,
       storage_path, original_path, display_name, mime_type, size_bytes,
       latest_version_id, created_at, updated_at, deleted_at, project_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)
     RETURNING *`,
  );
  const updateFileStmt = db.prepare(
    `UPDATE library_files
        SET source_chat_id = ?,
            source_chat_title = ?,
            origin = ?,
            relative_path = ?,
            storage_path = ?,
            original_path = ?,
            display_name = ?,
            mime_type = ?,
            size_bytes = ?,
            updated_at = ?,
            deleted_at = NULL,
            project_id = ?
      WHERE file_id = ?
      RETURNING *`,
  );
  const hasFileStmt = db.prepare("SELECT 1 FROM library_files WHERE file_id = ?");
  const selectFileLatestVersionStmt = db.prepare(
    "SELECT latest_version_id FROM library_files WHERE file_id = ?",
  );
  const maxVersionNumStmt = db.prepare(
    "SELECT MAX(version_number) AS max_version FROM library_file_versions WHERE file_id = ?",
  );
  const insertVersionStmt = db.prepare(
    `INSERT INTO library_file_versions (
       version_id, file_id, version_number, run_id, snapshot_path,
       sha256, size_bytes, pinned, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
  );
  const updateFileLatestVersionStmt = db.prepare(
    `UPDATE library_files
        SET latest_version_id = ?, size_bytes = ?, updated_at = ?
      WHERE file_id = ?`,
  );
  const selectVersionStmt = db.prepare(
    "SELECT * FROM library_file_versions WHERE file_id = ? AND version_number = ?",
  );
  const listVersionsStmt = db.prepare(
    `SELECT v.*
       FROM library_file_versions AS v
       INNER JOIN library_files AS f ON f.file_id = v.file_id
      WHERE v.file_id = ?
      ORDER BY CASE WHEN v.version_id = f.latest_version_id THEN 0 ELSE 1 END ASC,
               v.version_number DESC`,
  );
  const deleteVersionStmt = db.prepare(
    `DELETE FROM library_file_versions
      WHERE file_id = ? AND version_id = ?
      RETURNING *`,
  );
  // A picture of a question is one version of a file, whatever became of the file since.
  // `CROSS JOIN` keeps this order: the few questions first, never every version of the library.
  const keptForQuestionsSql = `
       FROM thread_messages q
      CROSS JOIN json_tree(q.payload_json, '$.ui.spec.elements') preview
      CROSS JOIN library_file_versions v
      WHERE ${keepsPicturesSql("q")}
        AND preview.key = 'fileId' AND preview.value = v.file_id
        AND json_extract(q.payload_json, preview.path || '.versionNumber') = v.version_number`;
  const isKeptForQuestionStmt = db.prepare(
    `SELECT 1 ${keptForQuestionsSql} AND v.file_id = ? AND v.version_id = ? LIMIT 1`,
  );
  const listKeptForQuestionsStmt = db.prepare(
    `SELECT DISTINCT v.version_id, v.file_id ${keptForQuestionsSql}`,
  );
  const softDeleteFileStmt = db.prepare(
    `UPDATE library_files
        SET deleted_at = ?, updated_at = ?
      WHERE file_id = ?
      RETURNING *`,
  );
  const selectIndexableFileStmt = db.prepare(
    `SELECT display_name, relative_path
       FROM library_files
      WHERE file_id = ?
        AND deleted_at IS NULL
        AND (? IS NULL OR latest_version_id = ?)`,
  );
  const deleteFtsStmt = db.prepare("DELETE FROM library_file_search_fts WHERE file_id = ?");
  const setCreatedRunStmt = db.prepare(
    "UPDATE library_files SET created_run_id = ? WHERE file_id = ?",
  );
  const purgeVersionsStmt = db.prepare("DELETE FROM library_file_versions WHERE file_id = ?");
  const purgeFileStmt = db.prepare("DELETE FROM library_files WHERE file_id = ? RETURNING file_id");
  const insertFtsStmt = db.prepare(
    `INSERT INTO library_file_search_fts (file_id, display_name, relative_path, content)
     VALUES (?, ?, ?, ?)`,
  );
  const updateFtsMetadataStmt = db.prepare(
    `UPDATE library_file_search_fts
        SET display_name = ?, relative_path = ?
      WHERE file_id = ?`,
  );
  const selectUnindexedFirstStmt = db.prepare(
    `SELECT f.*,
            v.version_id AS v_version_id,
            v.version_number AS v_version_number,
            v.run_id AS v_run_id,
            v.snapshot_path AS v_snapshot_path,
            v.sha256 AS v_sha256,
            v.size_bytes AS v_size_bytes,
            v.pinned AS v_pinned,
            v.created_at AS v_created_at
       FROM library_files AS f
       INNER JOIN library_file_versions AS v
         ON v.file_id = f.file_id AND v.version_id = f.latest_version_id
       LEFT JOIN library_file_search_fts AS fts
         ON fts.file_id = f.file_id
      WHERE f.deleted_at IS NULL
        AND fts.file_id IS NULL
      ORDER BY f.updated_at DESC, f.file_id ASC
      LIMIT ?`,
  );
  const selectUnindexedAfterStmt = db.prepare(
    `SELECT f.*,
            v.version_id AS v_version_id,
            v.version_number AS v_version_number,
            v.run_id AS v_run_id,
            v.snapshot_path AS v_snapshot_path,
            v.sha256 AS v_sha256,
            v.size_bytes AS v_size_bytes,
            v.pinned AS v_pinned,
            v.created_at AS v_created_at
       FROM library_files AS f
       INNER JOIN library_file_versions AS v
         ON v.file_id = f.file_id AND v.version_id = f.latest_version_id
       LEFT JOIN library_file_search_fts AS fts
         ON fts.file_id = f.file_id
      WHERE f.deleted_at IS NULL
        AND fts.file_id IS NULL
        AND (f.updated_at < ? OR (f.updated_at = ? AND f.file_id > ?))
      ORDER BY f.updated_at DESC, f.file_id ASC
      LIMIT ?`,
  );

  const lookupChat = (
    chatId: string,
  ): { readonly title: string; readonly projectId: string | null } => {
    const row = selectChatTitleStmt.get(chatId);
    if (row === undefined) throw new StudioNotFoundError({ entity: "chat", id: chatId });
    return {
      title: readTextColumn(dbPath, row.title, "corrupt_chat_title"),
      projectId: readNullableTextColumn(dbPath, row.project_id, "corrupt_chat_project_id"),
    };
  };

  const assertActiveProject = (projectId: string): void => {
    if (selectActiveProjectStmt.get(projectId) === undefined) {
      throw new StudioNotFoundError({ entity: "project", id: projectId });
    }
  };

  const upsertLibraryFileInTx = (input: UpsertLibraryFileInput): StudioLibraryFile => {
    const at = input.at ?? nowIso();
    const sourceChatId = input.sourceChatId ?? null;

    // Never fall back to `(sourceChatId, relativePath)` when an explicit `fileId` is provided:
    // doing so would silently overwrite a different file's `storagePath`.
    let existingRow = input.fileId !== undefined ? selectFileByIdStmt.get(input.fileId) : undefined;
    if (existingRow === undefined && input.fileId === undefined && sourceChatId !== null) {
      existingRow = selectActiveFileByChatPathStmt.get(sourceChatId, input.relativePath);
    }

    if (input.projectId !== undefined && input.projectId !== null) {
      assertActiveProject(input.projectId);
    }

    if (existingRow === undefined) {
      const chat = sourceChatId !== null ? lookupChat(sourceChatId) : null;
      const chatTitle = chat?.title ?? null;
      const sourceChatTitle =
        input.sourceChatTitle !== undefined ? input.sourceChatTitle : chatTitle;
      const projectId = input.projectId !== undefined ? input.projectId : (chat?.projectId ?? null);
      const fileId = input.fileId ?? randomUUID();
      const row = insertFileStmt.get(
        fileId,
        sourceChatId,
        sourceChatTitle,
        input.origin,
        input.relativePath,
        input.storagePath,
        input.originalPath ?? null,
        input.displayName,
        input.mimeType,
        input.sizeBytes,
        at,
        at,
        projectId,
      );
      return decodeLibraryFileRow(
        dbPath,
        requireRow(dbPath, row, "missing_library_file_after_insert"),
      );
    }

    const existing = decodeLibraryFileRow(dbPath, existingRow);
    if (input.rejectDeleted === true && existing.deletedAt !== null) {
      throw new StudioNotFoundError({ entity: "library_file", id: existing.fileId });
    }
    const nextSourceChatId =
      input.sourceChatId === undefined ? existing.sourceChatId : input.sourceChatId;
    const nextChat = nextSourceChatId !== null ? lookupChat(nextSourceChatId) : null;
    const chatTitle = nextChat?.title ?? null;
    const nextProjectId = input.projectId !== undefined ? input.projectId : existing.projectId;
    const nextSourceChatTitle =
      input.sourceChatTitle !== undefined
        ? input.sourceChatTitle
        : nextSourceChatId !== null &&
            (nextSourceChatId !== existing.sourceChatId || existing.sourceChatTitle === null)
          ? chatTitle
          : existing.sourceChatTitle;
    const nextOriginalPath =
      input.originalPath === undefined ? existing.originalPath : input.originalPath;

    const row = updateFileStmt.get(
      nextSourceChatId,
      nextSourceChatTitle,
      input.origin,
      input.relativePath,
      input.storagePath,
      nextOriginalPath,
      input.displayName,
      input.mimeType,
      input.sizeBytes,
      at,
      nextProjectId,
      existing.fileId,
    );
    if (
      existing.displayName !== input.displayName ||
      existing.relativePath !== input.relativePath
    ) {
      updateFtsMetadataStmt.run(
        stripSearchSentinels(input.displayName),
        stripSearchSentinels(input.relativePath),
        existing.fileId,
      );
    }
    return decodeLibraryFileRow(
      dbPath,
      requireRow(dbPath, row, "missing_library_file_after_update"),
    );
  };

  const recordVersionInTx = (input: RecordLibraryFileVersionInput): StudioLibraryFileVersion => {
    if (hasFileStmt.get(input.fileId) === undefined) {
      throw new StudioNotFoundError({ entity: "library_file", id: input.fileId });
    }
    if (
      input.runId !== undefined &&
      input.runId !== null &&
      runSummaryOf(input.runId) === undefined
    ) {
      throw new StudioNotFoundError({ entity: "run", id: input.runId });
    }
    const maxVersionRow = maxVersionNumStmt.get(input.fileId);
    const currentMaxVersion =
      typeof maxVersionRow?.max_version === "number" ? maxVersionRow.max_version : 0;

    const versionId = input.versionId ?? randomUUID();
    const createdAt = input.createdAt ?? nowIso();
    const row = insertVersionStmt.get(
      versionId,
      input.fileId,
      input.versionNumber,
      input.runId ?? null,
      input.snapshotPath,
      input.sha256,
      input.sizeBytes,
      input.pinned ? 1 : 0,
      createdAt,
    );

    if (input.versionNumber === 1 && input.runId != null) {
      setCreatedRunStmt.run(input.runId, input.fileId);
    }

    const existingLatestRow =
      input.preserveExistingLatest === true
        ? selectFileLatestVersionStmt.get(input.fileId)
        : undefined;
    const keepCurrentLatest =
      input.preserveExistingLatest === true &&
      existingLatestRow !== undefined &&
      typeof existingLatestRow.latest_version_id === "string";

    if (!keepCurrentLatest && input.versionNumber > currentMaxVersion) {
      updateFileLatestVersionStmt.run(versionId, input.sizeBytes, createdAt, input.fileId);
      // Invalidate any stale FTS5 row from an older version atomically.
      deleteFtsStmt.run(input.fileId);
    }

    return decodeLibraryFileVersionRow(
      dbPath,
      requireRow(dbPath, row, "missing_library_file_version_after_insert"),
    );
  };

  return {
    upsertLibraryFile: (input: UpsertLibraryFileInput): StudioLibraryFile =>
      runOp("upsert_library_file", () => {
        validateUpsertFileInput(input);
        return inStudioTransaction(db, () => upsertLibraryFileInTx(input));
      }),

    commitLibraryFileWithVersion: (
      input: CommitLibraryFileWithVersionInput,
    ): CommitLibraryFileWithVersionResult =>
      runOp("commit_library_file_with_version", () => {
        validateUpsertFileInput(input.file);
        assertOptionalId("library_file_version", "versionId", input.version.versionId);
        assertPositiveInt("library_file_version", "versionNumber", input.version.versionNumber);
        assertNullableId("library_file_version", "runId", input.version.runId);
        assertBoundedString(
          "library_file_version",
          "snapshotPath",
          input.version.snapshotPath,
          1,
          1024,
        );
        assertNonEmptyId("library_file_version", "sha256", input.version.sha256);
        assertNonNegativeInt("library_file_version", "sizeBytes", input.version.sizeBytes);
        assertOptionalIsoTimestamp("library_file_version", "createdAt", input.version.createdAt);
        return inStudioTransaction(db, () => {
          const existingBefore =
            input.preserveExistingLatest === true && input.file.fileId !== undefined
              ? selectActiveFileByIdStmt.get(input.file.fileId)
              : undefined;
          const keepExistingHead =
            existingBefore !== undefined && typeof existingBefore.latest_version_id === "string";
          const upserted = keepExistingHead
            ? decodeLibraryFileRow(dbPath, existingBefore)
            : upsertLibraryFileInTx(input.file);
          const version = recordVersionInTx({
            fileId: upserted.fileId,
            versionNumber: input.version.versionNumber,
            snapshotPath: input.version.snapshotPath,
            sha256: input.version.sha256,
            sizeBytes: input.version.sizeBytes,
            ...(input.version.versionId !== undefined
              ? { versionId: input.version.versionId }
              : {}),
            ...(input.version.runId !== undefined ? { runId: input.version.runId } : {}),
            ...(input.version.pinned !== undefined ? { pinned: input.version.pinned } : {}),
            ...(input.version.createdAt !== undefined
              ? { createdAt: input.version.createdAt }
              : {}),
            ...(keepExistingHead ? { preserveExistingLatest: true } : {}),
          });
          if (input.boardRunsBack !== undefined) putBoardRunsBackInTx(input.boardRunsBack);
          const boardRunsBefore =
            input.boardRuns === undefined
              ? undefined
              : writeBoardRunsInTx(upserted.fileId, input.boardRuns);
          if (!keepExistingHead) args.writeDocRunInTx(upserted.fileId, input.docRun);
          const latestRow = selectFileByIdStmt.get(upserted.fileId);
          const file = latestRow !== undefined ? decodeLibraryFileRow(dbPath, latestRow) : upserted;
          return { file, version, ...(boardRunsBefore === undefined ? {} : { boardRunsBefore }) };
        });
      }),

    getLibraryFile: (
      fileId: string,
      options?: { readonly includeDeleted?: boolean },
    ): StudioLibraryFile | undefined =>
      runOp("get_library_file", () => {
        const row = (options?.includeDeleted ? selectFileByIdStmt : selectActiveFileByIdStmt).get(
          fileId,
        );
        return row === undefined ? undefined : decodeLibraryFileRow(dbPath, row);
      }),

    getLibraryFileByChatPath: (
      sourceChatId: string,
      relativePath: string,
    ): StudioLibraryFile | undefined =>
      runOp("get_library_file_by_chat_path", () => {
        assertNonEmptyId("library_file", "sourceChatId", sourceChatId);
        assertBoundedString("library_file", "relativePath", relativePath, 1, 1024);
        const row = selectActiveFileByChatPathStmt.get(sourceChatId, relativePath);
        return row === undefined ? undefined : decodeLibraryFileRow(dbPath, row);
      }),

    /**
     * The relative path of every live file in the library that ends with
     * `suffix`, with no cap, for picking a name no file has. SQLite's
     * `LIKE` ignores case for ASCII letters only: give an ASCII suffix.
     */
    listActiveRelativePathsEndingWith: (suffix: string): ReadonlyArray<string> =>
      runOp("list_active_relative_paths_ending_with", () => {
        assertBoundedString("library_file", "suffix", suffix, 1, 1024);
        const pattern = `%${suffix.replaceAll(/[\\%_]/g, (ch) => `\\${ch}`)}`;
        return selectActivePathsEndingWithStmt
          .all(pattern)
          .map((row) => readTextColumn(dbPath, row.relative_path, "corrupt_library_relative_path"));
      }),

    findActiveLibraryFilesByRef: (
      ref: string,
      options?: { readonly sourceChatId?: string; readonly limit?: number },
    ): ReadonlyArray<StudioLibraryFile> =>
      runOp("find_active_library_files_by_ref", () => {
        assertBoundedString("library_file", "ref", ref, 1, 1024);
        if (options?.sourceChatId !== undefined) {
          assertNonEmptyId("library_file", "sourceChatId", options.sourceChatId);
        }
        const safeLimit = clampSqlLimit(options?.limit ?? 10, 10, 50);
        if (safeLimit === 0) {
          return [];
        }
        const rows =
          options?.sourceChatId !== undefined
            ? selectActiveFilesByChatRefStmt.all(
                options.sourceChatId,
                ref,
                ref,
                ref,
                ref,
                safeLimit,
              )
            : selectActiveFilesByScopeRefStmt.all(ref, ref, ref, ref, safeLimit);
        return rows.map((row) => decodeLibraryFileRow(dbPath, row));
      }),

    listActiveLibraryFilesTouchedByRuns: (
      runIds: ReadonlyArray<string>,
      limit = 64,
    ): ReadonlyArray<{ readonly runId: string; readonly file: StudioLibraryFile }> =>
      runOp("list_active_library_files_touched_by_runs", () => {
        const uniqueRunIds = Array.from(
          new Set(runIds.filter((id) => typeof id === "string" && id.trim().length > 0)),
        ).slice(-64);
        const safeLimit = clampSqlLimit(limit, 64, 128);
        if (uniqueRunIds.length === 0 || safeLimit === 0) {
          return [];
        }
        for (const runId of uniqueRunIds) {
          assertNonEmptyId("library_file_version", "runId", runId);
        }
        const placeholders = uniqueRunIds.map(() => "?").join(", ");
        const stmt = db.prepare(
          // A doc's older versions go as the person types on; what each run changed there stays.
          `SELECT t.run_id AS touched_run_id, f.*
             FROM (
               SELECT run_id, file_id, created_at AS touched_at FROM library_file_versions
               UNION ALL
               SELECT run_id, file_id, changed_at FROM doc_run_changes
             ) AS t
             INNER JOIN library_files AS f ON f.file_id = t.file_id
            WHERE t.run_id IN (${placeholders})
              AND f.deleted_at IS NULL
            GROUP BY t.run_id, t.file_id
            ORDER BY max(t.touched_at) DESC, f.file_id ASC
            LIMIT ?`,
        );
        const rows = stmt.all(...uniqueRunIds, safeLimit);
        return rows.map((row) => ({
          runId: readTextColumn(dbPath, row.touched_run_id, "corrupt_version_run_id"),
          file: decodeLibraryFileRow(dbPath, row),
        }));
      }),

    listLibraryFiles: (options?: ListLibraryFilesOptions): ReadonlyArray<StudioLibraryFile> =>
      runOp("list_library_files", () => {
        const safeLimit = clampSqlLimit(options?.limit ?? 500, 500, 1_000);
        if (safeLimit === 0) {
          return [];
        }
        const conditions: Array<string> = [];
        const params: Array<string | number> = [];

        if (!options?.includeDeleted) {
          conditions.push("f.deleted_at IS NULL");
        }
        if (options?.sourceChatId === null) {
          conditions.push("f.source_chat_id IS NULL");
        } else if (options?.sourceChatId !== undefined) {
          conditions.push("f.source_chat_id = ?");
          params.push(options.sourceChatId);
        }
        if (options?.projectId === null) {
          conditions.push(noActiveProjectCondition);
        } else if (options?.projectId !== undefined) {
          conditions.push("f.project_id = ?");
          params.push(options.projectId);
        }
        if (options?.origin !== undefined) {
          conditions.push("f.origin = ?");
          params.push(options.origin);
        }
        const filter = options?.filter ?? "all";
        if (filter !== "all") {
          conditions.push(sqlFilterClause(filter));
        }
        if (options?.named !== undefined) {
          const { named } = options;
          const forms = JSON.stringify([named, named.normalize("NFC"), named.normalize("NFD")]);
          const isNamed = "IN (SELECT value FROM json_each(?))";
          conditions.push(`(f.display_name ${isNamed} OR f.relative_path ${isNamed})`);
          params.push(forms, forms);
        }
        if (options?.after !== undefined) {
          conditions.push("(f.updated_at < ? OR (f.updated_at = ? AND f.file_id > ?))");
          params.push(options.after.updatedAt, options.after.updatedAt, options.after.fileId);
        }

        const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
        return db
          .prepare(
            `SELECT f.*
               FROM library_files AS f
              ${where}
              ORDER BY f.updated_at DESC, f.file_id ASC
              LIMIT ?`,
          )
          .all(...params, safeLimit)
          .map((row) => decodeLibraryFileRow(dbPath, row));
      }),

    /** Moves a live file into an active project, or out of any (`null`). */
    moveLibraryFileToProject: (fileId: string, projectId: string | null): StudioLibraryFile =>
      runOp("move_library_file_to_project", () => {
        assertNonEmptyId("library_file", "fileId", fileId);
        assertNullableId("library_file", "projectId", projectId);
        return inStudioTransaction(db, () => {
          if (projectId !== null) {
            assertActiveProject(projectId);
          }
          const row = moveFileStmt.get(projectId, fileId);
          if (row === undefined) {
            throw new StudioNotFoundError({ entity: "library_file", id: fileId });
          }
          return decodeLibraryFileRow(dbPath, row);
        });
      }),

    recordLibraryFileVersion: (input: RecordLibraryFileVersionInput): StudioLibraryFileVersion =>
      runOp("record_library_file_version", () => {
        assertOptionalId("library_file_version", "versionId", input.versionId);
        assertNonEmptyId("library_file_version", "fileId", input.fileId);
        assertPositiveInt("library_file_version", "versionNumber", input.versionNumber);
        assertNullableId("library_file_version", "runId", input.runId);
        assertBoundedString("library_file_version", "snapshotPath", input.snapshotPath, 1, 1024);
        assertNonEmptyId("library_file_version", "sha256", input.sha256);
        assertNonNegativeInt("library_file_version", "sizeBytes", input.sizeBytes);
        assertOptionalIsoTimestamp("library_file_version", "createdAt", input.createdAt);
        return inStudioTransaction(db, () => recordVersionInTx(input));
      }),

    getLibraryFileVersion: (
      fileId: string,
      versionNumber: number,
    ): StudioLibraryFileVersion | undefined =>
      runOp("get_library_file_version", () => {
        const row = selectVersionStmt.get(fileId, versionNumber);
        return row === undefined ? undefined : decodeLibraryFileVersionRow(dbPath, row);
      }),

    listLibraryFileVersions: (fileId: string): ReadonlyArray<StudioLibraryFileVersion> =>
      runOp("list_library_file_versions", () =>
        listVersionsStmt.all(fileId).map((row) => decodeLibraryFileVersionRow(dbPath, row)),
      ),

    /** The file of each version that is kept for a question, by the version's ID. */
    listVersionsKeptForQuestions: (): ReadonlyMap<string, string> =>
      runOp(
        "list_versions_kept_for_questions",
        () =>
          new Map(
            listKeptForQuestionsStmt
              .all()
              .map((row) => [
                readTextColumn(dbPath, row.version_id, "corrupt_version_id"),
                readTextColumn(dbPath, row.file_id, "corrupt_version_file_id"),
              ]),
          ),
      ),

    /** Deletes versions, but never the latest, nor one kept for a question. Answers those deleted. */
    deleteLibraryFileVersions: (
      fileId: string,
      versionIds: ReadonlyArray<string>,
    ): ReadonlyArray<StudioLibraryFileVersion> =>
      runOp("delete_library_file_versions", () => {
        assertNonEmptyId("library_file_version", "fileId", fileId);
        for (const versionId of versionIds) {
          assertNonEmptyId("library_file_version", "versionIds", versionId);
        }
        return inStudioTransaction(db, () => {
          if (versionIds.length === 0) {
            return [];
          }
          const fileRow = selectFileLatestVersionStmt.get(fileId);
          const latestVersionId =
            fileRow !== undefined && typeof fileRow.latest_version_id === "string"
              ? fileRow.latest_version_id
              : null;
          const deleted: Array<StudioLibraryFileVersion> = [];
          for (const versionId of versionIds) {
            if (
              versionId === latestVersionId ||
              isKeptForQuestionStmt.get(fileId, versionId) !== undefined
            ) {
              continue;
            }
            const row = deleteVersionStmt.get(fileId, versionId);
            if (row !== undefined) {
              deleted.push(decodeLibraryFileVersionRow(dbPath, row));
            }
          }
          return deleted;
        });
      }),

    /**
     * Explicitly soft-deletes a library file and removes it from private FTS5
     * search without affecting its source chat.
     */
    deleteLibraryFile: (fileId: string, deletedAt = nowIso()): StudioLibraryFile =>
      runOp("delete_library_file", () => {
        assertNonEmptyId("library_file", "fileId", fileId);
        assertIsoTimestamp("library_file", "deletedAt", deletedAt);
        return inStudioTransaction(db, () => {
          if (hasFileStmt.get(fileId) === undefined) {
            throw new StudioNotFoundError({ entity: "library_file", id: fileId });
          }
          deleteFtsStmt.run(fileId);
          args.writeDocRunInTx(fileId, undefined);
          const row = softDeleteFileStmt.get(deletedAt, deletedAt, fileId);
          return decodeLibraryFileRow(
            dbPath,
            requireRow(dbPath, row, "missing_library_file_after_delete"),
          );
        });
      }),

    /**
     * Removes a library file and every row of it, as if it had never been
     * added: only for a file an operation just added and is undoing (a
     * private copy that failed part way), never for one a person kept.
     * Answers whether it was there.
     */
    purgeLibraryFile: (fileId: string): boolean =>
      runOp("purge_library_file", () => {
        assertNonEmptyId("library_file", "fileId", fileId);
        return inStudioTransaction(db, () => {
          deleteFtsStmt.run(fileId);
          purgeVersionsStmt.run(fileId);
          return purgeFileStmt.get(fileId) !== undefined;
        });
      }),

    indexLibraryFileContent: (input: IndexLibraryFileContentInput): void =>
      runOp("index_library_file_content", () => {
        assertNonEmptyId("library_file", "fileId", input.fileId);
        assertOptionalBoundedString("library_file", "displayName", input.displayName, 1, 255);
        assertOptionalBoundedString("library_file", "relativePath", input.relativePath, 1, 1024);
        assertOptionalId("library_file", "expectedVersionId", input.expectedVersionId);
        return inStudioTransaction(db, () => {
          const expectedVersionId = input.expectedVersionId ?? null;
          const active = selectIndexableFileStmt.get(
            input.fileId,
            expectedVersionId,
            expectedVersionId,
          );
          if (active === undefined) {
            return;
          }
          const displayName =
            input.displayName ??
            readTextColumn(dbPath, active.display_name, "corrupt_library_display_name");
          const relativePath =
            input.relativePath ??
            readTextColumn(dbPath, active.relative_path, "corrupt_library_relative_path");

          deleteFtsStmt.run(input.fileId);
          insertFtsStmt.run(
            input.fileId,
            stripSearchSentinels(displayName),
            stripSearchSentinels(relativePath),
            stripSearchSentinels(input.content),
          );
        });
      }),

    listUnindexedLibraryFiles: (options?: {
      readonly limit?: number;
      readonly after?: UnindexedLibraryFileCursor;
    }): ReadonlyArray<UnindexedLibraryFileEntry> =>
      runOp("list_unindexed_library_files", () => {
        const safeLimit = clampSqlLimit(options?.limit ?? 200, 200, 1_000);
        if (safeLimit === 0) {
          return [];
        }
        const rows =
          options?.after !== undefined
            ? selectUnindexedAfterStmt.all(
                options.after.updatedAt,
                options.after.updatedAt,
                options.after.fileId,
                safeLimit,
              )
            : selectUnindexedFirstStmt.all(safeLimit);
        return rows.map((row) => ({
          file: decodeLibraryFileRow(dbPath, row),
          version: decodeLibraryFileVersionRow(dbPath, {
            version_id: row.v_version_id ?? null,
            file_id: row.file_id ?? null,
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

    searchLibraryFiles: (
      query: string,
      options?: SearchLibraryFilesOptions,
    ): ReadonlyArray<StudioLibrarySearchMatch> =>
      runOp("search_library_files", () => {
        const sanitized = quoteFtsQuery(query);
        const safeLimit = clampSqlLimit(options?.limit ?? 50, 50, 500);
        if (sanitized === undefined || safeLimit === 0) {
          return [];
        }
        const filter = options?.filter ?? "all";
        const conditions = [
          "library_file_search_fts MATCH ?",
          "f.deleted_at IS NULL",
          sqlFilterClause(filter),
        ];
        const params: Array<string | number> = [
          studioSnippetOpenSentinel,
          studioSnippetCloseSentinel,
          sanitized,
        ];
        if (options?.sourceChatId === null) {
          conditions.push("f.source_chat_id IS NULL");
        } else if (options?.sourceChatId !== undefined) {
          conditions.push("f.source_chat_id = ?");
          params.push(options.sourceChatId);
        }
        if (options?.projectId === null) {
          conditions.push(noActiveProjectCondition);
        } else if (options?.projectId !== undefined) {
          conditions.push("f.project_id = ?");
          params.push(options.projectId);
        }
        params.push(safeLimit);

        return db
          .prepare(
            `SELECT fts.file_id,
                    f.source_chat_id,
                    f.source_chat_title,
                    f.display_name,
                    f.relative_path,
                    snippet(library_file_search_fts, 3, ?, ?, '...', 18) AS snippet
               FROM library_file_search_fts AS fts
               INNER JOIN library_files AS f ON f.file_id = fts.file_id
              WHERE ${conditions.join(" AND ")}
              ORDER BY bm25(library_file_search_fts)
              LIMIT ?`,
          )
          .all(...params)
          .map((row) => ({
            fileId: readTextColumn(dbPath, row.file_id, "corrupt_fts_file_id"),
            sourceChatId: readNullableTextColumn(
              dbPath,
              row.source_chat_id,
              "corrupt_fts_source_chat_id",
            ),
            sourceChatTitle: readNullableTextColumn(
              dbPath,
              row.source_chat_title,
              "corrupt_fts_source_chat_title",
            ),
            displayName: readTextColumn(dbPath, row.display_name, "corrupt_fts_display_name"),
            relativePath: readTextColumn(dbPath, row.relative_path, "corrupt_fts_relative_path"),
            snippet: typeof row.snippet === "string" ? row.snippet : "",
          }));
      }),
  };
};
