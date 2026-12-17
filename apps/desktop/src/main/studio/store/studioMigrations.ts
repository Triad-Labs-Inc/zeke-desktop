import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { computeStartRunRequestHash, stripSearchSentinels } from "./studioRows.ts";
import { StudioStoreCorruptError } from "./studioStoreErrors.ts";

/**
 * Forward-only, lossless transactional schema migrations for local Studio
 * SQLite databases (`PRAGMA user_version`).
 *
 * Every entry `studioMigrations[n]` migrates `user_version` from `n` to `n + 1`
 * inside a single `BEGIN IMMEDIATE ... COMMIT` transaction. Never drop user
 * data or mutate earlier migrations once shipped.
 */

const fallbackRequestHashForLegacyRun = (row: Record<string, unknown>): string => {
  const runId = typeof row.run_id === "string" ? row.run_id : "";
  if (
    typeof row.chat_id === "string" &&
    typeof row.prompt === "string" &&
    typeof row.target_json === "string" &&
    typeof row.origin === "string"
  ) {
    try {
      const target: unknown = JSON.parse(row.target_json);
      const attachments: unknown =
        typeof row.attachments_json === "string" ? JSON.parse(row.attachments_json) : [];
      return computeStartRunRequestHash({
        chatId: row.chat_id,
        prompt: row.prompt,
        attachments,
        target,
        origin: row.origin,
        parentRunId: typeof row.parent_run_id === "string" ? row.parent_run_id : null,
        recoveryOfRunId: typeof row.recovery_of_run_id === "string" ? row.recovery_of_run_id : null,
      });
    } catch {
      // Fall through to deterministic run-id hash if legacy JSON was malformed.
    }
  }
  return createHash("sha256").update(`legacy-run:${runId}`).digest("hex");
};

