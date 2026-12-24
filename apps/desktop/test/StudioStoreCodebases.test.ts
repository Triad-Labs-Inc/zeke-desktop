import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  StudioInvalidInputError,
  StudioNotFoundError,
  studioDbPath,
  studioSchemaVersion,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import {
  studioExpectedSchemaAt,
  studioMigrations,
} from "../src/main/studio/store/studioMigrations.ts";
import {
  createTempRootTracker,
  moveToMainFolderForTests,
  runStudioSqlForTests,
  scopeA,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeTempRoot = createTempRootTracker();
const legacyAt = "2026-01-01T00:00:00.000Z";

const attachGit = (
  studio: StudioStoreService,
  projectId: string,
  rootPath = "/work/zeke-desktop",
) =>
  studio.attachCodebase(scopeA, {
    projectId,
    name: path.basename(rootPath),
    rootPath,
    isGitRepo: true,
    defaultBranch: "main",
    gitCommonDir: `${rootPath}/.git`,
  });

describe("StudioStore schema v4: project codebases", () => {
  it("checks a v3 database against v3's columns, without the codebase ones", () => {
    const v3 = studioExpectedSchemaAt(3);
    assert.notProperty(v3, "project_codebases");
    for (const column of ["codebase_id", "execution_mode", "worktree_path", "worktree_branch"]) {
      assert.notInclude(v3.chats ?? [], column);
      assert.include(studioExpectedSchemaAt(4).chats ?? [], column);
    }
    assert.property(studioExpectedSchemaAt(4), "project_codebases");
  });

  it.effect("upgrades a v3 database to the latest, keeping its projects, chats and files", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const dbPath = studioDbPath(root, scopeA);
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      const legacy = new DatabaseSync(dbPath);
      for (let index = 0; index < 3; index += 1) {
        studioMigrations[index]!(legacy, dbPath);
      }
      legacy.exec("PRAGMA user_version = 3;");
      legacy.exec(
        `INSERT INTO projects (project_id, name, tint_index, instructions, created_at, updated_at, archived_at)
         VALUES ('legacy-project', 'Launch', 0, 'Be brief.', '${legacyAt}', '${legacyAt}', NULL)`,
      );
      legacy.exec(
        `INSERT INTO chats (chat_id, title, status, work_dir, draft_text, last_target_json, created_at, updated_at, deleted_at, project_id, title_source)
         VALUES ('legacy-chat', 'Legacy chat', 'active', NULL, 'draft', NULL, '${legacyAt}', '${legacyAt}', NULL, 'legacy-project', 'user')`,
      );
      legacy.exec(
        `INSERT INTO library_files (file_id, source_chat_id, source_chat_title, origin, relative_path, storage_path, original_path, display_name, mime_type, size_bytes, latest_version_id, created_at, updated_at, deleted_at, project_id)
         VALUES ('legacy-file', 'legacy-chat', 'Legacy chat', 'generated', 'notes.md', 'library/legacy-file/current/notes.md', NULL, 'notes.md', 'text/markdown', 4, NULL, '${legacyAt}', '${legacyAt}', NULL, 'legacy-project')`,
      );
      legacy.close();

      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          yield* studio.openScope(scopeA);
          const chat = yield* studio.getChat(scopeA, "legacy-chat");
          assert.strictEqual(chat?.title, "Legacy chat");
          assert.strictEqual(chat?.titleSource, "user");
          assert.strictEqual(chat?.draftText, "draft");
          assert.strictEqual(chat?.projectId, "legacy-project");
          assert.isNull(chat?.codebaseId);
          assert.strictEqual(chat?.executionMode, "project_only");
          assert.isNull(chat?.worktreePath);
          assert.isNull(chat?.worktreeBranch);
          assert.strictEqual(
            (yield* studio.getLibraryFile(scopeA, "legacy-file"))?.projectId,
            "legacy-project",
          );
          assert.strictEqual(
            (yield* studio.getProject(scopeA, "legacy-project"))?.instructions,
            "Be brief.",
          );
          assert.deepStrictEqual(yield* studio.listCodebases(scopeA), []);
        }),
      );

      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.strictEqual(
          inspect.prepare("PRAGMA user_version").get()?.user_version,
          studioSchemaVersion,
        );
        assert.isAtLeast(studioSchemaVersion, 4);
        const indexes = inspect
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all()
          .map((row) => String(row.name));
        assert.include(indexes, "idx_chats_codebase_id");
        assert.include(indexes, "idx_project_codebases_project_created");
        assert.lengthOf(inspect.prepare("PRAGMA foreign_key_check").all(), 0);
      } finally {
        inspect.close();
      }
    }),
  );

  it.effect("attaches, lists, updates, and refuses a second copy of a folder", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const project = yield* studio.createProject(scopeA, { name: "Payments" });
          const other = yield* studio.createProject(scopeA, { name: "Hiring" });
          const repo = yield* studio.attachCodebase(scopeA, {
            projectId: project.projectId,
            name: "zeke-desktop",
            rootPath: "/work/zeke-desktop",
            isGitRepo: true,
            defaultBranch: "main",
            gitCommonDir: "/work/zeke-desktop/.git",
            setupCommand: "  pnpm install --frozen-lockfile  ",
            setupApproved: true,
            at: "2026-02-01T00:00:00.000Z",
          });
          assert.strictEqual(repo.setupCommand, "pnpm install --frozen-lockfile");
          assert.isNotNull(repo.setupApprovedAt);
          assert.isTrue(repo.isGitRepo);

          const folder = yield* studio.attachCodebase(scopeA, {
            projectId: project.projectId,
            name: "notes",
            rootPath: "/work/notes",
            isGitRepo: false,
            defaultBranch: "ignored",
            gitCommonDir: "ignored",
            setupCommand: "never saved unapproved",
            at: "2026-02-02T00:00:00.000Z",
          });
          assert.deepStrictEqual([repo.defaultMode, folder.defaultMode], ["worktree", "folder"]);
          assert.isNull(folder.defaultBranch);
          assert.isNull(folder.setupApprovedAt);

          // The same folder may join another project, but not the same one twice.
          yield* attachGit(studio, other.projectId);
          const twice = yield* attachGit(studio, project.projectId).pipe(Effect.flip);
          assert.instanceOf(twice, StudioInvalidInputError);
          assert.strictEqual(twice.reason, "already_attached");

          const relative = yield* studio
            .attachCodebase(scopeA, {
              projectId: project.projectId,
              name: "rel",
              rootPath: "work/rel",
              isGitRepo: false,
              defaultBranch: null,
              gitCommonDir: null,
            })
            .pipe(Effect.flip);
          assert.instanceOf(relative, StudioInvalidInputError);

          assert.deepStrictEqual(
            (yield* studio.listCodebases(scopeA, { projectId: project.projectId })).map(
              (codebase) => codebase.name,
            ),
            ["zeke-desktop", "notes"],
          );

          // Changing the command forgets its approval until it is approved again.
          const changed = yield* studio.updateCodebase(scopeA, {
            codebaseId: repo.codebaseId,
            setupCommand: "pnpm install",
          });
          assert.isNull(changed.setupApprovedAt);
          const approved = yield* studio.updateCodebase(scopeA, {
            codebaseId: repo.codebaseId,
            setupApproved: true,
          });
          assert.isNotNull(approved.setupApprovedAt);
          const cleared = yield* studio.updateCodebase(scopeA, {
            codebaseId: repo.codebaseId,
            setupCommand: null,
          });
          assert.isNull(cleared.setupCommand);
          assert.isNull(cleared.setupApprovedAt);

          // Archived projects' codebases leave the scope-wide list.
          yield* studio.archiveProject(scopeA, other.projectId);
          assert.isTrue(
            (yield* studio.listCodebases(scopeA)).every(
              (codebase) => codebase.projectId === project.projectId,
            ),
          );
        }),
      );
    }),
  );

  it.effect("starts threads in a codebase and refuses one from another project", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const project = yield* studio.createProject(scopeA, { name: "Payments" });
          const other = yield* studio.createProject(scopeA, { name: "Hiring" });
          const repo = yield* attachGit(studio, project.projectId);
          const elsewhere = yield* attachGit(studio, other.projectId, "/work/other");

          const byDefault = yield* studio.createChat(scopeA, {
            projectId: project.projectId,
            codebaseId: repo.codebaseId,
          });
          assert.strictEqual(byDefault.codebaseId, repo.codebaseId);
          assert.strictEqual(byDefault.executionMode, "worktree");

          const newInMain = yield* studio
            .createChat(scopeA, {
              projectId: project.projectId,
              codebaseId: repo.codebaseId,
              executionMode: "main",
            })
            .pipe(Effect.flip);
          assert.instanceOf(newInMain, StudioInvalidInputError);
          assert.strictEqual(newInMain.reason, "worktree_required");

          const crossProject = yield* studio
            .createChat(scopeA, { projectId: project.projectId, codebaseId: elsewhere.codebaseId })
            .pipe(Effect.flip);
          assert.instanceOf(crossProject, StudioInvalidInputError);
          assert.strictEqual(crossProject.reason, "codebase_not_in_chat_project");

          const noProject = yield* studio
            .createChat(scopeA, { codebaseId: repo.codebaseId })
            .pipe(Effect.flip);
          assert.instanceOf(noProject, StudioInvalidInputError);

          const folderMode = yield* studio
            .setChatExecutionTarget(scopeA, {
              chatId: byDefault.chatId,
              codebaseId: repo.codebaseId,
              executionMode: "folder",
            })
            .pipe(Effect.flip);
          assert.instanceOf(folderMode, StudioInvalidInputError);
          assert.strictEqual(folderMode.reason, "worktree_required");

          const projectOnly = yield* studio.setChatExecutionTarget(scopeA, {
            chatId: byDefault.chatId,
            codebaseId: null,
            executionMode: "project_only",
          });
          assert.isNull(projectOnly.codebaseId);
          assert.strictEqual(projectOnly.executionMode, "project_only");

          const missing = yield* studio
            .setChatExecutionTarget(scopeA, {
              chatId: byDefault.chatId,
              codebaseId: "no-such-codebase",
              executionMode: "worktree",
            })
            .pipe(Effect.flip);
          assert.instanceOf(missing, StudioNotFoundError);
          assert.strictEqual(missing.entity, "project_codebase");
        }),
      );
    }),
  );

  it.effect("leaves an older thread in its main folder, and starts new ones in a worktree", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const project = yield* studio.createProject(scopeA, { name: "Payments" });
          const repo = yield* attachGit(studio, project.projectId);
          const other = yield* attachGit(studio, project.projectId, "/work/other");
          const older = yield* studio.createChat(scopeA, {
            projectId: project.projectId,
            codebaseId: repo.codebaseId,
          });
          moveToMainFolderForTests(root, scopeA, older.chatId);
          runStudioSqlForTests(
            root,
            scopeA,
            "UPDATE project_codebases SET default_mode = 'main' WHERE codebase_id = ?",
            repo.codebaseId,
          );

          assert.strictEqual(
            (yield* studio.getCodebase(scopeA, repo.codebaseId))?.defaultMode,
            "worktree",
          );
          const saved = yield* studio.updateCodebase(scopeA, {
            codebaseId: repo.codebaseId,
            setupCommand: "pnpm install",
          });
          assert.strictEqual(saved.defaultMode, "worktree");
          const started = yield* studio.createChat(scopeA, {
            projectId: project.projectId,
            codebaseId: repo.codebaseId,
          });
          assert.strictEqual(started.executionMode, "worktree");

          // Asked for where it already works, the older thread stays; no thread is moved to one.
          const stays = yield* studio.setChatExecutionTarget(scopeA, {
            chatId: older.chatId,
            codebaseId: repo.codebaseId,
            executionMode: "main",
          });
          assert.strictEqual(stays.executionMode, "main");
          const elsewhere = yield* studio
            .setChatExecutionTarget(scopeA, {
              chatId: older.chatId,
              codebaseId: other.codebaseId,
              executionMode: "main",
            })
            .pipe(Effect.flip);
          assert.instanceOf(elsewhere, StudioInvalidInputError);
          assert.strictEqual(elsewhere.reason, "worktree_required");
          assert.strictEqual(
            (yield* studio.getChat(scopeA, older.chatId))?.codebaseId,
            repo.codebaseId,
          );
        }),
      );
    }),
  );

  it.effect(
    "saves a changed default branch with the remote it came from, however long its name",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const longName = `développement/${"é".repeat(600)}`;
        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const project = yield* studio.createProject(scopeA, { name: "Payments" });
            const { codebaseId } = yield* attachGit(studio, project.projectId);
            assert.isNull(yield* studio.getCodebaseDefaultRemote(scopeA, codebaseId));
            const saved = yield* studio.setCodebaseDefaultBranch(scopeA, {
              codebaseId,
              defaultBranch: longName,
              defaultRemote: "upstream",
            });
            assert.strictEqual(saved.defaultBranch, longName);
          }),
        );
        // Read again after a restart, and gone with the codebase.
        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            yield* studio.openScope(scopeA);
            const [codebase] = yield* studio.listCodebases(scopeA);
            const { codebaseId } = codebase!;
            assert.strictEqual(codebase?.defaultBranch, longName);
            assert.strictEqual(
              yield* studio.getCodebaseDefaultRemote(scopeA, codebaseId),
              "upstream",
            );
            yield* studio.detachCodebase(scopeA, codebaseId);
            assert.isNull(yield* studio.getCodebaseDefaultRemote(scopeA, codebaseId));
          }),
        );
      }),
  );

  it.effect("keeps a thread in the worktree it has, and lets one without gain a codebase", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const project = yield* studio.createProject(scopeA, { name: "Payments" });
          const repo = yield* attachGit(studio, project.projectId);
          const other = yield* attachGit(studio, project.projectId, "/work/other");
          const chat = yield* studio.createChat(scopeA, { projectId: project.projectId });
          const setTarget = (codebaseId: string | null) =>
            studio.setChatExecutionTarget(scopeA, {
              chatId: chat.chatId,
              codebaseId,
              executionMode: codebaseId === null ? "project_only" : "worktree",
            });

          // Before its first message made one, the thread may still change its mind.
          yield* setTarget(other.codebaseId);
          yield* setTarget(null);
          yield* setTarget(repo.codebaseId);
          yield* studio.setChatWorktree(scopeA, {
            chatId: chat.chatId,
            codebaseId: repo.codebaseId,
            worktreePath: "/studio/worktrees/feat-x",
            worktreeBranch: "feat/x",
          });

          for (const next of [other.codebaseId, null]) {
            const refused = yield* setTarget(next).pipe(Effect.flip);
            assert.instanceOf(refused, StudioInvalidInputError);
            assert.strictEqual(refused.reason, "worktree_bound");
          }
          const same = yield* setTarget(repo.codebaseId);
          assert.strictEqual(same.worktreePath, "/studio/worktrees/feat-x");
          assert.strictEqual(same.worktreeBranch, "feat/x");
        }),
      );
    }),
  );

  it.effect(
    "moves a thread to another project without its codebase, unless it has a worktree",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const project = yield* studio.createProject(scopeA, { name: "Payments" });
            const other = yield* studio.createProject(scopeA, { name: "Hiring" });
            const repo = yield* attachGit(studio, project.projectId);
            const chat = yield* studio.createChat(scopeA, {
              projectId: project.projectId,
              codebaseId: repo.codebaseId,
            });
            runStudioSqlForTests(
              root,
              scopeA,
              "UPDATE chats SET worktree_path = ?, worktree_branch = ? WHERE chat_id = ?",
              "/work/.worktrees/feat-x",
              "feat/x",
              chat.chatId,
            );
            assert.strictEqual(
              (yield* studio.getChat(scopeA, chat.chatId))?.worktreeBranch,
              "feat/x",
            );

            const bound = yield* studio
              .moveChatToProject(scopeA, chat.chatId, other.projectId)
              .pipe(Effect.flip);
            assert.instanceOf(bound, StudioInvalidInputError);
            assert.strictEqual(bound.reason, "worktree_bound");
            assert.strictEqual(
              (yield* studio.getChat(scopeA, chat.chatId))?.worktreePath,
              "/work/.worktrees/feat-x",
            );

            const unstarted = yield* studio.createChat(scopeA, {
              projectId: project.projectId,
              codebaseId: repo.codebaseId,
            });
            const moved = yield* studio.moveChatToProject(
              scopeA,
              unstarted.chatId,
              other.projectId,
            );
            assert.strictEqual(moved.chat.projectId, other.projectId);
            assert.isNull(moved.chat.codebaseId);
            assert.strictEqual(moved.chat.executionMode, "project_only");

            // Moving out of every project clears it as well.
            const back = yield* studio.createChat(scopeA, {
              projectId: project.projectId,
              codebaseId: repo.codebaseId,
            });
            const out = yield* studio.moveChatToProject(scopeA, back.chatId, null);
            assert.isNull(out.chat.codebaseId);
            assert.strictEqual(out.chat.executionMode, "project_only");
          }),
        );
      }),
  );

  it.effect("detaching moves its threads to the project only; the row goes", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const project = yield* studio.createProject(scopeA, { name: "Payments" });
          const repo = yield* attachGit(studio, project.projectId);
          const chat = yield* studio.createChat(scopeA, {
            projectId: project.projectId,
            codebaseId: repo.codebaseId,
          });
          const result = yield* studio.detachCodebase(scopeA, repo.codebaseId);
          assert.strictEqual(result.codebase.codebaseId, repo.codebaseId);
          assert.deepStrictEqual(
            result.chats.map((entry) => [entry.chatId, entry.executionMode]),
            [[chat.chatId, "project_only"]],
          );
          assert.isUndefined(yield* studio.getCodebase(scopeA, repo.codebaseId));
          const after = yield* studio.getChat(scopeA, chat.chatId);
          assert.isNull(after?.codebaseId);
          assert.strictEqual(after?.executionMode, "project_only");
          const again = yield* studio.detachCodebase(scopeA, repo.codebaseId).pipe(Effect.flip);
          assert.instanceOf(again, StudioNotFoundError);
        }),
      );
    }),
  );

  it.effect(
    "the database's own rules: deleting a project moves codebases to Personal; FK sets threads to none",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const project = yield* studio.createProject(scopeA, { name: "Payments" });
            const repo = yield* attachGit(studio, project.projectId);
            const kept = yield* studio.createProject(scopeA, { name: "Kept" });
            const keptRepo = yield* attachGit(studio, kept.projectId, "/work/kept");
            const chat = yield* studio.createChat(scopeA, {
              projectId: kept.projectId,
              codebaseId: keptRepo.codebaseId,
            });

            // ON DELETE SET NULL: a codebase row removed directly leaves its thread readable as project only.
            runStudioSqlForTests(
              root,
              scopeA,
              "DELETE FROM project_codebases WHERE codebase_id = ?",
              keptRepo.codebaseId,
            );
            const orphaned = yield* studio.getChat(scopeA, chat.chatId);
            assert.isNull(orphaned?.codebaseId);
            assert.strictEqual(orphaned?.executionMode, "project_only");

            // ON DELETE SET NULL (v9): deleting a project preserves its codebases under Personal (`project_id = NULL`).
            runStudioSqlForTests(
              root,
              scopeA,
              "DELETE FROM projects WHERE project_id = ?",
              project.projectId,
            );
            const preserved = yield* studio.getCodebase(scopeA, repo.codebaseId);
            assert.isDefined(preserved);
            assert.isNull(preserved?.projectId);
            assert.deepStrictEqual(
              yield* studio.listCodebases(scopeA, { projectId: project.projectId }),
              [],
            );
          }),
        );
      }),
  );

  it.effect(
    "retires provider sessions on target switch, detach, project move, and project archive",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        yield* withStudioStore(root, (studio) =>
          Effect.gen(function* () {
            const p1 = yield* studio.createProject(scopeA, { name: "Payments" });
            const p2 = yield* studio.createProject(scopeA, { name: "Billing" });
            const r1 = yield* attachGit(studio, p1.projectId, "/work/repo-1");
            const r2 = yield* attachGit(studio, p1.projectId, "/work/repo-2");

            const bindActiveSession = (chatId: string, sessionId: string) =>
              studio.upsertProviderSession(scopeA, {
                providerSessionId: sessionId,
                chatId,
                provider: "codex",
                providerInstanceId: "codex:default",
                nativeSessionRef: `native-${sessionId}`,
                configDir: null,
                credentialGeneration: 1,
                accountFingerprint: null,
                status: "warm",
              });

            // 1. Switching execution target retires active sessions.
            const c1 = yield* studio.createChat(scopeA, {
              projectId: p1.projectId,
              codebaseId: r1.codebaseId,
            });
            yield* bindActiveSession(c1.chatId, "sess-switch");
            yield* studio.setChatExecutionTarget(scopeA, {
              chatId: c1.chatId,
              codebaseId: r2.codebaseId,
              executionMode: "worktree",
            });
            const s1 = yield* studio.listProviderSessionsForChat(scopeA, c1.chatId);
            assert.strictEqual(s1[0]?.status, "retired");

            // 2. Detaching a codebase retires active sessions on bound chats.
            yield* bindActiveSession(c1.chatId, "sess-detach");
            yield* studio.detachCodebase(scopeA, r2.codebaseId);
            const s2 = yield* studio.listProviderSessionsForChat(scopeA, c1.chatId);
            assert.isTrue(s2.every((s) => s.status === "retired"));

            // 3. Moving a codebase-bound chat to another project retires sessions.
            const c2 = yield* studio.createChat(scopeA, {
              projectId: p1.projectId,
              codebaseId: r1.codebaseId,
            });
            yield* bindActiveSession(c2.chatId, "sess-move");
            yield* studio.moveChatToProject(scopeA, c2.chatId, p2.projectId);
            const s3 = yield* studio.listProviderSessionsForChat(scopeA, c2.chatId);
            assert.isTrue(s3.every((s) => s.status === "retired"));

            // 4. Archiving a project resets its bound chats and retires their sessions.
            const c3 = yield* studio.createChat(scopeA, {
              projectId: p1.projectId,
              codebaseId: r1.codebaseId,
              executionMode: "worktree",
            });
            yield* bindActiveSession(c3.chatId, "sess-archive");
            yield* studio.archiveProject(scopeA, p1.projectId);
            const afterArchive = yield* studio.getChat(scopeA, c3.chatId);
            assert.isNull(afterArchive?.codebaseId);
            assert.strictEqual(afterArchive?.executionMode, "project_only");
            const s4 = yield* studio.listProviderSessionsForChat(scopeA, c3.chatId);
            assert.isTrue(s4.every((s) => s.status === "retired"));

            // Updating a codebase in an archived project is refused.
            const updArchived = yield* studio
              .updateCodebase(scopeA, { codebaseId: r1.codebaseId, setupCommand: null })
              .pipe(Effect.flip);
            assert.instanceOf(updArchived, StudioNotFoundError);
          }),
        );
      }),
  );
});
