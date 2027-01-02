import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { inspectStudioPrStatus } from "../src/main/studio/studioPullRequests.ts";
import {
  hasWorktreeBase,
  isGitRefName,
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
  defaultBranch: string | null = "main",
  bases: StudioWorktreeBases = makeStudioWorktreeBases(),
) => bases.resolve({ git: gitBinary!, repoRoot: repo, repoKey: repo, defaultBranch });

const has = (repoRoot: string, defaultBranch: string | null = "main") =>
  hasWorktreeBase({ git: gitBinary!, repoRoot, defaultBranch });

/** A thread's worktree made from what `resolveBase` answers, and its counts. */
const startThread = (repo: string) =>
  Effect.gen(function* () {
    const base = yield* resolveBase(repo);
    const worktree = yield* provisionChatWorktree({
      git: gitBinary!,
      codebase: codebaseFor(repo),
      scopeDir: realpathSync.native(makeTempDir("zeke-worktree-scope-")),
      chatId: "chat-1",
      title: "Add notes",
      baseRef: base.ref,
    });
    const inspect = Effect.all({
      changes: inspectWorktreeChanges({
        git: gitBinary!,
        worktreePath: worktree.path,
        defaultBranch: "main",
        branch: worktree.branch,
      }),
      pr: inspectStudioPrStatus({
        git: gitBinary!,
        gh: null,
        folder: worktree.path,
        baseBranch: "main",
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
    "starts from a fork's upstream, renamed default branch or not, with nothing to push",
    () =>
      Effect.gen(function* () {
        const repo = makeGitRepo();
        addRemoteAhead(repo, "origin");
        const upstream = addRemoteAhead(repo, "upstream");
        git(repo, "fetch", "--quiet", "origin");
        git(repo, "config", "branch.main.remote", "upstream");
        for (const name of ["main", "trunk"]) {
          if (name === "trunk") {
            git(upstream.bare, "branch", "-m", "main", "trunk");
            git(upstream.bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
          }
          const { base, worktree, inspect } = yield* startThread(repo);
          assert.strictEqual(base.label, `the latest upstream/${name}`);
          assert.strictEqual(git(worktree.path, "rev-parse", "HEAD"), upstream.latest);
          const untouched = yield* inspect;
          assert.strictEqual(untouched.changes.unpushedCount, 0);
          assert.deepStrictEqual([untouched.pr.aheadCount, untouched.pr.behindCount], [0, 0]);
          commitFile(worktree.path, "notes.md", "Add notes");
          const changed = yield* inspect;
          assert.strictEqual(changed.changes.unpushedCount, 1);
          assert.strictEqual(changed.pr.aheadCount, 1);
        }

        // A remote the config names but the repository lacks doesn't count.
        git(repo, "config", "branch.main.remote", "gone");
        assert.strictEqual((yield* resolveBase(repo)).label, "the latest origin/main");
        // Two that nothing tells apart name none; the only one left does.
        git(repo, "remote", "rename", "origin", "fork");
        assert.strictEqual((yield* resolveBase(repo)).label, "local main");
        git(repo, "remote", "remove", "fork");
        assert.strictEqual((yield* resolveBase(repo)).label, "the latest upstream/trunk");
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
        assert.strictEqual(found.label, "the latest origin/main");
        assert.strictEqual(git(repo, "rev-parse", found.ref), latest);
      }

      git(bare, "branch", "-m", "main", "trunk");
      git(bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
      const renamed = yield* resolveBase(repo);
      assert.strictEqual(renamed.label, "the latest origin/trunk");

      // The remote names a branch it doesn't have, so only the saved one is left to try.
      git(bare, "symbolic-ref", "HEAD", "refs/heads/nowhere");
      const saved = yield* resolveBase(repo, "trunk");
      assert.strictEqual(saved.label, "the latest origin/trunk");
      const missing = yield* resolveBase(repo, "main");
      assert.strictEqual(missing.label, "local main, because fetching from origin failed");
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

        const { base, worktree } = yield* startThread(repo);
        assert.strictEqual(base.label, `the latest origin/${name}`);
        assert.strictEqual(git(worktree.path, "rev-parse", "HEAD"), latest);
        git(bare, "update-ref", "refs/heads/-flag", latest);
        git(bare, "symbolic-ref", "HEAD", "refs/heads/-flag");
        const unusable = yield* resolveBase(repo);
        assert.strictEqual(unusable.label, "local main, because fetching from origin failed");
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
      assert.strictEqual((yield* resolveBase(alone)).label, "local main");
      assert.deepStrictEqual(yield* resolveBase(alone, null), {
        ref: "HEAD",
        label: "this folder's current commit",
        isClean: false,
      });

      const repo = makeGitRepo();
      const { bare, latest } = addRemoteAhead(repo);
      git(repo, "fetch", "--quiet", "origin");
      const unpushed = commitFile(repo, "local.md", "Not pushed yet");
      git(repo, "remote", "set-url", "origin", `${bare}-gone`);
      const { base, worktree, inspect } = yield* startThread(repo);
      assert.strictEqual(base.label, "local main, because fetching from origin failed");
      assert.strictEqual(git(worktree.path, "rev-parse", "HEAD"), unpushed);
      // On no remote, so it would go up with the thread's own work.
      assert.strictEqual((yield* inspect).changes.unpushedCount, 1);

      git(repo, "checkout", "--quiet", "-b", "my-work");
      git(repo, "branch", "-D", "main");
      const known = yield* resolveBase(repo);
      assert.strictEqual(
        known.label,
        "the last known origin/main, because fetching from origin failed",
      );
      assert.strictEqual(git(repo, "rev-parse", known.ref), latest);
    }),
  );

  it.effect("shares one fetch between threads, which outlives one that stops waiting", () =>
    Effect.gen(function* () {
      const repo = makeGitRepo();
      addRemoteAhead(repo);
      const remote = makeRemoteHang(repo);
      let joined = 0;
      const patient = makeStudioWorktreeBases({
        onJoin: () => {
          joined += 1;
        },
      });
      const first = yield* Effect.forkChild(resolveBase(repo, "main", patient));
      yield* waitForEffect(() => Effect.sync(() => remote.calls().length === 1));
      const second = yield* Effect.forkChild(resolveBase(repo, "main", patient));
      yield* waitForEffect(() => Effect.sync(() => joined === 1));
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
        answers.map(({ label }) => label),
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
      git(repo, "config", "branch.dev.remote", "upstream");
      const bases = makeStudioWorktreeBases();
      const answers = yield* Effect.all(
        ["main", "dev"].map((saved) => resolveBase(repo, saved, bases)),
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(
        answers.map(({ label }) => label),
        ["the latest origin/main", "the latest upstream/main"],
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
        for (const { label } of answers) {
          assert.strictEqual(label, "the latest origin/trunk");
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
        defaultBranch: "main",
      });
      assert.isTrue(existsSync(flag));
      assert.strictEqual(raced.label, "the latest origin/trunk");
    }),
  );

  it.effect("knows whether there is a commit to start from, on this computer or the remote's", () =>
    Effect.gen(function* () {
      const parent = makeTempDir("zeke-worktree-empty-");
      const bare = path.join(parent, "site.git");
      const clone = path.join(parent, "site");
      git(parent, "init", "--quiet", "--bare", "--initial-branch=main", bare);
      git(parent, "clone", "--quiet", bare, clone);
      assert.isFalse(yield* has(clone));
      assert.isFalse(yield* has(clone, null));

      // Somebody else pushes the first commit, which this clone has yet to hear of.
      const other = makeGitRepo("other");
      git(other, "push", "--quiet", bare, "main");
      assert.strictEqual(git(clone, "for-each-ref"), "");
      assert.isTrue(yield* has(clone));
      assert.isTrue(yield* has(clone, null));
      const { ref } = yield* resolveBase(clone, null);
      assert.strictEqual(git(clone, "rev-parse", ref), git(other, "rev-parse", "HEAD"));

      // A checkout of a single tag is on no branch and has none.
      git(other, "tag", "v1");
      git(other, "checkout", "--quiet", "--detach", "v1");
      git(other, "branch", "--quiet", "-D", "main");
      assert.isTrue(yield* has(other, null));

      const alone = path.join(parent, "alone");
      git(parent, "init", "--quiet", "--initial-branch=main", alone);
      assert.isFalse(yield* has(alone));
      git(alone, "remote", "add", "origin", path.join(parent, "nowhere.git"));
      assert.strictEqual(yield* has(alone), "unknown");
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
      // Nor when that branch was renamed after the repository was attached.
      git(repo, "branch", "--move", "main", "trunk");
      const renamed = yield* inspectDetached(repo, "main");
      assert.strictEqual(renamed.unpushedCount, 2);
      assert.isFalse(renamed.couldNotCheck);
      const unreadable = yield* inspectDetached(makeTempDir("zeke-not-a-repo-"), "main");
      assert.isTrue(unreadable.couldNotCheck);
    }),
  );
});
