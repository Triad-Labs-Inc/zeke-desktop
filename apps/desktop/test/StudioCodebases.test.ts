import { assert, describe, it } from "@effect/vitest";
import type { StudioChat, StudioProjectCodebase } from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { Effect } from "effect";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import {
  canonicalizeCodebaseFolder,
  discoverGitInfo,
  inspectCodebaseFolder,
  resolveExecutionDirectory,
  resolveGitBinary,
  StudioCodebaseError,
  type StudioCodebaseRootGuard,
} from "../src/main/studio/studioCodebases.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";
import { moveToMainFolderForTests } from "./studioStoreTestHelpers.ts";

afterEach(cleanupTempDirs);

const gitBinary = await Effect.runPromise(resolveGitBinary());

const git = (cwd: string, ...args: ReadonlyArray<string>) => {
  execFileSync(gitBinary!, [...args], { cwd, stdio: "ignore" });
};

/** A real Git checkout on branch `main` in a fresh temp folder. */
const makeGitRepo = (name = "zeke-desktop"): string => {
  const parent = makeTempDir("zeke-codebase-git-");
  const repo = path.join(parent, name);
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main");
  return realpathSync.native(repo);
};

const makeFolder = (name = "notes"): string => {
  const parent = makeTempDir("zeke-codebase-folder-");
  const folder = path.join(parent, name);
  mkdirSync(folder);
  return realpathSync.native(folder);
};

const guardFor = (managedRoot: string): StudioCodebaseRootGuard => {
  const root = realpathSync.native(managedRoot);
  const inside = (candidate: string) => candidate === root || candidate.startsWith(`${root}/`);
  return {
    isInsideManagedOrDeniedRoot: (candidate) => inside(candidate),
    enclosesManagedOrDeniedRoot: (candidate) =>
      root === candidate || root.startsWith(`${candidate}/`),
  };
};