export const studioMigrations: ReadonlyArray<(database: DatabaseSync, dbPath: string) => void> = [
  // Migration 1 (user_version 0 -> 1): Legacy v1 schema.
  (database) => {
    database.exec(`
      CREATE TABLE chats (
        chat_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        work_dir TEXT,
        draft_text TEXT NOT NULL DEFAULT '',
        last_target_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      ) STRICT;
      CREATE INDEX chats_updated_idx ON chats (deleted_at, updated_at DESC);

      CREATE TABLE messages (
        message_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE RESTRICT,
        seq INTEGER NOT NULL,
        run_id TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        finalized INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (chat_id, seq)
      ) STRICT;
      CREATE INDEX messages_run_idx ON messages (run_id);

      CREATE TABLE message_chunks (
        message_id TEXT NOT NULL REFERENCES messages (message_id) ON DELETE RESTRICT,
        seq INTEGER NOT NULL,
        delta TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (message_id, seq)
      ) STRICT;

      CREATE TABLE provider_sessions (
        provider_session_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE RESTRICT,
        provider TEXT NOT NULL,
        provider_instance_id TEXT NOT NULL,
        native_session_ref TEXT,
        config_dir TEXT,
        credential_generation INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_used_at TEXT
      ) STRICT;
      CREATE INDEX provider_sessions_chat_idx
        ON provider_sessions (chat_id, provider, status, updated_at DESC);

      CREATE TABLE runs (
        run_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE RESTRICT,
        user_message_id TEXT NOT NULL REFERENCES messages (message_id) ON DELETE RESTRICT,
        assistant_message_id TEXT REFERENCES messages (message_id) ON DELETE RESTRICT,
        client_request_id TEXT NOT NULL UNIQUE,
        target_json TEXT NOT NULL,
        origin TEXT NOT NULL,
        parent_run_id TEXT REFERENCES runs (run_id) ON DELETE RESTRICT,
        recovery_of_run_id TEXT REFERENCES runs (run_id) ON DELETE RESTRICT,
        provider_session_id TEXT REFERENCES provider_sessions (provider_session_id) ON DELETE RESTRICT,
        status TEXT NOT NULL,
        plan_json TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        suspended_at TEXT
      ) STRICT;
      CREATE INDEX runs_chat_created_idx ON runs (chat_id, created_at ASC, run_id ASC);
      CREATE INDEX runs_status_idx ON runs (status, created_at ASC);

      CREATE TABLE run_events (
        event_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE RESTRICT,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (run_id, seq)
      ) STRICT;

      CREATE TABLE approvals (
        approval_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE RESTRICT,
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE RESTRICT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        plain_summary TEXT NOT NULL,
        technical_details_json TEXT,
        target_path TEXT,
        status TEXT NOT NULL,
        decision TEXT,
        decision_note TEXT,
        requested_at TEXT NOT NULL,
        decided_at TEXT,
        settled_at TEXT
      ) STRICT;
      CREATE INDEX approvals_run_idx ON approvals (run_id, requested_at ASC);
      CREATE INDEX approvals_chat_status_idx ON approvals (chat_id, status, requested_at ASC);

      CREATE TABLE command_receipts (
        client_request_id TEXT PRIMARY KEY,
        command_kind TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE artifacts (
        artifact_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE RESTRICT,
        relative_path TEXT NOT NULL,
        display_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        latest_version_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        UNIQUE (chat_id, relative_path)
      ) STRICT;
      CREATE INDEX artifacts_chat_updated_idx ON artifacts (chat_id, deleted_at, updated_at DESC);

      CREATE TABLE artifact_versions (
        version_id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL REFERENCES artifacts (artifact_id) ON DELETE RESTRICT,
        version_number INTEGER NOT NULL,
        run_id TEXT REFERENCES runs (run_id) ON DELETE RESTRICT,
        snapshot_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE (artifact_id, version_number)
      ) STRICT;

      CREATE VIRTUAL TABLE artifact_search_fts USING fts5(
        artifact_id UNINDEXED,
        chat_id UNINDEXED,
        display_name,
        relative_path,
        content,
        tokenize = 'unicode61'
      );
    `);
  },

  // Migration 2 (user_version 1 -> 2): Fold request_hash onto runs and replace
  // chat-owned artifacts with the scope-owned private library.
  (database, dbPath) => {
    database.exec(`
      ALTER TABLE runs ADD COLUMN request_hash TEXT NOT NULL DEFAULT '';

      UPDATE runs
         SET request_hash = (
           SELECT cr.request_hash
             FROM command_receipts AS cr
            WHERE cr.client_request_id = runs.client_request_id
         )
       WHERE EXISTS (
         SELECT 1
           FROM command_receipts AS cr
          WHERE cr.client_request_id = runs.client_request_id
       );
    `);

    const missingHashRows = database
      .prepare(
        `SELECT r.run_id, r.chat_id, r.target_json, r.origin, r.parent_run_id,
                r.recovery_of_run_id, m.content AS prompt, m.attachments_json
           FROM runs AS r
           LEFT JOIN messages AS m ON m.message_id = r.user_message_id
          WHERE r.request_hash = ''`,
      )
      .all();

    if (missingHashRows.length > 0) {
      const updateHash = database.prepare("UPDATE runs SET request_hash = ? WHERE run_id = ?");
      for (const row of missingHashRows) {
        if (typeof row.run_id === "string") {
          updateHash.run(fallbackRequestHashForLegacyRun(row), row.run_id);
        }
      }
    }

    database.exec(`
      DROP TABLE command_receipts;

      CREATE INDEX messages_unfinalized_idx
        ON messages (seq ASC, message_id ASC)
        WHERE role = 'assistant' AND finalized = 0;

      CREATE TABLE library_files (
        file_id TEXT PRIMARY KEY,
        source_chat_id TEXT REFERENCES chats (chat_id) ON DELETE SET NULL,
        source_chat_title TEXT,
        origin TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        original_path TEXT,
        display_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        latest_version_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      ) STRICT;
      CREATE UNIQUE INDEX library_files_chat_path_idx
        ON library_files (source_chat_id, relative_path)
        WHERE source_chat_id IS NOT NULL AND deleted_at IS NULL;
      CREATE INDEX library_files_updated_idx
        ON library_files (deleted_at, updated_at DESC);

      CREATE TABLE library_file_versions (
        version_id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES library_files (file_id) ON DELETE RESTRICT,
        version_number INTEGER NOT NULL,
        run_id TEXT REFERENCES runs (run_id) ON DELETE SET NULL,
        snapshot_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE (file_id, version_number)
      ) STRICT;
      CREATE INDEX library_file_versions_run_idx
        ON library_file_versions (run_id)
        WHERE run_id IS NOT NULL;

      CREATE VIRTUAL TABLE library_file_search_fts USING fts5(
        file_id UNINDEXED,
        display_name,
        relative_path,
        content,
        tokenize = 'unicode61'
      );

      INSERT INTO library_files (
        file_id, source_chat_id, source_chat_title, origin, relative_path,
        storage_path, original_path, display_name, mime_type, size_bytes,
        latest_version_id, created_at, updated_at, deleted_at
      )
      SELECT
        a.artifact_id,
        a.chat_id,
        c.title,
        'generated',
        a.relative_path,
        a.relative_path,
        NULL,
        a.display_name,
        a.mime_type,
        a.size_bytes,
        a.latest_version_id,
        a.created_at,
        a.updated_at,
        a.deleted_at
      FROM artifacts AS a
      LEFT JOIN chats AS c ON c.chat_id = a.chat_id;

      INSERT INTO library_file_versions (
        version_id, file_id, version_number, run_id, snapshot_path,
        sha256, size_bytes, pinned, created_at
      )
      SELECT
        version_id, artifact_id, version_number, run_id, snapshot_path,
        sha256, size_bytes, pinned, created_at
      FROM artifact_versions;
    `);

    // Copy legacy FTS5 rows through `stripSearchSentinels` so NULLs, PUA
    // snippet sentinels (`\uE000`/`\uE001`), and embedded NULs (`\0`, which
    // SQLite's `replace(..., char(0), ...)` leaves untouched) are all cleaned.
    const legacyFtsRows = database
      .prepare(
        `SELECT artifact_id,
                COALESCE(display_name, '') AS display_name,
                COALESCE(relative_path, '') AS relative_path,
                COALESCE(content, '') AS content
           FROM artifact_search_fts`,
      )
      .all();
    if (legacyFtsRows.length > 0) {
      const insertFts = database.prepare(
        `INSERT INTO library_file_search_fts (file_id, display_name, relative_path, content)
         VALUES (?, ?, ?, ?)`,
      );
      for (const row of legacyFtsRows) {
        if (typeof row.artifact_id === "string") {
          insertFts.run(
            row.artifact_id,
            stripSearchSentinels(typeof row.display_name === "string" ? row.display_name : ""),
            stripSearchSentinels(typeof row.relative_path === "string" ? row.relative_path : ""),
            stripSearchSentinels(typeof row.content === "string" ? row.content : ""),
          );
        }
      }
    }

    database.exec(`
      DROP TABLE artifact_search_fts;
      DROP TABLE artifact_versions;
      DROP TABLE artifacts;
    `);

    const fkViolations = database.prepare("PRAGMA foreign_key_check").all();
    if (fkViolations.length > 0) {
      throw new StudioStoreCorruptError({ dbPath, reason: "foreign_key_check_failed" });
    }
  },
  // Migration 3 (user_version 2 -> 3): Persist verified account_fingerprint on
  // provider_sessions so cold runners validate account continuity across restarts.
  (database, dbPath) => {
    const existingCols = new Set(
      database
        .prepare("PRAGMA table_info(provider_sessions)")
        .all()
        .map((row) => (typeof row.name === "string" ? row.name : "")),
    );
    if (!existingCols.has("account_fingerprint")) {
      database.exec("ALTER TABLE provider_sessions ADD COLUMN account_fingerprint TEXT;");
    }
    const fkViolations = database.prepare("PRAGMA foreign_key_check").all();
    if (fkViolations.length > 0) {
      throw new StudioStoreCorruptError({ dbPath, reason: "foreign_key_check_failed" });
    }
  },
];

