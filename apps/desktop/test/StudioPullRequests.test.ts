import { assert, describe, it } from "@effect/vitest";
import { studioStaleMergeMessage } from "@zeke/shared/studioPrLoop";
import { Effect, Exit, Option } from "effect";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { resolveGitBinary } from "../src/main/studio/studioCodebases.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { runStudioGitCommand } from "../src/main/studio/studioGitCommand.ts";
import { StudioGitError } from "../src/main/studio/studioGitDiff.ts";
import {
  commitStudioChanges,
  createStudioPr,
  inspectStudioPrStatus,
  mergeStudioPr,
  parsePrChecks,
  pushStudioBranch,
} from "../src/main/studio/studioPullRequests.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const gitBinary = await Effect.runPromise(resolveGitBinary());

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync(
    gitBinary!,
    ["-c", "user.name=Zeke Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();

/** A checkout on `main` with one commit and a local bare `origin`, set up to commit. */
const makeRepoWithRemote = (options: { readonly remote?: boolean } = {}) => {
  const parent = makeTempDir("zeke-pr-repo-");
  const repo = path.join(parent, "repo");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main");
  git(repo, "config", "user.name", "Zeke Test");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(repo, "README.md"), "# Repo\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "--quiet", "-m", "Initial commit");
  const remote = path.join(parent, "origin.git");
  if (options.remote !== false) {
    git(parent, "init", "--quiet", "--bare", "origin.git");
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "--quiet", "origin", "main");
  }
  return { repo: realpathSync.native(repo), remote };
};

/** Copies saved with no known content, as in a repo that also has it publicly. */
const copiesAt = (paths: ReadonlyArray<string>, startCommit: string | null = null) => ({
  files: paths.map((file) => ({ path: file, blobId: "", sizeBytes: 0 })),
  startCommit,
});

/** A stand-in `gh`: answers from files in its folder and records what it was asked. */
const makeFakeGh = () => {
  const dir = realpathSync.native(makeTempDir("zeke-fake-gh-"));
  const script = path.join(dir, "gh");
  writeFileSync(
    script,
    `#!/bin/sh
dir="${dir}"
printf '%s\\n' "$*" >> "$dir/calls.log"
case "$1 $2" in
  "auth status")
    if [ -f "$dir/auth-fail" ]; then echo "You are not logged into any GitHub hosts." >&2; exit 1; fi
    exit 0;;
  "pr view")
    if [ -f "$dir/pr.json" ]; then cat "$dir/pr.json"; exit 0; fi
    echo "no pull requests found for branch" >&2; exit 1;;
  "pr create")
    for a in "$@"; do printf '%s\\n' "$a"; done > "$dir/create-args"
    cat > "$dir/create-body"
    echo "https://github.com/example/repo/pull/7"; exit 0;;
  "pr merge")
    for a in "$@"; do printf '%s\\n' "$a"; done > "$dir/merge-args"; exit 0;;
esac
if [ "$1" = "api" ]; then
  if [ -f "$dir/inline.json" ]; then cat "$dir/inline.json"; else echo "[]"; fi
  exit 0
fi
exit 1
`,
  );
  chmodSync(script, 0o755);
  const read = (name: string) =>
    existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), "utf8") : null;
  return {
    gh: script,
    dir,
    setPr: (pr: unknown) => writeFileSync(path.join(dir, "pr.json"), JSON.stringify(pr)),
    setInline: (inline: unknown) =>
      writeFileSync(path.join(dir, "inline.json"), JSON.stringify(inline)),
    signOut: () => writeFileSync(path.join(dir, "auth-fail"), ""),
    read,
    calls: () => (read("calls.log") ?? "").split("\n").filter((line) => line.length > 0),
  };
};

const failureOf = <A>(exit: Exit.Exit<A, StudioGitError>): StudioGitError | null =>
  Option.getOrNull(Exit.findErrorOption(exit));