const codebaseFor = (
  rootPath: string,
  overrides: Partial<StudioProjectCodebase> = {},
): StudioProjectCodebase => ({
  codebaseId: "cb-1",
  projectId: "project-1",
  name: path.basename(rootPath),
  rootPath,
  isGitRepo: true,
  defaultBranch: "main",
  gitCommonDir: null,
  defaultMode: "worktree",
  setupCommand: null,
  setupApprovedAt: null,
  trustedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

const chatIn = (overrides: Partial<StudioChat>): StudioChat => ({
  chatId: "chat-1",
  title: "Fix it",
  titleSource: "auto",
  ...topLevelStudioChatPlace,
  projectId: "project-1",
  codebaseId: "cb-1",
  executionMode: "main",
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: null,
  draftText: "",
  lastTarget: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
  ...overrides,
});

describe("studioCodebases: folders and Git discovery", () => {
  it.effect.skipIf(gitBinary === null)("reads a real Git checkout's branch and common dir", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      const guard = guardFor(makeTempDir("zeke-managed-"));
      const info = yield* inspectCodebaseFolder(repo, guard, { gitBinary });
      assert.strictEqual(info.name, "zeke-desktop");
      assert.strictEqual(info.rootPath, repo);
      assert.isTrue(info.isGitRepo);
      assert.strictEqual(info.defaultBranch, "main");
      assert.strictEqual(info.gitCommonDir, realpathSync.native(path.join(repo, ".git")));

      // A folder inside a checkout is attached as a plain folder.
      const sub = path.join(repo, "apps");
      mkdirSync(sub);
      const inner = yield* inspectCodebaseFolder(sub, guard, { gitBinary });
      assert.isFalse(inner.isGitRepo);
      assert.isNull(inner.defaultBranch);
    }),
  );

  it.effect("treats a folder without .git as a plain folder", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      const info = yield* discoverGitInfo(folder, { gitBinary: null });
      assert.deepStrictEqual(info, {
        name: "notes",
        rootPath: folder,
        isGitRepo: false,
        hasRemote: false,
        defaultBranch: null,
        gitCommonDir: null,
      });
    }),
  );

  it.effect("reads .git/HEAD itself when no usable git is installed", () =>
    Effect.gen(function* () {
      const folder = makeFolder("checkout-api");
      mkdirSync(path.join(folder, ".git"));
      writeFileSync(path.join(folder, ".git", "HEAD"), "ref: refs/heads/trunk\n");
      const info = yield* discoverGitInfo(folder, { gitBinary: null });
      assert.isTrue(info.isGitRepo);
      assert.strictEqual(info.defaultBranch, "trunk");
    }),
  );

  it.effect(
    "refuses attachment when Git inspection fails instead of downgrading to a plain folder",
    () =>
      Effect.gen(function* () {
        const folder = makeFolder("dubious-repo");
        mkdirSync(path.join(folder, ".git"));
        const failingGit = path.join(makeTempDir("zeke-fake-git-"), "git");
        writeFileSync(
          failingGit,
          "#!/bin/sh\necho 'fatal: detected dubious ownership in repository' >&2\nexit 128\n",
          { mode: 0o755 },
        );
        const err = yield* discoverGitInfo(folder, { gitBinary: failingGit }).pipe(Effect.flip);
        assert.strictEqual(err.code, "git_inspection_failed");
      }),
  );

  it.effect("finds git on PATH, never the macOS stub", () =>
    Effect.gen(function* () {
      const bin = makeTempDir("zeke-fake-bin-");
      const fakeGit = path.join(bin, "git");
      writeFileSync(fakeGit, "#!/bin/sh\nexit 0\n");
      chmodSync(fakeGit, 0o755);
      assert.strictEqual(yield* resolveGitBinary({ PATH: bin }, "linux"), fakeGit);
      assert.isNull(yield* resolveGitBinary({ PATH: makeTempDir("zeke-empty-bin-") }, "linux"));
      // On macOS, PATH's own git wins; `/usr/bin/git` from PATH is skipped.
      assert.strictEqual(yield* resolveGitBinary({ PATH: `/usr/bin:${bin}` }, "darwin"), fakeGit);
    }),
  );

  it("refuses Zeke's own folders, folders holding them, symlinks to them, files and the disk", () => {
    const managed = makeTempDir("zeke-managed-");
    const guard = guardFor(managed);
    const inside = path.join(managed, "acct", "chats");
    mkdirSync(inside, { recursive: true });
    const link = path.join(makeTempDir("zeke-links-"), "looks-harmless");
    symlinkSync(inside, link);
    const file = path.join(makeFolder(), "a.txt");
    writeFileSync(file, "x");

    const reasonOf = (candidate: string): string => {
      try {
        canonicalizeCodebaseFolder(candidate, guard);
        return "accepted";
      } catch (error) {
        return error instanceof StudioCodebaseError ? error.code : "unexpected";
      }
    };
    assert.strictEqual(reasonOf(inside), "containment");
    assert.strictEqual(reasonOf(link), "containment");
    assert.strictEqual(reasonOf(path.dirname(realpathSync.native(managed))), "containment");
    assert.strictEqual(reasonOf("/"), "containment");
    assert.strictEqual(reasonOf(file), "not_directory");
    assert.strictEqual(reasonOf("relative/path"), "invalid_path");
    assert.strictEqual(reasonOf(path.join(managed, "missing")), "not_found");
    assert.strictEqual(reasonOf(makeFolder()), "accepted");
  });

  it.effect("resolves where a run works, leaving a worktree to be made at dispatch", () =>
    Effect.gen(function* () {
      const guard = guardFor(makeTempDir("zeke-managed-"));
      const folder = makeFolder("zeke-desktop");
      const codebase = codebaseFor(folder);

      const projectOnly = yield* resolveExecutionDirectory({
        chat: chatIn({ codebaseId: null, executionMode: "project_only" }),
        codebase: undefined,
        guard,
      });
      assert.strictEqual(projectOnly.kind, "managed");

      const main = yield* resolveExecutionDirectory({ chat: chatIn({}), codebase, guard });
      assert.deepStrictEqual(main, { kind: "codebase", dir: folder, codebase });

      const worktree = yield* resolveExecutionDirectory({
        chat: chatIn({ executionMode: "worktree" }),
        codebase,
        guard,
      });
      assert.deepStrictEqual(worktree, { kind: "worktree", codebase });

      // A plain folder can never run as a worktree.
      const plainWorktree = yield* resolveExecutionDirectory({
        chat: chatIn({ executionMode: "worktree" }),
        codebase: codebaseFor(folder, { isGitRepo: false }),
        guard,
      }).pipe(Effect.flip);
      assert.strictEqual(plainWorktree.code, "changed");

      const otherProject = yield* resolveExecutionDirectory({
        chat: chatIn({ projectId: "project-2" }),
        codebase,
        guard,
      }).pipe(Effect.flip);
      assert.strictEqual(otherProject.code, "changed");

      // A folder that moved away is never followed.
      renameSync(folder, `${folder}-moved`);
      const moved = yield* resolveExecutionDirectory({ chat: chatIn({}), codebase, guard }).pipe(
        Effect.flip,
      );
      assert.strictEqual(moved.code, "changed");
    }),
  );
});

/** A fake agent that records where it ran and writes one file there. */
const recordingAdapter = (
  runs: Array<AdapterRunInput>,
  onRun?: (input: AdapterRunInput) => void,
): HarnessAdapter => {
  const base = makeFakeAdapter({ provider: "claude-code" });
  return {
    ...base,
    startRun: async (input) => {
      runs.push(input);
      onRun?.(input);
      writeFileSync(path.join(input.workDir, "agent-output.md"), "# Changes\n");
      return base.startRun(input);
    },
  };
};

