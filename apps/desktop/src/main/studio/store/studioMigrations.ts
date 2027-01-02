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
  // Migration 4 (user_version 3 -> 4): Folders and Git checkouts attached to projects.
  // `project_codebases`: a folder on this computer a project's threads may work in
  // (`studioCodebaseOps.ts`); it goes with its project, and Zeke never touches the
  // folder itself. `chats.codebase_id` and `execution_mode` say where a thread's agent
  // works; a detached codebase leaves its threads pointing at none, and the store
  // reads such a thread as `project_only`. `worktree_path` and `worktree_branch` name
  // a thread's own Git worktree once one is made.
  (database) => {
    database.exec(`
      CREATE TABLE project_codebases (
        codebase_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects (project_id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        is_git_repo INTEGER NOT NULL DEFAULT 0 CHECK (is_git_repo IN (0, 1)),
        default_branch TEXT,
        git_common_dir TEXT,
        default_mode TEXT NOT NULL DEFAULT 'worktree'
          CHECK (default_mode IN ('worktree', 'main', 'folder')),
        setup_command TEXT,
        setup_approved_at TEXT,
        trusted_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, root_path)
      ) STRICT;
      CREATE INDEX idx_project_codebases_project_created
        ON project_codebases (project_id, created_at ASC);

      ALTER TABLE chats
        ADD COLUMN codebase_id TEXT REFERENCES project_codebases (codebase_id) ON DELETE SET NULL;
      ALTER TABLE chats
        ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'project_only'
          CHECK (execution_mode IN ('project_only', 'folder', 'main', 'worktree'));
      ALTER TABLE chats ADD COLUMN worktree_path TEXT;
      ALTER TABLE chats ADD COLUMN worktree_branch TEXT;
      CREATE INDEX idx_chats_codebase_id ON chats (codebase_id) WHERE codebase_id IS NOT NULL;
    `);
  },
  // Migration 5 (user_version 4 -> 5): `provider_sessions.work_dir` is the folder a
  // native session was bound in. A session is resumed only in that same folder, so a
  // thread that moved to another checkout or worktree never resumes in the wrong one.
  // Rows saved before it carry `NULL` (bound before a thread could change folders).
  (database) => {
    database.exec(`
      ALTER TABLE provider_sessions ADD COLUMN work_dir TEXT;
    `);
  },
  // Migration 6 (user_version 5 -> 6): Silent checkpoints and coding turn snapshots.
  // `library_file_checkpoints`: compressed copies of a library file's earlier
  // states (`node:zlib`, deduplicated by SHA-256, pruned by count and bytes), so
  // `library/<fileId>/versions/` keeps only the latest committed copy
  // (`studioCheckpointOps.ts`). `coding_turn_snapshots`: the Git tree a coding
  // turn started from (and ended at), written to a private object store under
  // `<scopeDir>/snapshots/<chatId>/`, so the turn can be undone without touching
  // the person's own repository (`studioTurnSnapshots.ts`).
  (database) => {
    database.exec(`
      CREATE TABLE library_file_checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES library_files (file_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        encoding TEXT NOT NULL CHECK (encoding IN ('br', 'gzip')),
        uncompressed_bytes INTEGER NOT NULL,
        compressed_bytes INTEGER NOT NULL,
        payload BLOB NOT NULL,
        summary TEXT,
        source_run_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (file_id, seq)
      ) STRICT;
      CREATE INDEX idx_library_file_checkpoints_file_seq
        ON library_file_checkpoints (file_id, seq DESC);

      CREATE TABLE coding_turn_snapshots (
        run_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        codebase_id TEXT NOT NULL,
        work_dir TEXT NOT NULL,
        pre_tree_oid TEXT NOT NULL,
        post_tree_oid TEXT,
        restored_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_coding_turn_snapshots_chat_created
        ON coding_turn_snapshots (chat_id, created_at DESC);
    `);
  },
  // Migration 7 (user_version 6 -> 7): What each agent run changed on each
  // whiteboard, until the person keeps it, takes it back or carries on in
  // that chat (`studioBoardRunOps.ts`).
  (database) => {
    database.exec(`
      CREATE TABLE board_run_changes (
        run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        file_id TEXT NOT NULL REFERENCES library_files (file_id) ON DELETE CASCADE,
        changes_json TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        shown_ids_json TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, file_id)
      ) STRICT;
      CREATE INDEX board_run_changes_file_idx ON board_run_changes (file_id, updated_at DESC);
    `);
  },
  // 8: The private whiteboard a message asked an agent about, and which of its items; and the
  // run that made a file, which its first version names only until later ones replace it.
  (database) => {
    database.exec(`
      ALTER TABLE messages ADD COLUMN board_json TEXT;
      ALTER TABLE library_files
        ADD COLUMN created_run_id TEXT REFERENCES runs (run_id) ON DELETE SET NULL;
      CREATE INDEX library_files_created_run_idx
        ON library_files (created_run_id)
        WHERE created_run_id IS NOT NULL;
    `);
  },
  // 9: Personal (project-less) codebases and Studio-managed (cloned / created)
  // codebases. Rebuilds `project_codebases` with nullable `project_id`, origin,
  // remote presence, and source chat/run links while preserving every row and
  // every `chats.codebase_id` reference.
  (database) => {
    database.exec(`
      CREATE TABLE project_codebases_v9 (
        codebase_id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects (project_id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'attached'
          CHECK (origin IN ('attached', 'cloned', 'created')),
        is_git_repo INTEGER NOT NULL DEFAULT 0 CHECK (is_git_repo IN (0, 1)),
        has_remote INTEGER NOT NULL DEFAULT 0 CHECK (has_remote IN (0, 1)),
        default_branch TEXT,
        git_common_dir TEXT,
        default_mode TEXT NOT NULL DEFAULT 'worktree'
          CHECK (default_mode IN ('worktree', 'main', 'folder')),
        setup_command TEXT,
        setup_approved_at TEXT,
        source_chat_id TEXT REFERENCES chats (chat_id) ON DELETE SET NULL,
        source_run_id TEXT REFERENCES runs (run_id) ON DELETE SET NULL,
        trusted_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, root_path)
      ) STRICT;

      INSERT INTO project_codebases_v9 (
        codebase_id, project_id, name, root_path, origin, is_git_repo, has_remote,
        default_branch, git_common_dir, default_mode, setup_command, setup_approved_at,
        source_chat_id, source_run_id, trusted_at, created_at, updated_at
      )
      SELECT
        codebase_id, project_id, name, root_path, 'attached', is_git_repo, 0,
        default_branch, git_common_dir, default_mode, setup_command, setup_approved_at,
        NULL, NULL, trusted_at, created_at, updated_at
      FROM project_codebases;

      DROP TABLE project_codebases;
      ALTER TABLE project_codebases_v9 RENAME TO project_codebases;

      CREATE INDEX idx_project_codebases_project_created
        ON project_codebases (project_id, created_at ASC);
      CREATE UNIQUE INDEX idx_project_codebases_personal_root
        ON project_codebases (root_path)
        WHERE project_id IS NULL;
      CREATE INDEX idx_project_codebases_source_chat
        ON project_codebases (source_chat_id)
        WHERE source_chat_id IS NOT NULL;
    `);
  },
  // 10: Threads inside threads, and the messages between them. A chat's `parent_chat_id` is
  // the thread it works for and `root_chat_id` the top of that tree, both `NULL` for a
  // top-level chat (`studioThreadOps.ts`). `thread_messages` is the one mailbox for briefs,
  // reports, messages, questions and answers (`studioThreadMessageOps.ts`); a question with no
  // `to_chat_id` is for the person, and `asked_after_seq` is the last `messages.seq` its thread
  // had when it asked. `passed_by_run_id` is the person's run that went on without answering.
  (database) => {
    database.exec(`
      ALTER TABLE chats
        ADD COLUMN parent_chat_id TEXT REFERENCES chats (chat_id) ON DELETE SET NULL;
      ALTER TABLE chats
        ADD COLUMN root_chat_id TEXT REFERENCES chats (chat_id) ON DELETE SET NULL;
      ALTER TABLE chats
        ADD COLUMN created_by TEXT NOT NULL DEFAULT 'user'
          CHECK (created_by IN ('user', 'agent'));
      ALTER TABLE chats
        ADD COLUMN spawned_by_run_id TEXT REFERENCES runs (run_id) ON DELETE SET NULL;
      ALTER TABLE chats
        ADD COLUMN access TEXT NOT NULL DEFAULT 'write'
          CHECK (access IN ('write', 'read_only'));
      ALTER TABLE chats
        ADD COLUMN reads_chat_id TEXT REFERENCES chats (chat_id) ON DELETE SET NULL;
      CREATE INDEX idx_chats_parent
        ON chats (parent_chat_id, created_at ASC)
        WHERE parent_chat_id IS NOT NULL;
      CREATE INDEX idx_chats_root ON chats (root_chat_id) WHERE root_chat_id IS NOT NULL;
      CREATE INDEX idx_chats_spawned_by_run
        ON chats (spawned_by_run_id)
        WHERE spawned_by_run_id IS NOT NULL;

      CREATE TABLE thread_messages (
        id TEXT PRIMARY KEY,
        from_chat_id TEXT REFERENCES chats (chat_id) ON DELETE SET NULL,
        from_label TEXT NOT NULL,
        from_run_id TEXT REFERENCES runs (run_id) ON DELETE SET NULL,
        to_chat_id TEXT REFERENCES chats (chat_id) ON DELETE CASCADE,
        kind TEXT NOT NULL
          CHECK (kind IN ('brief', 'report', 'message', 'question', 'answer')),
        body TEXT NOT NULL,
        payload_json TEXT,
        in_reply_to TEXT REFERENCES thread_messages (id) ON DELETE SET NULL,
        asked_after_seq INTEGER,
        passed_by_run_id TEXT,
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending', 'delivered', 'cancelled')),
        created_at TEXT NOT NULL,
        delivered_run_id TEXT REFERENCES runs (run_id) ON DELETE SET NULL,
        delivered_at TEXT,
        CHECK (to_chat_id IS NOT NULL OR kind = 'question'),
        CHECK (from_chat_id <> to_chat_id)
      ) STRICT;
      CREATE INDEX idx_thread_messages_pending
        ON thread_messages (to_chat_id, created_at ASC)
        WHERE state = 'pending';
      CREATE INDEX idx_thread_messages_to ON thread_messages (to_chat_id, created_at DESC);
      CREATE INDEX idx_thread_messages_from
        ON thread_messages (from_chat_id, created_at DESC)
        WHERE from_chat_id IS NOT NULL;
      CREATE INDEX idx_thread_messages_questions
        ON thread_messages (from_chat_id)
        WHERE kind = 'question';
      CREATE INDEX idx_thread_messages_to_person
        ON thread_messages (created_at ASC)
        WHERE kind = 'question' AND to_chat_id IS NULL;
      CREATE INDEX idx_thread_messages_from_run
        ON thread_messages (from_run_id)
        WHERE from_run_id IS NOT NULL;
      CREATE INDEX idx_thread_messages_delivered_run
        ON thread_messages (delivered_run_id)
        WHERE delivered_run_id IS NOT NULL;
      CREATE INDEX idx_thread_messages_reply
        ON thread_messages (in_reply_to)
        WHERE in_reply_to IS NOT NULL;
    `);
  },
  // 11: Which private files (`.env`) the person lets Zeke copy into a codebase's new
  // worktrees (`studioPrivateFiles.ts`), `NULL` until they choose; and which were copied into
  // each thread's worktree, so Zeke never commits, pushes or undoes one (`studioPrivatePaths.ts`).
  (database) => {
    database.exec(`
      ALTER TABLE project_codebases ADD COLUMN private_files_json TEXT;
      CREATE TABLE chat_private_files (
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        codebase_id TEXT NOT NULL,
        path TEXT NOT NULL,
        blob_id TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        start_commit TEXT NOT NULL,
        PRIMARY KEY (chat_id, codebase_id, path, blob_id)
      ) STRICT;
    `);
  },
  // 12: What changed since the search index over threads last looked, so it never holds up or
  // breaks a write here. The index itself is another file (`studioThreadSearchIndex.ts`), made
  // from these tables whenever it is missing. Triggers write the log, in the transaction of
  // whatever changed a title or a message; a migration that rebuilds `chats` or `messages` under
  // a new name loses them and must make them again. `AUTOINCREMENT` never gives an ID twice,
  // which is how the index knows it missed nothing.
  (database) => {
    database.exec(`
      CREATE TABLE thread_search_changes (
        change_id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        message_id TEXT
      ) STRICT;

      CREATE TRIGGER thread_search_chat_added AFTER INSERT ON chats BEGIN
        INSERT INTO thread_search_changes (chat_id) VALUES (new.chat_id);
      END;
      CREATE TRIGGER thread_search_chat_renamed AFTER UPDATE OF title ON chats
      WHEN new.title <> old.title BEGIN
        INSERT INTO thread_search_changes (chat_id) VALUES (new.chat_id);
      END;
      CREATE TRIGGER thread_search_chat_deleted AFTER DELETE ON chats BEGIN
        INSERT INTO thread_search_changes (chat_id) VALUES (old.chat_id);
      END;

      CREATE TRIGGER thread_search_message_added AFTER INSERT ON messages
      WHEN new.finalized = 1 BEGIN
        INSERT INTO thread_search_changes (chat_id, message_id)
          VALUES (new.chat_id, new.message_id);
      END;
      CREATE TRIGGER thread_search_message_changed
      AFTER UPDATE OF content, finalized, role ON messages
      WHEN new.finalized = 1 AND (new.content <> old.content OR old.finalized = 0) BEGIN
        INSERT INTO thread_search_changes (chat_id, message_id)
          VALUES (new.chat_id, new.message_id);
      END;
      CREATE TRIGGER thread_search_message_deleted AFTER DELETE ON messages BEGIN
        INSERT INTO thread_search_changes (chat_id, message_id)
          VALUES (old.chat_id, old.message_id);
      END;
    `);
  },
  // 13: Agents writing to other threads (`studioThreadTalkOps.ts`). `thread_messages` is made
  // anew so that a message can outlive the thread it was for (`to_chat_id` empty, its title in
  // `to_label`). `sent_reach` is what the sender's run could do at most, compared again when a
  // run takes the message, and `state_reason` says why one is held or was not delivered.
  // `thread_talks` counts what two threads (by ID, the lower first) told each other since the
  // person took part, and `thread_wakes` the runs of a thread that other threads started.
  (database) => {
    database.exec(`
      CREATE TABLE thread_messages_next (
        id TEXT PRIMARY KEY,
        from_chat_id TEXT REFERENCES chats (chat_id) ON DELETE SET NULL,
        from_label TEXT NOT NULL,
        from_run_id TEXT REFERENCES runs (run_id) ON DELETE SET NULL,
        to_chat_id TEXT REFERENCES chats (chat_id) ON DELETE CASCADE,
        kind TEXT NOT NULL
          CHECK (kind IN ('brief', 'report', 'message', 'question', 'answer')),
        body TEXT NOT NULL,
        payload_json TEXT,
        in_reply_to TEXT REFERENCES thread_messages_next (id) ON DELETE SET NULL,
        asked_after_seq INTEGER,
        passed_by_run_id TEXT,
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending', 'delivered', 'cancelled')),
        created_at TEXT NOT NULL,
        delivered_run_id TEXT REFERENCES runs (run_id) ON DELETE SET NULL,
        delivered_at TEXT,
        to_label TEXT,
        sent_reach TEXT,
        state_reason TEXT,
        CHECK (to_chat_id IS NOT NULL OR kind IN ('question', 'message')),
        CHECK (from_chat_id <> to_chat_id)
      ) STRICT;
      INSERT INTO thread_messages_next
        (rowid, id, from_chat_id, from_label, from_run_id, to_chat_id, kind, body, payload_json,
         in_reply_to, asked_after_seq, passed_by_run_id, state, created_at, delivered_run_id, delivered_at)
      SELECT rowid, id, from_chat_id, from_label, from_run_id, to_chat_id, kind, body, payload_json,
         in_reply_to, asked_after_seq, passed_by_run_id, state, created_at, delivered_run_id, delivered_at
        FROM thread_messages;
      DROP TABLE thread_messages;
      ALTER TABLE thread_messages_next RENAME TO thread_messages;
      CREATE INDEX idx_thread_messages_pending
        ON thread_messages (to_chat_id, created_at ASC)
        WHERE state = 'pending';
      CREATE INDEX idx_thread_messages_to ON thread_messages (to_chat_id, created_at DESC);
      CREATE INDEX idx_thread_messages_from
        ON thread_messages (from_chat_id, created_at DESC)
        WHERE from_chat_id IS NOT NULL;
      CREATE INDEX idx_thread_messages_questions
        ON thread_messages (from_chat_id)
        WHERE kind = 'question';
      CREATE INDEX idx_thread_messages_to_person
        ON thread_messages (created_at ASC)
        WHERE kind = 'question' AND to_chat_id IS NULL;
      CREATE INDEX idx_thread_messages_from_run
        ON thread_messages (from_run_id)
        WHERE from_run_id IS NOT NULL;
      CREATE INDEX idx_thread_messages_delivered_run
        ON thread_messages (delivered_run_id)
        WHERE delivered_run_id IS NOT NULL;
      CREATE INDEX idx_thread_messages_reply
        ON thread_messages (in_reply_to)
        WHERE in_reply_to IS NOT NULL;
      CREATE INDEX idx_thread_messages_paused
        ON thread_messages (from_chat_id, to_chat_id)
        WHERE state_reason = 'paused';

      CREATE TABLE thread_talks (
        low_chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        high_chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        low_runs INTEGER NOT NULL DEFAULT 0,
        high_runs INTEGER NOT NULL DEFAULT 0,
        low_run_id TEXT,
        high_run_id TEXT,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'paused', 'stopped')),
        is_linked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (low_chat_id, high_chat_id)
      ) STRICT;
      CREATE INDEX idx_thread_talks_high ON thread_talks (high_chat_id);

      CREATE TABLE thread_wakes (
        chat_id TEXT PRIMARY KEY REFERENCES chats (chat_id) ON DELETE CASCADE,
        runs INTEGER NOT NULL DEFAULT 0,
        outside_runs INTEGER NOT NULL DEFAULT 0,
        is_tree_stopped INTEGER NOT NULL DEFAULT 0,
        is_group_stopped INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX idx_thread_wakes_counting
        ON thread_wakes (chat_id)
        WHERE runs > 0 OR outside_runs > 0;
    `);
  },
  // 14: The commit a thread's worktree was made from, noted only where the default branch has it
  // too. Zeke may run the approved setup command on that one by itself, also for a thread
  // started from it (`studioThreadStart.ts`). Git can't say so later: an agent may move branches.
  (database) => {
    database.exec(`
      CREATE TABLE chat_clean_starts (
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        codebase_id TEXT NOT NULL,
        start_commit TEXT NOT NULL,
        PRIMARY KEY (chat_id, codebase_id)
      ) STRICT;
    `);
  },
  // 15: Queued runs that wait for their account's usage limit to end (`studioHeldRunOps.ts`), so
  // a restart keeps them waiting, for as long as before, instead of interrupting them.
  (database) => {
    database.exec(`
      CREATE TABLE held_runs (
        run_id TEXT PRIMARY KEY REFERENCES runs (run_id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        account TEXT,
        upstream TEXT,
        model TEXT,
        limited_at TEXT NOT NULL,
        wait_until TEXT NOT NULL,
        resets_at TEXT,
        tries INTEGER NOT NULL
      ) STRICT;
    `);
  },
  // 16: The Zeke doc the person edits in place of a Markdown file, and the thread whose agent has
  // to work on it from then on (`studioEditedFileOps.ts`): none for a file of no thread.
  (database) => {
    database.exec(`
      CREATE TABLE edited_files (
        edit_id INTEGER PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES library_files (file_id) ON DELETE CASCADE,
        chat_id TEXT REFERENCES chats (chat_id) ON DELETE CASCADE,
        doc_file_id TEXT NOT NULL REFERENCES library_files (file_id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX edited_files_file_idx ON edited_files (file_id);
      CREATE INDEX edited_files_chat_idx ON edited_files (chat_id);
      CREATE INDEX edited_files_doc_idx ON edited_files (doc_file_id);
    `);
  },
  // 17: What each agent run changed on each private doc, call by call (`studioDocRunOps.ts`),
  // what Undo made of it, and whether the person closed its line over the doc.
  (database) => {
    database.exec(`
      -- summary_json and marks_json are what the window shows of calls_json, so that a list
      -- reads no calls. The large columns are last: SQLite reads through all before the one asked for.
      CREATE TABLE doc_run_changes (
        run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        file_id TEXT NOT NULL REFERENCES library_files (file_id) ON DELETE CASCADE,
        size_bytes INTEGER NOT NULL,
        limited_by TEXT,
        undone_at TEXT,
        closed_at TEXT,
        changed_at TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        undone_json TEXT,
        marks_json TEXT NOT NULL,
        calls_json TEXT NOT NULL,
        PRIMARY KEY (run_id, file_id)
      ) STRICT;
      CREATE INDEX doc_run_changes_file_idx ON doc_run_changes (file_id, changed_at DESC);

      -- Which blocks each call changed, without a word of them, so it can outlive the thread:
      -- run_id is no reference.
      CREATE TABLE doc_call_traces (
        seq INTEGER PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES library_files (file_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        size_bytes INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX doc_call_traces_file_idx ON doc_call_traces (file_id, seq);
    `);
  },
  // 18: What agents send to the workspace as the person, or ask them to (`studioWorkspaceSendOps.ts`),
  // and the private places whose words a thread holds, which outlive a restart and the thread
  // they came from.
  (database) => {
    database.exec(`
      CREATE TABLE workspace_sends (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        status TEXT NOT NULL
          CHECK (status IN ('sending', 'waiting', 'sent', 'declined', 'failed')),
        is_asked INTEGER NOT NULL CHECK (is_asked IN (0, 1)),
        is_unsure INTEGER NOT NULL DEFAULT 0 CHECK (is_unsure IN (0, 1)),
        client_message_id TEXT NOT NULL UNIQUE,
        agent TEXT NOT NULL,
        place_json TEXT NOT NULL,
        reasons_json TEXT NOT NULL,
        body TEXT NOT NULL,
        failure TEXT,
        message_id TEXT,
        created_at TEXT NOT NULL,
        settled_at TEXT
      ) STRICT;
      CREATE INDEX workspace_sends_chat_idx ON workspace_sends (chat_id, created_at);
      CREATE INDEX workspace_sends_run_idx ON workspace_sends (run_id);

      CREATE TABLE private_reads (
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        place_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('channel', 'dm')),
        label TEXT NOT NULL,
        is_through_thread INTEGER NOT NULL CHECK (is_through_thread IN (0, 1)),
        read_at TEXT NOT NULL,
        PRIMARY KEY (chat_id, place_id)
      ) STRICT, WITHOUT ROWID;
      -- Whatever a thread tells another one may hold what it read.
      CREATE TRIGGER private_reads_passed_on AFTER INSERT ON thread_messages
      WHEN new.from_chat_id IS NOT NULL AND new.to_chat_id IS NOT NULL BEGIN
        INSERT INTO private_reads (chat_id, place_id, kind, label, is_through_thread, read_at)
          SELECT new.to_chat_id, r.place_id, r.kind, r.label, 1, r.read_at
            FROM private_reads r
           WHERE r.chat_id = new.from_chat_id AND NOT EXISTS (
             SELECT 1 FROM private_reads known
              WHERE known.chat_id = new.to_chat_id AND known.place_id = r.place_id
           );
      END;
    `);
  },
  // 19: What agents change in Spaces' docs, or ask the person to allow (`studioSpaceEditOps.ts`).
  (database) => {
    database.exec(`
      -- work_json, which can be large, is last: SQLite reads through all before the one asked for.
      CREATE TABLE space_edits (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        status TEXT NOT NULL
          CHECK (status IN ('editing', 'waiting', 'edited', 'declined', 'changed_first',
                            'view_only', 'no_access', 'refused', 'failed')),
        is_asked INTEGER NOT NULL CHECK (is_asked IN (0, 1)),
        is_unsure INTEGER NOT NULL DEFAULT 0 CHECK (is_unsure IN (0, 1)),
        call_id TEXT NOT NULL UNIQUE,
        agent TEXT NOT NULL,
        doc_id TEXT,
        title TEXT NOT NULL,
        space_id TEXT NOT NULL,
        space_name TEXT NOT NULL,
        changed_by_json TEXT,
        failure TEXT,
        created_at TEXT NOT NULL,
        settled_at TEXT,
        work_json TEXT
      ) STRICT;
      CREATE INDEX space_edits_chat_idx ON space_edits (chat_id, created_at);
      CREATE INDEX space_edits_run_idx ON space_edits (run_id);
    `);
  },
  (database) => {
    database.exec(`
      -- The Space each doc the person tagged was in when their words began a turn.
      CREATE TABLE tagged_docs (
        run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        doc_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        PRIMARY KEY (run_id, doc_id)
      ) STRICT, WITHOUT ROWID;
    `);
  },
  // 21: Agents change Spaces' whiteboards too.
  (database) => {
    database.exec(`
      ALTER TABLE space_edits ADD COLUMN doc_kind TEXT NOT NULL DEFAULT 'doc'
        CHECK (doc_kind IN ('doc', 'whiteboard'));
    `);
  },
  // 22: Slides and sheets too. SQLite can't widen a check, so the table is made anew. Nothing
  // refers to it, and its rowids say which of two edits of one moment came first.
  (database) => {
    database.exec(`
      CREATE TABLE space_edits_next (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs (run_id) ON DELETE CASCADE,
        status TEXT NOT NULL
          CHECK (status IN ('editing', 'waiting', 'edited', 'declined', 'changed_first',
                            'view_only', 'no_access', 'refused', 'failed')),
        is_asked INTEGER NOT NULL CHECK (is_asked IN (0, 1)),
        is_unsure INTEGER NOT NULL DEFAULT 0 CHECK (is_unsure IN (0, 1)),
        call_id TEXT NOT NULL UNIQUE,
        agent TEXT NOT NULL,
        doc_id TEXT,
        doc_kind TEXT NOT NULL CHECK (doc_kind IN ('doc', 'slides', 'sheets', 'whiteboard')),
        title TEXT NOT NULL,
        space_id TEXT NOT NULL,
        space_name TEXT NOT NULL,
        changed_by_json TEXT,
        failure TEXT,
        created_at TEXT NOT NULL,
        settled_at TEXT,
        work_json TEXT
      ) STRICT;
      INSERT INTO space_edits_next
        (rowid, id, chat_id, run_id, status, is_asked, is_unsure, call_id, agent, doc_id, doc_kind,
         title, space_id, space_name, changed_by_json, failure, created_at, settled_at, work_json)
      SELECT rowid, id, chat_id, run_id, status, is_asked, is_unsure, call_id, agent, doc_id, doc_kind,
         title, space_id, space_name, changed_by_json, failure, created_at, settled_at, work_json
        FROM space_edits;
      DROP TABLE space_edits;
      ALTER TABLE space_edits_next RENAME TO space_edits;
      CREATE INDEX space_edits_chat_idx ON space_edits (chat_id, created_at);
      CREATE INDEX space_edits_run_idx ON space_edits (run_id);
    `);
  },
  // 23: What an agent read in Personal is private too. As in 22 the table is made anew; the
  // trigger that names it is dropped first, or SQLite would not rename a table over it.
  (database) => {
    database.exec(`
      DROP TRIGGER private_reads_passed_on;
      CREATE TABLE private_reads_next (
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        place_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('channel', 'dm', 'doc')),
        label TEXT NOT NULL,
        is_through_thread INTEGER NOT NULL CHECK (is_through_thread IN (0, 1)),
        read_at TEXT NOT NULL,
        PRIMARY KEY (chat_id, place_id)
      ) STRICT, WITHOUT ROWID;
      INSERT INTO private_reads_next (chat_id, place_id, kind, label, is_through_thread, read_at)
        SELECT chat_id, place_id, kind, label, is_through_thread, read_at FROM private_reads;
      DROP TABLE private_reads;
      ALTER TABLE private_reads_next RENAME TO private_reads;
      CREATE TRIGGER private_reads_passed_on AFTER INSERT ON thread_messages
      WHEN new.from_chat_id IS NOT NULL AND new.to_chat_id IS NOT NULL BEGIN
        INSERT INTO private_reads (chat_id, place_id, kind, label, is_through_thread, read_at)
          SELECT new.to_chat_id, r.place_id, r.kind, r.label, 1, r.read_at
            FROM private_reads r
           WHERE r.chat_id = new.from_chat_id AND NOT EXISTS (
             SELECT 1 FROM private_reads known
              WHERE known.chat_id = new.to_chat_id AND known.place_id = r.place_id
           );
      END;
    `);
  },
  // 24: Connections, as far as they belong to this workspace (`studioConnectionOps.ts`). Which
  // there are, and their sign-ins, is the account's and never in here. `connection_projects` keeps
  // its list in one row, so losing a project can never leave none, which means every project.
  (database) => {
    database.exec(`
      CREATE TABLE connection_projects (
        connection_id TEXT PRIMARY KEY,
        project_ids_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE connection_thread_choices (
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL,
        is_on INTEGER NOT NULL CHECK (is_on IN (0, 1)),
        PRIMARY KEY (chat_id, connection_id)
      ) STRICT, WITHOUT ROWID;

      CREATE TABLE connection_thread_allowances (
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        allowed_at TEXT NOT NULL,
        PRIMARY KEY (chat_id, connection_id, tool_name)
      ) STRICT, WITHOUT ROWID;

      CREATE TABLE connection_activity (
        activity_id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        app_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        title TEXT NOT NULL,
        tool_group TEXT NOT NULL,
        outcome TEXT NOT NULL,
        details_json TEXT NOT NULL,
        link TEXT,
        provider TEXT NOT NULL,
        chat_id TEXT REFERENCES chats (chat_id) ON DELETE SET NULL,
        run_id TEXT NOT NULL,
        approval_id TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX connection_activity_connection_idx
        ON connection_activity (connection_id, started_at DESC, activity_id DESC);
      CREATE INDEX connection_activity_started_idx
        ON connection_activity (started_at DESC, activity_id DESC);
      CREATE INDEX connection_activity_chat_idx
        ON connection_activity (chat_id) WHERE chat_id IS NOT NULL;
      CREATE INDEX connection_activity_unfinished_idx
        ON connection_activity (activity_id) WHERE finished_at IS NULL;
    `);
  },
  // 25: The questions about connected apps whose line in `connection_activity` was cleared, or went
  // with its connection. The start writes the lines that are missing, and must leave these out.
  (database) => {
    database.exec(`
      CREATE TABLE connection_activity_gone (
        approval_id TEXT PRIMARY KEY,
        gone_at TEXT NOT NULL
      ) STRICT, WITHOUT ROWID;
    `);
  },
  // 26: The passages of replies the person sent to a channel or direct message.
  (database) => {
    database.exec(`
      CREATE TABLE passage_sends (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
        source_message_id TEXT NOT NULL,
        place_kind TEXT NOT NULL CHECK (place_kind IN ('channel', 'dm')),
        place_name TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        sent_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX passage_sends_chat_idx ON passage_sends (chat_id, sent_at);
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
    "codebase_id",
    "execution_mode",
    "worktree_path",
    "worktree_branch",
    "parent_chat_id",
    "root_chat_id",
    "created_by",
    "spawned_by_run_id",
    "access",
    "reads_chat_id",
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
    "board_json",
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
    "work_dir",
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
    "created_run_id",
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
  project_codebases: [
    "codebase_id",
    "project_id",
    "name",
    "root_path",
    "origin",
    "is_git_repo",
    "has_remote",
    "default_branch",
    "git_common_dir",
    "default_mode",
    "setup_command",
    "setup_approved_at",
    "source_chat_id",
    "source_run_id",
    "trusted_at",
    "created_at",
    "updated_at",
    "private_files_json",
  ],
  library_file_checkpoints: [
    "checkpoint_id",
    "file_id",
    "seq",
    "sha256",
    "encoding",
    "uncompressed_bytes",
    "compressed_bytes",
    "payload",
    "summary",
    "source_run_id",
    "created_at",
  ],
  coding_turn_snapshots: [
    "run_id",
    "chat_id",
    "codebase_id",
    "work_dir",
    "pre_tree_oid",
    "post_tree_oid",
    "restored_at",
    "created_at",
  ],
  board_run_changes: [
    "run_id",
    "file_id",
    "changes_json",
    "summary_json",
    "shown_ids_json",
    "size_bytes",
    "updated_at",
  ],
  doc_call_traces: ["seq", "file_id", "run_id", "steps_json", "size_bytes"],
  doc_run_changes: [
    "run_id",
    "file_id",
    "size_bytes",
    "limited_by",
    "undone_at",
    "closed_at",
    "changed_at",
    "summary_json",
    "undone_json",
    "marks_json",
    "calls_json",
  ],
  thread_messages: [
    "id",
    "from_chat_id",
    "from_label",
    "from_run_id",
    "to_chat_id",
    "kind",
    "body",
    "payload_json",
    "in_reply_to",
    "asked_after_seq",
    "passed_by_run_id",
    "state",
    "created_at",
    "delivered_run_id",
    "delivered_at",
    "to_label",
    "sent_reach",
    "state_reason",
  ],
  thread_talks: [
    "low_chat_id",
    "high_chat_id",
    "low_runs",
    "high_runs",
    "low_run_id",
    "high_run_id",
    "state",
    "is_linked",
  ],
  thread_wakes: ["chat_id", "runs", "outside_runs", "is_tree_stopped", "is_group_stopped"],
  chat_private_files: ["chat_id", "codebase_id", "path", "blob_id", "size_bytes", "start_commit"],
  thread_search_changes: ["change_id", "chat_id", "message_id"],
  chat_clean_starts: ["chat_id", "codebase_id", "start_commit"],
  held_runs: [
    "run_id",
    "provider",
    "account",
    "upstream",
    "model",
    "limited_at",
    "wait_until",
    "resets_at",
    "tries",
  ],
  edited_files: ["edit_id", "file_id", "chat_id", "doc_file_id"],
  workspace_sends: [
    "id",
    "chat_id",
    "run_id",
    "status",
    "is_asked",
    "is_unsure",
    "client_message_id",
    "agent",
    "place_json",
    "reasons_json",
    "body",
    "failure",
    "message_id",
    "created_at",
    "settled_at",
  ],
  private_reads: ["chat_id", "place_id", "kind", "label", "is_through_thread", "read_at"],
  space_edits: [
    "id",
    "chat_id",
    "run_id",
    "status",
    "is_asked",
    "is_unsure",
    "call_id",
    "agent",
    "doc_id",
    "title",
    "space_id",
    "space_name",
    "changed_by_json",
    "failure",
    "created_at",
    "settled_at",
    "work_json",
    "doc_kind",
  ],
  tagged_docs: ["run_id", "doc_id", "space_id"],
  connection_projects: ["connection_id", "project_ids_json", "updated_at"],
  connection_thread_choices: ["chat_id", "connection_id", "is_on"],
  connection_thread_allowances: [
    "chat_id",
    "connection_id",
    "tool_name",
    "fingerprint",
    "allowed_at",
  ],
  connection_activity: [
    "activity_id",
    "connection_id",
    "app_name",
    "tool_name",
    "title",
    "tool_group",
    "outcome",
    "details_json",
    "link",
    "provider",
    "chat_id",
    "run_id",
    "approval_id",
    "started_at",
    "finished_at",
  ],
  connection_activity_gone: ["approval_id", "gone_at"],
  passage_sends: [
    "id",
    "chat_id",
    "source_message_id",
    "place_kind",
    "place_name",
    "channel_id",
    "message_id",
    "sent_at",
  ],
};

export const studioExpectedTables: ReadonlyArray<string> = Object.keys(studioExpectedSchema);

/** The schema version that added each table after the first. */
const studioTableAddedIn: Readonly<Record<string, number>> = {
  published_copies: 2,
  pending_publishes: 2,
  copied_from: 2,
  projects: 3,
  studio_settings: 3,
  project_codebases: 4,
  library_file_checkpoints: 6,
  coding_turn_snapshots: 6,
  board_run_changes: 7,
  thread_messages: 10,
  chat_private_files: 11,
  thread_search_changes: 12,
  thread_talks: 13,
  thread_wakes: 13,
  chat_clean_starts: 14,
  held_runs: 15,
  edited_files: 16,
  doc_run_changes: 17,
  doc_call_traces: 17,
  workspace_sends: 18,
  private_reads: 18,
  space_edits: 19,
  tagged_docs: 20,
  connection_projects: 24,
  connection_thread_choices: 24,
  connection_thread_allowances: 24,
  connection_activity: 24,
  connection_activity_gone: 25,
  passage_sends: 26,
};

/**
 * The schema version that added each column to a table that existed before
 * it (`ALTER TABLE ... ADD COLUMN`), by table, so an older database is not
 * refused for lacking a column its own version never had.
 */
const studioColumnAddedIn: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  chats: {
    project_id: 3,
    title_source: 3,
    codebase_id: 4,
    execution_mode: 4,
    worktree_path: 4,
    worktree_branch: 4,
    parent_chat_id: 10,
    root_chat_id: 10,
    created_by: 10,
    spawned_by_run_id: 10,
    access: 10,
    reads_chat_id: 10,
  },
  library_files: { project_id: 3, created_run_id: 8 },
  messages: { board_json: 8 },
  space_edits: { doc_kind: 21 },
  provider_sessions: { work_dir: 5 },
  thread_messages: { to_label: 13, sent_reach: 13, state_reason: 13 },
  project_codebases: {
    origin: 9,
    has_remote: 9,
    source_chat_id: 9,
    source_run_id: 9,
    private_files_json: 11,
  },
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
