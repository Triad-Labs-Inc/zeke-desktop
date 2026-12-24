import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { inspectStudioPrStatus, pushStudioBranch } from "../src/main/studio/studioPullRequests.ts";
import {
  makeStudioWorktreeBases,
  type StudioWorktreeBases,
} from "../src/main/studio/studioWorktreeBase.ts";
import {
  inspectWorktreeChanges,
  provisionChatWorktree,
} from "../src/main/studio/studioWorktrees.ts";
import {
  addRemoteAhead,
  codebaseFor,
  commitFile,
  git,
  gitBinary,
  isRunning,
  makeGitRepo,
  makeRemoteHang,
} from "./studioGitTestHelpers.ts";
import { cleanupTempDirs, makeTempDir, waitForEffect } from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

const resolveBase = (
  repo: string,
  savedDefaultBranch: string | null = "main",
  bases: StudioWorktreeBases = makeStudioWorktreeBases(),
) => bases.resolve({ git: gitBinary!, repoRoot: repo, repoKey: repo, savedDefaultBranch });

/** A thread's worktree made from what `resolveBase` answers, and its counts. */
const startThread = (repo: string, savedDefaultBranch: string | null = "main") =>
  Effect.gen(function* () {
    const { base, remoteDefaultBranch } = yield* resolveBase(repo, savedDefaultBranch);
    const defaultBranch = remoteDefaultBranch ?? savedDefaultBranch;
    const worktree = yield* provisionChatWorktree({
      git: gitBinary!,
      codebase: codebaseFor(repo),
      scopeDir: realpathSync.native(makeTempDir("zeke-worktree-scope-")),
      chatId: "chat-1",
      title: "Add notes",
      base,
    });
    const inspect = Effect.all({
      changes: inspectWorktreeChanges({
        git: gitBinary!,
        worktreePath: worktree.path,
        defaultBranch,
        branch: worktree.branch,
      }),
      pr: inspectStudioPrStatus({
        git: gitBinary!,
        gh: null,
        folder: worktree.path,
        baseBranch: defaultBranch,
      }),
    });
    return { base, worktree, inspect };
  });