export type StudioExpectedSchema = Readonly<Record<string, ReadonlyArray<string>>>;

const studioSharedExpectedSchema: StudioExpectedSchema = {
  chats: [
    "chat_id",
    "title",
    "status",
    "work_dir",
    "draft_text",
    "last_target_json",
    "created_at",
    "updated_at",
    "deleted_at",
  ],
  messages: [
    "message_id",
    "chat_id",
    "seq",
    "run_id",
    "role",
    "content",
    "attachments_json",
    "finalized",
    "created_at",
    "updated_at",
  ],
  message_chunks: ["message_id", "seq", "delta", "created_at"],
  provider_sessions: [
    "provider_session_id",
    "chat_id",
    "provider",
    "provider_instance_id",
    "native_session_ref",
    "config_dir",
    "credential_generation",
    "status",
    "created_at",
    "updated_at",
    "last_used_at",
  ],
  run_events: ["event_id", "run_id", "seq", "kind", "payload_json", "created_at"],
  approvals: [
    "approval_id",
    "run_id",
    "chat_id",
    "kind",
    "title",
    "plain_summary",
    "technical_details_json",
    "target_path",
    "status",
    "decision",
    "decision_note",
    "requested_at",
    "decided_at",
    "settled_at",
  ],
};

const studioV1RunColumns: ReadonlyArray<string> = [
  "run_id",
  "chat_id",
  "user_message_id",
  "assistant_message_id",
  "client_request_id",
  "target_json",
  "origin",
  "parent_run_id",
  "recovery_of_run_id",
  "provider_session_id",
  "status",
  "plan_json",
  "error_code",
  "error_message",
  "created_at",
  "started_at",
  "finished_at",
  "suspended_at",
];

