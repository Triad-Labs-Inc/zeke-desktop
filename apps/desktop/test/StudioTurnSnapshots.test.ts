import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { resolveGitBinary } from "../src/main/studio/studioCodebases.ts";
import { chatSnapshotDir } from "../src/main/studio/studioTurnSnapshots.ts";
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

const gitOut = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync(gitBinary!, [...args], {
    cwd,
    encoding: "utf8",
    // The test's own `git status` must never refresh `.git/index` behind its back.
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
    },
  });

const git = (cwd: string, ...args: ReadonlyArray<string>) => {
  gitOut(cwd, ...args);
};

const fileHash = (filePath: string): string =>
  createHash("sha256").update(readFileSync(filePath)).digest("hex");

/** A committed checkout on `main` with a tracked file, an untracked note, and ignored packages. */
const makeRepo = (): string => {
  const parent = makeTempDir("zeke-turn-repo-");
  const repo = path.join(parent, "shop");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main");
  writeFileSync(path.join(repo, "README.md"), "# Shop\n");
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  git(repo, "add", "-A");
  git(
    repo,
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=T",
    "commit",
    "--quiet",
    "-m",
    "init",
  );
  writeFileSync(path.join(repo, "notes.txt"), "draft notes\n");
  mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
  writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "v1\n");
  return realpathSync.native(repo);
};

interface UserGitState {
  readonly log: string;
  readonly branches: string;
  readonly head: string;
  readonly indexHash: string;
  readonly reflog: string;
}

const userGitState = (repo: string, gitDir = path.join(repo, ".git")): UserGitState => ({
  log: gitOut(repo, "log", "--oneline", "--all"),
  branches: gitOut(repo, "branch", "--all"),
  head: readFileSync(path.join(gitDir, "HEAD"), "utf8"),
  indexHash: fileHash(path.join(gitDir, "index")),
  reflog: gitOut(repo, "reflog", "--all"),
});

/** Each turn edits the checkout like an agent would: change, add (nested), delete, touch ignored. */
const editingAdapter = (runs: Array<AdapterRunInput>): HarnessAdapter => {
  const base = makeFakeAdapter({ provider: "claude-code" });
  return {
    ...base,
    startRun: async (input) => {
      runs.push(input);
      const turn = runs.length;
      writeFileSync(path.join(input.workDir, "README.md"), `# Shop\nTurn ${turn}\n`);
      mkdirSync(path.join(input.workDir, "src", "cart"), { recursive: true });
      writeFileSync(path.join(input.workDir, "src", "cart", `turn-${turn}.ts`), "export {};\n");
      rmSync(path.join(input.workDir, "notes.txt"), { force: true });
      mkdirSync(path.join(input.workDir, "node_modules", "pkg"), { recursive: true });
      writeFileSync(path.join(input.workDir, "node_modules", "pkg", "index.js"), `v${turn + 1}\n`);
      return base.startRun(input);
    },
  };
};

const runTurn = (chatId: string, requestId: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const started = yield* studio.startRun({
      chatId,
      clientRequestId: requestId,
      prompt: "Fix the cart",
      target: makeBaseTarget({ fakeScenario: "normal" }),
    });
    assert.isTrue(started.ok, started.ok ? "" : started.message);
    if (!started.ok) return "";
    const runId = started.data.run.runId;
    yield* waitForEffect(() =>
      studio
        .getChatPage(chatId)
        .pipe(
          Effect.map(
            (answer) =>
              answer.ok &&
              answer.data.runs.some((run) => run.runId === runId && run.status === "completed"),
          ),
        ),
    );
    return runId;
  });