describe.skipIf(gitBinary === null)("studioWorktreeBase: what a new worktree starts from", () => {
  it.effect("takes the remote's latest default branch, and counts only the thread's commits", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      const { latest } = addRemoteAhead(repo);
      // A mirror's refspec would write local branches on an ordinary fetch.
      git(repo, "config", "remote.origin.fetch", "+refs/*:refs/*");
      git(repo, "checkout", "--quiet", "-b", "my-work");
      const localMain = git(repo, "rev-parse", "refs/heads/main");
      const fetchHead = path.join(repo, ".git", "FETCH_HEAD");
      writeFileSync(fetchHead, "the person's own\n");

      const { base, worktree, inspect } = yield* startThread(repo);
      assert.strictEqual(git(worktree.path, "rev-parse", "HEAD"), latest);
      assert.strictEqual(base.label, "the latest origin/main");
      assert.strictEqual(git(repo, "rev-parse", "refs/heads/main"), localMain);
      assert.strictEqual(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "my-work");
      assert.strictEqual(git(repo, "status", "--porcelain"), "");
      assert.strictEqual(readFileSync(fetchHead, "utf8"), "the person's own\n");

      const before = yield* inspect;
      assert.deepStrictEqual(before.changes, {
        modifiedCount: 0,
        unpushedCount: 0,
        hasBranchlessCommits: false,
        couldNotCheck: false,
      });
      assert.strictEqual(before.pr.aheadCount, 0);
      assert.strictEqual(before.pr.behindCount, 0);
      // The branch must not follow `main`, or it would push and count against it.
      assert.isFalse(before.pr.hasUpstream);

      commitFile(worktree.path, "notes.md", "Add notes");
      const after = yield* inspect;
      assert.strictEqual(after.changes.unpushedCount, 1);
      assert.strictEqual(after.pr.aheadCount, 1);
    }),
  );

  it.effect(
    "follows a fork's own upstream for the base and counts, but still pushes to origin",
    () =>
      Effect.gen(function* () {
        const repo = makeGitRepo();
        const fork = addRemoteAhead(repo, "origin");
        const upstream = addRemoteAhead(repo, "upstream");
        git(repo, "config", "branch.main.remote", "upstream");

        const { base, worktree, inspect } = yield* startThread(repo);
        assert.strictEqual(base.label, "the latest upstream/main");
        assert.strictEqual(git(worktree.path, "rev-parse", "HEAD"), upstream.latest);
        // The fork's own `main` is elsewhere; counting against it would show others' commits.
        git(repo, "fetch", "--quiet", "origin");
        assert.strictEqual(git(repo, "rev-parse", "refs/remotes/origin/main"), fork.latest);
        commitFile(worktree.path, "notes.md", "Add notes");
        const { changes, pr } = yield* inspect;
        assert.strictEqual(changes.unpushedCount, 1);
        assert.deepStrictEqual([pr.aheadCount, pr.behindCount], [1, 0]);
        const pushed = yield* pushStudioBranch({
          git: gitBinary!,
          folder: worktree.path,
          baseBranch: "main",
        });
        assert.strictEqual(pushed.remote, "origin");

        // A remote the config names but the repository lacks doesn't count.
        git(repo, "config", "branch.main.remote", "gone");
        assert.strictEqual((yield* resolveBase(repo)).base.label, "the latest origin/main");
        // Two that nothing tells apart name none; the only one left does.
        git(repo, "remote", "rename", "origin", "fork");
        assert.strictEqual((yield* resolveBase(repo)).base.label, "local main");
        git(repo, "remote", "remove", "fork");
        assert.strictEqual((yield* resolveBase(repo)).base.label, "the latest upstream/main");
      }),
  );

  it.effect("asks the remote for its default branch when the saved one is wrong or unknown", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      const { bare, latest } = addRemoteAhead(repo);
      git(repo, "checkout", "--quiet", "-b", "my-work");
      git(repo, "push", "--quiet", "origin", "my-work");
      for (const saved of ["my-work", null]) {
        const found = yield* resolveBase(repo, saved);
        assert.strictEqual(found.remoteDefaultBranch, "main");
        assert.strictEqual(found.base.label, "the latest origin/main");
        assert.strictEqual(git(repo, "rev-parse", found.base.ref), latest);
      }

      git(bare, "branch", "-m", "main", "trunk");
      git(bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
      const renamed = yield* resolveBase(repo);
      assert.strictEqual(renamed.remoteDefaultBranch, "trunk");
      assert.strictEqual(renamed.base.label, "the latest origin/trunk");

      // The remote names a branch it doesn't have, so only the saved one is left to try.
      git(bare, "symbolic-ref", "HEAD", "refs/heads/nowhere");
      const saved = yield* resolveBase(repo, "trunk");
      assert.isNull(saved.remoteDefaultBranch);
      assert.strictEqual(saved.base.label, "the latest origin/trunk");
      const missing = yield* resolveBase(repo, "main");
      assert.strictEqual(missing.base.label, "local main, because fetching from origin failed");
    }),
  );

  it.effect("falls back to the local branch, then the last known remote one, then HEAD", () =>
    Effect.gen(function* () {
      const alone = makeGitRepo();
      assert.strictEqual((yield* resolveBase(alone)).base.label, "local main");
      assert.deepStrictEqual((yield* resolveBase(alone, null)).base, {
        ref: "HEAD",
        label: "this folder's current commit",
      });

      const repo = makeGitRepo();
      const { bare, latest } = addRemoteAhead(repo);
      git(repo, "fetch", "--quiet", "origin");
      const unpushed = commitFile(repo, "local.md", "Not pushed yet");
      git(repo, "remote", "set-url", "origin", `${bare}-gone`);
      const { base, worktree, inspect } = yield* startThread(repo);
      assert.strictEqual(base.label, "local main, because fetching from origin failed");
      assert.strictEqual(git(worktree.path, "rev-parse", "HEAD"), unpushed);
      assert.strictEqual((yield* inspect).changes.unpushedCount, 0);

      git(repo, "checkout", "--quiet", "-b", "my-work");
      git(repo, "branch", "-D", "main");
      const known = yield* resolveBase(repo);
      assert.strictEqual(
        known.base.label,
        "the last known origin/main, because fetching from origin failed",
      );
      assert.strictEqual(git(repo, "rev-parse", known.base.ref), latest);
    }),
  );

  it.effect("shares one fetch between threads, which outlives one that stops waiting", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      addRemoteAhead(repo);
      const remote = makeRemoteHang(repo);
      const patient = makeStudioWorktreeBases();
      const first = yield* Effect.forkChild(resolveBase(repo, "main", patient));
      yield* waitForEffect(() => Effect.sync(() => remote.calls().length === 1));
      const second = yield* Effect.forkChild(resolveBase(repo, "main", patient));
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 200)));
      const [waiting] = remote.calls();
      assert.lengthOf(remote.calls(), 1);
      assert.strictEqual(waiting?.terminalPrompt, "0");
      assert.strictEqual(waiting?.askpass, "never");

      const stoppedAt = Date.now();
      yield* Fiber.interrupt(first);
      assert.isTrue(isRunning(waiting!.pid));
      yield* Fiber.interrupt(second);
      assert.isFalse(isRunning(waiting!.pid));
      assert.isBelow(Date.now() - stoppedAt, 5_000);

      // Both are answered by the one that ran out of time.
      const bases = makeStudioWorktreeBases({ timeoutMillis: 1_000 });
      const answers = yield* Effect.all(
        [resolveBase(repo, "main", bases), resolveBase(repo, "main", bases)],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(
        answers.map(({ base }) => base.label),
        Array.from({ length: 2 }, () => "local main, because fetching from origin took too long"),
      );
      assert.lengthOf(remote.calls(), 2);
    }),
  );
});

const inspectDetached = (worktreePath: string, defaultBranch: string | null) =>
  inspectWorktreeChanges({ git: gitBinary!, worktreePath, defaultBranch, branch: null });

describe.skipIf(gitBinary === null)("inspectWorktreeChanges: work that could be lost", () => {
  it.effect("finds commits on a detached HEAD, and says when Git can't tell", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      git(repo, "checkout", "--quiet", "--detach");
      commitFile(repo, "loose.md", "On no branch");
      assert.deepStrictEqual(yield* inspectDetached(repo, "main"), {
        modifiedCount: 0,
        unpushedCount: 1,
        hasBranchlessCommits: true,
        couldNotCheck: false,
      });
      // Without a known default branch it counts too much rather than nothing.
      assert.strictEqual((yield* inspectDetached(repo, null)).unpushedCount, 2);
      const unreadable = yield* inspectDetached(makeTempDir("zeke-not-a-repo-"), "main");
      assert.isTrue(unreadable.couldNotCheck);
    }),
  );
});