export const studioV1ExpectedSchema: StudioExpectedSchema = {
  ...studioSharedExpectedSchema,
  runs: studioV1RunColumns,
  command_receipts: [
    "client_request_id",
    "command_kind",
    "request_hash",
    "response_json",
    "created_at",
  ],
  artifacts: [
    "artifact_id",
    "chat_id",
    "relative_path",
    "display_name",
    "mime_type",
    "size_bytes",
    "latest_version_id",
    "created_at",
    "updated_at",
    "deleted_at",
  ],
  artifact_versions: [
    "version_id",
    "artifact_id",
    "version_number",
    "run_id",
    "snapshot_path",
    "sha256",
    "size_bytes",
    "pinned",
    "created_at",
  ],
  artifact_search_fts: ["artifact_id", "chat_id", "display_name", "relative_path", "content"],
};

export const studioV2ExpectedSchema: StudioExpectedSchema = {
  ...studioSharedExpectedSchema,
  runs: [...studioV1RunColumns, "request_hash"],
  library_files: [
    "file_id",
    "source_chat_id",
    "source_chat_title",
    "origin",
    "relative_path",
    "storage_path",
    "original_path",
    "display_name",
    "mime_type",
    "size_bytes",
    "latest_version_id",
    "created_at",
    "updated_at",
    "deleted_at",
  ],
  library_file_versions: [
    "version_id",
    "file_id",
    "version_number",
    "run_id",
    "snapshot_path",
    "sha256",
    "size_bytes",
    "pinned",
    "created_at",
  ],
  library_file_search_fts: ["file_id", "display_name", "relative_path", "content"],
};

export const studioExpectedSchema: StudioExpectedSchema = {
  ...studioV2ExpectedSchema,
  provider_sessions: [
    ...(studioSharedExpectedSchema.provider_sessions ?? []),
    "account_fingerprint",
  ],
};

export const studioExpectedTables: ReadonlyArray<string> = Object.keys(studioExpectedSchema);

export const studioSchemaVersion = studioMigrations.length;
