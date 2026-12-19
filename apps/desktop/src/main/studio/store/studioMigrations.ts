import type { DatabaseSync } from "node:sqlite";

/**
 * Forward-only, lossless transactional schema migrations for local Studio
 * SQLite databases (`PRAGMA user_version`).
 *
 * Every entry `studioMigrations[n]` migrates `user_version` from `n` to `n + 1`
 * inside a single `BEGIN IMMEDIATE ... COMMIT` transaction. Never drop user
 * data or mutate earlier migrations once shipped.
 */

export const studioMigrations: ReadonlyArray<(database: DatabaseSync, dbPath: string) => void> = [
  // Migration 1 (user_version 0 -> 1): Initial shipped Studio M1 schema.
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
      CREATE INDEX messages_unfinalized_idx
        ON messages (seq ASC, message_id ASC)
        WHERE role = 'assistant' AND finalized = 0;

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
        account_fingerprint TEXT,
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
        request_hash TEXT NOT NULL DEFAULT '',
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
    `);
  },
  // Migration 2 (user_version 1 -> 2): Spaces, kept on this computer only.
  // `published_copies`: where library files were published into a Space
  // (`studioPublishOps.ts`). `pending_publishes`: the request id of a
  // publish whose outcome is not known yet, per file and Space, with the
  // title and seed it sent, so trying again the same copy never makes a
  // second one (`studioPublishOps.ts`); the database
  // is one workspace's, so the workspace is implied. `copied_from`: which
  // Space document a library file is a private copy of
  // (`studioCopiedFromOps.ts`).
  (database) => {
    database.exec(`
      CREATE TABLE published_copies (
        request_id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES library_files (file_id) ON DELETE CASCADE,
        space_id TEXT NOT NULL,
        space_name TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        title TEXT NOT NULL,
        published_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX published_copies_file_idx ON published_copies (file_id, published_at DESC);
      CREATE TABLE pending_publishes (
        file_id TEXT NOT NULL REFERENCES library_files (file_id) ON DELETE CASCADE,
        space_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        title TEXT NOT NULL,
        seed_sha256 TEXT NOT NULL,
        started_at TEXT NOT NULL,
        PRIMARY KEY (file_id, space_id)
      ) STRICT;
      CREATE TABLE copied_from (
        file_id TEXT PRIMARY KEY REFERENCES library_files (file_id) ON DELETE CASCADE,
        doc_id TEXT NOT NULL,
        space_id TEXT,
        space_name TEXT NOT NULL,
        title TEXT NOT NULL,
        copied_at TEXT NOT NULL
      ) STRICT;
    `);
  },
  // Migration 3 (user_version 2 -> 3): Projects, title sources, and Studio settings.
  // `projects`: private groups of chats and files with instructions added to every
  // run in them (`studioProjectOps.ts`). `chats.project_id` and
  // `library_files.project_id` fall back to no project when a project row goes.
  // `chats.title_source` says who titled a chat so a generated title never replaces
  // a rename (`studioChatOps.ts`). `studio_settings`: this scope's Studio
  // preferences as JSON by key (`studioSettingsOps.ts`).
  (database) => {
    database.exec(`
      CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        tint_index INTEGER NOT NULL DEFAULT 0,
        instructions TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      ) STRICT;
      CREATE INDEX idx_projects_archived_updated ON projects (archived_at, updated_at DESC);

      ALTER TABLE chats
        ADD COLUMN project_id TEXT REFERENCES projects (project_id) ON DELETE SET NULL;
      ALTER TABLE chats
        ADD COLUMN title_source TEXT NOT NULL DEFAULT 'auto'
          CHECK (title_source IN ('auto', 'generated', 'user'));
      CREATE INDEX idx_chats_project_id ON chats (project_id) WHERE project_id IS NOT NULL;
      CREATE INDEX idx_chats_status_updated ON chats (status, deleted_at, updated_at DESC);

      ALTER TABLE library_files
        ADD COLUMN project_id TEXT REFERENCES projects (project_id) ON DELETE SET NULL;
      CREATE INDEX idx_library_files_project_id
        ON library_files (project_id)
        WHERE project_id IS NOT NULL;

      CREATE TABLE studio_settings (
        setting_key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `);
  },
];

export type StudioExpectedSchema = Readonly<Record<string, ReadonlyArray<string>>>;

export const studioExpectedSchema: StudioExpectedSchema = {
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
    "project_id",
    "title_source",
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
    "account_fingerprint",
    "status",
    "created_at",
    "updated_at",
    "last_used_at",
  ],
  runs: [
    "run_id",
    "chat_id",
    "user_message_id",
    "assistant_message_id",
    "client_request_id",
    "request_hash",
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
    "project_id",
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
  published_copies: [
    "request_id",
    "file_id",
    "space_id",
    "space_name",
    "doc_id",
    "title",
    "published_at",
  ],
  pending_publishes: ["file_id", "space_id", "request_id", "title", "seed_sha256", "started_at"],
  copied_from: ["file_id", "doc_id", "space_id", "space_name", "title", "copied_at"],
  projects: [
    "project_id",
    "name",
    "tint_index",
    "instructions",
    "created_at",
    "updated_at",
    "archived_at",
  ],
  studio_settings: ["setting_key", "value_json", "updated_at"],
};

export const studioExpectedTables: ReadonlyArray<string> = Object.keys(studioExpectedSchema);

/** The schema version that added each table after the first. */
const studioTableAddedIn: Readonly<Record<string, number>> = {
  published_copies: 2,
  pending_publishes: 2,
  copied_from: 2,
  projects: 3,
  studio_settings: 3,
};

/**
 * The schema version that added each column to a table that existed before
 * it (`ALTER TABLE ... ADD COLUMN`), by table, so an older database is not
 * refused for lacking a column its own version never had.
 */
const studioColumnAddedIn: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  chats: { project_id: 3, title_source: 3 },
  library_files: { project_id: 3 },
};

/**
 * The tables and columns a database at `version` holds, so one from an
 * earlier version is checked against its own layout before it migrates.
 */
export const studioExpectedSchemaAt = (version: number): StudioExpectedSchema =>
  Object.fromEntries(
    Object.entries(studioExpectedSchema)
      .filter(([table]) => (studioTableAddedIn[table] ?? 1) <= version)
      .map(([table, columns]) => [
        table,
        columns.filter((column) => (studioColumnAddedIn[table]?.[column] ?? 1) <= version),
      ]),
  );

export const studioSchemaVersion = studioMigrations.length;
