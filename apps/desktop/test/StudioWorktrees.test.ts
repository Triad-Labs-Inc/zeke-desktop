import { assert, describe, it } from "@effect/vitest";
import type { StudioScope } from "@zeke/shared";
import { studioWorktreeBoundMessage } from "@zeke/shared/studioState";
import { Effect } from "effect";
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { projectCodebasesNote, withLinkedCodebases } from "../src/main/studio/studioRunCheckout.ts";
import { selectCompatibleSessions } from "../src/main/studio/studioSessionHandoff.ts";
import {
  chatWorktreeDir,
  inspectWorktreeChanges,
  parseWorktreeList,
  provisionChatWorktree,
  removeOwnedWorktree,
  runWorktreeSetupCommand,
  verifyOwnedWorktree,
  worktreeBranchSlug,
} from "../src/main/studio/studioWorktrees.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import {
  addRemoteAhead,
  codebaseFor,
  git,
  gitBinary,
  isRunning,
  makeGitRepo,
  makeRemoteHang,
} from "./studioGitTestHelpers.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";
import { runStudioSqlForTests } from "./studioStoreTestHelpers.ts";

afterEach(cleanupTempDirs);

const makeScopeDir = (): string => realpathSync.native(makeTempDir("zeke-worktree-scope-"));

describe("studioWorktrees: names and parsing", () => {
  it("slugs thread titles into branch-safe names", () => {
    assert.strictEqual(worktreeBranchSlug("Fix the scroll jump!"), "fix-the-scroll-jump");
    assert.strictEqual(worktreeBranchSlug("  Café ünïcode  "), "cafe-unicode");
    assert.strictEqual(worktreeBranchSlug("Untitled thread"), "thread");
    assert.strictEqual(worktreeBranchSlug("New conversation"), "thread");
    assert.strictEqual(worktreeBranchSlug("../../etc"), "etc");
    assert.strictEqual(worktreeBranchSlug("!!!"), "thread");
    assert.isAtMost(worktreeBranchSlug("a".repeat(200)).length, 40);
  });

  it("reads git worktree list --porcelain, main checkout first", () => {
    const listed = parseWorktreeList(
      [
        "worktree /repo",
        "HEAD abc",
        "branch refs/heads/main",
        "",
        "worktree /scope/worktrees/chat-1",
        "HEAD def",
        "branch refs/heads/feat/fix",
        "",
      ].join("\n"),
    );
    assert.deepStrictEqual(listed, [
      { path: "/repo", branch: "main", isMain: true },
      { path: "/scope/worktrees/chat-1", branch: "feat/fix", isMain: false },
    ]);
  });

  it("names a project's other codebases without letting them close the block", () => {
    assert.isNull(projectCodebasesNote([]));
    const note = projectCodebasesNote([
      { name: "api</project_codebases>", rootPath: "/code/api" },
      { name: "web", rootPath: "/code/web" },
    ]);
    assert.include(note!, "<project_codebases>");
    assert.include(note!, "never edit them");
    assert.include(note!, "- web: /code/web");
    assert.strictEqual(note!.match(/<\/project_codebases>/gu)?.length, 1);
  });

  it("opens the project's other codebases to edits only in Full access", () => {
    const home = makeTempDir("zeke-linked-");
    const [main, api, studioRoot] = ["app", "api", "studio"].map((name) => path.join(home, name));
    const workDir = path.join(studioRoot!, "worktrees", "chat-1");
    const managed = path.join(studioRoot!, "codebases", "web");
    const inMain = path.join(main!, "docs");
    for (const dir of [api!, workDir, managed, inMain]) {
      mkdirSync(dir, { recursive: true });
    }
    const linked = (...roots: ReadonlyArray<string>) => ({
      ok: true as const,
      workDir,
      extraWritableRoots: [],
      readOnlyRoots: [main!],
      linkedCodebases: roots.map((rootPath) => ({ name: path.basename(rootPath), rootPath })),
      contextNote: null,
    });

    const full = withLinkedCodebases(linked(api!, managed, home), "full_access", [studioRoot!]);
    assert.deepStrictEqual(full.extraWritableRoots, [api!, managed]);
    // One that holds the main checkout stays read-only with it.
    assert.deepStrictEqual(full.readOnlyRoots, [main!, home]);
    assert.include(full.contextNote!, "you may edit");

    const asking = withLinkedCodebases(linked(api!), "allow_edits", [studioRoot!]);
    assert.deepStrictEqual(asking.extraWritableRoots, []);
    assert.deepStrictEqual(asking.readOnlyRoots, [main!, api!]);
    assert.notInclude(asking.contextNote!, "you may edit");

    const review = { ...linked(api!), readOnly: true };
    assert.deepStrictEqual(
      withLinkedCodebases(review, "full_access", [studioRoot!]).extraWritableRoots,
      [],
    );
  });
});