const samplePr = (headSha: string, headRefName = "feat/scroll") => ({
  number: 7,
  headRefName,
  title: "Fix the scroll jump",
  url: "https://github.com/example/repo/pull/7",
  state: "OPEN",
  isDraft: false,
  headRefOid: headSha,
  mergeable: "MERGEABLE",
  statusCheckRollup: [
    {
      __typename: "CheckRun",
      name: "check",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      detailsUrl: "https://ci/1",
    },
    {
      __typename: "CheckRun",
      name: "typecheck",
      status: "COMPLETED",
      conclusion: "FAILURE",
      detailsUrl: "https://ci/2",
    },
    { __typename: "CheckRun", name: "build", status: "IN_PROGRESS", conclusion: "" },
    { __typename: "CheckRun", name: "deploy", status: "COMPLETED", conclusion: "SKIPPED" },
    { __typename: "StatusContext", context: "Greptile", state: "PENDING", targetUrl: null },
  ],
  comments: [
    {
      id: "c1",
      author: { login: "greptile-apps" },
      body: "Summary: two issues found.",
      createdAt: "2026-01-02T00:00:00Z",
      url: "https://github.com/example/repo/pull/7#c1",
    },
  ],
  reviews: [
    {
      id: "r1",
      author: { login: "maintainer" },
      body: "",
      state: "APPROVED",
      submittedAt: "2026-01-03T00:00:00Z",
    },
    {
      id: "r2",
      author: { login: "maintainer" },
      body: "Please rename this.",
      state: "COMMENTED",
      submittedAt: "2026-01-04T00:00:00Z",
    },
  ],
});

describe("studioPullRequests: parsing gh output", () => {
  it("maps check runs and commit statuses to passed, failed, pending, and skipped", () => {
    const checks = parsePrChecks(samplePr("abc1234").statusCheckRollup);
    assert.deepStrictEqual(
      checks.map((check) => [check.name, check.status]),
      [
        ["check", "passed"],
        ["typecheck", "failed"],
        ["build", "pending"],
        ["deploy", "skipped"],
        ["Greptile", "pending"],
      ],
    );
    assert.deepStrictEqual(parsePrChecks("nope"), []);
  });
});

