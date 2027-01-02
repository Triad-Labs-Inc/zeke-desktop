import { assert, describe, it } from "@effect/vitest";
import { defaultStudioSettings } from "@zeke/shared/studioTitles";
import { Effect } from "effect";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  StudioInvalidInputError,
  StudioNotFoundError,
  StudioStoreCorruptError,
  StudioStoreIOError,
  StudioStoreVersionError,
  studioDbPath,
  studioSchemaVersion,
} from "../src/main/studio/store/StudioStore.ts";
import {
  studioExpectedSchemaAt,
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
        damagedCol.exec("PRAGMA user_version = 1;");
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

const legacyAt = "2026-01-01T00:00:00.000Z";

/** Writes a database exactly as an older Zeke left it: migrations up to `version` only. */
const writeLegacyDatabase = (dbPath: string, version: 1 | 2 | 3 | 12 | 20 | 21 | 22): void => {
  mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const legacy = new DatabaseSync(dbPath);
  for (let index = 0; index < version; index += 1) {
    studioMigrations[index]!(legacy, dbPath);
  }
  legacy.exec(`PRAGMA user_version = ${version};`);
  legacy.exec(
    `INSERT INTO chats (chat_id, title, status, work_dir, draft_text, last_target_json, created_at, updated_at, deleted_at)
     VALUES ('legacy-chat', 'Legacy chat', 'active', NULL, '', NULL, '${legacyAt}', '${legacyAt}', NULL),
            ('legacy-archived', 'Old archived chat', 'archived', NULL, '', NULL, '${legacyAt}', '${legacyAt}', NULL)`,
  );
  legacy.exec(
    `INSERT INTO library_files (file_id, source_chat_id, source_chat_title, origin, relative_path, storage_path, original_path, display_name, mime_type, size_bytes, latest_version_id, created_at, updated_at, deleted_at)
     VALUES ('legacy-file', 'legacy-chat', 'Legacy chat', 'generated', 'notes.md', 'library/legacy-file/current/notes.md', NULL, 'notes.md', 'text/markdown', 4, NULL, '${legacyAt}', '${legacyAt}', NULL)`,
  );
  legacy.close();
};

describe("StudioStore schema v3: projects, title sources, and settings", () => {
  it("checks each older version against its own columns, not v3's", () => {
    for (const version of [1, 2]) {
      const expected = studioExpectedSchemaAt(version);
      assert.notInclude(expected.chats ?? [], "project_id");
      assert.notInclude(expected.chats ?? [], "title_source");
      assert.notInclude(expected.library_files ?? [], "project_id");
      assert.notProperty(expected, "projects");
      assert.notProperty(expected, "studio_settings");
    }
    const current = studioExpectedSchemaAt(3);
    assert.include(current.chats ?? [], "project_id");
    assert.include(current.chats ?? [], "title_source");
    assert.include(current.library_files ?? [], "project_id");
    assert.property(current, "projects");
  });

  for (const version of [1, 2] as const) {
    it.effect(
      `upgrades a v${version} database to the latest after a read-only preflight passes`,
      () =>
        Effect.gen(function* () {
          const root = makeTempRoot();
          const scope = { accountId: `acct-v${version}`, workspaceId: `ws-v${version}` };
          const dbPath = studioDbPath(root, scope);
          writeLegacyDatabase(dbPath, version);

          yield* withStudioStore(root, (studio) =>
            Effect.gen(function* () {
              yield* studio.openScope(scope);
              const chat = yield* studio.getChat(scope, "legacy-chat");
              assert.strictEqual(chat?.title, "Legacy chat");
              assert.strictEqual(chat?.titleSource, "auto");
              assert.isNull(chat?.projectId);
              const file = yield* studio.getLibraryFile(scope, "legacy-file");
              assert.isNull(file?.projectId);
              assert.strictEqual(yield* studio.countArchivedChats(scope), 1);
              assert.deepStrictEqual(yield* studio.listProjects(scope), []);
              assert.deepStrictEqual(yield* studio.getSettings(scope), defaultStudioSettings);
            }),
          );

          const inspect = new DatabaseSync(dbPath, { readOnly: true });
          try {
            assert.strictEqual(inspect.prepare("PRAGMA user_version").get()?.user_version, 26);
            assert.strictEqual(studioSchemaVersion, 26);
            // v5: a native session remembers the folder it was bound in.
            assert.include(
              inspect
                .prepare("PRAGMA table_info(provider_sessions)")
                .all()
                .map((row) => String(row.name)),
              "work_dir",
            );
            const indexes = inspect
              .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
              .all()
              .map((row) => String(row.name));
            assert.include(indexes, "idx_chats_project_id");
            assert.include(indexes, "idx_library_files_project_id");
            assert.include(indexes, "idx_projects_archived_updated");
            // v6: silent checkpoints and coding turn snapshots.
            assert.include(indexes, "idx_library_file_checkpoints_file_seq");
            assert.include(indexes, "idx_coding_turn_snapshots_chat_created");
            // v17: what each agent run changed in a private doc.
            assert.include(indexes, "doc_run_changes_file_idx");
            // v19: what agents changed, or asked to change, in Spaces' docs.
            assert.include(indexes, "space_edits_run_idx");
            // v20: where a tagged doc was.
            assert.lengthOf(inspect.prepare("PRAGMA table_info(tagged_docs)").all(), 3);
            // v8: a file remembers the run that made it.
            assert.include(indexes, "library_files_created_run_idx");
            assert.lengthOf(inspect.prepare("PRAGMA foreign_key_check").all(), 0);
          } finally {
            inspect.close();
          }
        }),
    );
  }

  it.effect("creates, lists, updates, and archives projects", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const board = yield* studio.createProject(scopeA, {
            name: "  Q3 Board Prep  ",
            instructions: "Use the board's numbers.",
          });
          assert.strictEqual(board.name, "Q3 Board Prep");
          assert.strictEqual(board.tintIndex, 0);
          assert.isNull(board.archivedAt);
          const hiring = yield* studio.createProject(scopeA, { name: "Hiring" });
          assert.strictEqual(hiring.tintIndex, 1);
          assert.deepStrictEqual(
            (yield* studio.listProjects(scopeA)).map((p) => p.name),
            ["Hiring", "Q3 Board Prep"],
          );

          const renamed = yield* studio.updateProject(scopeA, {
            projectId: board.projectId,
            name: "Q3 Board",
            tintIndex: 4,
            instructions: "",
          });
          assert.strictEqual(renamed.name, "Q3 Board");
          assert.strictEqual(renamed.tintIndex, 4);
          assert.strictEqual(renamed.instructions, "");

          const archived = yield* studio.archiveProject(scopeA, hiring.projectId);
          assert.isNotNull(archived.archivedAt);
          assert.deepStrictEqual(
            (yield* studio.listProjects(scopeA)).map((p) => p.projectId),
            [board.projectId],
          );
          assert.lengthOf(yield* studio.listProjects(scopeA, { includeArchived: true }), 2);

          // A chat cannot start in, or move into, an archived project.
          const intoArchived = yield* studio
            .createChat(scopeA, { title: "x", projectId: hiring.projectId })
            .pipe(Effect.flip);
          assert.instanceOf(intoArchived, StudioNotFoundError);
          assert.strictEqual(intoArchived.entity, "project");

          const blank = yield* studio.createProject(scopeA, { name: "   " }).pipe(Effect.flip);
          assert.instanceOf(blank, StudioInvalidInputError);
          const badTint = yield* studio
            .createProject(scopeA, { name: "Tint", tintIndex: 6 })
            .pipe(Effect.flip);
          assert.instanceOf(badTint, StudioInvalidInputError);
        }),
      );
    }),
  );

  it.effect("sets a chat's and its files' project to none when the project row is deleted", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const project = yield* studio.createProject(scopeA, { name: "Launch" });
          const chat = yield* studio.createChat(scopeA, {
            title: "Plan",
            projectId: project.projectId,
          });
          assert.strictEqual(chat.projectId, project.projectId);
          const file = yield* studio.upsertLibraryFile(scopeA, {
            sourceChatId: chat.chatId,
            origin: "generated",
            relativePath: "plan.md",
            storagePath: "library/plan/current/plan.md",
            displayName: "plan.md",
            mimeType: "text/markdown",
            sizeBytes: 1,
          });
          // A new file made in a project chat takes the chat's project.
          assert.strictEqual(file.projectId, project.projectId);

          const raw = new DatabaseSync(studioDbPath(root, scopeA));
          try {
            raw.exec("PRAGMA foreign_keys = ON;");
            raw.prepare("DELETE FROM projects WHERE project_id = ?").run(project.projectId);
          } finally {
            raw.close();
          }
          assert.isNull((yield* studio.getChat(scopeA, chat.chatId))?.projectId);
          assert.isNull((yield* studio.getLibraryFile(scopeA, file.fileId))?.projectId);
        }),
      );
    }),
  );

  it.effect("never lets a generated title replace a rename", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const chat = yield* studio.createChat(scopeA, { title: "Revenue summary" });
          assert.strictEqual(chat.titleSource, "auto");

          const generated = yield* studio.setGeneratedTitle(scopeA, chat.chatId, "Q3 revenue");
          assert.strictEqual(generated?.title, "Q3 revenue");
          assert.strictEqual(generated?.titleSource, "generated");

          const renamed = yield* studio.renameChat(scopeA, chat.chatId, "  Board numbers  ");
          assert.strictEqual(renamed.title, "Board numbers");
          assert.strictEqual(renamed.titleSource, "user");

          const late = yield* studio.setGeneratedTitle(scopeA, chat.chatId, "Late title");
          assert.isUndefined(late);
          const after = yield* studio.getChat(scopeA, chat.chatId);
          assert.strictEqual(after?.title, "Board numbers");
          assert.strictEqual(after?.titleSource, "user");

          const blank = yield* studio.renameChat(scopeA, chat.chatId, "   ").pipe(Effect.flip);
          assert.instanceOf(blank, StudioInvalidInputError);
          const missing = yield* studio.renameChat(scopeA, "no-such-chat", "x").pipe(Effect.flip);
          assert.instanceOf(missing, StudioNotFoundError);
        }),
      );
    }),
  );

  it.effect("settles, lists, counts, and reopens chats", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const first = yield* studio.createChat(scopeA, { title: "First" });
          const second = yield* studio.createChat(scopeA, { title: "Second" });
          yield* studio.updateChat(scopeA, { chatId: first.chatId, status: "archived" });
          yield* studio.updateChat(scopeA, { chatId: second.chatId, status: "archived" });
          assert.strictEqual(yield* studio.countArchivedChats(scopeA), 2);
          assert.sameMembers(
            (yield* studio.listArchivedChats(scopeA)).map((chat) => chat.title),
            ["First", "Second"],
          );

          const reopened = yield* studio.reopenChat(scopeA, first.chatId);
          assert.strictEqual(reopened.status, "active");
          assert.strictEqual(yield* studio.countArchivedChats(scopeA), 1);
          // Reopening an active chat changes nothing.
          const again = yield* studio.reopenChat(scopeA, first.chatId);
          assert.strictEqual(again.updatedAt, reopened.updatedAt);

          yield* studio.deleteChat(scopeA, second.chatId);
          assert.strictEqual(yield* studio.countArchivedChats(scopeA), 0);
          const gone = yield* studio.reopenChat(scopeA, second.chatId).pipe(Effect.flip);
          assert.instanceOf(gone, StudioNotFoundError);
        }),
      );
    }),
  );

  it.effect("lists and counts one project's settled chats, however many others are newer", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const old = yield* studio.createProject(scopeA, { name: "Old" });
          const settle = (title: string, projectId: string | null, updatedAt: string) =>
            Effect.gen(function* () {
              const chat = yield* studio.createChat(scopeA, { title, projectId });
              yield* studio.updateChat(scopeA, {
                chatId: chat.chatId,
                status: "archived",
                updatedAt,
              });
            });
          yield* settle("Überblick", old.projectId, "2024-01-01T00:00:00.000Z");
          yield* settle("Recap", old.projectId, "2024-01-02T00:00:00.000Z");
          yield* settle("Newer", null, "2025-01-01T00:00:00.000Z");
          yield* settle("Newest", null, "2025-01-02T00:00:00.000Z");

          const titles = (view: {
            readonly projectId?: string;
            readonly text?: string;
            readonly limit: number;
          }) =>
            studio
              .listArchivedChats(scopeA, view)
              .pipe(Effect.map((chats) => chats.map((chat) => chat.title)));
          assert.deepStrictEqual(yield* titles({ limit: 2 }), ["Newest", "Newer"]);
          assert.deepStrictEqual(yield* titles({ projectId: old.projectId, limit: 1 }), ["Recap"]);
          assert.deepStrictEqual(yield* titles({ text: " überBLICK ", limit: 1 }), ["Überblick"]);
          assert.strictEqual(yield* studio.countArchivedChats(scopeA, old.projectId), 2);
          assert.strictEqual(yield* studio.countArchivedChats(scopeA), 4);
        }),
      );
    }),
  );

  it.effect("moves chats with their files, and files on their own, between projects", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const alpha = yield* studio.createProject(scopeA, { name: "Alpha" });
          const beta = yield* studio.createProject(scopeA, { name: "Beta" });
          const chat = yield* studio.createChat(scopeA, { title: "Quick thread" });
          const makeFile = (name: string) =>
            studio.upsertLibraryFile(scopeA, {
              sourceChatId: chat.chatId,
              origin: "generated",
              relativePath: name,
              storagePath: `library/${name}/current/${name}`,
              displayName: name,
              mimeType: "text/plain",
              sizeBytes: 1,
            });
          const loose = yield* makeFile("loose.txt");
          assert.isNull(loose.projectId);
          const pinned = yield* makeFile("pinned.txt");
          yield* studio.moveLibraryFileToProject(scopeA, pinned.fileId, beta.projectId);

          const moved = yield* studio.moveChatToProject(scopeA, chat.chatId, alpha.projectId);
          assert.strictEqual(moved.chat.projectId, alpha.projectId);
          // Only the file that sat in the chat's old project (none) follows it.
          assert.deepStrictEqual(
            moved.files.map((file) => file.fileId),
            [loose.fileId],
          );
          assert.strictEqual(
            (yield* studio.getLibraryFile(scopeA, pinned.fileId))?.projectId,
            beta.projectId,
          );
          assert.deepStrictEqual(
            (yield* studio.listLibraryFiles(scopeA, { projectId: alpha.projectId })).map(
              (file) => file.fileId,
            ),
            [loose.fileId],
          );
          assert.deepStrictEqual(
            (yield* studio.listLibraryFiles(scopeA, { projectId: beta.projectId })).map(
              (file) => file.fileId,
            ),
            [pinned.fileId],
          );

          // A later version of an assigned file keeps its project.
          const rewritten = yield* studio.upsertLibraryFile(scopeA, {
            fileId: pinned.fileId,
            sourceChatId: chat.chatId,
            origin: "generated",
            relativePath: "pinned.txt",
            storagePath: "library/pinned.txt/current/pinned.txt",
            displayName: "pinned.txt",
            mimeType: "text/plain",
            sizeBytes: 2,
          });
          assert.strictEqual(rewritten.projectId, beta.projectId);

          const out = yield* studio.moveChatToProject(scopeA, chat.chatId, null);
          assert.isNull(out.chat.projectId);
          assert.deepStrictEqual(
            out.files.map((file) => file.fileId),
            [loose.fileId],
          );
          const unknownProject = yield* studio
            .moveLibraryFileToProject(scopeA, loose.fileId, "no-such-project")
            .pipe(Effect.flip);
          assert.instanceOf(unknownProject, StudioNotFoundError);
        }),
      );
    }),
  );

  it.effect(
    "keeps Studio settings in the scope's database, reading unknown values as the default",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* studio.getSettings(scopeA), defaultStudioSettings);
            const chosen = yield* studio.updateSettings(scopeA, {
              titleModel: { provider: "claude-code", model: "claude-haiku-4-5" },
              codebaseStorage: { kind: "custom", rootPath: "/Users/ada/Code" },
              autoManageClonedRepos: false,
              autoManageCreatedProjects: false,
              copyPrivateFiles: true,
              maxRunningThreads: 9,
              fullAccessMaySend: true,
              fullAccessMayEditSpaces: true,
              fullAccessMayEditPersonal: true,
              fullAccessMayUseApps: true,
            });
            assert.deepStrictEqual(chosen, {
              titleModel: { provider: "claude-code", model: "claude-haiku-4-5" },
              codebaseStorage: { kind: "custom", rootPath: "/Users/ada/Code" },
              autoManageClonedRepos: false,
              autoManageCreatedProjects: false,
              copyPrivateFiles: true,
              maxRunningThreads: 9,
              fullAccessMaySend: true,
              fullAccessMayEditSpaces: true,
              fullAccessMayEditPersonal: true,
              fullAccessMayUseApps: true,
            });
            assert.deepStrictEqual(
              (yield* studio.updateSettings(scopeA, { titleModel: "off" })).titleModel,
              "off",
            );
            // Another scope keeps its own settings.
            assert.deepStrictEqual(yield* studio.getSettings(scopeB), defaultStudioSettings);
            // A value this version does not know (a newer Zeke's, say) reads as the default.
            const raw = new DatabaseSync(studioDbPath(root, scopeA));
            try {
              raw
                .prepare(
                  "UPDATE studio_settings SET value_json = ? WHERE setting_key = 'title_model'",
                )
                .run(JSON.stringify("cheapest"));
              raw
                .prepare(
                  "UPDATE studio_settings SET value_json = ? WHERE setting_key = 'codebase_storage'",
                )
                .run(JSON.stringify({ kind: "cloud" }));
            } finally {
              raw.close();
            }
            assert.deepStrictEqual(yield* studio.getSettings(scopeA), {
              titleModel: "auto",
              codebaseStorage: { kind: "studio" },
              autoManageClonedRepos: false,
              autoManageCreatedProjects: false,
              copyPrivateFiles: true,
              maxRunningThreads: 9,
              fullAccessMaySend: true,
              fullAccessMayEditSpaces: true,
              fullAccessMayEditPersonal: true,
              fullAccessMayUseApps: true,
            });
          }),
        );
      }),
  );

  it.effect(
    "v11 keeps every codebase, with no private files chosen yet, and reads a damaged choice as none",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const scope = { accountId: "acct-v10", workspaceId: "ws-v10" };
        const dbPath = studioDbPath(root, scope);
        writeLegacyDatabase(dbPath, 1);
        const seed = new DatabaseSync(dbPath);
        try {
          for (let v = 1; v < 10; v += 1) {
            studioMigrations[v]!(seed, dbPath);
            seed.exec(`PRAGMA user_version = ${v + 1};`);
          }
          const ts = "2026-12-20T10:00:00.000Z";
          seed
            .prepare(
              `INSERT INTO project_codebases (
                 codebase_id, project_id, name, root_path, is_git_repo, default_branch,
                 git_common_dir, setup_command, setup_approved_at, trusted_at, created_at, updated_at
               ) VALUES ('cb-1', NULL, 'app', '/tmp/app', 1, 'main', '/tmp/app/.git', 'make', ?, ?, ?, ?)`,
            )
            .run(ts, ts, ts, ts);
        } finally {
          seed.close();
        }
        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            yield* studio.openScope(scope);
            const migrated = yield* studio.getCodebase(scope, "cb-1");
            assert.strictEqual(migrated?.setupCommand, "make");
            assert.isNull(migrated?.privateFiles);

            const privateFiles = { files: [".env"], skipped: [".env.test"], addsNew: true };
            const chosen = yield* studio.updateCodebase(scope, {
              codebaseId: "cb-1",
              privateFiles,
            });
            assert.deepStrictEqual(chosen.privateFiles, privateFiles);
            assert.isNotNull(chosen.setupApprovedAt);
            // Changing something else keeps the choice.
            const kept = yield* studio.updateCodebase(scope, {
              codebaseId: "cb-1",
              setupCommand: null,
            });
            assert.deepStrictEqual(kept.privateFiles, privateFiles);
            for (const file of ["/etc/passwd", "../.env", "apps/../../.env", ".git/config", ""]) {
              const refused = yield* studio
                .updateCodebase(scope, {
                  codebaseId: "cb-1",
                  privateFiles: { files: [file], skipped: [], addsNew: false },
                })
                .pipe(Effect.flip);
              assert.instanceOf(refused, StudioInvalidInputError);
            }

            // A thread from before v11 has nothing noted; what is noted goes with the thread.
            assert.deepStrictEqual(yield* studio.listChatPrivateFiles(scope, "legacy-chat"), []);
            const [first, second, start] = ["a", "b", "c"].map((letter) => letter.repeat(40));
            const note = (file: string, blobId: string, chatId = "legacy-chat", from = start!) =>
              studio.recordChatPrivateFiles(scope, {
                chatId,
                codebaseId: "cb-1",
                startCommit: from,
                files: [{ path: file, variants: blobId === "" ? [] : [{ blobId, sizeBytes: 8 }] }],
              });
            yield* note(".env", first!);
            yield* note(".env", first!);
            // A later try adds what it found, and keeps the commit the worktree started from.
            yield* note(".env", second!, "legacy-chat", second);
            yield* note("web/.env", "");
            const noted = { codebaseId: "cb-1", sizeBytes: 8, startCommit: start! };
            assert.deepStrictEqual(yield* studio.listChatPrivateFiles(scope, "legacy-chat"), [
              { ...noted, path: ".env", blobId: first! },
              { ...noted, path: ".env", blobId: second! },
              { ...noted, path: "web/.env", blobId: "", sizeBytes: 0 },
            ]);
            for (const [file, blobId] of [
              ["../x", first!],
              [".env", "not-an-id"],
            ] as const) {
              const refused = yield* note(file, blobId).pipe(Effect.flip);
              assert.instanceOf(refused, StudioInvalidInputError);
            }
            assert.instanceOf(
              yield* note(".env", first!, "no-such-chat").pipe(Effect.flip),
              StudioNotFoundError,
            );
            yield* studio.deleteChat(scope, "legacy-chat");
            assert.deepStrictEqual(yield* studio.listChatPrivateFiles(scope, "legacy-chat"), []);

            const raw = new DatabaseSync(dbPath);
            try {
              raw.exec(`UPDATE project_codebases SET private_files_json = '{"files":["../x"]}'`);
            } finally {
              raw.close();
            }
            assert.deepStrictEqual((yield* studio.getCodebase(scope, "cb-1"))?.privateFiles, {
              files: [],
              skipped: [],
              addsNew: false,
            });
          }),
        );
      }),
  );

  it.effect(
    "v9 migration preserves existing project_codebases and chat foreign keys, and supports Personal + Managed codebases",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const scope = { accountId: "acct-v8", workspaceId: "ws-v8" };
        const dbPath = studioDbPath(root, scope);
        writeLegacyDatabase(dbPath, 1);

        // Apply migrations 2..8 manually to simulate a real v8 database with a bound chat.
        const seed = new DatabaseSync(dbPath);
        try {
          seed.exec("PRAGMA foreign_keys = ON;");
          for (let v = 1; v < 8; v += 1) {
            studioMigrations[v]!(seed, dbPath);
            seed.exec(`PRAGMA user_version = ${v + 1};`);
          }
          const ts = "2026-12-20T10:00:00.000Z";
          seed
            .prepare(
              `INSERT INTO projects (project_id, name, tint_index, instructions, created_at, updated_at)
               VALUES ('proj-1', 'OpenDive', 0, '', ?, ?)`,
            )
            .run(ts, ts);
          seed
            .prepare(
              `INSERT INTO project_codebases (
                 codebase_id, project_id, name, root_path, is_git_repo, default_branch,
                 git_common_dir, default_mode, setup_command, setup_approved_at,
                 trusted_at, created_at, updated_at
               ) VALUES ('cb-1', 'proj-1', 'app', '/tmp/app', 1, 'main', '/tmp/app/.git', 'worktree', NULL, NULL, ?, ?, ?)`,
            )
            .run(ts, ts, ts);
          seed
            .prepare(
              `UPDATE chats SET project_id = 'proj-1', codebase_id = 'cb-1', execution_mode = 'worktree'
               WHERE chat_id = 'legacy-chat'`,
            )
            .run();
        } finally {
          seed.close();
        }

        // Opening upgrades v8 -> v9 cleanly while keeping the chat bound to cb-1.
        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            yield* studio.openScope(scope);
            const existing = yield* studio.getCodebase(scope, "cb-1");
            assert.strictEqual(existing?.origin, "attached");
            assert.strictEqual(existing?.hasRemote, false);
            assert.strictEqual(existing?.projectId, "proj-1");

            const boundChat = yield* studio.getChat(scope, "legacy-chat");
            assert.strictEqual(boundChat?.codebaseId, "cb-1");
            assert.strictEqual(boundChat?.executionMode, "worktree");

            // Personal (projectId: null) managed codebase works and moves cleanly into a project.
            const personal = yield* studio.attachCodebase(scope, {
              projectId: null,
              name: "freefall",
              rootPath: "/tmp/freefall",
              origin: "cloned",
              isGitRepo: true,
              hasRemote: true,
              defaultBranch: "main",
              gitCommonDir: "/tmp/freefall/.git",
              sourceChatId: "legacy-chat",
            });
            assert.isNull(personal.projectId);
            assert.strictEqual(personal.origin, "cloned");
            assert.isTrue(personal.hasRemote);

            const listed = yield* studio.listCodebases(scope);
            assert.deepStrictEqual(
              listed.map((c) => c.codebaseId),
              [personal.codebaseId, "cb-1"],
            );

            const moved = yield* studio.moveCodebaseToProject(scope, {
              codebaseId: personal.codebaseId,
              projectId: "proj-1",
            });
            assert.strictEqual(moved.codebase.projectId, "proj-1");
          }),
        );
      }),
  );

  it.effect("keeps an agent's change in a Space as one of a doc, from before whiteboards", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const scope = { accountId: "acct-v20", workspaceId: "ws-v20" };
      const dbPath = studioDbPath(root, scope);
      writeLegacyDatabase(dbPath, 20);
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, created_at, updated_at)
        VALUES ('m1', 'legacy-chat', 0, 'r1', 'user', 'Hello', '${legacyAt}', '${legacyAt}');
        INSERT INTO runs (run_id, chat_id, user_message_id, client_request_id, request_hash,
                          target_json, origin, status, created_at)
        VALUES ('r1', 'legacy-chat', 'm1', 'req-1', 'hash',
                '${JSON.stringify(defaultTarget)}', 'studio', 'completed', '${legacyAt}');
        INSERT INTO space_edits (id, chat_id, run_id, status, is_asked, call_id, agent, doc_id,
                                 title, space_id, space_name, created_at, settled_at)
        VALUES ('legacy-edit', 'legacy-chat', 'r1', 'edited', 0, 'call-1', 'Claude Code', 'doc-1',
                'Launch plan', 'space-1', 'Launch', '${legacyAt}', '${legacyAt}');
      `);
      legacy.close();

      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          yield* studio.openScope(scope);
          const edit = yield* studio.getSpaceEdit(scope, "legacy-edit");
          assert.strictEqual(edit?.docKind, "doc");
          assert.strictEqual(edit?.title, "Launch plan");
          assert.strictEqual(edit?.status, "edited");
        }),
      );

      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.strictEqual(inspect.prepare("PRAGMA user_version").get()?.user_version, 26);
        assert.lengthOf(inspect.prepare("PRAGMA foreign_key_check").all(), 0);
      } finally {
        inspect.close();
      }
    }),
  );

  it.effect("keeps every change in a Space when its table is made anew for slides and sheets", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const scope = { accountId: "acct-v21", workspaceId: "ws-v21" };
      const dbPath = studioDbPath(root, scope);
      writeLegacyDatabase(dbPath, 21);
      const legacy = new DatabaseSync(dbPath);
      // Made in one moment, so only their place in the table tells which came first.
      legacy.exec(`
        INSERT INTO messages (message_id, chat_id, seq, run_id, role, content, created_at, updated_at)
        VALUES ('m1', 'legacy-chat', 0, 'r1', 'user', 'Hello', '${legacyAt}', '${legacyAt}');
        INSERT INTO runs (run_id, chat_id, user_message_id, client_request_id, request_hash,
                          target_json, origin, status, created_at)
        VALUES ('r1', 'legacy-chat', 'm1', 'req-1', 'hash',
                '${JSON.stringify(defaultTarget)}', 'studio', 'completed', '${legacyAt}');
        INSERT INTO space_edits (id, chat_id, run_id, status, is_asked, is_unsure, call_id, agent,
                                 doc_id, doc_kind, title, space_id, space_name, changed_by_json,
                                 failure, created_at, settled_at, work_json)
        VALUES ('z-board', 'legacy-chat', 'r1', 'changed_first', 0, 0, 'call-1', 'Claude Code',
                'doc-1', 'whiteboard', 'Ideas', 'space-1', 'Launch', '["Jonah Reyes"]', NULL,
                '${legacyAt}', '${legacyAt}', NULL),
               ('a-doc', 'legacy-chat', 'r1', 'editing', 0, 1, 'call-2', 'Codex',
                'doc-2', 'doc', 'Launch plan', 'space-1', 'Launch', NULL, NULL,
                '${legacyAt}', NULL, '{"ops":[],"seen":{"title":null,"blocks":[]}}'),
               ('m-lost', 'legacy-chat', 'r1', 'view_only', 0, 0, 'call-3', 'Codex',
                NULL, 'doc', '', 'space-2', '', NULL, 'You can only view this Space',
                '${legacyAt}', '${legacyAt}', NULL);
      `);
      const before = legacy.prepare("SELECT rowid, * FROM space_edits ORDER BY rowid").all();
      legacy.close();

      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          yield* studio.openScope(scope);
          const edits = yield* studio.listSpaceEdits(scope, "legacy-chat");
          assert.deepStrictEqual(
            edits.map(({ id, docKind }) => [id, docKind]),
            [
              ["z-board", "whiteboard"],
              ["a-doc", "doc"],
              ["m-lost", "doc"],
            ],
          );
          const deck = {
            id: "new-deck",
            chatId: "legacy-chat",
            runId: "r1",
            agent: "Codex",
            docId: "doc-3",
            docKind: "slides",
            title: "December update",
            spaceId: "space-1",
            spaceName: "Launch",
          } as const;
          yield* studio.noteSpaceEdit(scope, deck, { status: "changed_first", changedBy: [] });
          yield* studio.noteSpaceEdit(
            scope,
            { ...deck, id: "new-book", docKind: "sheets" },
            { status: "changed_first", changedBy: [] },
          );
          assert.strictEqual((yield* studio.getSpaceEdit(scope, "new-deck"))?.docKind, "slides");
          assert.strictEqual((yield* studio.getSpaceEdit(scope, "new-book"))?.docKind, "sheets");
        }),
      );

      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.strictEqual(inspect.prepare("PRAGMA user_version").get()?.user_version, 26);
        assert.lengthOf(inspect.prepare("PRAGMA foreign_key_check").all(), 0);
        const after = inspect.prepare("SELECT rowid, * FROM space_edits ORDER BY rowid").all();
        // Opening the scope may settle what a crash left on its way; nothing else is another.
        assert.deepStrictEqual(
          after.slice(0, 3).map((row) => ({ ...row })),
          before.map((row) => ({ ...row })),
        );
        const indexes = inspect
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'space_edits'",
          )
          .all()
          .map((row) => String(row.name));
        assert.includeMembers(indexes, ["space_edits_chat_idx", "space_edits_run_idx"]);
      } finally {
        inspect.close();
      }
    }),
  );

  it.effect("keeps what threads read in private, and passes on what is read in Personal too", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const scope = { accountId: "acct-v22", workspaceId: "ws-v22" };
      const dbPath = studioDbPath(root, scope);
      writeLegacyDatabase(dbPath, 22);
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        INSERT INTO private_reads (chat_id, place_id, kind, label, is_through_thread, read_at)
        VALUES ('legacy-chat', 'c-leads', 'channel', '# leads', 0, '${legacyAt}'),
               ('legacy-chat', 'd-priya', 'dm', 'DM with Priya', 1, '${legacyAt}');
      `);
      legacy.close();

      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          yield* studio.openScope(scope);
          yield* studio.notePrivateRead(scope, {
            chatId: "legacy-chat",
            placeId: "doc-1",
            kind: "doc",
            label: "Diary",
          });
          const target = { title: "Other", lastTarget: defaultTarget };
          const { chatId } = yield* studio.createChat(scope, target);
          yield* studio.addThreadMessage(scope, {
            fromChatId: "legacy-chat",
            toChatId: chatId,
            kind: "message",
            body: "Here it is",
          });
          const kept = yield* studio.listPrivateReads(scope, "legacy-chat");
          assert.sameDeepMembers(
            kept.map(({ kind, label, isThroughThread }) => [kind, label, isThroughThread]),
            [
              ["channel", "# leads", false],
              ["dm", "DM with Priya", true],
              ["doc", "Diary", false],
            ],
          );
          const told = yield* studio.listPrivateReads(scope, chatId);
          assert.sameMembers(
            told.map(({ label }) => label),
            ["# leads", "DM with Priya", "Diary"],
          );
        }),
      );
    }),
  );

  it.effect("keeps every message between threads when their table is made anew", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const scope = { accountId: "acct-mail", workspaceId: "ws-mail" };
      const dbPath = studioDbPath(root, scope);
      writeLegacyDatabase(dbPath, 12);
      const legacy = new DatabaseSync(dbPath);
      // Saved in one moment, so only their place in the table tells which came first.
      legacy.exec(
        `INSERT INTO thread_messages (id, from_chat_id, from_label, to_chat_id, kind, body, in_reply_to, state, created_at)
         VALUES ('z-question', 'legacy-chat', 'Legacy chat', 'legacy-archived', 'question', 'Which?', NULL, 'delivered', '${legacyAt}'),
                ('a-answer', 'legacy-archived', 'Old', 'legacy-chat', 'answer', 'That one', 'z-question', 'pending', '${legacyAt}'),
                ('m-message', 'legacy-chat', 'Legacy chat', 'legacy-archived', 'message', 'Hello', NULL, 'pending', '${legacyAt}')`,
      );
      legacy.close();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          yield* studio.openScope(scope);
          const kept = yield* studio.listThreadMessages(scope, "legacy-chat");
          assert.deepStrictEqual(
            kept.map(({ id, inReplyTo, state }) => [id, inReplyTo, state]),
            [
              ["z-question", null, "delivered"],
              ["a-answer", "z-question", "pending"],
              ["m-message", null, "pending"],
            ],
          );
          // What changes in the new table is noted as before: the question has no answer again.
          yield* studio.takeChangedQuestions(scope);
          yield* studio.cancelPendingThreadMessages(scope, { ids: ["a-answer"] });
          assert.deepStrictEqual(yield* studio.takeChangedQuestions(scope), [
            { questionId: "z-question", askedBy: "legacy-chat" },
          ]);
          const { sentToIt } = yield* studio.deleteChat(scope, "legacy-archived");
          assert.deepStrictEqual(
            sentToIt.map(({ id, toChatId, stateReason }) => [id, toChatId, stateReason]),
            [["m-message", null, "thread_deleted"]],
          );
        }),
      );
    }),
  );
});