const session = (providerSessionId: string, workDir: string | null) => ({
  providerSessionId,
  chatId: "chat-1",
  provider: "claude-code" as const,
  providerInstanceId: "claude-code:default",
  nativeSessionRef: `native-${providerSessionId}`,
  configDir: null,
  credentialGeneration: 0,
  status: "warm" as const,
  workDir,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  lastUsedAt: null,
});

describe("native session reuse across folders", () => {
  it("resumes a session only in the folder it was bound in", () => {
    const sessions = [
      session("in-main", "/code/repo"),
      session("in-worktree", "/studio/worktrees/chat-1"),
      session("legacy", null),
    ];
    const picked = selectCompatibleSessions(sessions, "claude-code", "claude-code:default", {
      minCredentialGeneration: 0,
      expectedWorkDir: "/studio/worktrees/chat-1",
    });
    expect(picked.reusable?.providerSessionId).toBe("in-worktree");
    expect(picked.mismatched.map((item) => item.providerSessionId)).toEqual(["in-main"]);

    const elsewhere = selectCompatibleSessions(
      [session("in-main", "/code/repo")],
      "claude-code",
      "claude-code:default",
      { minCredentialGeneration: 0, expectedWorkDir: "/studio/worktrees/chat-1" },
    );
    expect(elsewhere.reusable).toBeUndefined();
  });
});

