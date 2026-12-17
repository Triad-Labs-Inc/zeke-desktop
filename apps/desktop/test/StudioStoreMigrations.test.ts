import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  StudioInvalidInputError,
  StudioStoreCorruptError,
  StudioStoreIOError,
  StudioStoreVersionError,
  studioDbPath,
  studioSchemaVersion,
} from "../src/main/studio/store/StudioStore.ts";
import {
  studioExpectedTables,
  studioMigrations,
} from "../src/main/studio/store/studioMigrations.ts";
import {
  createTempRootTracker,
  defaultTarget,
  scopeA,
  scopeB,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeTempRoot = createTempRootTracker();

describe("StudioStore schema v1, validation & non-destructive preflight", () => {
  it.effect(
    "creates a fresh v0 -> v1 Studio database with all expected tables, indexes, and write validation",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const dbPath = studioDbPath(root, scopeA);

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const report = yield* studio.openScope(scopeA);
            assert.deepStrictEqual(report.interruptedRunIds, []);
            assert.strictEqual(studioSchemaVersion, 1);

            const inspect = new DatabaseSync(dbPath, { readOnly: true });
            try {
              assert.strictEqual(
                inspect.prepare("PRAGMA user_version").get()?.user_version,
                studioSchemaVersion,
              );
              const tableNames = inspect
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .all()
                .map((r) => String(r.name));
              for (const expectedTable of studioExpectedTables) {
                assert.isTrue(tableNames.includes(expectedTable));
              }
              const indexes = inspect
                .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
                .all()
                .map((r) => String(r.name));
              assert.isTrue(indexes.includes("messages_unfinalized_idx"));
              assert.isTrue(indexes.includes("library_file_versions_run_idx"));
              assert.isTrue(indexes.includes("library_files_chat_path_idx"));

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

            // Verify accountFingerprint persistence and write-boundary validation.
            const chat = yield* studio.createChat(scopeA, {
              title: "Schema V1 Chat",
              lastTarget: defaultTarget,
            });
            const session = yield* studio.upsertProviderSession(scopeA, {
              chatId: chat.chatId,
              provider: "codex",
              providerInstanceId: "codex-default",
              accountFingerprint: "codex:0123456789abcdef",
              status: "busy",
            });
            assert.strictEqual(session.accountFingerprint, "codex:0123456789abcdef");

            const invalidFailure = yield* studio
              .upsertProviderSession(scopeA, {
                providerSessionId: session.providerSessionId,
                chatId: chat.chatId,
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

        // Case 2: damaged user_version = 1 DB missing required tables.
        const dbPathMissing = studioDbPath(root, scopeB);
        const damagedMissing = new DatabaseSync(dbPathMissing);
        damagedMissing.exec("CREATE TABLE chats (chat_id TEXT PRIMARY KEY);");
        damagedMissing.exec(`PRAGMA user_version = ${studioSchemaVersion};`);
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

        // Case 3: damaged user_version = 1 DB missing a required column (`account_fingerprint`).
        const scopeCol = { accountId: "acct-v1-col", workspaceId: "ws-v1-col" };
        const dbPathCol = studioDbPath(root, scopeCol);
        const damagedCol = new DatabaseSync(dbPathCol);
        studioMigrations[0]!(damagedCol, dbPathCol);
        damagedCol.exec(`PRAGMA user_version = ${studioSchemaVersion};`);
        damagedCol.exec("ALTER TABLE provider_sessions DROP COLUMN account_fingerprint;");
        damagedCol.close();
        const beforeCol = readFileSync(dbPathCol);

        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const failure = yield* studio.openScope(scopeCol).pipe(Effect.flip);
            assert.instanceOf(failure, StudioStoreCorruptError);
            assert.strictEqual(failure.reason, "missing_expected_columns");
          }),
        );
        assert.deepStrictEqual(readFileSync(dbPathCol), beforeCol);
        assert.isFalse(existsSync(`${dbPathCol}-wal`));

        // Case 4: damaged user_version = 1 DB with a foreign-key violation.
        const scopeFk = { accountId: "acct-fk", workspaceId: "ws-fk" };
        const dbPathFk = studioDbPath(root, scopeFk);
        const damagedFk = new DatabaseSync(dbPathFk);
        damagedFk.exec("PRAGMA foreign_keys = OFF;");
        studioMigrations[0]!(damagedFk, dbPathFk);
        damagedFk.exec(`PRAGMA user_version = ${studioSchemaVersion};`);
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