describe.skipIf(gitBinary === null)("studioPullRequests: real Git, fake gh", () => {
  it.effect("commits with any message as text, then pushes the feature branch", () =>
    Effect.gen(function* () {
      const { repo, remote } = makeRepoWithRemote();
      git(repo, "checkout", "--quiet", "-b", "feat/scroll");
      writeFileSync(path.join(repo, "notes.md"), "notes\n");
      const message = 'Fix "scroll" `jump`; $(touch pwned) && echo hi';
      const committed = yield* commitStudioChanges({ git: gitBinary!, folder: repo, message });
      assert.strictEqual(committed.branch, "feat/scroll");
      assert.strictEqual(git(repo, "log", "-1", "--format=%B"), message);
      assert.isFalse(existsSync(path.join(repo, "pwned")));
      assert.strictEqual(git(repo, "status", "--porcelain"), "");

      const nothing = failureOf(
        yield* Effect.exit(commitStudioChanges({ git: gitBinary!, folder: repo, message: "x" })),
      );
      assert.strictEqual(nothing?.code, "nothing_to_commit");

      const pushed = yield* pushStudioBranch({ git: gitBinary!, folder: repo, baseBranch: "main" });
      assert.deepStrictEqual(pushed, { branch: "feat/scroll", remote: "origin" });
      assert.strictEqual(
        git(remote, "rev-parse", "refs/heads/feat/scroll"),
        git(repo, "rev-parse", "HEAD"),
      );

      // Without gh, status still reads the branch and says why PRs aren't here.
      const status = yield* inspectStudioPrStatus({
        git: gitBinary!,
        gh: null,
        folder: repo,
        baseBranch: "main",
      });
      assert.isFalse(status.available);
      assert.strictEqual(status.unavailableReason, "no_gh");
      assert.strictEqual(status.branch, "feat/scroll");
      assert.isTrue(status.hasUpstream);
      assert.strictEqual(status.aheadCount, 0);
      assert.isFalse(status.hasUncommittedChanges);
    }),
  );

  it.effect("refuses to push or open a PR from the default branch", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      const fake = makeFakeGh();
      const push = failureOf(
        yield* Effect.exit(pushStudioBranch({ git: gitBinary!, folder: repo, baseBranch: "main" })),
      );
      assert.strictEqual(push?.code, "default_branch");
      const pr = failureOf(
        yield* Effect.exit(
          createStudioPr({
            git: gitBinary!,
            gh: fake.gh,
            folder: repo,
            defaultBranch: "main",
            baseBranch: null,
            title: "Nope",
            body: "",
            push: Effect.die("never pushes"),
          }),
        ),
      );
      assert.strictEqual(pr?.code, "default_branch");
      assert.isNull(fake.read("create-args"));
      const status = yield* inspectStudioPrStatus({
        git: gitBinary!,
        gh: fake.gh,
        folder: repo,
        baseBranch: "main",
      });
      assert.strictEqual(status.unavailableReason, "on_default_branch");
    }),
  );

  it.effect("says when gh is signed out or there is no remote", () =>
    Effect.gen(function* () {
      const fake = makeFakeGh();
      fake.signOut();
      const { repo } = makeRepoWithRemote();
      git(repo, "checkout", "--quiet", "-b", "feat/x");
      const signedOut = yield* inspectStudioPrStatus({
        git: gitBinary!,
        gh: fake.gh,
        folder: repo,
        baseBranch: "main",
      });
      assert.strictEqual(signedOut.unavailableReason, "not_authenticated");
      assert.isNull(signedOut.pr);

      const local = makeRepoWithRemote({ remote: false });
      git(local.repo, "checkout", "--quiet", "-b", "feat/y");
      const noRemote = yield* inspectStudioPrStatus({
        git: gitBinary!,
        gh: makeFakeGh().gh,
        folder: local.repo,
        baseBranch: "main",
      });
      assert.strictEqual(noRemote.unavailableReason, "no_remote");
    }),
  );

  it.effect(
    "refuses a PR over a private copy the agent already pushed, or a merge slipped in",
    () =>
      Effect.gen(function* () {
        const { repo } = makeRepoWithRemote();
        const fake = makeFakeGh();
        git(repo, "checkout", "--quiet", "-b", "feat/scroll");
        writeFileSync(path.join(repo, ".env"), "TOKEN=1\n");
        git(repo, "add", ".env");
        git(repo, "commit", "--quiet", "-m", "Oops");
        git(repo, "push", "--quiet", "--set-upstream", "origin", "feat/scroll");
        const openPr = createStudioPr({
          git: gitBinary!,
          gh: fake.gh,
          folder: repo,
          defaultBranch: "main",
          baseBranch: null,
          title: "Scroll",
          body: "",
          privateCopies: copiesAt([".env"]),
          push: Effect.die("nothing to push"),
        });
        const refused = failureOf(yield* Effect.exit(openPr));
        assert.strictEqual(refused?.code, "pr_failed");
        assert.include(refused?.message ?? "", ".env");
        assert.isNull(fake.read("create-args"));

        // Added by the merge commit itself, in neither of its parents.
        git(repo, "checkout", "--quiet", "-b", "feat/merge", "main");
        writeFileSync(path.join(repo, "a.txt"), "a\n");
        git(repo, "add", "a.txt");
        git(repo, "commit", "--quiet", "-m", "Add a");
        git(repo, "checkout", "--quiet", "-b", "side", "main");
        writeFileSync(path.join(repo, "b.txt"), "b\n");
        git(repo, "add", "b.txt");
        git(repo, "commit", "--quiet", "-m", "Add b");
        git(repo, "checkout", "--quiet", "feat/merge");
        git(repo, "merge", "--quiet", "--no-commit", "side");
        mkdirSync(path.join(repo, "apps"));
        writeFileSync(path.join(repo, "apps", ".ENV"), "TOKEN=1\n");
        git(repo, "add", "apps/.ENV");
        git(repo, "commit", "--quiet", "-m", "Merge side");
        const push = (paths: ReadonlyArray<string>) =>
          Effect.exit(
            pushStudioBranch({
              git: gitBinary!,
              folder: repo,
              baseBranch: "main",
              privateCopies: copiesAt(paths),
            }),
          );
        const pushRefused = failureOf(yield* push(["apps/.env"]));
        assert.strictEqual(pushRefused?.code, "push_failed");
        assert.include(pushRefused?.message ?? "", "apps/.ENV");
        // A thread without a list (one from before copies were noted) pushes as it always did.
        assert.isTrue(Exit.isSuccess(yield* push([])));
      }),
  );

  it.effect("pushes to a fork and to a new remote, whatever the repo tracked before", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      // Long ago the repo itself had, then dropped, a file where a copy is now.
      writeFileSync(path.join(repo, ".env"), "OLD=1\n");
      git(repo, "add", ".env");
      git(repo, "commit", "--quiet", "-m", "Ship env");
      git(repo, "rm", "--quiet", ".env");
      git(repo, "commit", "--quiet", "-m", "Drop env");
      git(repo, "push", "--quiet", "origin", "main");
      const start = git(repo, "rev-parse", "HEAD");
      git(repo, "checkout", "--quiet", "-b", "feat/fork");
      writeFileSync(path.join(repo, "a.txt"), "a\n");
      git(repo, "add", "a.txt");
      git(repo, "commit", "--quiet", "-m", "Add a");
      const fork = path.join(path.dirname(repo), "fork.git");
      git(path.dirname(repo), "init", "--quiet", "--bare", "fork.git");
      git(repo, "remote", "add", "fork", fork);
      git(repo, "config", "branch.feat/fork.remote", "fork");
      const push = pushStudioBranch({
        git: gitBinary!,
        folder: repo,
        baseBranch: "main",
        privateCopies: copiesAt([".env"], start),
      });
      assert.strictEqual((yield* push).remote, "fork");

      // Upstream then ships its own `.env`; merging that in is no copy either.
      git(repo, "checkout", "--quiet", "main");
      writeFileSync(path.join(repo, ".env"), "PUBLIC=1\n");
      git(repo, "add", ".env");
      git(repo, "commit", "--quiet", "-m", "Ship env again");
      git(repo, "push", "--quiet", "origin", "main");
      git(repo, "checkout", "--quiet", "feat/fork");
      git(repo, "merge", "--quiet", "--no-edit", "main");
      yield* push;

      git(repo, "checkout", "--quiet", "-b", "feat/leak", start);
      writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
      git(repo, "add", ".env");
      git(repo, "commit", "--quiet", "-m", "Oops");
      assert.strictEqual(failureOf(yield* Effect.exit(push))?.code, "push_failed");
    }),
  );

  it.effect("checks a PR from the starting commit when its base is only on GitHub", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      const fake = makeFakeGh();
      const start = git(repo, "rev-parse", "HEAD");
      git(repo, "checkout", "--quiet", "-b", "feat/release-fix");
      writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
      git(repo, "add", ".env");
      git(repo, "commit", "--quiet", "-m", "Oops");
      git(repo, "push", "--quiet", "--set-upstream", "origin", "feat/release-fix");
      const openPr = createStudioPr({
        git: gitBinary!,
        gh: fake.gh,
        folder: repo,
        defaultBranch: "main",
        baseBranch: "release/2",
        title: "Fix",
        body: "",
        privateCopies: copiesAt([".env"], start),
        push: Effect.die("already pushed"),
      });
      const refused = failureOf(yield* Effect.exit(openPr));
      assert.strictEqual(refused?.code, "pr_failed");
      assert.include(refused?.message ?? "", ".env");
      assert.isNull(fake.read("create-args"));
    }),
  );

  it.effect(
    "keeps a repo file a merge or cherry-pick brings in, and still leaves the copy out",
    () =>
      Effect.gen(function* () {
        const { repo } = makeRepoWithRemote();
        const commit = commitStudioChanges({
          git: gitBinary!,
          folder: repo,
          message: "Finish",
          privateCopies: copiesAt([".env", "apps/.env"], git(repo, "rev-parse", "HEAD")),
        });
        git(repo, "checkout", "--quiet", "-b", "theirs");
        writeFileSync(path.join(repo, ".env"), "PUBLIC=1\n");
        git(repo, "add", ".env");
        git(repo, "commit", "--quiet", "-m", "Ship env");
        for (const [branch, start] of [
          ["merging", ["merge", "--quiet", "--no-ff", "--no-commit", "theirs"]],
          ["picking", ["cherry-pick", "theirs"]],
        ] as const) {
          git(repo, "checkout", "--quiet", "-b", branch, "main");
          // Stops halfway on a conflict, for the person or the agent to finish.
          writeFileSync(path.join(repo, "own.txt"), `${branch}\n`);
          git(repo, "add", "own.txt");
          git(repo, "commit", "--quiet", "-m", "Own work");
          if (branch === "merging") {
            git(repo, ...start);
          } else {
            git(repo, ...start, "--no-commit");
            writeFileSync(
              path.join(repo, ".git", "CHERRY_PICK_HEAD"),
              `${git(repo, "rev-parse", "theirs")}\n`,
            );
          }
          mkdirSync(path.join(repo, "apps"), { recursive: true });
          writeFileSync(path.join(repo, "apps", ".env"), "SECRET=1\n");
          const done = yield* commit;
          assert.deepStrictEqual(done.leftOut, ["apps/.env"]);
          assert.strictEqual(git(repo, "show", "HEAD:.env"), "PUBLIC=1");
        }
      }),
  );

  it.effect(
    "keeps a merged-in repo file that holds a copy's very content, but not an agent's",
    () =>
      Effect.gen(function* () {
        const secret = "TOKEN=0123456789abcdef\n";
        // `main` gains the file on a remote, or only in the person's own checkout.
        for (const isPublished of [true, false]) {
          const { repo } = makeRepoWithRemote({ remote: isPublished });
          const start = git(repo, "rev-parse", "HEAD");
          const worktree = path.join(path.dirname(repo), "worktree");
          git(repo, "worktree", "add", "--quiet", "-b", "feat/thread", worktree);
          const addFiles = (folder: string, names: ReadonlyArray<string>, message: string) => {
            for (const name of names) {
              mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
              writeFileSync(path.join(folder, name), secret);
            }
            git(folder, "add", "--force", "--", ...names);
            git(folder, "commit", "--quiet", "-m", message);
          };
          addFiles(repo, [".env", ".env.example"], "Ship env files");
          if (isPublished) {
            git(repo, "push", "--quiet", "origin", "main");
            // The person's checkout is elsewhere by now, so only the remote vouches for it.
            git(repo, "checkout", "--quiet", "--detach", start);
          }
          const blobId = git(repo, "rev-parse", "main:.env");
          const args = {
            git: gitBinary!,
            folder: worktree,
            privateCopies: {
              files: [{ path: ".env", blobId, sizeBytes: secret.length }],
              startCommit: start,
            },
          };
          git(worktree, "commit", "--quiet", "--allow-empty", "-m", "Own work");
          git(worktree, "merge", "--quiet", "--no-commit", "main");
          const merged = yield* commitStudioChanges({ ...args, message: "Merge main" });
          assert.deepStrictEqual(merged.leftOut, []);
          assert.deepStrictEqual(merged.addedByHook, []);
          assert.deepStrictEqual(git(worktree, "ls-tree", "--name-only", "HEAD").split("\n"), [
            ".env",
            ".env.example",
            "README.md",
          ]);

          // An agent commits the copy on a branch of its own, then merges that.
          git(worktree, "checkout", "--quiet", "-b", "agent", start);
          addFiles(worktree, ["config/moved.txt"], "Oops");
          git(worktree, "checkout", "--quiet", "-b", "feat/second", start);
          git(worktree, "commit", "--quiet", "--allow-empty", "-m", "Own work");
          writeFileSync(path.join(worktree, "page.ts"), "export {};\n");
          git(worktree, "merge", "--quiet", "--no-commit", "agent");
          const second = yield* commitStudioChanges({ ...args, message: "Merge agent" });
          assert.deepStrictEqual(second.leftOut, ["config/moved.txt"]);
        }
      }),
  );

  it.effect("opens a PR after merging a teammate's pushed branch, but not over its own copy", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      const fake = makeFakeGh();
      const start = git(repo, "rev-parse", "HEAD");
      const commitEnv = (content: string) => {
        writeFileSync(path.join(repo, ".env"), content);
        git(repo, "add", ".env");
        git(repo, "commit", "--quiet", "-m", "Env");
      };
      git(repo, "checkout", "--quiet", "-b", "teammate");
      commitEnv("THEIRS=1\n");
      git(repo, "push", "--quiet", "origin", "teammate");
      git(repo, "checkout", "--quiet", "-b", "feat/both", start);
      git(repo, "commit", "--quiet", "--allow-empty", "-m", "Own work");
      git(repo, "merge", "--quiet", "--no-edit", "teammate");
      const args = {
        git: gitBinary!,
        folder: repo,
        baseBranch: "main",
        privateCopies: copiesAt([".env"], start),
      };
      const openPr = createStudioPr({
        ...args,
        gh: fake.gh,
        defaultBranch: "main",
        title: "Both",
        body: "",
        push: pushStudioBranch(args),
      });
      assert.strictEqual((yield* openPr).number, 7);

      // Pushed by the agent itself, also under another name: still the thread's own upstream.
      for (const pushedAs of ["feat/leak", "backup"]) {
        git(repo, "checkout", "--quiet", "-B", "feat/leak", start);
        commitEnv("SECRET=1\n");
        git(repo, "push", "--quiet", "--set-upstream", "origin", `feat/leak:${pushedAs}`);
        assert.strictEqual(failureOf(yield* Effect.exit(openPr))?.code, "pr_failed");
        git(repo, "push", "--quiet", "origin", `:${pushedAs}`);
      }
    }),
  );

  it.effect("still checks and pushes when the starting commit is gone", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      git(repo, "checkout", "--quiet", "-b", "feat/orphaned");
      writeFileSync(path.join(repo, "a.txt"), "a\n");
      git(repo, "add", "a.txt");
      git(repo, "commit", "--quiet", "-m", "Add a");
      const push = pushStudioBranch({
        git: gitBinary!,
        folder: repo,
        baseBranch: "main",
        privateCopies: copiesAt([".env"], "d".repeat(40)),
      });
      assert.strictEqual((yield* push).branch, "feat/orphaned");
      writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
      git(repo, "add", ".env");
      git(repo, "commit", "--quiet", "-m", "Oops");
      assert.strictEqual(failureOf(yield* Effect.exit(push))?.code, "push_failed");
    }),
  );

  it.effect("says at once when a Git hook puts a copy into the commit, and won't push it", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      const privateCopies = copiesAt([".env"], git(repo, "rev-parse", "HEAD"));
      git(repo, "checkout", "--quiet", "-b", "feat/hook");
      writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
      writeFileSync(path.join(repo, "a.txt"), "a\n");
      const hook = path.join(repo, ".git", "hooks", "pre-commit");
      mkdirSync(path.dirname(hook), { recursive: true });
      writeFileSync(hook, "#!/bin/sh\ngit add --all\n");
      chmodSync(hook, 0o755);
      const args = { git: gitBinary!, folder: repo, privateCopies };
      const done = yield* commitStudioChanges({ ...args, message: "Add a" });
      assert.deepStrictEqual(done.leftOut, [".env"]);
      assert.deepStrictEqual(done.addedByHook, [".env"]);
      const push = yield* Effect.exit(pushStudioBranch({ ...args, baseBranch: "main" }));
      assert.strictEqual(failureOf(push)?.code, "push_failed");
    }),
  );

  it.effect(
    "opens a PR: pushes first, passes the title as one argument and the body on stdin",
    () =>
      Effect.gen(function* () {
        const { repo, remote } = makeRepoWithRemote();
        const fake = makeFakeGh();
        git(repo, "checkout", "--quiet", "-b", "feat/scroll");
        writeFileSync(path.join(repo, "a.txt"), "a\n");
        git(repo, "add", "a.txt");
        git(repo, "commit", "--quiet", "-m", "Add a");

        const none = yield* inspectStudioPrStatus({
          git: gitBinary!,
          gh: fake.gh,
          folder: repo,
          baseBranch: "main",
        });
        assert.isTrue(none.available);
        assert.isNull(none.pr);
        assert.isFalse(none.hasUpstream);
        assert.strictEqual(none.aheadCount, 1);

        const body = 'Body with "quotes", `ticks`, and $(whoami)\n--draft\n';
        const created = yield* createStudioPr({
          git: gitBinary!,
          gh: fake.gh,
          folder: repo,
          defaultBranch: "main",
          baseBranch: null,
          title: "--repo evil/repo",
          body,
          draft: true,
          push: pushStudioBranch({ git: gitBinary!, folder: repo, baseBranch: "main" }),
        });
        assert.deepStrictEqual(created, {
          url: "https://github.com/example/repo/pull/7",
          number: 7,
        });
        assert.strictEqual(
          git(remote, "rev-parse", "refs/heads/feat/scroll"),
          git(repo, "rev-parse", "HEAD"),
        );
        assert.deepStrictEqual(fake.read("create-args")!.trim().split("\n"), [
          "pr",
          "create",
          "--head=feat/scroll",
          "--base=main",
          "--title=--repo evil/repo",
          "--body-file=-",
          "--draft",
        ]);
        assert.strictEqual(fake.read("create-body"), body);
      }),
  );

  it.effect("reads a PR's checks and Greptile and reviewer comments, oldest first", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      const fake = makeFakeGh();
      git(repo, "checkout", "--quiet", "-b", "feat/scroll");
      fake.setPr(samplePr("abc1234def"));
      fake.setInline([
        {
          id: 99,
          user: { login: "greptile-apps[bot]" },
          path: "src/scroll.ts",
          line: 12,
          body: "This can be undefined.",
          html_url: "https://github.com/example/repo/pull/7#r99",
          created_at: "2026-01-02T12:00:00Z",
        },
      ]);
      const status = yield* inspectStudioPrStatus({
        git: gitBinary!,
        gh: fake.gh,
        folder: repo,
        baseBranch: "main",
      });
      assert.isTrue(status.available);
      const pr = status.pr!;
      assert.strictEqual(pr.number, 7);
      assert.strictEqual(pr.state, "open");
      assert.strictEqual(pr.headSha, "abc1234def");
      assert.strictEqual(pr.checks.length, 5);
      assert.deepStrictEqual(
        pr.comments.map((comment) => [comment.author, comment.path, comment.line, comment.body]),
        [
          ["greptile-apps", null, null, "Summary: two issues found."],
          ["greptile-apps[bot]", "src/scroll.ts", 12, "This can be undefined."],
          ["maintainer", null, null, "Please rename this."],
        ],
      );
      assert.isTrue(
        fake.calls().some((call) => call.startsWith("api repos/{owner}/{repo}/pulls/7/comments")),
      );
    }),
  );

  it.effect("merges only when confirmed and only at the head the person saw", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      const fake = makeFakeGh();
      git(repo, "checkout", "--quiet", "-b", "feat/scroll");
      fake.setPr(samplePr("abc1234def"));
      const base = {
        git: gitBinary!,
        gh: fake.gh,
        folder: repo,
        defaultBranch: "main",
        prNumber: 7,
        method: "squash" as const,
      };

      const unconfirmed = failureOf(
        yield* Effect.exit(
          mergeStudioPr({ ...base, expectedHeadSha: "abc1234def", confirmed: false }),
        ),
      );
      assert.strictEqual(unconfirmed?.code, "not_confirmed");
      assert.deepStrictEqual(fake.calls(), []);

      const stale = failureOf(
        yield* Effect.exit(
          mergeStudioPr({ ...base, expectedHeadSha: "0000000aaa", confirmed: true }),
        ),
      );
      assert.strictEqual(stale?.code, "stale_head");
      assert.strictEqual(stale?.message, studioStaleMergeMessage);
      assert.isNull(fake.read("merge-args"));

      const merged = yield* mergeStudioPr({
        ...base,
        expectedHeadSha: "abc1234def",
        confirmed: true,
      });
      assert.isTrue(merged.merged);
      assert.deepStrictEqual(fake.read("merge-args")!.trim().split("\n"), [
        "pr",
        "merge",
        "7",
        "--squash",
        "--match-head-commit=abc1234def",
      ]);
    }),
  );

  it.effect("refuses to merge a PR whose head is another branch", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      const fake = makeFakeGh();
      git(repo, "checkout", "--quiet", "-b", "feat/scroll");
      fake.setPr(samplePr("abc1234def", "feat/someone-else"));
      const refused = failureOf(
        yield* Effect.exit(
          mergeStudioPr({
            git: gitBinary!,
            gh: fake.gh,
            folder: repo,
            defaultBranch: "main",
            prNumber: 7,
            method: "squash",
            expectedHeadSha: "abc1234def",
            confirmed: true,
          }),
        ),
      );
      assert.strictEqual(refused?.code, "pr_failed");
      assert.isNull(fake.read("merge-args"));
    }),
  );

  it.effect("refuses to merge while on the default branch", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      const fake = makeFakeGh();
      fake.setPr(samplePr("abc1234def", "main"));
      const refused = failureOf(
        yield* Effect.exit(
          mergeStudioPr({
            git: gitBinary!,
            gh: fake.gh,
            folder: repo,
            defaultBranch: "main",
            prNumber: 7,
            method: "squash",
            expectedHeadSha: "abc1234def",
            confirmed: true,
          }),
        ),
      );
      assert.strictEqual(refused?.code, "default_branch");
      assert.isNull(fake.read("merge-args"));
    }),
  );

  it.effect("treats the branch origin/HEAD names as the default when none is recorded", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      git(repo, "checkout", "--quiet", "-b", "develop");
      git(repo, "push", "--quiet", "origin", "develop");
      git(repo, "fetch", "--quiet", "origin");
      git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
      const refused = failureOf(
        yield* Effect.exit(pushStudioBranch({ git: gitBinary!, folder: repo, baseBranch: null })),
      );
      assert.strictEqual(refused?.code, "default_branch");
      const status = yield* inspectStudioPrStatus({
        git: gitBinary!,
        gh: null,
        folder: repo,
        baseBranch: null,
      });
      assert.strictEqual(status.baseBranch, "develop");
      assert.strictEqual(status.unavailableReason, "on_default_branch");
    }),
  );
});