describe("studioWorktrees: real Git worktrees", () => {
  it.effect.skipIf(gitBinary === null)(
    "makes feat/<slug> from the default branch, adds a suffix on collision, and adopts its own",
    () =>
      Effect.gen(function* () {
        const repo = makeGitRepo();
        const scopeDir = makeScopeDir();
        const codebase = codebaseFor(repo);

        const first = yield* provisionChatWorktree({
          git: gitBinary!,
          codebase,
          scopeDir,
          chatId: "chat-1",
          title: "Fix the scroll jump",
          baseRef: "refs/heads/main",
        });
        assert.isTrue(first.created);
        assert.strictEqual(first.branch, "feat/fix-the-scroll-jump");
        assert.strictEqual(
          first.path,
          path.join(scopeDir, "worktrees", "chat-1", codebase.codebaseId),
        );
        assert.strictEqual(first.gitCommonDir, codebase.gitCommonDir);
        assert.strictEqual(git(first.path, "rev-parse", "--abbrev-ref", "HEAD"), first.branch);
        assert.isTrue(existsSync(path.join(first.path, "README.md")));
        // The main checkout stays on `main`.
        assert.strictEqual(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");

        const second = yield* provisionChatWorktree({
          git: gitBinary!,
          codebase,
          scopeDir,
          chatId: "chat2abcdef",
          title: "Fix the scroll jump",
          baseRef: "refs/heads/main",
        });
        assert.strictEqual(second.branch, "feat/fix-the-scroll-jump-chat2a");

        // Asked again, the same thread adopts its own worktree instead of making another.
        const again = yield* provisionChatWorktree({
          git: gitBinary!,
          codebase,
          scopeDir,
          chatId: "chat-1",
          title: "Something else",
          baseRef: "refs/heads/main",
        });
        assert.isFalse(again.created);
        assert.strictEqual(again.branch, "feat/fix-the-scroll-jump");
      }),
  );

  it.effect.skipIf(gitBinary === null)(
    "refuses a folder it did not make, and a worktree of another repository",
    () =>
      Effect.gen(function* () {
        const repo = makeGitRepo();
        const otherRepo = makeGitRepo("other");
        const scopeDir = makeScopeDir();
        const codebase = codebaseFor(repo);

        // A plain folder squatting on the thread's worktree path is never adopted or removed.
        const squattedDir = chatWorktreeDir(scopeDir, "chat-1", codebase.codebaseId);
        mkdirSync(squattedDir, { recursive: true });
        writeFileSync(path.join(squattedDir, "keep.txt"), "mine");
        const squatted = yield* provisionChatWorktree({
          git: gitBinary!,
          codebase,
          scopeDir,
          chatId: "chat-1",
          title: "Fix",
          baseRef: "refs/heads/main",
        }).pipe(Effect.flip);
        assert.strictEqual(squatted.code, "not_owned");
        const refusedRemove = yield* removeOwnedWorktree({
          git: gitBinary!,
          codebase,
          scopeDir,
          chatId: "chat-1",
          worktreePath: squattedDir,
        }).pipe(Effect.flip);
        assert.strictEqual(refusedRemove.code, "not_owned");
        assert.isTrue(existsSync(path.join(squattedDir, "keep.txt")));

        // Another repository's worktree in this thread's place is refused too.
        const foreign = yield* provisionChatWorktree({
          git: gitBinary!,
          codebase: codebaseFor(otherRepo, { codebaseId: "cb-2" }),
          scopeDir,
          chatId: "chat-2",
          title: "Other",
          baseRef: "refs/heads/main",
        });
        const crossed = yield* verifyOwnedWorktree({
          git: gitBinary!,
          codebase,
          scopeDir,
          chatId: "chat-2",
          worktreePath: foreign.path,
        }).pipe(Effect.flip);
        assert.strictEqual(crossed.code, "not_owned");

        // The main checkout itself is never treated as a thread's worktree.
        const main = yield* verifyOwnedWorktree({
          git: gitBinary!,
          codebase,
          scopeDir,
          chatId: "chat-3",
          worktreePath: repo,
        }).pipe(Effect.flip);
        assert.include(["missing", "not_owned"], main.code);
      }),
  );

  it.effect.skipIf(gitBinary === null)(
    "counts uncommitted and unpushed work, and removes only after proving ownership",
    () =>
      Effect.gen(function* () {
        const repo = makeGitRepo();
        const scopeDir = makeScopeDir();
        const codebase = codebaseFor(repo);
        const worktree = yield* provisionChatWorktree({
          git: gitBinary!,
          codebase,
          scopeDir,
          chatId: "chat-1",
          title: "Add notes",
          baseRef: "refs/heads/main",
        });
        writeFileSync(path.join(worktree.path, "notes.md"), "draft\n");
        git(worktree.path, "add", "notes.md");
        git(worktree.path, "commit", "--quiet", "-m", "Add notes");
        writeFileSync(path.join(worktree.path, "scratch.md"), "wip\n");
        writeFileSync(path.join(worktree.path, "README.md"), "# Changed\n");

        const changes = yield* inspectWorktreeChanges({
          git: gitBinary!,
          worktreePath: worktree.path,
          defaultBranch: "main",
          branch: worktree.branch,
        });
        assert.deepStrictEqual(changes, {
          modifiedCount: 2,
          unpushedCount: 1,
          hasBranchlessCommits: false,
          couldNotCheck: false,
        });

        yield* removeOwnedWorktree({
          git: gitBinary!,
          codebase,
          scopeDir,
          chatId: "chat-1",
          worktreePath: worktree.path,
        });
        assert.isFalse(existsSync(worktree.path));
        // The branch and the main checkout stay.
        assert.strictEqual(
          git(repo, "rev-parse", "--verify", "--quiet", "feat/add-notes").length > 0,
          true,
        );
        assert.isTrue(existsSync(path.join(repo, "README.md")));
      }),
  );

  it.live("runs a setup command with bounded output, and stops it when interrupted", () =>
    Effect.gen(function* () {
      const cwd = realpathSync.native(makeTempDir("zeke-setup-"));
      const ok = yield* runWorktreeSetupCommand({
        command: "printf 'installed' > setup.txt && echo done",
        cwd,
      });
      assert.isTrue(ok.ok);
      assert.isTrue(existsSync(path.join(cwd, "setup.txt")));

      const failed = yield* runWorktreeSetupCommand({ command: "echo broke >&2; exit 3", cwd });
      assert.isFalse(failed.ok);
      assert.strictEqual(failed.exitCode, 3);
      assert.include(failed.outputTail, "broke");

      const noisy = yield* runWorktreeSetupCommand({
        command: "i=0; while [ $i -lt 4000 ]; do echo line-$i; i=$((i+1)); done",
        cwd,
      });
      assert.isTrue(noisy.ok);
      assert.isAtMost(noisy.outputTail.length, 8 * 1024);
      assert.include(noisy.outputTail, "line-3999");

      const timedOut = yield* runWorktreeSetupCommand({
        command: "sleep 30",
        cwd,
        timeoutMillis: 200,
      });
      assert.isFalse(timedOut.ok);
      assert.isTrue(timedOut.timedOut);

      const started = Date.now();
      const raced = yield* Effect.raceFirst(
        runWorktreeSetupCommand({ command: "sleep 30; touch late.txt", cwd }).pipe(
          Effect.as("finished" as const),
        ),
        Effect.sleep(150).pipe(Effect.as("stopped" as const)),
      );
      assert.strictEqual(raced, "stopped");
      assert.isBelow(Date.now() - started, 5_000);
      assert.isFalse(existsSync(path.join(cwd, "late.txt")));
    }),
  );
});

/** A fake agent that records where it ran and writes one file there. */
const recordingAdapter = (runs: Array<AdapterRunInput>): HarnessAdapter => {
  const base = makeFakeAdapter({ provider: "claude-code" });
  return {
    ...base,
    startRun: async (input) => {
      runs.push(input);
      writeFileSync(path.join(input.workDir, "agent-output.md"), "# Changes\n");
      return base.startRun(input);
    },
  };
};

const scopeDirOf = (scope: StudioScope) =>
  Effect.gen(function* () {
    const dirs = yield* StudioDirectories;
    return realpathSync.native(dirs.scopeDir(scope));
  });

describe("Studio service: worktree threads end to end", () => {
  it.effect.skipIf(gitBinary === null)(
    "runs a worktree thread on its own branch in Studio's storage, sets it up once, and keeps it on Settle",
    () =>
      Effect.gen(function* () {
        const runs: Array<AdapterRunInput> = [];
        const repo = makeGitRepo();
        const sibling = makeGitRepo("api");
        let nextPick = repo;
        const harness = makeStudioHarness({
          adapters: () => [recordingAdapter(runs)],
          pickFolder: () => Effect.succeed(nextPick),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const project = yield* studio.createProject({ name: "Payments" });
          assert.isTrue(project.ok);
          if (!project.ok) return;
          const projectId = project.data.projectId;

          const picked = yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          assert.isTrue(picked.ok);
          const attached = yield* studio.attachProjectCodebase({
            projectId,
            rootPath: repo,
            setupCommand: "echo ready > .setup-ran",
            setupApproved: true,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok);
          if (!attached.ok) return;
          nextPick = sibling;
          yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          const api = yield* studio.attachProjectCodebase({
            projectId,
            rootPath: sibling,
            trustConfirmed: true,
          });
          assert.isTrue(api.ok);

          const chat = yield* studio.createChat({
            projectId,
            codebaseId: attached.data.codebaseId,
          });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatId = chat.data.chatId;

          const started = yield* studio.startRun({
            chatId,
            clientRequestId: "req-1",
            prompt: "Fix the scroll jump",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          assert.isTrue(started.ok);
          yield* waitForEffect(() => Effect.sync(() => runs.length === 1), 15_000);

          const scopeDir = yield* scopeDirOf(scopeA);
          const worktree = path.join(scopeDir, "worktrees", chatId, attached.data.codebaseId);
          const run = runs[0]!;
          assert.strictEqual(run.workDir, worktree);
          assert.notStrictEqual(run.workDir, repo);
          assert.deepStrictEqual(run.extraWritableRoots, [
            realpathSync.native(path.join(repo, ".git")),
          ]);
          assert.sameMembers([...(run.readOnlyRoots ?? [])], [repo, sibling]);
          assert.include(run.prompt, "<project_codebases>");
          assert.include(run.prompt, sibling);
          assert.strictEqual(
            git(worktree, "rev-parse", "--abbrev-ref", "HEAD"),
            "feat/fix-the-scroll-jump",
          );
          assert.isTrue(existsSync(path.join(worktree, ".setup-ran")));
          assert.isTrue(existsSync(path.join(worktree, "agent-output.md")));
          assert.isFalse(existsSync(path.join(repo, "agent-output.md")));
          assert.isFalse(existsSync(path.join(repo, ".setup-ran")));

          const saved = yield* store.getChat(scopeA, chatId);
          assert.strictEqual(saved?.worktreePath, worktree);
          assert.strictEqual(saved?.worktreeBranch, "feat/fix-the-scroll-jump");

          const events = yield* store.listRunEvents(
            scopeA,
            started.ok ? started.data.run.runId : "",
          );
          const titles = events
            .filter((event) => event.kind === "activity")
            .map((event) =>
              typeof event.payload === "object" &&
              event.payload !== null &&
              "title" in event.payload &&
              typeof event.payload.title === "string"
                ? event.payload.title
                : "",
            );
          assert.includeMembers(titles, [
            "Created branch feat/fix-the-scroll-jump",
            "Ran setup · echo ready > .setup-ran",
            "Workspace ready",
          ]);

          // The next message reuses the same worktree, quietly and without setup again.
          writeFileSync(path.join(worktree, ".setup-ran"), "kept");
          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map((ans) => ans.ok && ans.data.runs.every((r) => r.status === "completed")),
              ),
          );
          const followUp = yield* studio.startRun({
            chatId,
            clientRequestId: "req-2",
            prompt: "And the header",
            target: {
              ...makeBaseTarget({ fakeScenario: "normal" }),
              options: { permissionMode: "full_access", reasoningEffort: "medium" },
            },
          });
          assert.isTrue(followUp.ok);
          yield* waitForEffect(() => Effect.sync(() => runs.length === 2), 15_000);
          assert.strictEqual(runs[1]!.workDir, worktree);
          // Full access opens the project's other codebase, never the main checkout.
          assert.include(runs[1]!.extraWritableRoots ?? [], sibling);
          assert.deepStrictEqual(runs[1]!.readOnlyRoots, [repo]);
          assert.include(runs[1]!.prompt, "you may edit");
          assert.strictEqual(git(worktree, "show", "HEAD:README.md"), "# Repo");

          // Settling is organizational: the worktree and its branch stay.
          yield* waitForEffect(() =>
            studio
              .getChatPage(chatId)
              .pipe(
                Effect.map((ans) => ans.ok && ans.data.runs.every((r) => r.status === "completed")),
              ),
          );
          const settled = yield* studio.archiveChat(chatId);
          assert.isTrue(settled.ok);
          assert.isTrue(existsSync(path.join(worktree, "agent-output.md")));

          const info = yield* studio.inspectChatWorktree({ chatId });
          assert.isTrue(info.ok);
          if (!info.ok) return;
          assert.isTrue(info.data.hasWorktree);
          assert.strictEqual(info.data.branch, "feat/fix-the-scroll-jump");
          assert.strictEqual(info.data.codebaseName, "zeke-desktop");
          assert.strictEqual(info.data.modifiedCount, 2);
          assert.strictEqual(info.data.unpushedCount, 0);

          // Deleting the thread only keeps the worktree folder by default.
          const deleted = yield* studio.deleteChat(chatId);
          assert.isTrue(deleted.ok);
          if (deleted.ok) assert.isFalse(deleted.data.removedWorktree);
          assert.isTrue(existsSync(path.join(worktree, "agent-output.md")));
          assert.isFalse(harness.trashedPaths.some((trashed) => trashed.startsWith(repo)));
        }).pipe(Effect.provide(harness.layer));
      }),
    30_000,
  );

  it.effect.skipIf(gitBinary === null)(
    "never runs an unapproved setup, fails cleanly when setup fails, and refuses a missing worktree",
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
          const store = yield* StudioStore;
          const project = yield* studio.createProject({ name: "Payments" });
          assert.isTrue(project.ok);
          if (!project.ok) return;
          yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          const attached = yield* studio.attachProjectCodebase({
            projectId: project.data.projectId,
            rootPath: repo,
            setupCommand: "echo broke >&2; exit 3",
            setupApproved: true,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok);
          if (!attached.ok) return;
          const codebaseId = attached.data.codebaseId;

          const chat = yield* studio.createChat({ projectId: project.data.projectId, codebaseId });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatId = chat.data.chatId;
          const startRun = (clientRequestId: string) =>
            studio.startRun({
              chatId,
              clientRequestId,
              prompt: "Tidy the docs",
              target: makeBaseTarget({ fakeScenario: "normal" }),
            });
          const lastRun = Effect.gen(function* () {
            const page = yield* studio.getChatPage(chatId);
            return page.ok ? page.data.runs.at(-1) : undefined;
          });

          // A failing setup fails the run before the agent starts, and saves no worktree.
          assert.isTrue((yield* startRun("req-fail")).ok);
          yield* waitForEffect(
            () => lastRun.pipe(Effect.map((run) => run?.status === "failed")),
            15_000,
          );
          const failedRun = yield* lastRun;
          assert.strictEqual(failedRun?.errorCode, "worktree_setup_failed");
          assert.include(failedRun?.errorMessage ?? "", "Setup failed");
          assert.lengthOf(runs, 0);
          assert.isNull((yield* store.getChat(scopeA, chatId))?.worktreePath);

          // A changed command needs approving again: unapproved, it never runs.
          const unapproved = yield* studio.updateProjectCodebase({
            codebaseId,
            setupCommand: "touch should-not-run",
          });
          assert.isTrue(unapproved.ok);
          if (unapproved.ok) assert.isNull(unapproved.data.setupApprovedAt);
          assert.isTrue((yield* startRun("req-unapproved")).ok);
          yield* waitForEffect(() => Effect.sync(() => runs.length === 1), 15_000);
          const scopeDir = yield* scopeDirOf(scopeA);
          const worktree = path.join(scopeDir, "worktrees", chatId, codebaseId);
          assert.strictEqual(runs[0]!.workDir, worktree);
          assert.isFalse(existsSync(path.join(worktree, "should-not-run")));
          assert.strictEqual((yield* store.getChat(scopeA, chatId))?.worktreePath, worktree);
          yield* waitForEffect(() =>
            lastRun.pipe(Effect.map((run) => run?.status === "completed")),
          );

          // A saved worktree that went missing fails the run; it never falls back to `main`.
          renameSync(worktree, `${worktree}-moved`);
          assert.isTrue((yield* startRun("req-missing")).ok);
          yield* waitForEffect(
            () => lastRun.pipe(Effect.map((run) => run?.status === "failed")),
            15_000,
          );
          const missingRun = yield* lastRun;
          assert.strictEqual(missingRun?.errorCode, "worktree_missing");
          assert.include(missingRun?.errorMessage ?? "", "missing or moved");
          assert.lengthOf(runs, 1);
          assert.isFalse(existsSync(path.join(repo, "agent-output.md")));

          // Put back, it can be removed with the thread on an explicit choice.
          renameSync(`${worktree}-moved`, worktree);
          const removed = yield* studio.deleteChat(chatId, undefined, { removeWorktree: true });
          assert.isTrue(removed.ok);
          if (removed.ok) assert.isTrue(removed.data.removedWorktree);
          assert.isFalse(existsSync(worktree));
          assert.isTrue(existsSync(path.join(repo, "README.md")));
          assert.strictEqual(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
        }).pipe(Effect.provide(harness.layer));
      }),
    30_000,
  );

  it.effect.skipIf(gitBinary === null)(
    "never contacts the remote of a repository put in the trusted one's place",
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
          yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          const attached = yield* studio.attachProjectCodebase({
            projectId: null,
            rootPath: repo,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok);
          if (!attached.ok) return;
          const { codebaseId } = attached.data;
          // The same path now leads to another repository's Git folder.
          const stranger = makeGitRepo("stranger");
          const remote = makeRemoteHang(stranger, { add: true });
          renameSync(path.join(repo, ".git"), path.join(repo, ".git-before"));
          writeFileSync(path.join(repo, ".git"), `gitdir: ${path.join(stranger, ".git")}\n`);

          const chat = yield* studio.createChat({ codebaseId });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-1",
            prompt: "Tidy the docs",
            target: makeBaseTarget({ fakeScenario: "normal" }),
          });
          const lastRun = studio
            .getChatPage(chat.data.chatId)
            .pipe(Effect.map((page) => (page.ok ? page.data.runs.at(-1) : undefined)));
          yield* waitForEffect(
            () => lastRun.pipe(Effect.map((run) => run?.status === "failed")),
            15_000,
          );
          const run = yield* lastRun;
          assert.strictEqual(run?.errorCode, "codebase_changed");
          assert.include(run?.errorMessage ?? "", "moved since it was linked");
          assert.lengthOf(remote.calls(), 0);
          assert.lengthOf(runs, 0);
        }).pipe(Effect.provide(harness.layer));
      }),
    45_000,
  );

  it.live.skipIf(gitBinary === null)(
    "stops promptly while fetching without holding up another thread, then says what the next message started from",
    () =>
      Effect.gen(function* () {
        const runs: Array<AdapterRunInput> = [];
        const repo = makeGitRepo();
        const { bare, latest } = addRemoteAhead(repo);
        git(repo, "config", "user.name", "Zeke Test");
        git(repo, "config", "user.email", "test@example.invalid");
        git(repo, "config", "commit.gpgsign", "false");
        const harness = makeStudioHarness({
          adapters: () => [recordingAdapter(runs)],
          pickFolder: () => Effect.succeed(repo),
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          const attached = yield* studio.attachProjectCodebase({
            projectId: null,
            rootPath: repo,
            trustConfirmed: true,
          });
          assert.isTrue(attached.ok);
          if (!attached.ok) return;
          const { codebaseId } = attached.data;
          const chat = yield* studio.createChat({ codebaseId });
          const other = yield* studio.createChat({ codebaseId });
          assert.isTrue(chat.ok && other.ok);
          if (!chat.ok || !other.ok) return;
          const { chatId } = chat.data;
          const startRun = (inChatId: string, clientRequestId: string) =>
            studio.startRun({
              chatId: inChatId,
              clientRequestId,
              prompt: "Tidy the docs",
              target: makeBaseTarget({ fakeScenario: "normal" }),
            });
          const lastRunIs = (inChatId: string, status: string) =>
            waitForEffect(
              () =>
                studio
                  .getChatPage(inChatId)
                  .pipe(Effect.map((page) => page.ok && page.data.runs.at(-1)?.status === status)),
              15_000,
            );

          assert.isTrue((yield* startRun(other.data.chatId, "req-other")).ok);
          yield* lastRunIs(other.data.chatId, "completed");

          const remote = makeRemoteHang(repo);
          const stopped = yield* startRun(chatId, "req-stop");
          assert.isTrue(stopped.ok);
          if (!stopped.ok) return;
          yield* waitForEffect(() => Effect.sync(() => remote.calls().length === 1), 10_000);
          const { pid } = remote.calls()[0]!;
          const committed = yield* studio.commitChatChanges({
            chatId: other.data.chatId,
            message: "Tidy",
          });
          assert.isTrue(committed.ok);
          assert.isTrue(isRunning(pid));

          const stoppedAt = Date.now();
          yield* studio.cancelRun({ runId: stopped.data.run.runId });
          yield* lastRunIs(chatId, "cancelled");
          yield* waitForEffect(() => Effect.sync(() => !isRunning(pid)));
          assert.isBelow(Date.now() - stoppedAt, 5_000);
          assert.lengthOf(runs, 1);
          assert.isNull((yield* store.getChat(scopeA, chatId))?.worktreePath);

          git(repo, "remote", "set-url", "origin", bare);
          git(bare, "branch", "-m", "main", "trunk");
          git(bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
          const again = yield* startRun(chatId, "req-again");
          assert.isTrue(again.ok);
          if (!again.ok) return;
          yield* waitForEffect(() => Effect.sync(() => runs.length === 2), 15_000);
          assert.strictEqual(git(runs[1]!.workDir, "rev-parse", "HEAD"), latest);
          const events = yield* store.listRunEvents(scopeA, again.data.run.runId);
          assert.isTrue(
            events.some(
              ({ payload }) =>
                typeof payload === "object" &&
                payload !== null &&
                "title" in payload &&
                payload.title ===
                  "Created branch feat/tidy-the-docs-" +
                    chatId.replace(/[^a-z0-9]/giu, "").slice(0, 6) &&
                "detail" in payload &&
                payload.detail === "From the latest origin/trunk",
            ),
          );

          // Moving it to a project would leave its worktree behind.
          yield* lastRunIs(chatId, "completed");
          const project = yield* studio.createProject({ name: "Docs" });
          assert.isTrue(project.ok);
          if (!project.ok) return;
          const { projectId } = project.data;
          const moved = yield* studio.moveChatToProject({ chatId, projectId });
          assert.isFalse(moved.ok);
          if (!moved.ok) assert.strictEqual(moved.message, studioWorktreeBoundMessage);
        }).pipe(Effect.provide(harness.layer));
      }),
    45_000,
  );

  it.effect.skipIf(gitBinary === null)(
    "keeps a thread in its worktree, and cleans every worktree of an older thread that switched repos",
    () =>
      Effect.gen(function* () {
        const repoA = makeGitRepo("repo-a");
        const repoB = makeGitRepo("repo-b");
        const runs: Array<AdapterRunInput> = [];
        let nextPick = repoA;
        const harness = makeStudioHarness({
          adapters: () => [recordingAdapter(runs)],
          pickFolder: () => Effect.succeed(nextPick),
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const project = yield* studio.createProject({ name: "Multi-repo Switch" });
          assert.isTrue(project.ok);
          if (!project.ok) return;

          nextPick = repoA;
          yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          const attachedA = yield* studio.attachProjectCodebase({
            projectId: project.data.projectId,
            rootPath: repoA,
            trustConfirmed: true,
          });
          nextPick = repoB;
          yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          const attachedB = yield* studio.attachProjectCodebase({
            projectId: project.data.projectId,
            rootPath: repoB,
            trustConfirmed: true,
          });
          assert.isTrue(attachedA.ok && attachedB.ok);
          if (!attachedA.ok || !attachedB.ok) return;

          const chat = yield* studio.createChat({
            projectId: project.data.projectId,
            codebaseId: attachedA.data.codebaseId,
          });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const chatId = chat.data.chatId;

          const waitForRunComplete = (expectedCount: number) =>
            waitForEffect(
              () =>
                Effect.gen(function* () {
                  if (runs.length < expectedCount) return false;
                  const page = yield* studio.getChatPage(chatId);
                  return page.ok && page.data.runs.at(-1)?.status === "completed";
                }),
              15_000,
            );

          assert.isTrue(
            (yield* studio.startRun({
              chatId,
              clientRequestId: "req-repo-a",
              prompt: "Touch repo A",
              target: makeBaseTarget({ fakeScenario: "normal" }),
            })).ok,
          );
          yield* waitForRunComplete(1);

          const scopeDir = yield* scopeDirOf(scopeA);
          const worktreeA = path.join(scopeDir, "worktrees", chatId, attachedA.data.codebaseId);
          assert.strictEqual(runs[0]!.workDir, worktreeA);
          assert.isTrue(existsSync(worktreeA));
          // Leave an uncommitted change in Repo A before switching to Repo B.
          writeFileSync(path.join(worktreeA, "dirty-in-a.txt"), "unsaved work\n");

          for (const target of [
            { codebaseId: attachedB.data.codebaseId, executionMode: "worktree" as const },
            { codebaseId: null, executionMode: "project_only" as const },
          ]) {
            const switched = yield* studio.setChatExecutionTarget({ chatId, ...target });
            assert.isFalse(switched.ok);
            if (!switched.ok) assert.include(switched.message, "Start a new thread");
          }
          assert.strictEqual((yield* store.getChat(scopeA, chatId))?.worktreePath, worktreeA);

          // Zeke used to let a thread switch, leaving its first worktree behind.
          runStudioSqlForTests(
            harness.storageRoot,
            scopeA,
            "UPDATE chats SET codebase_id = ?, worktree_path = NULL, worktree_branch = NULL WHERE chat_id = ?",
            attachedB.data.codebaseId,
            chatId,
          );

          assert.isTrue(
            (yield* studio.startRun({
              chatId,
              clientRequestId: "req-repo-b",
              prompt: "Touch repo B",
              target: makeBaseTarget({ fakeScenario: "normal" }),
            })).ok,
          );
          yield* waitForRunComplete(2);

          const worktreeB = path.join(scopeDir, "worktrees", chatId, attachedB.data.codebaseId);
          assert.strictEqual(runs[1]!.workDir, worktreeB);
          assert.notStrictEqual(worktreeA, worktreeB);
          assert.isTrue(existsSync(worktreeA));
          assert.isTrue(existsSync(worktreeB));

          // Inspecting the thread before delete surfaces changes across ALL its worktrees,
          // including older Repo A even though the thread now points at Repo B.
          const inspected = yield* studio.inspectChatWorktree({ chatId });
          assert.isTrue(inspected.ok);
          if (inspected.ok) {
            assert.isTrue(inspected.data.hasWorktree);
            assert.strictEqual(inspected.data.worktreeCount, 2);
            assert.isAtLeast(inspected.data.modifiedCount, 2);
            assert.strictEqual(
              inspected.data.worktreePath,
              path.join(scopeDir, "worktrees", chatId),
            );
          }

          // Explicit delete with removeWorktree cleans both owned worktrees and the chat container.
          const removed = yield* studio.deleteChat(chatId, undefined, { removeWorktree: true });
          assert.isTrue(removed.ok);
          if (removed.ok) assert.isTrue(removed.data.removedWorktree);
          assert.isFalse(existsSync(worktreeA));
          assert.isFalse(existsSync(worktreeB));
          assert.isFalse(existsSync(path.join(scopeDir, "worktrees", chatId)));
          assert.isUndefined(yield* store.getChat(scopeA, chatId));
        }).pipe(Effect.provide(harness.layer));
      }),
    30_000,
  );
});