describe("Studio service: codebases end to end", () => {
  it.effect(
    "attaches a trusted folder, runs in it with attachments kept managed, and never captures it",
    () =>
      Effect.gen(function* () {
        const runs: Array<AdapterRunInput> = [];
        let observedStagedBriefContent: string | null = null;
        let observedStagedBriefIno: number | null = null;
        const folder = makeFolder("checkout-api");
        const harness = makeStudioHarness({
          adapters: () => [
            recordingAdapter(runs, (input) => {
              if (input.inputsDir !== null) {
                const stagedBrief = path.join(input.inputsDir, "brief.txt");
                if (existsSync(stagedBrief)) {
                  observedStagedBriefContent = readFileSync(stagedBrief, "utf8");
                  observedStagedBriefIno = lstatSync(stagedBrief).ino;
                }
              }
            }),
          ],
          pickFolder: () => Effect.succeed(folder),
        });
        writeFileSync(path.join(folder, "README.md"), "existing code");
        const attachmentSrc = path.join(makeTempDir("zeke-attach-src-"), "brief.txt");
        writeFileSync(attachmentSrc, "Attached brief");

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const project = yield* studio.createProject({ name: "Payments" });
          assert.isTrue(project.ok);
          if (!project.ok) return;
          const projectId = project.data.projectId;

          // Zeke's own storage can never be attached.
          const managed = yield* studio.attachProjectCodebase({
            projectId,
            rootPath: harness.studioRoot,
            trustConfirmed: true,
          });
          assert.isFalse(managed.ok);

          // An arbitrary path that never came through the folder picker is refused.
          const unpicked = yield* studio.attachProjectCodebase({
            projectId,
            rootPath: folder,
            trustConfirmed: true,
          });
          assert.isFalse(unpicked.ok);

          const picked = yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          assert.isTrue(picked.ok);
          if (!picked.ok || picked.data === null) return;
          assert.strictEqual(picked.data.rootPath, folder);

          const attached = yield* studio.attachProjectCodebase({
            projectId,
            rootPath: picked.data.rootPath,
            setupCommand: "pnpm install",
            setupApproved: true,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok);
          if (!attached.ok) return;
          const codebase = attached.data;
          // A plain folder works in place, and keeps no setup command.
          assert.strictEqual(codebase.defaultMode, "folder");
          assert.isFalse(codebase.isGitRepo);
          assert.isNull(codebase.setupCommand);
          assert.isTrue(
            harness.changed.some((event) =>
              event.patches.some((patch) => patch.kind === "project_codebase_upserted"),
            ),
          );
          const snapshot = yield* studio.getSnapshot;
          assert.deepStrictEqual(
            snapshot.codebases.map((entry) => entry.codebaseId),
            [codebase.codebaseId],
          );

          const chat = yield* studio.createChat({ projectId, codebaseId: codebase.codebaseId });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          assert.strictEqual(chat.data.executionMode, "folder");
          const chatId = chat.data.chatId;

          const imported = yield* studio.importAttachments({
            chatId,
            filePaths: [attachmentSrc],
            expectedScope: scopeA,
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;

          const started = yield* studio.startRun({
            chatId,
            clientRequestId: "req-codebase-1",
            prompt: "Update the README",
            target: makeBaseTarget({ fakeScenario: "normal" }),
            attachments: imported.data,
          });
          assert.isTrue(started.ok);
          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map((ans) => ans.ok && ans.data.runs.some((r) => r.status === "completed")),
              ),
          );

          const managedWorkDir = realpathSync.native(dirs.chatPaths(scopeA, chatId).workDir);
          const dispatchedInputsDir = runs[0]!.inputsDir;
          assert.lengthOf(runs, 1);
          assert.strictEqual(runs[0]!.workDir, folder);
          assert.isNotNull(dispatchedInputsDir);
          assert.notStrictEqual(dispatchedInputsDir, managedWorkDir);
          assert.isFalse(dispatchedInputsDir.startsWith(realpathSync.native(harness.studioRoot)));
          assert.isFalse(dispatchedInputsDir.startsWith(folder));
          assert.include(runs[0]!.prompt, dispatchedInputsDir);
          assert.notInclude(runs[0]!.prompt, managedWorkDir);
          // During the run, the disposable inputs copy held a distinct byte copy of the attachment.
          assert.strictEqual(observedStagedBriefContent, "Attached brief");
          assert.notStrictEqual(
            observedStagedBriefIno,
            lstatSync(path.join(managedWorkDir, "brief.txt")).ino,
          );
          // After the run completes, the disposable temp copy is cleaned up automatically.
          assert.isFalse(existsSync(dispatchedInputsDir));
          // The attachment's working copy stays in Zeke's folder, never in the codebase.
          assert.isTrue(existsSync(path.join(managedWorkDir, "brief.txt")));
          assert.isFalse(existsSync(path.join(folder, "brief.txt")));
          // The chat's own folder stays the managed one.
          const stored = yield* store.getChat(scopeA, chatId);
          assert.strictEqual(realpathSync.native(stored?.workDir ?? ""), managedWorkDir);

          // The agent's file stays in the codebase and never enters the library.
          assert.strictEqual(
            readFileSync(path.join(folder, "agent-output.md"), "utf8"),
            "# Changes\n",
          );
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));
          const library = yield* store.listLibraryFiles(scopeA);
          assert.isFalse(library.some((file) => file.displayName === "agent-output.md"));
          assert.isFalse(library.some((file) => file.displayName === "README.md"));

          // Detaching keeps the folder exactly as it was; the thread moves to the project only.
          const detached = yield* studio.detachProjectCodebase({
            codebaseId: codebase.codebaseId,
          });
          assert.isTrue(detached.ok);
          assert.isTrue(existsSync(path.join(folder, "README.md")));
          const after = yield* store.getChat(scopeA, chatId);
          assert.strictEqual(after?.executionMode, "project_only");
          assert.isNull(after?.codebaseId);

          // Removing the account's Studio data never reaches outside Zeke's own storage.
          yield* harness.signOutAccount("acct-a");
          const removed = yield* studio.deleteAccountData("acct-a");
          assert.isTrue(removed.ok);
          assert.isTrue(existsSync(path.join(folder, "README.md")));
          assert.isTrue(existsSync(path.join(folder, "agent-output.md")));
          assert.isFalse(harness.trashedPaths.some((trashed) => trashed.startsWith(folder)));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect.skipIf(gitBinary === null)(
    "keeps an older Main folder thread working in the checkout, refuses new ones, and keeps codebases inside their project",
    () =>
      Effect.gen(function* () {
        const runs: Array<AdapterRunInput> = [];
        const repo = makeGitRepo();
        const harness = makeStudioHarness({
          adapters: () => [recordingAdapter(runs)],
          pickFolder: () => Effect.succeed(repo),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const project = yield* studio.createProject({ name: "Payments" });
          const other = yield* studio.createProject({ name: "Hiring" });
          assert.isTrue(project.ok && other.ok);
          if (!project.ok || !other.ok) return;

          const picked = yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          assert.isTrue(picked.ok);
          if (!picked.ok || picked.data === null) return;

          const attached = yield* studio.attachProjectCodebase({
            projectId: project.data.projectId,
            rootPath: picked.data.rootPath,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok);
          if (!attached.ok) return;
          assert.isTrue(attached.data.isGitRepo);
          assert.strictEqual(attached.data.defaultBranch, "main");

          const chat = yield* studio.createChat({
            projectId: project.data.projectId,
            codebaseId: attached.data.codebaseId,
          });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          assert.strictEqual(chat.data.executionMode, "worktree");

          // No thread can be moved to the main folder, or start there.
          const switched = yield* studio.setChatExecutionTarget({
            chatId: chat.data.chatId,
            codebaseId: attached.data.codebaseId,
            executionMode: "main",
          });
          assert.isFalse(switched.ok);
          if (!switched.ok) {
            assert.strictEqual(
              switched.message,
              "Threads in a Git repository always work in their own copy.",
            );
          }
          const inMain = yield* studio.createChat({
            projectId: project.data.projectId,
            codebaseId: attached.data.codebaseId,
            executionMode: "main",
          });
          assert.isFalse(inMain.ok);

          // One that worked there before still does.
          moveToMainFolderForTests(harness.storageRoot, scopeA, chat.data.chatId);
          const started = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-worktree-2",
            prompt: "Fix the scroll jump",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(started.ok);
          yield* waitForEffect(() => Effect.sync(() => runs.length === 1));
          assert.strictEqual(runs[0]!.workDir, repo);

          const { chatId } = chat.data;
          const summary = yield* studio.getChatDiffSummary({ chatId });
          assert.isTrue(summary.ok);
          if (summary.ok) {
            assert.strictEqual(summary.data.workingFolder, repo);
            assert.strictEqual(summary.data.branch, "main");
            assert.isFalse(summary.data.clean);
          }
          git(repo, "config", "user.name", "Zeke Test");
          git(repo, "config", "user.email", "test@example.invalid");
          git(repo, "config", "commit.gpgsign", "false");
          const committed = yield* studio.commitChatChanges({ chatId, message: "Fix the jump" });
          assert.isTrue(committed.ok);
          if (committed.ok) assert.strictEqual(committed.data.branch, "main");
          const pr = yield* studio.getChatPrStatus({ chatId });
          assert.isTrue(pr.ok && pr.data.branch === "main");

          // A thread moved to another project forgets the codebase.
          yield* waitForEffect(() =>
            studio
              .getChatPage(chat.data.chatId)
              .pipe(
                Effect.map((ans) => ans.ok && ans.data.runs.some((r) => r.status === "completed")),
              ),
          );
          const moved = yield* studio.moveChatToProject({
            chatId: chat.data.chatId,
            projectId: other.data.projectId,
          });
          assert.isTrue(moved.ok);
          if (!moved.ok) return;
          assert.isNull(moved.data.codebaseId);
          assert.strictEqual(moved.data.executionMode, "project_only");

          // And a codebase of one project cannot be chosen for a thread of another.
          const cross = yield* studio.setChatExecutionTarget({
            chatId: chat.data.chatId,
            codebaseId: attached.data.codebaseId,
            executionMode: "worktree",
          });
          assert.isFalse(cross.ok);
          if (!cross.ok) {
            assert.strictEqual(cross.message, "That folder belongs to another project.");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("refuses attaching overlapping parent/child folders in the same project", () =>
    Effect.gen(function* () {
      const parent = makeTempDir("zeke-parent-");
      const child = path.join(parent, "nested");
      mkdirSync(child, { recursive: true });
      let nextPick = parent;
      const harness = makeStudioHarness({
        pickFolder: () => Effect.succeed(nextPick),
      });

      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const project = yield* studio.createProject({ name: "Monorepo" });
        assert.isTrue(project.ok);
        if (!project.ok) return;

        nextPick = parent;
        const pickedParent = yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
        assert.isTrue(pickedParent.ok);
        if (!pickedParent.ok || pickedParent.data === null) return;
        const first = yield* studio.attachProjectCodebase({
          projectId: project.data.projectId,
          rootPath: pickedParent.data.rootPath,
          trustConfirmed: true,
        });
        assert.isTrue(first.ok);

        nextPick = child;
        const pickedChild = yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
        assert.isTrue(pickedChild.ok);
        if (!pickedChild.ok || pickedChild.data === null) return;
        const nested = yield* studio.attachProjectCodebase({
          projectId: project.data.projectId,
          rootPath: pickedChild.data.rootPath,
          trustConfirmed: true,
        });
        assert.isFalse(nested.ok);
        if (!nested.ok) {
          assert.include(nested.message, "overlaps");
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "separates Detach (attached) from Remove to Trash (managed) and validates custom storage folders",
    () =>
      Effect.gen(function* () {
        const customParent = makeTempDir("zeke-custom-code-");
        const managedRepo = path.join(customParent, "freefall");
        const siblingFolder = path.join(customParent, "keep-me");
        const attachedFolder = makeTempDir("zeke-attached-");
        mkdirSync(managedRepo, { recursive: true });
        mkdirSync(siblingFolder, { recursive: true });
        writeFileSync(path.join(managedRepo, "README.md"), "hello world");
        writeFileSync(path.join(siblingFolder, "important.txt"), "do not touch");

        const expectedManagedPath = realpathSync.native(managedRepo);
        let nextPick = customParent;
        const harness = makeStudioHarness({
          pickFolder: () => Effect.succeed(nextPick),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          // Unpicked custom storage path is refused.
          const refusedStorage = yield* studio.updateSettings({
            codebaseStorage: { kind: "custom", rootPath: customParent },
            expectedScope: scopeA,
          });
          assert.isFalse(refusedStorage.ok);

          // Picking the folder allows saving it as custom codebase storage.
          nextPick = customParent;
          const pickedStorage = yield* studio.pickCodebaseStorageFolder({ expectedScope: scopeA });
          assert.isTrue(pickedStorage.ok);
          if (!pickedStorage.ok || pickedStorage.data === null) return;

          const savedStorage = yield* studio.updateSettings({
            codebaseStorage: { kind: "custom", rootPath: pickedStorage.data.rootPath },
            autoManageCreatedProjects: false,
            expectedScope: scopeA,
          });
          assert.isTrue(savedStorage.ok);
          if (!savedStorage.ok) return;
          assert.deepStrictEqual(savedStorage.data.codebaseStorage, {
            kind: "custom",
            rootPath: pickedStorage.data.rootPath,
          });
          assert.isFalse(savedStorage.data.autoManageCreatedProjects);

          // Attach a user folder (Personal) and register a Studio-managed repo.
          nextPick = attachedFolder;
          const pickedAttached = yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          assert.isTrue(pickedAttached.ok);
          if (!pickedAttached.ok || pickedAttached.data === null) return;
          const attached = yield* studio.attachProjectCodebase({
            projectId: null,
            rootPath: pickedAttached.data.rootPath,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok);
          if (!attached.ok) return;

          const managed = yield* store.attachCodebase(scopeA, {
            projectId: null,
            name: "freefall",
            rootPath: expectedManagedPath,
            origin: "cloned",
            isGitRepo: false,
            defaultBranch: null,
            gitCommonDir: null,
          });

          // Storage usage counts only the managed folder, never the attached folder.
          const usage = yield* studio.getCodebaseStorageUsage({ expectedScope: scopeA });
          assert.isTrue(usage.ok);
          if (!usage.ok) return;
          assert.strictEqual(usage.data.managedCount, 1);
          assert.strictEqual(usage.data.totalBytes, 11);
          assert.strictEqual(usage.data.byCodebaseId[managed.codebaseId], 11);

          // Removing an attached folder via removeManagedCodebase is refused!
          const refusedRemove = yield* studio.removeManagedCodebase({
            codebaseId: attached.data.codebaseId,
            expectedScope: scopeA,
          });
          assert.isFalse(refusedRemove.ok);
          assert.isTrue(existsSync(attachedFolder));

          // Removing the managed repo trashes ONLY that single subfolder, never customParent or siblingFolder!
          const removed = yield* studio.removeManagedCodebase({
            codebaseId: managed.codebaseId,
            expectedScope: scopeA,
          });
          assert.isTrue(removed.ok);
          if (!removed.ok) return;
          assert.isTrue(removed.data.removed);
          assert.isTrue(removed.data.trashedFolder);
          assert.isFalse(existsSync(expectedManagedPath));
          assert.isTrue(existsSync(siblingFolder));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "moves codebases across projects while resetting mismatched chats, rejecting overlapping folders, and blocking duplicate Personal paths",
    () =>
      Effect.gen(function* () {
        const folderA = makeFolder("alpha-repo");
        const folderNested = path.join(folderA, "packages", "web");
        mkdirSync(folderNested, { recursive: true });
        let nextPick: string | null = folderA;
        const harness = makeStudioHarness({
          pickFolder: () => Effect.succeed(nextPick),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const p1 = yield* studio.createProject({ name: "Project A", expectedScope: scopeA });
          const p2 = yield* studio.createProject({ name: "Project B", expectedScope: scopeA });
          assert.isTrue(p1.ok && p2.ok);
          if (!p1.ok || !p2.ok) return;

          // Attach folderA in Personal -> duplicate Personal attach is refused.
          nextPick = folderA;
          const pickedA = yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          assert.isTrue(pickedA.ok && pickedA.data !== null);
          if (!pickedA.ok || pickedA.data === null) return;

          const personalA = yield* studio.attachProjectCodebase({
            projectId: null,
            rootPath: pickedA.data.rootPath,
            trustConfirmed: true,
          });
          assert.isTrue(personalA.ok);
          if (!personalA.ok) return;

          const dupPersonal = yield* studio.attachProjectCodebase({
            projectId: null,
            rootPath: pickedA.data.rootPath,
            trustConfirmed: true,
          });
          assert.isFalse(dupPersonal.ok);

          // Attach nested folder inside Project B, then try moving Personal folderA into Project B -> rejected as overlap!
          nextPick = folderNested;
          const pickedNested = yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          assert.isTrue(pickedNested.ok && pickedNested.data !== null);
          if (!pickedNested.ok || pickedNested.data === null) return;
          const nestedInB = yield* studio.attachProjectCodebase({
            projectId: p2.data.projectId,
            rootPath: pickedNested.data.rootPath,
            trustConfirmed: true,
          });
          assert.isTrue(nestedInB.ok);

          const overlapMove = yield* studio.moveCodebaseToProject({
            codebaseId: personalA.data.codebaseId,
            projectId: p2.data.projectId,
            expectedScope: scopeA,
          });
          assert.isFalse(overlapMove.ok);

          // Create a Personal chat bound to personalA, then move personalA into Project A -> chat resets to project_only.
          const personalChat = yield* studio.createChat({
            projectId: null,
            codebaseId: personalA.data.codebaseId,
            executionMode: "folder",
            expectedScope: scopeA,
          });
          assert.isTrue(personalChat.ok);
          if (!personalChat.ok) return;
          assert.strictEqual(personalChat.data.codebaseId, personalA.data.codebaseId);

          const movedToA = yield* studio.moveCodebaseToProject({
            codebaseId: personalA.data.codebaseId,
            projectId: p1.data.projectId,
            expectedScope: scopeA,
          });
          assert.isTrue(movedToA.ok);
          if (!movedToA.ok) return;
          assert.strictEqual(movedToA.data.projectId, p1.data.projectId);

          const reloadedChat = yield* store.getChat(scopeA, personalChat.data.chatId);
          assert.isDefined(reloadedChat);
          assert.isNull(reloadedChat?.codebaseId);
          assert.strictEqual(reloadedChat?.executionMode, "project_only");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "hardens managed removal against archived-project overlap, custom storage root deletion, and allows default-storage managed execution",
    () =>
      Effect.gen(function* () {
        const customRoot = makeFolder("custom-codebases");
        const repoInCustom = path.join(customRoot, "repo-one");
        mkdirSync(repoInCustom, { recursive: true });
        writeFileSync(path.join(repoInCustom, "README.md"), "hello");
        const canonicalCustomRoot = realpathSync.native(customRoot);
        const canonicalRepoInCustom = realpathSync.native(repoInCustom);

        let nextPick: string | null = customRoot;
        const harness = makeStudioHarness({
          pickFolder: () => Effect.succeed(nextPick),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const directories = yield* StudioDirectories;

          // Configure custom storage root.
          const picked = yield* studio.pickCodebaseStorageFolder({ expectedScope: scopeA });
          assert.isTrue(picked.ok && picked.data !== null);
          if (!picked.ok || picked.data === null) return;
          const saved = yield* studio.updateSettings({
            codebaseStorage: { kind: "custom", rootPath: picked.data.rootPath },
            expectedScope: scopeA,
          });
          assert.isTrue(saved.ok);

          // 1. A managed codebase pointing directly at customStorageRoot itself must NEVER be trashed.
          const badRootRow = yield* store.attachCodebase(scopeA, {
            projectId: null,
            name: "custom-codebases",
            rootPath: canonicalCustomRoot,
            origin: "cloned",
            isGitRepo: false,
            defaultBranch: null,
            gitCommonDir: null,
          });
          const refusedCustomRoot = yield* studio.removeManagedCodebase({
            codebaseId: badRootRow.codebaseId,
            expectedScope: scopeA,
          });
          assert.isFalse(refusedCustomRoot.ok);
          assert.isTrue(existsSync(canonicalCustomRoot));

          // 2. Archived-project codebase pointing at the same folder blocks trashing the managed repo.
          const archivedProj = yield* studio.createProject({
            name: "Old Project",
            expectedScope: scopeA,
          });
          assert.isTrue(archivedProj.ok);
          if (!archivedProj.ok) return;
          yield* store.attachCodebase(scopeA, {
            projectId: archivedProj.data.projectId,
            name: "repo-one",
            rootPath: canonicalRepoInCustom,
            origin: "attached",
            isGitRepo: false,
            defaultBranch: null,
            gitCommonDir: null,
          });
          const archived = yield* studio.archiveProject(archivedProj.data.projectId, scopeA);
          assert.isTrue(archived.ok);

          const managedPersonal = yield* store.attachCodebase(scopeA, {
            projectId: null,
            name: "repo-one",
            rootPath: canonicalRepoInCustom,
            origin: "cloned",
            isGitRepo: false,
            defaultBranch: null,
            gitCommonDir: null,
          });
          const refusedArchivedOverlap = yield* studio.removeManagedCodebase({
            codebaseId: managedPersonal.codebaseId,
            expectedScope: scopeA,
          });
          assert.isFalse(refusedArchivedOverlap.ok);
          assert.isTrue(existsSync(canonicalRepoInCustom));

          // 3. Default-storage managed repo inside `<scopeDir>/codebases/<repo>` passes managed canonicalization
          // and resolveExecutionDirectory, while user attach of the same folder is still refused.
          const defaultCodebasesDir = yield* directories.ensureCodebasesDir(scopeA);
          const defaultManagedRepo = path.join(defaultCodebasesDir, "studio-app");
          mkdirSync(defaultManagedRepo, { recursive: true });
          const canonicalDefaultRepo = realpathSync.native(defaultManagedRepo);

          assert.throws(
            () => canonicalizeCodebaseFolder(canonicalDefaultRepo, directories),
            StudioCodebaseError,
          );
          assert.strictEqual(
            canonicalizeCodebaseFolder(canonicalDefaultRepo, directories, {
              allowManagedScope: scopeA,
            }),
            canonicalDefaultRepo,
          );
          const managedInDefault = yield* store.attachCodebase(scopeA, {
            projectId: null,
            name: "studio-app",
            rootPath: canonicalDefaultRepo,
            origin: "created",
            isGitRepo: false,
            defaultBranch: null,
            gitCommonDir: null,
          });
          const resolved = yield* resolveExecutionDirectory({
            chat: chatIn({
              projectId: null,
              codebaseId: managedInDefault.codebaseId,
              executionMode: "folder",
            }),
            codebase: managedInDefault,
            guard: directories,
            scope: scopeA,
          });
          assert.strictEqual(resolved.kind, "codebase");
          if (resolved.kind === "codebase") {
            assert.strictEqual(resolved.dir, canonicalDefaultRepo);
          }

          // Trash default-storage managed repo removes ONLY that direct child folder.
          const removedDefault = yield* studio.removeManagedCodebase({
            codebaseId: managedInDefault.codebaseId,
            expectedScope: scopeA,
          });
          assert.isTrue(removedDefault.ok);
          assert.isFalse(existsSync(canonicalDefaultRepo));
          assert.isTrue(existsSync(defaultCodebasesDir));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "preserves worktree inspection and cleanup across project moves, blocks removing managed repos with linked worktrees, and counts archived managed repos in storage usage",
    () =>
      Effect.gen(function* () {
        if (gitBinary === null) return;
        const harness = makeStudioHarness({
          adapters: () => [recordingAdapter([])],
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const directories = yield* StudioDirectories;

          const p1 = yield* studio.createProject({ name: "Alpha", expectedScope: scopeA });
          const p2 = yield* studio.createProject({ name: "Beta", expectedScope: scopeA });
          assert.isTrue(p1.ok && p2.ok);
          if (!p1.ok || !p2.ok) return;

          // Create a real managed Git repo inside default `<scopeDir>/codebases/`.
          const codebasesDir = yield* directories.ensureCodebasesDir(scopeA);
          const repoDir = path.join(codebasesDir, "managed-git-app");
          mkdirSync(repoDir, { recursive: true });
          git(repoDir, "init", "--quiet", "--initial-branch=main");
          git(repoDir, "config", "user.name", "Ada");
          git(repoDir, "config", "user.email", "ada@example.com");
          writeFileSync(path.join(repoDir, "README.md"), "hello managed repo\n");
          git(repoDir, "add", "README.md");
          git(repoDir, "commit", "--quiet", "-m", "initial");
          const canonicalRepo = realpathSync.native(repoDir);
          const gitInfo = yield* discoverGitInfo(canonicalRepo, { gitBinary });

          const managed = yield* store.attachCodebase(scopeA, {
            projectId: p1.data.projectId,
            name: "managed-git-app",
            rootPath: canonicalRepo,
            origin: "cloned",
            isGitRepo: gitInfo.isGitRepo,
            hasRemote: gitInfo.hasRemote ?? false,
            defaultBranch: gitInfo.defaultBranch,
            gitCommonDir: gitInfo.gitCommonDir,
          });

          // Create a thread in Project Alpha with a real linked worktree on disk.
          const thread = yield* studio.createChat({
            projectId: p1.data.projectId,
            codebaseId: managed.codebaseId,
            executionMode: "worktree",
            expectedScope: scopeA,
          });
          assert.isTrue(thread.ok);
          if (!thread.ok) return;

          const worktreeDir = path.join(
            directories.scopeDir(scopeA),
            "worktrees",
            thread.data.chatId,
            managed.codebaseId,
          );
          mkdirSync(path.dirname(worktreeDir), { recursive: true });
          git(canonicalRepo, "worktree", "add", "--quiet", "-b", "feat/worktree-a", worktreeDir);
          writeFileSync(path.join(worktreeDir, "uncommitted.txt"), "wip\n");
          yield* store.setChatWorktree(scopeA, {
            chatId: thread.data.chatId,
            codebaseId: managed.codebaseId,
            worktreePath: realpathSync.native(worktreeDir),
            worktreeBranch: "feat/worktree-a",
          });

          // 1. inspectCodebaseRemoval reports the linked worktree AND its uncommitted change,
          // and removeManagedCodebase refuses to trash while the linked worktree exists.
          const inspectionWithWt = yield* studio.inspectCodebaseRemoval({
            codebaseId: managed.codebaseId,
            expectedScope: scopeA,
          });
          assert.isTrue(inspectionWithWt.ok);
          if (!inspectionWithWt.ok) return;
          assert.strictEqual(inspectionWithWt.data.linkedWorktreeCount, 1);
          assert.isAtLeast(inspectionWithWt.data.modifiedCount, 1);

          const blockedRemove = yield* studio.removeManagedCodebase({
            codebaseId: managed.codebaseId,
            expectedScope: scopeA,
          });
          assert.isFalse(blockedRemove.ok);
          assert.isTrue(existsSync(canonicalRepo));

          // 2. Moving the codebase from Alpha -> Beta clears the old thread's codebase link,
          // yet inspectChatWorktree and deleteChat(removeWorktree: true) STILL find and remove it!
          const moved = yield* studio.moveCodebaseToProject({
            codebaseId: managed.codebaseId,
            projectId: p2.data.projectId,
            expectedScope: scopeA,
          });
          assert.isTrue(moved.ok);

          const inspectedAfterMove = yield* studio.inspectChatWorktree({
            chatId: thread.data.chatId,
            expectedScope: scopeA,
          });
          assert.isTrue(inspectedAfterMove.ok);
          if (!inspectedAfterMove.ok) return;
          assert.isTrue(inspectedAfterMove.data.hasWorktree);
          assert.strictEqual(inspectedAfterMove.data.worktreeCount, 1);
          assert.isAtLeast(inspectedAfterMove.data.modifiedCount, 1);

          // 3. Archiving Project Beta keeps its managed repo in disk usage totals!
          const archivedBeta = yield* studio.archiveProject(p2.data.projectId, scopeA);
          assert.isTrue(archivedBeta.ok);
          const usageWithArchived = yield* studio.getCodebaseStorageUsage({
            expectedScope: scopeA,
          });
          assert.isTrue(usageWithArchived.ok);
          if (!usageWithArchived.ok) return;
          assert.strictEqual(usageWithArchived.data.managedCount, 1);
          assert.isAbove(usageWithArchived.data.totalBytes, 0);

          // Deleting the old thread with removeWorktree: true removes the worktree even after move + archive!
          const deletedThread = yield* studio.deleteChat(thread.data.chatId, scopeA, {
            removeWorktree: true,
          });
          assert.isTrue(deletedThread.ok);
          assert.isFalse(existsSync(worktreeDir));

          // Now inspectCodebaseRemoval sees 0 linked worktrees and removeManagedCodebase succeeds!
          const inspectionClean = yield* studio.inspectCodebaseRemoval({
            codebaseId: managed.codebaseId,
            expectedScope: scopeA,
          });
          assert.isTrue(inspectionClean.ok);
          if (!inspectionClean.ok) return;
          assert.strictEqual(inspectionClean.data.linkedWorktreeCount, 0);

          const removedAfterCleanup = yield* studio.removeManagedCodebase({
            codebaseId: managed.codebaseId,
            expectedScope: scopeA,
          });
          assert.isTrue(removedAfterCleanup.ok);
          assert.isFalse(existsSync(canonicalRepo));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "openCodebaseInTerminal opens valid codebase folders and refuses missing or symlinked folders",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        const folder = makeFolder("terminal-target");
        const movedAside = `${folder}-gone`;
        const symlinkTarget = makeFolder("real-target");

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const attached = yield* store.attachCodebase(scopeA, {
            projectId: null,
            name: "terminal-target",
            rootPath: folder,
            origin: "attached",
            isGitRepo: false,
            defaultBranch: null,
            gitCommonDir: null,
          });

          const opened = yield* studio.openCodebaseInTerminal({
            codebaseId: attached.codebaseId,
            expectedScope: scopeA,
          });
          assert.isTrue(opened.ok);
          assert.isTrue(harness.openedPaths.includes(`terminal:${folder}`));

          // Missing folder -> not_found.
          renameSync(folder, movedAside);
          const missing = yield* studio.openCodebaseInTerminal({
            codebaseId: attached.codebaseId,
            expectedScope: scopeA,
          });
          assert.isFalse(missing.ok);
          if (!missing.ok) {
            assert.strictEqual(missing.error, "not_found");
          }

          // Symlinked folder in place of codebase -> invalid_state (refused).
          symlinkSync(symlinkTarget, folder);
          const symlinked = yield* studio.openCodebaseInTerminal({
            codebaseId: attached.codebaseId,
            expectedScope: scopeA,
          });
          assert.isFalse(symlinked.ok);
          if (!symlinked.ok) {
            assert.strictEqual(symlinked.error, "invalid_state");
          }

          // Ancestor directory replaced by a symlink redirecting to another tree -> invalid_state.
          const nestedParent = makeFolder("ancestor-parent");
          const nestedChild = path.join(nestedParent, "sub");
          mkdirSync(nestedChild);
          const canonicalChild = realpathSync.native(nestedChild);
          const attachedNested = yield* store.attachCodebase(scopeA, {
            projectId: null,
            name: "sub",
            rootPath: canonicalChild,
            origin: "attached",
            isGitRepo: false,
            defaultBranch: null,
            gitCommonDir: null,
          });
          const altParent = makeFolder("alt-parent");
          mkdirSync(path.join(altParent, "sub"));
          renameSync(nestedParent, `${nestedParent}-moved`);
          symlinkSync(altParent, nestedParent);
          const ancestorSymlinked = yield* studio.openCodebaseInTerminal({
            codebaseId: attachedNested.codebaseId,
            expectedScope: scopeA,
          });
          assert.isFalse(ancestorSymlinked.ok);
          if (!ancestorSymlinked.ok) {
            assert.strictEqual(ancestorSymlinked.error, "invalid_state");
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
