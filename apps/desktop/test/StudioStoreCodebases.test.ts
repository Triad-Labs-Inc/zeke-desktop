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
import { createTempRootTracker, scopeA, withStudioStore } from "./studioStoreTestHelpers.ts";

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
    defaultMode: "worktree",
  });

const runRaw = (root: string, sql: string, ...params: ReadonlyArray<string>) => {
  const raw = new DatabaseSync(studioDbPath(root, scopeA));
  try {
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.prepare(sql).run(...params);
  } finally {
    raw.close();
  }
};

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

  it.effect("upgrades a v3 database to v4, keeping its projects, chats and files", () =>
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
        assert.strictEqual(inspect.prepare("PRAGMA user_version").get()?.user_version, 4);
        assert.strictEqual(studioSchemaVersion, 4);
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
            defaultMode: "worktree",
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
            defaultMode: "folder",
            setupCommand: "never saved unapproved",
            at: "2026-02-02T00:00:00.000Z",
          });
          assert.isNull(folder.defaultBranch);
          assert.isNull(folder.setupApprovedAt);

          // The same folder may join another project, but not the same one twice.
          yield* attachGit(studio, other.projectId);
          const twice = yield* attachGit(studio, project.projectId).pipe(Effect.flip);
          assert.instanceOf(twice, StudioInvalidInputError);
          assert.strictEqual(twice.reason, "already_attached");

          // A plain folder cannot start threads in a worktree, nor a Git repo in place as a folder.
          const badMode = yield* studio
            .attachCodebase(scopeA, {
              projectId: project.projectId,
              name: "docs",
              rootPath: "/work/docs",
              isGitRepo: false,
              defaultBranch: null,
              gitCommonDir: null,
              defaultMode: "worktree",
            })
            .pipe(Effect.flip);
          assert.instanceOf(badMode, StudioInvalidInputError);
          const relative = yield* studio
            .attachCodebase(scopeA, {
              projectId: project.projectId,
              name: "rel",
              rootPath: "work/rel",
              isGitRepo: false,
              defaultBranch: null,
              gitCommonDir: null,
              defaultMode: "folder",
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
            defaultMode: "main",
            setupCommand: "pnpm install",
          });
          assert.strictEqual(changed.defaultMode, "main");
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

          const inMain = yield* studio.createChat(scopeA, {
            projectId: project.projectId,
            codebaseId: repo.codebaseId,
            executionMode: "main",
          });
          assert.strictEqual(inMain.executionMode, "main");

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
              chatId: inMain.chatId,
              codebaseId: repo.codebaseId,
              executionMode: "folder",
            })
            .pipe(Effect.flip);
          assert.instanceOf(folderMode, StudioInvalidInputError);
          assert.strictEqual(folderMode.reason, "mode_not_allowed_for_codebase");

          const projectOnly = yield* studio.setChatExecutionTarget(scopeA, {
            chatId: inMain.chatId,
            codebaseId: null,
            executionMode: "project_only",
          });
          assert.isNull(projectOnly.codebaseId);
          assert.strictEqual(projectOnly.executionMode, "project_only");

          const missing = yield* studio
            .setChatExecutionTarget(scopeA, {
              chatId: inMain.chatId,
              codebaseId: "no-such-codebase",
              executionMode: "main",
            })
            .pipe(Effect.flip);
          assert.instanceOf(missing, StudioNotFoundError);
          assert.strictEqual(missing.entity, "project_codebase");
        }),
      );
    }),
  );

  it.effect("clears a thread's codebase when it moves to another project", () =>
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
          // A worktree PR 2 would record; moving must forget it too.
          runRaw(
            root,
            "UPDATE chats SET worktree_path = ?, worktree_branch = ? WHERE chat_id = ?",
            "/work/.worktrees/feat-x",
            "feat/x",
            chat.chatId,
          );
          assert.strictEqual(
            (yield* studio.getChat(scopeA, chat.chatId))?.worktreeBranch,
            "feat/x",
          );

          const moved = yield* studio.moveChatToProject(scopeA, chat.chatId, other.projectId);
          assert.strictEqual(moved.chat.projectId, other.projectId);
          assert.isNull(moved.chat.codebaseId);
          assert.strictEqual(moved.chat.executionMode, "project_only");
          assert.isNull(moved.chat.worktreePath);
          assert.isNull(moved.chat.worktreeBranch);

          // Moving out of every project clears it as well.
          const back = yield* studio.createChat(scopeA, {
            projectId: project.projectId,
            codebaseId: repo.codebaseId,
            executionMode: "main",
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
            executionMode: "main",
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
    "the database's own rules: delete cascades from a project; FK sets threads to none",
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
              executionMode: "main",
            });

            // ON DELETE SET NULL: a codebase row removed directly leaves its thread readable as project only.
            runRaw(
              root,
              "DELETE FROM project_codebases WHERE codebase_id = ?",
              keptRepo.codebaseId,
            );
            const orphaned = yield* studio.getChat(scopeA, chat.chatId);
            assert.isNull(orphaned?.codebaseId);
            assert.strictEqual(orphaned?.executionMode, "project_only");

            // ON DELETE CASCADE: a project row removed takes its codebases with it.
            runRaw(root, "DELETE FROM projects WHERE project_id = ?", project.projectId);
            assert.isUndefined(yield* studio.getCodebase(scopeA, repo.codebaseId));
            assert.deepStrictEqual(
              yield* studio.listCodebases(scopeA, { projectId: project.projectId }),
              [],
            );
          }),
        );
      }),
  );
});