describe.skipIf(process.platform === "win32")("studioGitCommand: never hangs", () => {
  it.effect("answers once the command exits, even with a child still holding its output", () =>
    Effect.gen(function* () {
      const started = Date.now();
      const result = yield* runStudioGitCommand("/bin/sh", ["-c", "sleep 20 & echo done"], {
        cwd: makeTempDir("zeke-runner-"),
        timeoutMillis: 10_000,
      });
      assert.isTrue(result.ok);
      assert.strictEqual(result.stdout.trim(), "done");
      assert.isBelow(Date.now() - started, 5_000);
    }),
  );

  it.effect("stops the whole process group on timeout", () =>
    Effect.gen(function* () {
      const started = Date.now();
      const result = yield* runStudioGitCommand("/bin/sh", ["-c", "sleep 20 & sleep 20"], {
        cwd: makeTempDir("zeke-runner-"),
        timeoutMillis: 200,
      });
      assert.isFalse(result.ok);
      assert.isTrue(result.timedOut);
      assert.isBelow(Date.now() - started, 6_000);
    }),
  );
});

describe("Studio IPC: merge needs an explicit confirmation", () => {
  it.effect("refuses a merge request without confirmed: true before reaching Studio", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const handlers = yield* makeStudioIpcHandlers;
        const merge = handlers[StudioIpcChannel.mergeStudioChatPr];
        for (const confirmed of [false, "true", undefined]) {
          const answer = yield* merge({
            chatId: "chat-1",
            prNumber: 7,
            expectedHeadSha: "abc1234",
            confirmed,
          });
          assert.isFalse(answer.ok);
          if (!answer.ok) {
            assert.strictEqual(answer.error, "invalid_request");
          }
        }
        const badSha = yield* merge({
          chatId: "chat-1",
          prNumber: 7,
          expectedHeadSha: "--admin",
          confirmed: true,
        });
        assert.isFalse(badSha.ok);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