describe.skipIf(gitBinary === null)("Undo turn: private shadow Git snapshots", () => {
  it.effect(
    "snapshots a Main folder turn without touching the person's Git, undoes it, and asks first when files changed later",
    () =>
      Effect.gen(function* () {
        const runs: Array<AdapterRunInput> = [];
        const repo = makeRepo();
        const harness = makeStudioHarness({
          adapters: () => [editingAdapter(runs)],
          pickFolder: () => Effect.succeed(repo),
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const dirs = yield* StudioDirectories;
          const project = yield* studio.createProject({ name: "Shop" });
          assert.isTrue(project.ok);
          if (!project.ok) return;
          const picked = yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          assert.isTrue(picked.ok && picked.data !== null);
          if (!picked.ok || picked.data === null) return;
          const attached = yield* studio.attachProjectCodebase({
            projectId: project.data.projectId,
            rootPath: picked.data.rootPath,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok, attached.ok ? "" : attached.message);
          if (!attached.ok) return;
          const chat = yield* studio.createChat({
            projectId: project.data.projectId,
            codebaseId: attached.data.codebaseId,
          });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatId = chat.data.chatId;
          moveToMainFolderForTests(harness.storageRoot, scopeA, chatId);

          const before = userGitState(repo);
          const runId = yield* runTurn(chatId, "turn-1");
          assert.strictEqual(runs[0]?.workDir, repo);

          // The person's repository is exactly as the turn left it: no commits, branches,
          // reflog entries, index writes, or HEAD moves from Studio's snapshots.
          assert.deepStrictEqual(userGitState(repo), before);
          const status = gitOut(repo, "status", "--porcelain")
            .split("\n")
            .filter(Boolean)
            .toSorted();
          assert.deepStrictEqual(status, [" M README.md", "?? src/"]);

          // Studio's private store lives in its own storage, not in the repository.
          const shadow = chatSnapshotDir(dirs.scopeDir(scopeA), chatId)!;
          assert.isTrue(existsSync(path.join(shadow, "HEAD")));
          assert.isFalse(shadow.startsWith(repo));
          assert.isFalse(existsSync(path.join(repo, ".git", "snapshots")));

          const listed = yield* studio.listChatTurnSnapshots({ chatId, expectedScope: scopeA });
          assert.isTrue(listed.ok);
          if (!listed.ok) return;
          assert.deepStrictEqual(
            listed.data.map((row) => [row.runId, row.changedFiles, row.restored]),
            [[runId, true, false]],
          );

          // Undo puts back what the turn changed, removed and added; ignored files and .git stay.
          const undone = yield* studio.undoChatTurn({ chatId, runId, expectedScope: scopeA });
          assert.deepStrictEqual(undone, {
            ok: true,
            data: { restored: true, needsConfirmation: false, changedFilesCount: 0 },
          });
          assert.strictEqual(readFileSync(path.join(repo, "README.md"), "utf8"), "# Shop\n");
          assert.strictEqual(readFileSync(path.join(repo, "notes.txt"), "utf8"), "draft notes\n");
          assert.isFalse(existsSync(path.join(repo, "src")));
          assert.strictEqual(
            readFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "utf8"),
            "v2\n",
          );
          assert.deepStrictEqual(userGitState(repo), before);
          assert.deepStrictEqual(
            gitOut(repo, "status", "--porcelain").split("\n").filter(Boolean),
            ["?? notes.txt"],
          );
          const afterUndo = yield* studio.listChatTurnSnapshots({ chatId, expectedScope: scopeA });
          assert.isTrue(afterUndo.ok && afterUndo.data[0]?.restored === true);
          const again = yield* studio.undoChatTurn({ chatId, runId, expectedScope: scopeA });
          assert.isFalse(again.ok);

          // A second turn, then a later edit by the person: undo asks before going over it.
          const runId2 = yield* runTurn(chatId, "turn-2");
          // The window reads the turns once the task finishes; then the person edits.
          const afterTurn2 = yield* studio.listChatTurnSnapshots({ chatId, expectedScope: scopeA });
          assert.isTrue(afterTurn2.ok && afterTurn2.data[0]?.changedFiles === true);
          writeFileSync(path.join(repo, "later.md"), "my own edit\n");
          const asked = yield* studio.undoChatTurn({
            chatId,
            runId: runId2,
            expectedScope: scopeA,
          });
          assert.deepStrictEqual(asked, {
            ok: true,
            data: { restored: false, needsConfirmation: true, changedFilesCount: 1 },
          });
          assert.isTrue(existsSync(path.join(repo, "src", "cart", "turn-2.ts")));
          assert.isTrue(existsSync(path.join(repo, "later.md")));
          const confirmed = yield* studio.undoChatTurn({
            chatId,
            runId: runId2,
            confirmed: true,
            expectedScope: scopeA,
          });
          assert.isTrue(confirmed.ok && confirmed.data.restored);
          assert.isFalse(existsSync(path.join(repo, "src")));
          assert.isFalse(existsSync(path.join(repo, "later.md")));
          assert.strictEqual(readFileSync(path.join(repo, "notes.txt"), "utf8"), "draft notes\n");
          assert.deepStrictEqual(userGitState(repo), before);

          // Deleting the thread removes its private store.
          const deleted = yield* studio.deleteChat(chatId, scopeA);
          assert.isTrue(deleted.ok);
          assert.isFalse(existsSync(shadow));
        }).pipe(Effect.provide(harness.layer));
      }),
    60_000,
  );

  it.effect(
    "undoes a worktree thread's turn inside its own worktree and keeps the worktree's .git file",
    () =>
      Effect.gen(function* () {
        const runs: Array<AdapterRunInput> = [];
        const repo = makeRepo();
        const harness = makeStudioHarness({
          adapters: () => [editingAdapter(runs)],
          pickFolder: () => Effect.succeed(repo),
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const project = yield* studio.createProject({ name: "Shop" });
          assert.isTrue(project.ok);
          if (!project.ok) return;
          const picked = yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          assert.isTrue(picked.ok && picked.data !== null);
          if (!picked.ok || picked.data === null) return;
          const attached = yield* studio.attachProjectCodebase({
            projectId: project.data.projectId,
            rootPath: picked.data.rootPath,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok, attached.ok ? "" : attached.message);
          if (!attached.ok) return;
          const chat = yield* studio.createChat({
            projectId: project.data.projectId,
            codebaseId: attached.data.codebaseId,
          });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatId = chat.data.chatId;
          const mainBefore = userGitState(repo);

          // The worktree's notes.txt does not exist (untracked files stay in the main checkout).
          const runId = yield* runTurn(chatId, "wt-turn-1");
          const worktree = runs[0]!.workDir;
          assert.notStrictEqual(worktree, repo);
          const gitLink = readFileSync(path.join(worktree, ".git"), "utf8");
          assert.isTrue(lstatSync(path.join(worktree, ".git")).isFile());

          const undone = yield* studio.undoChatTurn({ chatId, runId, expectedScope: scopeA });
          assert.isTrue(undone.ok && undone.data.restored, undone.ok ? "" : undone.message);
          assert.strictEqual(readFileSync(path.join(worktree, "README.md"), "utf8"), "# Shop\n");
          assert.isFalse(existsSync(path.join(worktree, "src")));
          assert.strictEqual(readFileSync(path.join(worktree, ".git"), "utf8"), gitLink);
          assert.deepStrictEqual(
            gitOut(worktree, "status", "--porcelain").split("\n").filter(Boolean),
            [],
          );
          // The main checkout was never touched by the worktree thread's undo.
          assert.strictEqual(readFileSync(path.join(repo, "notes.txt"), "utf8"), "draft notes\n");
          assert.strictEqual(userGitState(repo).log, mainBefore.log);
          const row = yield* store.getTurnSnapshot(scopeA, runId);
          assert.isNotNull(row?.restoredAt);
        }).pipe(Effect.provide(harness.layer));
      }),
    60_000,
  );

  it.effect(
    "preserves edits to a file added to .gitignore during the turn when undoing",
    () =>
      Effect.gen(function* () {
        const repo = makeRepo();
        const base = makeFakeAdapter({ provider: "claude-code" });
        const harness = makeStudioHarness({
          adapters: () => [
            {
              ...base,
              startRun: async (input) => {
                // `notes.txt` existed before the turn; the agent adds it to `.gitignore`
                // and modifies `README.md`.
                writeFileSync(path.join(input.workDir, ".gitignore"), "node_modules/\nnotes.txt\n");
                writeFileSync(path.join(input.workDir, "README.md"), "# Updated\n");
                return base.startRun(input);
              },
            },
          ],
          pickFolder: () => Effect.succeed(repo),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const project = yield* studio.createProject({ name: "Ignore guard" });
          assert.isTrue(project.ok);
          if (!project.ok) return;
          yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          const attached = yield* studio.attachProjectCodebase({
            projectId: project.data.projectId,
            rootPath: repo,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok);
          if (!attached.ok) return;
          const chat = yield* studio.createChat({
            projectId: project.data.projectId,
            codebaseId: attached.data.codebaseId,
          });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatId = chat.data.chatId;
          moveToMainFolderForTests(harness.storageRoot, scopeA, chatId);

          const runId = yield* runTurn(chatId, "ignore-turn-1");
          // Wait for the closing snapshot to settle before editing the ignored file.
          const listed = yield* studio.listChatTurnSnapshots({ chatId, expectedScope: scopeA });
          assert.isTrue(listed.ok && listed.data[0]?.changedFiles === true);

          // User edits the now-ignored `notes.txt` after the turn finished.
          writeFileSync(path.join(repo, "notes.txt"), "keep my ignored edits!\n");

          const undone = yield* studio.undoChatTurn({ chatId, runId, expectedScope: scopeA });
          assert.deepStrictEqual(undone, {
            ok: true,
            data: { restored: true, needsConfirmation: false, changedFilesCount: 0 },
          });
          assert.strictEqual(readFileSync(path.join(repo, "README.md"), "utf8"), "# Shop\n");
          assert.strictEqual(
            readFileSync(path.join(repo, ".gitignore"), "utf8"),
            "node_modules/\n",
          );
          // The now-ignored `notes.txt` must NOT have been overwritten back to "draft notes\n".
          assert.strictEqual(
            readFileSync(path.join(repo, "notes.txt"), "utf8"),
            "keep my ignored edits!\n",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    60_000,
  );

  it.effect(
    "stops safely and leaves files untouched if ignored-path filtering cannot read the pre-turn tree",
    () =>
      Effect.gen(function* () {
        const repo = makeRepo();
        const base = makeFakeAdapter({ provider: "claude-code" });
        const harness = makeStudioHarness({
          adapters: () => [
            {
              ...base,
              startRun: async (input) => {
                writeFileSync(path.join(input.workDir, ".gitignore"), "node_modules/\nnotes.txt\n");
                writeFileSync(path.join(input.workDir, "README.md"), "# Updated\n");
                return base.startRun(input);
              },
            },
          ],
          pickFolder: () => Effect.succeed(repo),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const project = yield* studio.createProject({ name: "Fail-closed guard" });
          assert.isTrue(project.ok);
          if (!project.ok) return;
          yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          const attached = yield* studio.attachProjectCodebase({
            projectId: project.data.projectId,
            rootPath: repo,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok);
          if (!attached.ok) return;
          const chat = yield* studio.createChat({
            projectId: project.data.projectId,
            codebaseId: attached.data.codebaseId,
          });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatId = chat.data.chatId;
          moveToMainFolderForTests(harness.storageRoot, scopeA, chatId);

          const runId = yield* runTurn(chatId, "fail-closed-turn-1");
          const listed = yield* studio.listChatTurnSnapshots({ chatId, expectedScope: scopeA });
          assert.isTrue(listed.ok && listed.data[0]?.changedFiles === true);
          writeFileSync(path.join(repo, "notes.txt"), "keep my ignored edits!\n");

          const row = yield* store.getTurnSnapshot(scopeA, runId);
          assert.isDefined(row);
          if (row === undefined) return;
          const shadow = chatSnapshotDir(dirs.scopeDir(scopeA), chatId)!;
          const preObject = path.join(
            shadow,
            "objects",
            row.preTreeOid.slice(0, 2),
            row.preTreeOid.slice(2),
          );
          rmSync(preObject, { force: true });

          const undone = yield* studio.undoChatTurn({ chatId, runId, expectedScope: scopeA });
          assert.isFalse(undone.ok);
          if (!undone.ok) {
            assert.strictEqual(undone.error, "internal_error");
            assert.include(undone.message, "Couldn't verify ignored files before undoing");
          }
          // Checkout must remain completely untouched.
          assert.strictEqual(readFileSync(path.join(repo, "README.md"), "utf8"), "# Updated\n");
          assert.strictEqual(
            readFileSync(path.join(repo, "notes.txt"), "utf8"),
            "keep my ignored edits!\n",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
    60_000,
  );

  it.effect("takes no snapshot for a project-only thread and offers it no undo", () =>
    Effect.gen(function* () {
      const runs: Array<AdapterRunInput> = [];
      const base = makeFakeAdapter({ provider: "claude-code" });
      const harness = makeStudioHarness({
        adapters: () => [
          {
            ...base,
            startRun: async (input) => {
              runs.push(input);
              return base.startRun(input);
            },
          },
        ],
      });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const dirs = yield* StudioDirectories;
        const chat = yield* studio.createChat({ title: "Plain thread" });
        assert.isTrue(chat.ok);
        if (!chat.ok) return;
        const runId = yield* runTurn(chat.data.chatId, "plain-1");
        assert.strictEqual(runs.length, 1);
        assert.isUndefined(yield* store.getTurnSnapshot(scopeA, runId));
        assert.isFalse(existsSync(chatSnapshotDir(dirs.scopeDir(scopeA), chat.data.chatId)!));
        const listed = yield* studio.listChatTurnSnapshots({
          chatId: chat.data.chatId,
          expectedScope: scopeA,
        });
        assert.deepStrictEqual(listed, { ok: true, data: [] });
        const undo = yield* studio.undoChatTurn({
          chatId: chat.data.chatId,
          runId,
          expectedScope: scopeA,
        });
        assert.isFalse(undo.ok);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
