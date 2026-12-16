import { assert, describe, it } from "@effect/vitest";
import { studioSnippetCloseSentinel, studioSnippetOpenSentinel } from "@zeke/shared";
import { Effect } from "effect";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  StudioIdempotencyConflictError,
  StudioInvalidInputError,
  StudioStoreCorruptError,
  StudioStoreIOError,
  StudioStoreVersionError,
  studioDbPath,
  studioSchemaVersion,
} from "../src/main/studio/store/StudioStore.ts";
import { studioMigrations } from "../src/main/studio/store/studioMigrations.ts";
import { computeStartRunRequestHash } from "../src/main/studio/store/studioRows.ts";
import {
  createTempRootTracker,
  defaultTarget,
  scopeA,
  scopeB,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeTempRoot = createTempRootTracker();

describe("StudioStore migrations & non-destructive preflight", () => {
  it.effect(
    "migrates a populated legacy user_version = 1 DB losslessly to v3, cleaning NULL/sentinel FTS rows and preserving idempotency, chunks, provider sessions, and library files",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const dbPath = studioDbPath(root, scopeA);
        mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });

        const legacyHashWithReceipt = computeStartRunRequestHash({
          chatId: "chat-v1",
          prompt: "Legacy prompt with receipt",
          attachments: [],
          target: defaultTarget,
          origin: "studio",
          parentRunId: null,
          recoveryOfRunId: null,
        });

        const v1 = new DatabaseSync(dbPath);
        try {
          v1.exec("PRAGMA foreign_keys = ON;");
          studioMigrations[0]!(v1, dbPath);
          v1.exec("PRAGMA user_version = 1;");

          v1.prepare(
            `INSERT INTO chats (chat_id, title, status, work_dir, draft_text, last_target_json, created_at, updated_at, deleted_at)
             VALUES ('chat-v1', 'Legacy Q3', 'active', NULL, '', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL)`,
          ).run(JSON.stringify(defaultTarget));

          v1.prepare(
            `INSERT INTO provider_sessions (
               provider_session_id, chat_id, provider, provider_instance_id,
               native_session_ref, config_dir, credential_generation, status,
               created_at, updated_at, last_used_at
             ) VALUES ('ps-v1-1', 'chat-v1', 'claude-code', 'claude-default', 'sess-v1', NULL, 0, 'idle',
                       '2026-01-01T00:00:00Z', '2026-01-01T00:00:01Z', '2026-01-01T00:00:01Z')`,
          ).run();

          v1.prepare(
            `INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, attachments_json, finalized, created_at, updated_at)
             VALUES ('msg-u1', 'chat-v1', 0, 'run-v1-1', 'user', 'Legacy prompt with receipt', '[]', 1, '2026-01-01T00:00:01Z', '2026-01-01T00:00:01Z')`,
          ).run();
          v1.prepare(
            `INSERT INTO runs (
               run_id, chat_id, user_message_id, assistant_message_id, client_request_id,
               target_json, origin, parent_run_id, recovery_of_run_id, provider_session_id,
               status, plan_json, error_code, error_message, created_at, started_at, finished_at, suspended_at
             ) VALUES ('run-v1-1', 'chat-v1', 'msg-u1', NULL, 'req-v1-1', ?, 'studio', NULL, NULL, NULL,
                       'completed', NULL, NULL, NULL, '2026-01-01T00:00:01Z', '2026-01-01T00:00:02Z', '2026-01-01T00:00:03Z', NULL)`,
          ).run(JSON.stringify(defaultTarget));
          v1.prepare(
            `INSERT INTO command_receipts (client_request_id, command_kind, request_hash, response_json, created_at)
             VALUES ('req-v1-1', 'start_run', ?, '{"runId":"run-v1-1","userMessageId":"msg-u1"}', '2026-01-01T00:00:01Z')`,
          ).run(legacyHashWithReceipt);

          // Run 2 lacks a command_receipts row and has mid-stream chunks.
          v1.prepare(
            `INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, attachments_json, finalized, created_at, updated_at)
             VALUES ('msg-u2', 'chat-v1', 1, 'run-v1-2', 'user', 'Legacy prompt without receipt', '[]', 1, '2026-01-01T00:01:00Z', '2026-01-01T00:01:00Z')`,
          ).run();
          v1.prepare(
            `INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, attachments_json, finalized, created_at, updated_at)
             VALUES ('msg-a2', 'chat-v1', 2, 'run-v1-2', 'assistant', '', '[]', 0, '2026-01-01T00:01:01Z', '2026-01-01T00:01:01Z')`,
          ).run();
          v1.prepare(
            `INSERT INTO runs (
               run_id, chat_id, user_message_id, assistant_message_id, client_request_id,
               target_json, origin, parent_run_id, recovery_of_run_id, provider_session_id,
               status, plan_json, error_code, error_message, created_at, started_at, finished_at, suspended_at
             ) VALUES ('run-v1-2', 'chat-v1', 'msg-u2', 'msg-a2', 'req-v1-2', ?, 'studio', NULL, NULL, NULL,
                       'running', NULL, NULL, NULL, '2026-01-01T00:01:00Z', '2026-01-01T00:01:01Z', NULL, NULL)`,
          ).run(JSON.stringify(defaultTarget));
          v1.prepare(
            `INSERT INTO message_chunks (message_id, seq, delta, created_at)
             VALUES ('msg-a2', 0, 'Migrated partial ', '2026-01-01T00:01:02Z'),
                    ('msg-a2', 1, 'assistant text', '2026-01-01T00:01:03Z')`,
          ).run();

          // Legacy artifact, version, and FTS5 entry with NULL display_name plus PUA sentinels and NUL bytes.
          v1.prepare(
            `INSERT INTO artifacts (artifact_id, chat_id, relative_path, display_name, mime_type, size_bytes, latest_version_id, created_at, updated_at, deleted_at)
             VALUES ('art-v1', 'chat-v1', 'work/q3-analysis.md', 'q3-analysis.md', 'text/markdown', 512, 'ver-v1', '2026-01-01T00:00:03Z', '2026-01-01T00:00:03Z', NULL)`,
          ).run();
          v1.prepare(
            `INSERT INTO artifact_versions (version_id, artifact_id, version_number, run_id, snapshot_path, sha256, size_bytes, pinned, created_at)
             VALUES ('ver-v1', 'art-v1', 1, 'run-v1-1', '.zeke-versions/art-v1/v1.md', 'legacy-sha', 512, 1, '2026-01-01T00:00:03Z')`,
          ).run();
          v1.prepare(
            `INSERT INTO artifact_search_fts (artifact_id, chat_id, display_name, relative_path, content)
             VALUES ('art-v1', NULL, NULL, ?, ?)`,
          ).run(
            `work/${studioSnippetOpenSentinel}q3-analysis.md${studioSnippetCloseSentinel}`,
            `Legacy Q3\0${studioSnippetOpenSentinel}pipeline${studioSnippetCloseSentinel} velocity analysis.`,
          );
        } finally {
          v1.close();
        }

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const report = yield* studio.openScope(scopeA);
            assert.deepStrictEqual(report.interruptedRunIds, ["run-v1-2"]);
            assert.deepStrictEqual(report.recoveredMessageIds, ["msg-a2"]);

            const inspect = new DatabaseSync(dbPath, { readOnly: true });
            try {
              assert.strictEqual(
                inspect.prepare("PRAGMA user_version").get()?.user_version,
                studioSchemaVersion,
              );
              const names = inspect
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .all()
                .map((r) => String(r.name));
              for (const dropped of [
                "command_receipts",
                "artifacts",
                "artifact_versions",
                "artifact_search_fts",
              ]) {
                assert.isFalse(names.includes(dropped));
              }
              const indexes = inspect
                .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
                .all()
                .map((r) => String(r.name));
              assert.isTrue(indexes.includes("messages_unfinalized_idx"));
              assert.isTrue(indexes.includes("library_file_versions_run_idx"));

              const ftsCols = inspect
                .prepare("PRAGMA table_info(library_file_search_fts)")
                .all()
                .map((r) => String(r.name));
              assert.deepStrictEqual(ftsCols, [
                "file_id",
                "display_name",
                "relative_path",
                "content",
              ]);
            } finally {
              inspect.close();
            }

            const migratedSessions = yield* studio.listProviderSessionsForChat(scopeA, "chat-v1");
            assert.strictEqual(migratedSessions.length, 1);
            assert.strictEqual(migratedSessions[0]?.providerSessionId, "ps-v1-1");
            assert.strictEqual(migratedSessions[0]?.nativeSessionRef, "sess-v1");
            assert.strictEqual(migratedSessions[0]?.accountFingerprint, null);

            const replay1 = yield* studio.startRun(scopeA, {
              chatId: "chat-v1",
              clientRequestId: "req-v1-1",
              prompt: "Legacy prompt with receipt",
              target: defaultTarget,
            });
            assert.strictEqual(replay1.replayed, true);
            assert.strictEqual(replay1.run.runId, "run-v1-1");

            const conflict1 = yield* studio
              .startRun(scopeA, {
                chatId: "chat-v1",
                clientRequestId: "req-v1-1",
                prompt: "Mutated legacy prompt",
                target: defaultTarget,
              })
              .pipe(Effect.flip);
            assert.instanceOf(conflict1, StudioIdempotencyConflictError);

            const replay2 = yield* studio.startRun(scopeA, {
              chatId: "chat-v1",
              clientRequestId: "req-v1-2",
              prompt: "Legacy prompt without receipt",
              target: defaultTarget,
            });
            assert.strictEqual(replay2.replayed, true);
            assert.strictEqual(replay2.run.runId, "run-v1-2");

            const recoveredMsg = yield* studio.getMessage(scopeA, "msg-a2");
            assert.strictEqual(recoveredMsg?.finalized, true);
            assert.strictEqual(recoveredMsg?.content, "Migrated partial assistant text");
            assert.deepStrictEqual(yield* studio.getMessageChunks(scopeA, "msg-a2"), []);

            // Legacy FTS row cleaned of NULL/sentinels/NUL matches and returns canonical displayName/relativePath.
            const velocityHits = yield* studio.searchLibraryFiles(scopeA, "velocity");
            assert.strictEqual(velocityHits.length, 1);
            assert.strictEqual(velocityHits[0]?.displayName, "q3-analysis.md");
            assert.strictEqual(velocityHits[0]?.relativePath, "work/q3-analysis.md");
            assert.isFalse(velocityHits[0]?.snippet.includes("\0"));
            assert.isTrue(
              velocityHits[0]?.snippet.includes(
                `Legacy Q3 pipeline ${studioSnippetOpenSentinel}velocity${studioSnippetCloseSentinel}`,
              ),
            );

            // Deleting migrated source chat preserves the library file, version, and FTS5 search.
            yield* studio.deleteChat(scopeA, "chat-v1");
            const detached = yield* studio.getLibraryFile(scopeA, "art-v1");
            assert.strictEqual(detached?.sourceChatId, null);
            assert.strictEqual(detached?.sourceChatTitle, "Legacy Q3");
            const detachedVersions = yield* studio.listLibraryFileVersions(scopeA, "art-v1");
            assert.strictEqual(detachedVersions.length, 1);
            assert.strictEqual(detachedVersions[0]?.runId, null);
            const hitsAfterDelete = yield* studio.searchLibraryFiles(scopeA, "velocity");
            assert.strictEqual(hitsAfterDelete.length, 1);
            assert.strictEqual(hitsAfterDelete[0]?.sourceChatId, null);
          }),
        );
      }),
  );

  it.effect("refuses corrupt databases without deleting or modifying the file", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const dbPath = studioDbPath(root, scopeA);
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      const garbage = Buffer.from("not a valid sqlite database payload!", "utf8");
      writeFileSync(dbPath, garbage, { mode: 0o600 });

      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const failure = yield* studio.openScope(scopeA).pipe(Effect.flip);
          assert.instanceOf(failure, StudioStoreCorruptError);
          assert.strictEqual(failure.dbPath, dbPath);
        }),
      );

      assert.isTrue(existsSync(dbPath));
      assert.deepStrictEqual(readFileSync(dbPath), garbage);
    }),
  );

  it.effect("refuses future user_version databases without deleting or modifying the file", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const dbPath = studioDbPath(root, scopeA);
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });

      const futureDb = new DatabaseSync(dbPath);
      futureDb.exec("CREATE TABLE future_data (id TEXT PRIMARY KEY) STRICT;");
      futureDb.exec("PRAGMA user_version = 999;");
      futureDb.close();
      const beforeBytes = readFileSync(dbPath);

      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const failure = yield* studio.openScope(scopeA).pipe(Effect.flip);
          assert.instanceOf(failure, StudioStoreVersionError);
          assert.strictEqual(failure.dbPath, dbPath);
          assert.strictEqual(failure.foundVersion, 999);
          assert.strictEqual(failure.supportedVersion, studioSchemaVersion);
        }),
      );

      assert.deepStrictEqual(readFileSync(dbPath), beforeBytes);
    }),
  );

  it.effect(
    "leaves WAL-mode future user_version databases and uncheckpointed -wal files untouched",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const dbPath = studioDbPath(root, scopeA);
        mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });

        const futureDb = new DatabaseSync(dbPath);
        futureDb.exec("PRAGMA journal_mode = WAL;");
        futureDb.exec("CREATE TABLE future_data (id TEXT PRIMARY KEY) STRICT;");
        futureDb.exec("PRAGMA user_version = 999;");
        futureDb.exec("INSERT INTO future_data (id) VALUES ('row-1');");
        const reader = new DatabaseSync(dbPath, { readOnly: true });
        reader.exec("BEGIN;");
        reader.prepare("SELECT count(*) FROM future_data").get();
        futureDb.close();
        reader.close();

        const beforeMain = readFileSync(dbPath);
        const walPath = `${dbPath}-wal`;
        const beforeWal = existsSync(walPath) ? readFileSync(walPath) : undefined;

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const failure = yield* studio.openScope(scopeA).pipe(Effect.flip);
            assert.instanceOf(failure, StudioStoreVersionError);
            assert.strictEqual(failure.foundVersion, 999);
          }),
        );

        assert.deepStrictEqual(readFileSync(dbPath), beforeMain);
        if (beforeWal !== undefined) {
          assert.isTrue(existsSync(walPath));
          assert.deepStrictEqual(readFileSync(walPath), beforeWal);
        }
      }),
  );

  it.effect(
    "refuses foreign user_version = 0 and damaged user_version = 1 databases without mutating them on disk",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();

        // Case 1: foreign non-empty user_version = 0 DB.
        const dbPath0 = studioDbPath(root, scopeA);
        mkdirSync(path.dirname(dbPath0), { recursive: true, mode: 0o700 });
        const foreignDb = new DatabaseSync(dbPath0);
        foreignDb.exec("CREATE TABLE unrelated (id TEXT PRIMARY KEY);");
        foreignDb.close();
        const before0 = readFileSync(dbPath0);

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const failure = yield* studio.openScope(scopeA).pipe(Effect.flip);
            assert.instanceOf(failure, StudioStoreCorruptError);
            assert.strictEqual(failure.reason, "unknown_layout");
          }),
        );
        assert.deepStrictEqual(readFileSync(dbPath0), before0);

        // Case 2: foreign/damaged user_version = 1 DB missing required v1 tables.
        const dbPathMissing = studioDbPath(root, scopeB);
        const damagedMissing = new DatabaseSync(dbPathMissing);
        damagedMissing.exec("CREATE TABLE chats (chat_id TEXT PRIMARY KEY);");
        damagedMissing.exec("PRAGMA user_version = 1;");
        damagedMissing.close();
        const beforeMissing = readFileSync(dbPathMissing);

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const failure = yield* studio.openScope(scopeB).pipe(Effect.flip);
            assert.instanceOf(failure, StudioStoreCorruptError);
            assert.strictEqual(failure.reason, "missing_expected_tables");
          }),
        );
        assert.deepStrictEqual(readFileSync(dbPathMissing), beforeMissing);
        assert.isFalse(existsSync(`${dbPathMissing}-wal`));

        // Case 3: damaged user_version = 1 DB with a foreign-key violation.
        const scopeFk = { accountId: "acct-fk", workspaceId: "ws-fk" };
        const dbPathFk = studioDbPath(root, scopeFk);
        const damagedFk = new DatabaseSync(dbPathFk);
        damagedFk.exec("PRAGMA foreign_keys = OFF;");
        studioMigrations[0]!(damagedFk, dbPathFk);
        damagedFk.exec("PRAGMA user_version = 1;");
        damagedFk.exec(
          `INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, attachments_json, finalized, created_at, updated_at)
           VALUES ('orphan-msg', 'missing-chat', 0, NULL, 'user', 'hi', '[]', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        );
        damagedFk.close();
        const beforeFk = readFileSync(dbPathFk);

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const failure = yield* studio.openScope(scopeFk).pipe(Effect.flip);
            assert.instanceOf(failure, StudioStoreCorruptError);
            assert.strictEqual(failure.reason, "foreign_key_check_failed");
          }),
        );
        assert.deepStrictEqual(readFileSync(dbPathFk), beforeFk);
        assert.isFalse(existsSync(`${dbPathFk}-wal`));

        // Case 4: damaged user_version = 1 DB with all table names present but missing a required column.
        const scopeV1Col = { accountId: "acct-v1-col", workspaceId: "ws-v1-col" };
        const dbPathV1Col = studioDbPath(root, scopeV1Col);
        const damagedV1Col = new DatabaseSync(dbPathV1Col);
        studioMigrations[0]!(damagedV1Col, dbPathV1Col);
        damagedV1Col.exec("PRAGMA user_version = 1;");
        damagedV1Col.exec("DROP TABLE command_receipts;");
        damagedV1Col.exec(
          "CREATE TABLE command_receipts (client_request_id TEXT PRIMARY KEY) STRICT;",
        );
        damagedV1Col.close();
        const beforeV1Col = readFileSync(dbPathV1Col);

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const failure = yield* studio.openScope(scopeV1Col).pipe(Effect.flip);
            assert.instanceOf(failure, StudioStoreCorruptError);
            assert.strictEqual(failure.reason, "missing_expected_columns");
          }),
        );
        assert.deepStrictEqual(readFileSync(dbPathV1Col), beforeV1Col);
        assert.isFalse(existsSync(`${dbPathV1Col}-wal`));

        // Case 5: damaged user_version = 2 DB (missing column and FK violation) stays untouched.
        const scopeV2Col = { accountId: "acct-v2-col", workspaceId: "ws-v2-col" };
        const dbPathV2Col = studioDbPath(root, scopeV2Col);
        const damagedV2Col = new DatabaseSync(dbPathV2Col);
        studioMigrations[0]!(damagedV2Col, dbPathV2Col);
        studioMigrations[1]!(damagedV2Col, dbPathV2Col);
        damagedV2Col.exec("PRAGMA user_version = 2;");
        damagedV2Col.exec("ALTER TABLE library_files DROP COLUMN original_path;");
        damagedV2Col.close();
        const beforeV2Col = readFileSync(dbPathV2Col);

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const failure = yield* studio.openScope(scopeV2Col).pipe(Effect.flip);
            assert.instanceOf(failure, StudioStoreCorruptError);
            assert.strictEqual(failure.reason, "missing_expected_columns");
          }),
        );
        assert.deepStrictEqual(readFileSync(dbPathV2Col), beforeV2Col);
        assert.isFalse(existsSync(`${dbPathV2Col}-wal`));

        const scopeV2Fk = { accountId: "acct-v2-fk", workspaceId: "ws-v2-fk" };
        const dbPathV2Fk = studioDbPath(root, scopeV2Fk);
        const damagedV2Fk = new DatabaseSync(dbPathV2Fk);
        studioMigrations[0]!(damagedV2Fk, dbPathV2Fk);
        studioMigrations[1]!(damagedV2Fk, dbPathV2Fk);
        damagedV2Fk.exec("PRAGMA user_version = 2;");
        damagedV2Fk.exec("PRAGMA foreign_keys = OFF;");
        damagedV2Fk.exec(
          `INSERT INTO provider_sessions (
             provider_session_id, chat_id, provider, provider_instance_id,
             native_session_ref, config_dir, credential_generation, status,
             created_at, updated_at, last_used_at
           ) VALUES ('ps-orphan', 'missing-chat', 'codex', 'codex-default', 'thr', NULL, 0, 'idle',
                     '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL)`,
        );
        damagedV2Fk.close();
        const beforeV2Fk = readFileSync(dbPathV2Fk);

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const failure = yield* studio.openScope(scopeV2Fk).pipe(Effect.flip);
            assert.instanceOf(failure, StudioStoreCorruptError);
            assert.strictEqual(failure.reason, "foreign_key_check_failed");
          }),
        );
        assert.deepStrictEqual(readFileSync(dbPathV2Fk), beforeV2Fk);
        assert.isFalse(existsSync(`${dbPathV2Fk}-wal`));

        // Case 6: damaged current-version (v3) DB missing a single required column (`account_fingerprint`).
        const scopeV3Col = { accountId: "acct-v3-col", workspaceId: "ws-v3-col" };
        const dbPathV3Col = studioDbPath(root, scopeV3Col);
        const damagedV3Col = new DatabaseSync(dbPathV3Col);
        studioMigrations[0]!(damagedV3Col, dbPathV3Col);
        studioMigrations[1]!(damagedV3Col, dbPathV3Col);
        studioMigrations[2]!(damagedV3Col, dbPathV3Col);
        damagedV3Col.exec(`PRAGMA user_version = ${studioSchemaVersion};`);
        damagedV3Col.exec("ALTER TABLE provider_sessions DROP COLUMN account_fingerprint;");
        damagedV3Col.close();
        const beforeV3Col = readFileSync(dbPathV3Col);

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const failure = yield* studio.openScope(scopeV3Col).pipe(Effect.flip);
            assert.instanceOf(failure, StudioStoreCorruptError);
            assert.strictEqual(failure.reason, "missing_expected_columns");
          }),
        );
        assert.deepStrictEqual(readFileSync(dbPathV3Col), beforeV3Col);
        assert.isFalse(existsSync(`${dbPathV3Col}-wal`));
      }),
  );

  it.effect(
    "migrates a populated user_version = 2 DB losslessly to v3 and validates accountFingerprint on write",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const dbPath = studioDbPath(root, scopeA);
        mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });

        const v2 = new DatabaseSync(dbPath);
        try {
          v2.exec("PRAGMA foreign_keys = ON;");
          studioMigrations[0]!(v2, dbPath);
          studioMigrations[1]!(v2, dbPath);
          v2.exec("PRAGMA user_version = 2;");
          v2.prepare(
            `INSERT INTO chats (chat_id, title, status, work_dir, draft_text, last_target_json, created_at, updated_at, deleted_at)
             VALUES ('chat-v2', 'V2 Chat', 'active', NULL, '', ?, '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z', NULL)`,
          ).run(JSON.stringify(defaultTarget));
          v2.prepare(
            `INSERT INTO provider_sessions (
               provider_session_id, chat_id, provider, provider_instance_id,
               native_session_ref, config_dir, credential_generation, status,
               created_at, updated_at, last_used_at
             ) VALUES ('ps-v2-1', 'chat-v2', 'codex', 'codex-default', 'thr-v2', NULL, 1, 'idle',
                       '2026-02-01T00:00:00Z', '2026-02-01T00:00:01Z', '2026-02-01T00:00:01Z')`,
          ).run();
        } finally {
          v2.close();
        }

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            yield* studio.openScope(scopeA);

            const sessions = yield* studio.listProviderSessionsForChat(scopeA, "chat-v2");
            assert.strictEqual(sessions.length, 1);
            assert.strictEqual(sessions[0]?.providerSessionId, "ps-v2-1");
            assert.strictEqual(sessions[0]?.accountFingerprint, null);

            const updated = yield* studio.upsertProviderSession(scopeA, {
              providerSessionId: "ps-v2-1",
              chatId: "chat-v2",
              provider: "codex",
              providerInstanceId: "codex-default",
              accountFingerprint: "codex:0123456789abcdef",
              status: "busy",
            });
            assert.strictEqual(updated.accountFingerprint, "codex:0123456789abcdef");

            const invalidFailure = yield* studio
              .upsertProviderSession(scopeA, {
                providerSessionId: "ps-v2-1",
                chatId: "chat-v2",
                provider: "codex",
                providerInstanceId: "codex-default",
                accountFingerprint: "x".repeat(65),
                status: "busy",
              })
              .pipe(Effect.flip);
            assert.instanceOf(invalidFailure, StudioInvalidInputError);
            assert.strictEqual(invalidFailure.field, "accountFingerprint");
          }),
        );
      }),
  );

  it.effect("refuses symlinked and dangling-symlink database and side files", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const dbPath = studioDbPath(root, scopeA);
      const outsidePath = path.join(root, "outside.sqlite");
      writeFileSync(outsidePath, "");
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      symlinkSync(outsidePath, dbPath);

      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const failure = yield* studio.openScope(scopeA).pipe(Effect.flip);
          assert.instanceOf(failure, StudioStoreIOError);
          assert.strictEqual(failure.code, "ELOOP");
        }),
      );

      const dbPathB = studioDbPath(root, scopeB);
      symlinkSync(path.join(root, "does-not-exist-wal"), `${dbPathB}-wal`);
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const failure = yield* studio.openScope(scopeB).pipe(Effect.flip);
          assert.instanceOf(failure, StudioStoreIOError);
          assert.strictEqual(failure.code, "ELOOP");
        }),
      );
      assert.isFalse(existsSync(path.join(root, "does-not-exist-wal")));
    }),
  );
});
