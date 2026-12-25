import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { isGitRefName } from "../src/main/studio/studioGitRemotes.ts";
import { inspectStudioPrStatus, pushStudioBranch } from "../src/main/studio/studioPullRequests.ts";
import {
  makeStudioWorktreeBases,
  type SavedDefault,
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
  savedRemote: string | null = null,
) =>
  bases.resolve({
    git: gitBinary!,
    repoRoot: repo,
    repoKey: repo,
    savedDefaultBranch,
    savedRemote,
  });

/** What the next thread resolves, once what an earlier one learned was saved. */
const resolveNext = (repo: string, saved: SavedDefault | null) =>
  resolveBase(repo, saved?.branch, undefined, saved?.remote);

/** A thread's worktree made from what `resolveBase` answers, and its counts. */
const startThread = (repo: string, savedDefaultBranch: string | null = "main") =>
  Effect.gen(function* () {
    const { base, remoteDefault } = yield* resolveBase(repo, savedDefaultBranch);
    const defaultBranch = remoteDefault?.branch ?? savedDefaultBranch;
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
        baseRemote: remoteDefault?.remote ?? null,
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
        assert.strictEqual(found.remoteDefault?.branch, "main");
        assert.strictEqual(found.base.label, "the latest origin/main");
        assert.strictEqual(git(repo, "rev-parse", found.base.ref), latest);
      }

      git(bare, "branch", "-m", "main", "trunk");
      git(bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
      const renamed = yield* resolveBase(repo);
      assert.strictEqual(renamed.remoteDefault?.branch, "trunk");
      assert.strictEqual(renamed.base.label, "the latest origin/trunk");

      // The remote names a branch it doesn't have, so only the saved one is left to try.
      git(bare, "symbolic-ref", "HEAD", "refs/heads/nowhere");
      const saved = yield* resolveBase(repo, "trunk");
      assert.isNull(saved.remoteDefault);
      assert.strictEqual(saved.base.label, "the latest origin/trunk");
      const missing = yield* resolveBase(repo, "main");
      assert.strictEqual(missing.base.label, "local main, because fetching from origin failed");
    }),
  );

  it.effect("stays on the remote that renamed its default branch, for every thread after", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      const fork = addRemoteAhead(repo, "origin");
      const upstream = addRemoteAhead(repo, "upstream");
      git(repo, "config", "branch.main.remote", "upstream");
      git(upstream.bare, "branch", "-m", "main", "trunk");
      git(upstream.bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
      // The fork has a `trunk` of its own, already fetched, so refs alone can't tell them apart.
      git(repo, "push", "--quiet", "origin", "main:refs/heads/trunk");
      git(repo, "fetch", "--quiet", "origin");

      const { base, worktree, inspect } = yield* startThread(repo);
      assert.strictEqual(base.label, "the latest upstream/trunk");
      assert.strictEqual(git(worktree.path, "rev-parse", "HEAD"), upstream.latest);
      const { pr } = yield* inspect;
      assert.deepStrictEqual([pr.baseBranch, pr.aheadCount, pr.behindCount], ["trunk", 0, 0]);

      const first = yield* resolveBase(repo);
      assert.deepStrictEqual(first.remoteDefault, { branch: "trunk", remote: "upstream" });
      const second = yield* resolveNext(repo, first.remoteDefault);
      assert.strictEqual(second.base.label, "the latest upstream/trunk");
      git(repo, "remote", "set-url", "upstream", `${upstream.bare}-gone`);
      const offline = yield* resolveNext(repo, second.remoteDefault ?? first.remoteDefault);
      assert.strictEqual(
        offline.base.label,
        "the last known upstream/trunk, because fetching from upstream failed",
      );

      // Config that names the saved branch does move it, and so does removing the saved remote.
      git(fork.bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
      git(repo, "config", "branch.trunk.remote", "origin");
      const moved = yield* resolveNext(repo, first.remoteDefault);
      assert.strictEqual(moved.remoteDefault?.remote, "origin");
      git(repo, "config", "--unset", "branch.trunk.remote");
      git(repo, "remote", "remove", "upstream");
      const removed = yield* resolveNext(repo, first.remoteDefault);
      assert.strictEqual(removed.base.label, "the latest origin/trunk");
    }),
  );

  it.effect("saves only what the remote it asked says, whatever config the new branch has", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      const origin = addRemoteAhead(repo, "origin");
      const upstream = addRemoteAhead(repo, "upstream");
      git(origin.bare, "branch", "-m", "main", "trunk");
      git(origin.bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
      git(repo, "push", "--quiet", "upstream", "main:refs/heads/trunk");
      git(repo, "branch", "trunk", "main");
      git(repo, "config", "branch.trunk.remote", "upstream");
      git(repo, "remote", "set-url", "upstream", `${upstream.bare}-gone`);
      const learned = yield* resolveBase(repo);
      assert.strictEqual(learned.base.label, "the latest origin/trunk");
      assert.deepStrictEqual(learned.remoteDefault, { branch: "trunk", remote: "origin" });

      // The next thread asks `upstream`, as config says, and saves nothing until that answers.
      const next = yield* resolveNext(repo, learned.remoteDefault);
      assert.isNull(next.remoteDefault);
      git(repo, "remote", "set-url", "upstream", upstream.bare);
      const answered = yield* resolveNext(repo, learned.remoteDefault);
      assert.deepStrictEqual(answered.remoteDefault, { branch: "main", remote: "upstream" });
    }),
  );

  it.effect("learns a new default branch only once there is a copy of it to start from", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      const { bare, latest } = addRemoteAhead(repo);
      git(repo, "fetch", "--quiet", "origin");
      git(repo, "checkout", "--quiet", "-b", "my-work");
      commitFile(repo, "mine.md", "Unrelated work");
      git(repo, "branch", "-D", "main");
      git(bare, "branch", "-m", "main", "trunk");
      git(bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
      // The remote still answers, but the branch can't be written here.
      const blocker = path.join(repo, ".git", "refs", "remotes", "origin", "trunk.lock");
      writeFileSync(blocker, "");
      const failed = yield* resolveBase(repo);
      assert.isNull(failed.remoteDefault);
      const lastKnown = "the last known origin/main, because fetching from origin failed";
      assert.strictEqual(failed.base.label, lastKnown);

      git(repo, "remote", "set-url", "origin", `${bare}-gone`);
      assert.strictEqual((yield* resolveNext(repo, failed.remoteDefault)).base.label, lastKnown);

      rmSync(blocker);
      git(repo, "remote", "set-url", "origin", bare);
      const online = yield* resolveNext(repo, failed.remoteDefault);
      assert.deepStrictEqual(online.remoteDefault, { branch: "trunk", remote: "origin" });
      assert.strictEqual(git(repo, "rev-parse", online.base.ref), latest);
    }),
  );

  it.effect(
    "takes a default branch named in any alphabet, and never passes an old one off as it",
    () =>
      Effect.gen(function* () {
        const repo = makeGitRepo();
        const { bare, latest } = addRemoteAhead(repo);
        const name = "développement/été#1";
        git(bare, "branch", "-m", "main", name);
        git(bare, "branch", "main", `${latest}~1`);
        git(bare, "symbolic-ref", "HEAD", `refs/heads/${name}`);

        const { base, worktree, inspect } = yield* startThread(repo);
        assert.strictEqual(base.label, `the latest origin/${name}`);
        assert.strictEqual(git(worktree.path, "rev-parse", "HEAD"), latest);
        commitFile(worktree.path, "notes.md", "Add notes");
        const { changes, pr } = yield* inspect;
        assert.strictEqual(changes.unpushedCount, 1);
        assert.deepStrictEqual([pr.baseBranch, pr.aheadCount, pr.behindCount], [name, 1, 0]);

        git(bare, "update-ref", "refs/heads/-flag", latest);
        git(bare, "symbolic-ref", "HEAD", "refs/heads/-flag");
        const unusable = yield* resolveBase(repo);
        assert.isNull(unusable.remoteDefault);
        assert.strictEqual(unusable.base.label, "local main, because fetching from origin failed");
      }),
  );

  it.effect("agrees with Git on which names are allowed", () =>
    Effect.sync(() => {
      const repo = makeGitRepo();
      const names = [
        "main",
        "développement",
        "feature/日本語",
        "a#b",
        "release/1.2",
        "a{b}",
        "a@b",
        "été(1)",
        "a\u00a0b",
        "a..b",
        "a b",
        "a~b",
        "a^b",
        "a:b",
        "a?b",
        "a*b",
        "a[b",
        "a\\b",
        "a@{b",
        "a.",
        "a.lock",
        "a.lock/b",
        "a/.b",
        "/a",
        "a/",
        "a//b",
        "a\u0001b",
        "a\u007fb",
        "-a",
        "HEAD",
      ];
      const allowedByGit = (name: string): boolean => {
        try {
          git(repo, "check-ref-format", "--branch", name);
          return true;
        } catch {
          return false;
        }
      };
      assert.deepStrictEqual(names.filter(isGitRefName), names.filter(allowedByGit));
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

describe.skipIf(gitBinary === null)("studioWorktreeBase: attached more than once", () => {
  it.effect("gives each attachment its own remote's answer, asked at the same time", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      addRemoteAhead(repo, "origin");
      addRemoteAhead(repo, "upstream");
      const bases = makeStudioWorktreeBases();
      const answers = yield* Effect.all(
        ["origin", "upstream"].map((remote) => resolveBase(repo, "main", bases, remote)),
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(
        answers.map(({ base, remoteDefault }) => [base.label, remoteDefault]),
        ["origin", "upstream"].map((remote) => [
          `the latest ${remote}/main`,
          { branch: "main", remote },
        ]),
      );
    }),
  );

  it.effect("fetches one branch from two threads at once without either failing", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      const { bare } = addRemoteAhead(repo);
      const teammate = path.join(path.dirname(repo), "teammate-origin");
      git(bare, "branch", "-m", "main", "trunk");
      git(bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
      const bases = makeStudioWorktreeBases();
      for (let round = 0; round < 6; round += 1) {
        const latest = commitFile(teammate, `round-${round}.md`, `Round ${round}`);
        git(teammate, "push", "--quiet", "origin", "HEAD:trunk");
        const answers = yield* Effect.all(
          ["main", "trunk", null].map((saved) => resolveBase(repo, saved, bases)),
          { concurrency: "unbounded" },
        );
        for (const { base } of answers) {
          assert.strictEqual(base.label, "the latest origin/trunk");
        }
        assert.strictEqual(git(repo, "rev-parse", "refs/remotes/origin/trunk"), latest);
      }

      // Git refuses a write that another fetch got to first: once, deterministically.
      const flag = path.join(path.dirname(repo), "refused");
      const racingGit = path.join(path.dirname(repo), "racing-git");
      writeFileSync(
        racingGit,
        `#!/bin/sh\ncase " $* " in *" fetch "*) if [ ! -f '${flag}' ]; then touch '${flag}'; echo "error: cannot lock ref" >&2; exit 1; fi;; esac\nexec '${gitBinary}' "$@"\n`,
      );
      chmodSync(racingGit, 0o755);
      const raced = yield* bases.resolve({
        git: racingGit,
        repoRoot: repo,
        repoKey: repo,
        savedDefaultBranch: "main",
        savedRemote: null,
      });
      assert.isTrue(existsSync(flag));
      assert.strictEqual(raced.base.label, "the latest origin/trunk");
    }),
  );
});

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
