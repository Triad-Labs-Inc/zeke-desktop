import type { DatabaseSync } from "node:sqlite";

/**
 * Forward-only, lossless transactional schema migrations for local Studio
 * SQLite databases (`PRAGMA user_version`).
 *
 * Every entry `studioMigrations[n]` migrates `user_version` from `n` to `n + 1`
 * inside a single `BEGIN IMMEDIATE ... COMMIT` transaction. Never drop user
 * data tables or mutate earlier migrations once shipped.
 */
export const studioMigrations: ReadonlyArray<(database: DatabaseSync) => void> = [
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
        run_id TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        finalized INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX messages_chat_created_idx ON messages (chat_id, created_at ASC, message_id ASC);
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
];

export const studioExpectedTables: ReadonlyArray<string> = [
  "chats",
  "messages",
  "message_chunks",
  "provider_sessions",
  "runs",
  "run_events",
  "approvals",
  "command_receipts",
  "artifacts",
  "artifact_versions",
  "artifact_search_fts",
];

export const studioSchemaVersion = studioMigrations.length;
