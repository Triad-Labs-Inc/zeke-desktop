import { assert, describe, it } from "@effect/vitest";
import { studioStaleMergeMessage } from "@zeke/shared/studioPrLoop";
import { Effect, Exit, Option } from "effect";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach } from "vitest";
import { resolveGitBinary } from "../src/main/studio/studioCodebases.ts";
import { Studio } from "../src/main/studio/Studio.ts";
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
import { foldsNames } from "../src/main/studio/studioPrivatePaths.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitFor,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const gitBinary = await Effect.runPromise(resolveGitBinary());

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync(
    gitBinary!,
    ["-c", "user.name=Zeke Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();

interface PrRepoTemplates {
  readonly root: string;
  readonly noRemoteDir: string;
  readonly remoteDir: string;
  readonly forkDir: string;
  readonly start: string;
}

let cachedTemplates: PrRepoTemplates | null = null;
const getPrRepoTemplates = (): PrRepoTemplates => {
  if (cachedTemplates !== null && existsSync(cachedTemplates.root)) return cachedTemplates;
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "zeke-pr-tpl-")));
  process.once("exit", () => {
    rmSync(root, { recursive: true, force: true });
  });
  const noRemoteDir = path.join(root, "no-remote");
  const noRemoteRepo = path.join(noRemoteDir, "repo");
  mkdirSync(noRemoteRepo, { recursive: true });
  git(noRemoteRepo, "init", "--quiet", "--initial-branch=main");
  git(noRemoteRepo, "config", "user.name", "Zeke Test");
  git(noRemoteRepo, "config", "user.email", "test@example.invalid");
  git(noRemoteRepo, "config", "commit.gpgsign", "false");
  // The machine's own Git settings must not switch off a test's hook or ignore its files.
  git(noRemoteRepo, "config", "core.hooksPath", path.join(noRemoteRepo, ".git", "hooks"));
  git(noRemoteRepo, "config", "core.excludesFile", "/dev/null");
  writeFileSync(path.join(noRemoteRepo, "README.md"), "# Repo\n");
  git(noRemoteRepo, "add", "README.md");
  git(noRemoteRepo, "commit", "--quiet", "-m", "Initial commit");
  const start = git(noRemoteRepo, "rev-parse", "HEAD");

  const remoteDir = path.join(root, "with-remote");
  mkdirSync(remoteDir);
  cpSync(noRemoteRepo, path.join(remoteDir, "repo"), { recursive: true });
  rewriteGitConfig(path.join(remoteDir, "repo"), noRemoteDir, remoteDir);
  git(remoteDir, "init", "--quiet", "--bare", "origin.git");
  git(path.join(remoteDir, "repo"), "remote", "add", "origin", path.join(remoteDir, "origin.git"));
  git(path.join(remoteDir, "repo"), "push", "--quiet", "origin", "main");

  const forkDir = path.join(root, "with-fork");
  cpSync(remoteDir, forkDir, { recursive: true });
  rewriteGitConfig(path.join(forkDir, "repo"), remoteDir, forkDir);
  git(forkDir, "init", "--quiet", "--bare", "upstream.git");
  git(path.join(forkDir, "repo"), "remote", "add", "upstream", path.join(forkDir, "upstream.git"));
  git(path.join(forkDir, "repo"), "push", "--quiet", "upstream", "main");
  git(path.join(forkDir, "repo"), "fetch", "--quiet", "--all");
  git(
    forkDir,
    "clone",
    "--quiet",
    "--branch",
    "main",
    path.join(forkDir, "origin.git"),
    path.join(forkDir, "teammate"),
  );

  cachedTemplates = { root, noRemoteDir, remoteDir, forkDir, start };
  return cachedTemplates;
};

afterAll(() => {
  if (cachedTemplates !== null) {
    rmSync(cachedTemplates.root, { recursive: true, force: true });
    cachedTemplates = null;
  }
});

const rewriteGitConfig = (repoDir: string, fromPrefix: string, toPrefix: string): void => {
  const configPath = path.join(repoDir, ".git", "config");
  const content = readFileSync(configPath, "utf8");
  const updated = content.replaceAll(fromPrefix, () => toPrefix);
  if (updated === content) {
    throw new Error(`Expected ${fromPrefix} in ${configPath}`);
  }
  writeFileSync(configPath, updated);
};

/** A checkout on `main` with one commit and a local bare `origin`, set up to commit. */
const makeRepoWithRemote = (options: { readonly remote?: boolean } = {}) => {
  const templates = getPrRepoTemplates();
  const parent = realpathSync.native(makeTempDir("zeke-pr-repo-"));
  const sourceDir = options.remote === false ? templates.noRemoteDir : templates.remoteDir;
  cpSync(sourceDir, parent, { recursive: true });
  const repo = path.join(parent, "repo");
  rewriteGitConfig(repo, sourceDir, parent);
  return { repo, remote: path.join(parent, "origin.git") };
};

/** Copies saved with no known content, as in a repo that also has it publicly. */
const copiesAt = (paths: ReadonlyArray<string>, startCommit: string | null = null) => ({
  files: paths.map((file) => ({ path: file, blobId: "", sizeBytes: 0 })),
  startCommit,
});

/** `origin` is the person's fork and `upstream` the repo, both with the starting commit. */
const makeFork = (options: { readonly includeTeammate?: boolean } = {}) => {
  const templates = getPrRepoTemplates();
  const parent = realpathSync.native(makeTempDir("zeke-pr-repo-"));
  cpSync(path.join(templates.forkDir, "repo"), path.join(parent, "repo"), { recursive: true });
  cpSync(path.join(templates.forkDir, "origin.git"), path.join(parent, "origin.git"), {
    recursive: true,
  });
  cpSync(path.join(templates.forkDir, "upstream.git"), path.join(parent, "upstream.git"), {
    recursive: true,
  });
  const repo = path.join(parent, "repo");
  rewriteGitConfig(repo, templates.forkDir, parent);
  if (options.includeTeammate) {
    cpSync(path.join(templates.forkDir, "teammate"), path.join(parent, "teammate"), {
      recursive: true,
    });
    rewriteGitConfig(path.join(parent, "teammate"), templates.forkDir, parent);
  }
  const fork = path.join(parent, "origin.git");
  const upstream = path.join(parent, "upstream.git");
  const { start } = templates;
  const commit = (files: Readonly<Record<string, string>>, message: string) => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      writeFileSync(path.join(repo, name), content);
      git(repo, "add", "--force", "--", name);
    }
    git(repo, "commit", "--quiet", "-m", message);
    return git(repo, "rev-parse", "HEAD");
  };
  return { repo, fork, upstream, start, commit };
};
const secret = "TOKEN=0123456789abcdef\n";
const secretCopies = (repo: string, startCommit: string, file = ".env") => {
  const scratch = path.join(path.dirname(repo), "secret");
  writeFileSync(scratch, secret);
  const blobId = git(repo, "hash-object", "--no-filters", scratch);
  return { files: [{ path: file, blobId, sizeBytes: secret.length }], startCommit };
};
const pushOf = (repo: string, privateCopies: ReturnType<typeof secretCopies>) =>
  pushStudioBranch({ git: gitBinary!, folder: repo, baseBranch: "main", privateCopies });
const branchesOf = (bare: string) =>
  git(bare, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");

/** Gives a remote its real address, though Git still finds the bare repository beside `repo`. */
const addressOnGitHub = (repo: string, remote: string, address: string) => {
  const place = git(repo, "remote", "get-url", remote);
  git(repo, "config", `url.${place}.insteadOf`, address);
  git(repo, "remote", "set-url", remote, address);
};

/** A stand-in `gh`: answers from files in its folder and records what it was asked. */
const makeFakeGh = (repository = "example/repo") => {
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
    echo "https://github.com/${repository}/pull/7"; exit 0;;
  "pr merge")
    for a in "$@"; do printf '%s\\n' "$a"; done > "$dir/merge-args"; exit 0;;
esac
case "$1 $2" in
  "repo view")
    if [ -f "$dir/api-fail" ]; then echo "error connecting to api.github.com" >&2; exit 1; fi
    echo '{"url":"https://github.com/${repository}"}'; exit 0;;
  "api repos/${repository}/git/ref/heads/"*)
    [ "$3" = "--hostname=github.com" ] || exit 1
    branch="\${2#*/git/ref/heads/}"
    if [ -f "$dir/api-fail" ]; then echo "error connecting to api.github.com" >&2; exit 1; fi
    if [ -f "$dir/github" ]; then sha=$(git -C "$(cat "$dir/github")" rev-parse --verify --quiet "refs/heads/$branch"); fi
    if [ -z "$sha" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
    echo "{\\"object\\":{\\"sha\\":\\"$sha\\"}}"
    exit 0;;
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
    /** The bare repository that stands in for the one on GitHub. */
    setGitHub: (bare: string) => writeFileSync(path.join(dir, "github"), bare),
    failApi: () => writeFileSync(path.join(dir, "api-fail"), ""),
    signOut: () => writeFileSync(path.join(dir, "auth-fail"), ""),
    read,
    calls: () => (read("calls.log") ?? "").split("\n").filter((line) => line.length > 0),
  };
};

const failureOf = <A>(exit: Exit.Exit<A, StudioGitError>): StudioGitError | null =>
  Option.getOrNull(Exit.findErrorOption(exit));

/** Every one of `sends` is refused over the `.env` it holds. */
const refusedAll = (sends: ReadonlyArray<Effect.Effect<unknown, StudioGitError>>) =>
  Effect.forEach(sends, (send) =>
    Effect.exit(send).pipe(
      Effect.map((exit) =>
        assert.include(failureOf(exit)?.message ?? "", "hold .env, a private file"),
      ),
    ),
  );

const samplePr = (
  headSha: string,
  headRefName = "feat/scroll",
  url = "https://github.com/example/repo/pull/7",
) => ({
  number: 7,
  headRefName,
  title: "Fix the scroll jump",
  url,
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

/** A thread's PR 7 on `origin`, which stands in for GitHub, with the calls to open and merge it. */
const makePr = () => {
  const made = makeFork({ includeTeammate: true });
  const { repo, fork, start } = made;
  const fake = makeFakeGh("team/app");
  fake.setGitHub(fork);
  const page = "https://github.com/team/app/pull/7";
  const copies = secretCopies(repo, start);
  git(repo, "checkout", "--quiet", "-b", "feat/pr", start);
  const args = { git: gitBinary!, gh: fake.gh, folder: repo, defaultBranch: "main" };
  const open = createStudioPr({
    ...args,
    baseBranch: null,
    title: "Work",
    body: "",
    privateCopies: copies,
    push: pushOf(repo, copies),
  });
  /** What GitHub does when the branch gets a new commit, whoever pushed it. */
  const publish = (headSha: string, baseRefOid = start) => {
    git(fork, "update-ref", "refs/pull/7/head", headSha);
    fake.setPr({ ...samplePr(headSha, "feat/pr", page), baseRefName: "main", baseRefOid });
  };
  const merge = (headSha: string) =>
    mergeStudioPr({
      ...args,
      prNumber: 7,
      expectedHeadSha: headSha,
      method: "squash",
      confirmed: true,
      privateCopies: copies,
    });
  /** A teammate's checkout of the repo, whose commits aren't in the thread's. */
  const teammate = path.join(path.dirname(repo), "teammate");
  const commitAsTeammate = (files: Readonly<Record<string, string>>, message: string) => {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(path.join(teammate, name), content);
      git(teammate, "add", "--force", "--", name);
    }
    git(teammate, "commit", "--quiet", "-m", message);
    return git(teammate, "rev-parse", "HEAD");
  };
  return { ...made, fake, page, copies, open, publish, merge, teammate, commitAsTeammate };
};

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

      // With a second remote, by the address of the one that is the PR's repository; a mirror on
      // another host has the same name.
      const mirror = path.join(path.dirname(repo), "mirror.git");
      git(path.dirname(repo), "init", "--quiet", "--bare", "mirror.git");
      git(repo, "remote", "add", "mirror", mirror);
      git(repo, "push", "--quiet", "mirror", "main");
      git(repo, "push", "--quiet", "origin", ":feat/both");
      addressOnGitHub(repo, "mirror", "https://git.example.invalid/example/repo.git");
      assert.include(failureOf(yield* Effect.exit(openPr))?.message ?? "", "hold .env");
      for (const address of [
        "https://github.com/example/repo.git",
        "ssh://git@ssh.github.com:443/example/repo",
        "git@github.com:Example/Repo.git",
        // A host of the person's own SSH settings.
        "git@github-work:example/repo.git",
        "ssh://git@github-work/example/repo",
      ]) {
        addressOnGitHub(repo, "origin", address);
        assert.strictEqual((yield* openPr).number, 7);
        git(repo, "push", "--quiet", "origin", ":feat/both");
      }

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

  it.effect("never sends a remote a copy that only another remote has", () =>
    Effect.gen(function* () {
      const { repo, fork, start, commit } = makeFork();
      const copies = secretCopies(repo, start);
      for (const [index, files] of [
        { ".env": secret },
        // Edited, so only its place tells.
        { ".env": "TOKEN=edited\n" },
        // Moved, so only its content tells.
        { "config/settings.txt": secret },
      ].entries()) {
        const branch = `feat/leak-${index}`;
        git(repo, "checkout", "--quiet", "-b", branch, start);
        commit(files, "Oops");
        // The agent pushes it to the internal remote, under its own name and another one.
        git(repo, "push", "--quiet", "upstream", `HEAD:refs/heads/${branch}`);
        git(repo, "push", "--quiet", "upstream", `HEAD:refs/heads/backup-${index}`);
        const refused = failureOf(yield* Effect.exit(pushOf(repo, copies)));
        assert.strictEqual(refused?.code, "push_failed");
        assert.include(refused?.message ?? "", Object.keys(files)[0]!);
      }
      // Even on the other remote's default branch, which vouches for names and not for content.
      git(repo, "push", "--quiet", "upstream", "feat/leak-0:main");
      git(repo, "checkout", "--quiet", "feat/leak-0");
      assert.strictEqual(failureOf(yield* Effect.exit(pushOf(repo, copies)))?.code, "push_failed");
      // Asked about an edited copy, it speaks for that one and not for the other beside it.
      git(repo, "checkout", "--quiet", "-b", "feat/both", start);
      commit({ ".env": "TOKEN=edited\n", "config/settings.txt": secret }, "Oops");
      git(repo, "push", "--quiet", "--force", "upstream", "feat/both:main");
      const both = failureOf(yield* Effect.exit(pushOf(repo, copies)));
      assert.include(both?.message ?? "", "hold config/settings.txt, a private file");
      assert.deepStrictEqual(branchesOf(fork), ["main"]);
    }),
  );

  it.effect("pushes to a fork what merging upstream brought in, and the thread's edits of it", () =>
    Effect.gen(function* () {
      const { repo, fork, start, commit } = makeFork();
      const copies = secretCopies(repo, start);
      git(repo, "checkout", "--quiet", "-b", "shipping", start);
      commit({ ".env": "PUBLIC=1\n", "apps/.env": "PUBLIC=2\n" }, "Ship env files");
      commit({ "apps/.env.old": "x\n" }, "More");
      git(repo, "rm", "--quiet", "apps/.env");
      git(repo, "commit", "--quiet", "-m", "Drop one again");
      git(repo, "push", "--quiet", "upstream", "shipping:main");

      git(repo, "checkout", "--quiet", "-b", "feat/fork", start);
      commit({ "a.txt": "a\n" }, "Own work");
      git(repo, "merge", "--quiet", "--no-edit", "upstream/main");
      yield* pushOf(repo, copies);
      commit({ ".env": "PUBLIC=changed\n" }, "Edit the repo's file");
      yield* pushOf(repo, copies);
      assert.deepStrictEqual(branchesOf(fork), ["feat/fork", "main"]);
      assert.strictEqual(git(repo, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/feat/fork");

      commit({ ".env": secret }, "Put the copy over it");
      assert.strictEqual(failureOf(yield* Effect.exit(pushOf(repo, copies)))?.code, "push_failed");
    }),
  );

  it.effect("asks the place it pushes to what is there, not the refs it has here", () =>
    Effect.gen(function* () {
      const { repo, fork, upstream, start, commit } = makeFork();
      const copies = secretCopies(repo, start);
      git(repo, "checkout", "--quiet", "-b", "feat/stale", start);
      const leak = commit({ ".env": secret }, "Oops");
      const refused = Effect.gen(function* () {
        assert.strictEqual(
          failureOf(yield* Effect.exit(pushOf(repo, copies)))?.code,
          "push_failed",
        );
      });
      // Out of date, or written by an agent: `origin` never had it, or has it no longer.
      git(repo, "update-ref", "refs/remotes/origin/feat/stale", leak);
      yield* refused;

      // Fetched from one place and pushed to another, and to two at once.
      git(repo, "push", "--quiet", "upstream", "HEAD:refs/heads/feat/stale");
      git(repo, "remote", "set-url", "origin", upstream);
      git(repo, "remote", "set-url", "--push", "origin", fork);
      yield* refused;
      git(repo, "remote", "set-url", "--push", "origin", upstream);
      git(repo, "remote", "set-url", "--add", "--push", "origin", fork);
      yield* refused;
      assert.deepStrictEqual(branchesOf(fork), ["main"]);

      git(repo, "remote", "set-url", "origin", path.join(path.dirname(repo), "gone.git"));
      git(repo, "config", "--unset-all", "remote.origin.pushurl");
      const unknown = failureOf(yield* Effect.exit(pushOf(repo, copies)));
      assert.include(unknown?.message ?? "", "couldn't check this branch's commits");
    }),
  );

  it.effect("pushes the commit it checked, though another lands meanwhile", () =>
    Effect.gen(function* () {
      const { repo, fork, start, commit } = makeFork();
      git(repo, "checkout", "--quiet", "-b", "feat/race", start);
      const checked = commit({ "a.txt": "a\n" }, "Add a");
      // Stands in for an agent that commits right before `git push` starts.
      const racing = path.join(path.dirname(repo), "git-racing");
      writeFileSync(
        racing,
        `#!/bin/sh
if [ "$1" = push ]; then
  printf 'x' > .env; '${gitBinary!}' add --force .env; '${gitBinary!}' commit --quiet -m Late
fi
exec '${gitBinary!}' "$@"
`,
      );
      chmodSync(racing, 0o755);
      yield* pushStudioBranch({
        git: racing,
        folder: repo,
        baseBranch: "main",
        privateCopies: secretCopies(repo, start),
      });
      assert.strictEqual(git(repo, "log", "-1", "--format=%s"), "Late");
      assert.strictEqual(git(fork, "rev-parse", "refs/heads/feat/race"), checked);
    }),
  );

  it.effect("merges by the PR's own head, whatever mirrors the branch is pushed to have", () =>
    Effect.gen(function* () {
      const { repo, upstream, start, commit, fake, page, publish, merge, open } = makePr();
      // Another branch of that name, on a mirror and here in the refs of one, holds the copy.
      commit({ ".env": secret }, "Oops");
      git(repo, "push", "--quiet", "upstream", "feat/pr");
      git(repo, "reset", "--quiet", "--hard", start);
      const clean = commit({ "a.txt": "a\n" }, "Add a");
      git(repo, "push", "--quiet", "--set-upstream", "origin", "feat/pr");
      publish(clean);
      git(repo, "remote", "set-url", "--push", "origin", upstream);
      const gone = path.join(path.dirname(repo), "gone.git");
      git(repo, "remote", "set-url", "--add", "--push", "origin", gone);
      git(repo, "remote", "add", "broken", gone);

      const before = git(repo, "for-each-ref");
      assert.isTrue((yield* merge(clean)).merged);
      assert.strictEqual(git(repo, "for-each-ref"), before);
      // Nothing is left to push, so opening one asks no mirror either.
      assert.strictEqual((yield* open).number, 7);
      // Both name the repository that was checked, which `GH_REPO` may contradict.
      const created = (fake.read("create-args") ?? "").split("\n");
      assert.includeMembers(created, ["--repo=github.com/team/app", "--head=feat/pr"]);
      assert.include((fake.read("merge-args") ?? "").split("\n"), page);
    }),
  );

  it.effect(
    "fetches a PR's head that isn't here, from a fork too, and refuses one with a copy",
    () =>
      Effect.gen(function* () {
        const { repo, fork, start, publish, merge, fake, teammate, commitAsTeammate, page } =
          makePr();
        // Only `refs/pull/7/head` has it, as for a PR from somebody else's fork.
        git(teammate, "checkout", "--quiet", "-b", "feat/pr", start);
        const clean = commitAsTeammate({ "b.txt": "b\n" }, "Add b");
        git(teammate, "push", "--quiet", "origin", "HEAD:refs/pull/7/head");
        publish(clean);
        assert.isTrue((yield* merge(clean)).merged);

        const leaked = commitAsTeammate({ "config.txt": secret }, "Oops");
        git(teammate, "push", "--quiet", "--force", "origin", "HEAD:refs/pull/7/head");
        publish(leaked);
        rmSync(path.join(fake.dir, "merge-args"));
        const refused = failureOf(yield* Effect.exit(merge(leaked)));
        assert.include(refused?.message ?? "", "config.txt");
        assert.include(refused?.message ?? "", "it wasn't merged");
        assert.isNull(fake.read("merge-args"));

        // One that nobody can hand over can't be checked.
        const unknown = "d".repeat(40);
        fake.setPr({
          ...samplePr(unknown, "feat/pr", page),
          baseRefName: "main",
          baseRefOid: start,
        });
        git(fork, "update-ref", "-d", "refs/pull/7/head");
        const unchecked = failureOf(yield* Effect.exit(merge(unknown)));
        assert.include(unchecked?.message ?? "", "couldn't check");
        assert.isNull(fake.read("merge-args"));
        assert.strictEqual(git(repo, "rev-parse", "HEAD"), start);
      }),
  );

  it.effect("merges a PR whose base moved on and was merged into it, files and all", () =>
    Effect.gen(function* () {
      const { repo, start, commit, publish, merge, open, teammate, commitAsTeammate } = makePr();
      commit({ "a.txt": "a\n" }, "Add a");
      git(repo, "push", "--quiet", "--set-upstream", "origin", "feat/pr");
      // The base now ships its own `.env`, and a file with the copy's very content.
      commitAsTeammate({ ".env": "PUBLIC=1\n", "sample.txt": secret }, "Ship env files");
      git(teammate, "push", "--quiet", "origin", "main");
      git(teammate, "fetch", "--quiet");
      git(teammate, "checkout", "--quiet", "feat/pr");
      git(teammate, "merge", "--quiet", "--no-edit", "main");
      git(teammate, "push", "--quiet", "origin", "feat/pr");
      const updated = git(teammate, "rev-parse", "HEAD");
      // GitHub may still name the base's older commit, and the thread knows nothing of all this.
      publish(updated, start);

      // GitHub says where its base is, whether or not a remote's address names that repository.
      assert.isTrue((yield* merge(updated)).merged);
      addressOnGitHub(repo, "origin", "git@github.com:team/app");
      assert.isTrue((yield* merge(updated)).merged);
      // A clone of a single branch keeps no `refs/remotes` of the base, however often it is
      // fetched. The base has another commit by now, too.
      commitAsTeammate({ "c.txt": "c\n" }, "Go on");
      git(teammate, "push", "--quiet", "origin", "HEAD:main");
      git(teammate, "reset", "--quiet", "--hard", updated);
      const everyBranch = git(repo, "config", "remote.origin.fetch");
      const onlyThis = "+refs/heads/feat/pr:refs/remotes/origin/feat/pr";
      git(repo, "config", "remote.origin.fetch", onlyThis);
      git(repo, "update-ref", "-d", "refs/remotes/origin/main");
      assert.isTrue((yield* merge(updated)).merged);
      git(repo, "config", "remote.origin.fetch", everyBranch);
      // A copy beside it is found all the same.
      const leaked = commitAsTeammate({ "config.txt": secret }, "Oops");
      git(teammate, "push", "--quiet", "origin", "feat/pr");
      publish(leaked, start);
      const refused = failureOf(yield* Effect.exit(merge(leaked)));
      assert.include(refused?.message ?? "", "hold config.txt, a private file");
      assert.strictEqual(failureOf(yield* Effect.exit(open))?.code, "pr_failed");
    }),
  );

  it.effect("takes no other remote's branches for the PR's base", () =>
    Effect.gen(function* () {
      const { repo, start, commit, fake, publish, merge, open } = makePr();
      // The copy, edited, so only its name tells; an agent put it on another remote's `main`.
      const leaked = commit({ ".env": `${secret}MORE=1\n` }, "Oops");
      git(repo, "push", "--quiet", "upstream", "HEAD:main", "HEAD:feat/other");
      git(repo, "push", "--quiet", "--set-upstream", "origin", "feat/pr");
      publish(leaked);
      const everyBranch = git(repo, "config", "remote.upstream.fetch");
      for (const fetches of [everyBranch, "+refs/heads/feat/pr:refs/remotes/upstream/feat/pr"]) {
        git(repo, "config", "remote.upstream.fetch", fetches);
        if (fetches !== everyBranch) git(repo, "update-ref", "-d", "refs/remotes/upstream/main");
        const refused = failureOf(yield* Effect.exit(merge(leaked)));
        assert.include(refused?.message ?? "", "hold .env, a private file");
        assert.include(failureOf(yield* Effect.exit(open))?.message ?? "", "hold .env");
      }
      assert.isNull(fake.read("merge-args"));

      // Without GitHub's word on its base, nothing is merged on a guess.
      fake.failApi();
      const unsure = failureOf(yield* Effect.exit(merge(leaked)));
      assert.include(unsure?.message ?? "", "couldn't check");
      assert.include(unsure?.message ?? "", "it wasn't merged");
      assert.strictEqual(git(repo, "rev-parse", "HEAD~1"), start);
    }),
  );

  it.effect("opens a PR by what its branch has on GitHub too", () =>
    Effect.gen(function* () {
      const { repo, start, commit, fake, open } = makePr();
      commit({ ".env": secret }, "Oops");
      git(repo, "push", "--quiet", "--set-upstream", "origin", "feat/pr");
      // Dropped here, still there.
      git(repo, "reset", "--quiet", "--hard", start);
      const refused = failureOf(yield* Effect.exit(open));
      assert.include(refused?.message ?? "", "hold .env");
      assert.isNull(fake.read("create-args"));

      commit({ "a.txt": "a\n" }, "Add a");
      git(repo, "push", "--quiet", "--force", "origin", "feat/pr");
      assert.strictEqual((yield* open).number, 7);
      rmSync(path.join(fake.dir, "create-args"));
      fake.failApi();
      const unknown = failureOf(yield* Effect.exit(open));
      assert.include(unknown?.message ?? "", "couldn't check");
      assert.isNull(fake.read("create-args"));
    }),
  );

  it.effect("takes a file for the repo's only when it is that very file on this disk", () =>
    Effect.gen(function* () {
      const { repo, start, commit } = makeFork();
      git(repo, "checkout", "--quiet", "-b", "shipping", start);
      commit({ "settings/ENV": "PUBLIC=1\n" }, "Ship settings");
      git(repo, "push", "--quiet", "--all", "origin");
      const from = git(repo, "rev-parse", "HEAD");
      git(repo, "checkout", "--quiet", "-b", "feat/case");
      // An agent can say what it likes here, or add a `.GIT`.
      git(repo, "config", "core.ignorecase", "true");
      const isOneFile = existsSync(path.join(repo, ".GIT"));
      if (!isOneFile) {
        writeFileSync(path.join(repo, ".GIT"), "");
      }
      assert.strictEqual(foldsNames(repo), isOneFile);
      if (!isOneFile) {
        rmSync(path.join(repo, ".GIT"));
      }
      const copies = secretCopies(repo, from, "settings/env");
      writeFileSync(path.join(repo, "settings", "env"), "TOKEN=edited\n");
      writeFileSync(path.join(repo, "a.txt"), "a\n");
      const done = yield* commitStudioChanges({
        git: gitBinary!,
        folder: repo,
        message: "Work",
        privateCopies: copies,
      });
      // One file on a Mac: the repo's own, edited. Two on Linux: the copy stays out.
      assert.deepStrictEqual(done.leftOut, isOneFile ? [] : ["settings/env"]);
      const names = git(repo, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
      assert.include(names, "settings/ENV");
      assert.notInclude(names, "settings/env");
      assert.strictEqual(
        git(repo, "show", "HEAD:settings/ENV"),
        isOneFile ? "TOKEN=edited" : "PUBLIC=1",
      );
      git(repo, "config", "--unset", "core.ignorecase");
      yield* pushOf(repo, copies);

      if (!isOneFile) {
        commit({ "settings/env": "TOKEN=edited\n" }, "Oops");
        assert.strictEqual(
          failureOf(yield* Effect.exit(pushOf(repo, copies)))?.code,
          "push_failed",
        );
        git(repo, "reset", "--quiet", "--hard", "HEAD~1");
      }
      // The repo's own file is still the thread's to edit.
      commit({ "settings/ENV": "PUBLIC=2\n" }, "Edit settings");
      yield* pushOf(repo, copies);
    }),
  );

  it.effect("says it couldn't check, and sends nothing, whenever Git can't say", () =>
    Effect.gen(function* () {
      const { repo, fork, start, commit } = makeFork();
      git(repo, "checkout", "--quiet", "-b", "feat/unsure", start);
      const copies = secretCopies(repo, start);
      /** Git, except for the commands whose arguments match `pattern`. */
      const failingOn = (pattern: string) => {
        const file = path.join(path.dirname(repo), `git-failing-${pattern.replace(/\W/gu, "")}`);
        writeFileSync(
          file,
          `#!/bin/sh\ncase " $* " in *"${pattern}"*) exit 128;; esac\nexec '${gitBinary!}' "$@"\n`,
        );
        chmodSync(file, 0o755);
        return file;
      };
      writeFileSync(path.join(repo, "a.txt"), "a\n");
      const args = { folder: repo, privateCopies: copies, message: "Add a" };
      for (const pattern of [" rev-parse ", " diff --cached --raw "]) {
        const failed = yield* Effect.exit(
          commitStudioChanges({ ...args, git: failingOn(pattern) }),
        );
        assert.include(failureOf(failed)?.message ?? "", "nothing was committed");
      }
      assert.strictEqual(git(repo, "rev-parse", "HEAD"), start);
      const done = yield* commitStudioChanges({ ...args, git: failingOn(" log ") });
      assert.isNull(done.addedByHook);

      commit({ "b.txt": "b\n" }, "Add b");
      for (const pattern of [" log ", " cat-file ", " ls-remote ", " get-url "]) {
        const push = pushStudioBranch({
          git: failingOn(pattern),
          folder: repo,
          baseBranch: "main",
          privateCopies: copies,
        });
        assert.strictEqual(failureOf(yield* Effect.exit(push))?.code, "push_failed", pattern);
      }
      assert.deepStrictEqual(branchesOf(fork), ["main"]);
    }),
  );

  it.effect("sees a commit that this repository's own settings hide", () =>
    Effect.gen(function* () {
      const { repo, start, commit, copies, open, publish, merge } = makePr();
      const leaked = commit({ ".env": secret }, "Oops");
      git(repo, "rm", "--quiet", ".env");
      git(repo, "commit", "--quiet", "-m", "Drop it again");
      const tip = git(repo, "rev-parse", "HEAD");
      git(repo, "push", "--quiet", "origin", "HEAD:refs/pull/7/head");
      publish(tip);
      const inGit = (name: string, content: string) => {
        const file = path.join(repo, ".git", name);
        mkdirSync(path.dirname(file), { recursive: true });
        return [() => writeFileSync(file, content), () => rmSync(file)] as const;
      };
      const ways = [
        [() => git(repo, "replace", leaked, start), () => git(repo, "replace", "--delete", leaked)],
        inGit("info/grafts", `${tip} ${start}\n`),
        inGit("shallow", `${tip}\n`),
      ] as const;
      for (const isPushed of [false, true]) {
        if (isPushed) {
          git(repo, "push", "--quiet", "--set-upstream", "origin", "feat/pr");
        }
        for (const [hide, undo] of ways) {
          hide();
          assert.notInclude(git(repo, "log", "--format=", "--name-only"), ".env");
          for (const send of isPushed ? [open, merge(tip)] : [pushOf(repo, copies)]) {
            const refused = failureOf(yield* Effect.exit<unknown, StudioGitError, never>(send));
            assert.include(refused?.message ?? "", "hold .env, a private file");
          }
          undo();
        }
      }
    }),
  );

  it.effect("asks the remote once for a clean push, also in a clone without every object", () =>
    Effect.gen(function* () {
      const { fork, teammate, commitAsTeammate } = makePr();
      git(fork, "config", "uploadpack.allowFilter", "true");
      const partial = path.join(path.dirname(teammate), "partial");
      git(
        teammate,
        "clone",
        "--quiet",
        "--branch",
        "main",
        "--filter=blob:none",
        `file://${fork}`,
        partial,
      );
      git(teammate, "checkout", "--quiet", "-b", "feat/theirs");
      const theirs = commitAsTeammate({ "b.txt": "b\n" }, "Add b");
      git(teammate, "push", "--quiet", "origin", "feat/theirs");

      git(partial, "checkout", "--quiet", "-b", "feat/clean");
      writeFileSync(path.join(partial, "a.txt"), "a\n");
      git(partial, "add", "a.txt");
      git(partial, "commit", "--quiet", "-m", "Add a");
      const log = path.join(path.dirname(partial), "git-calls");
      const logging = path.join(path.dirname(partial), "git-logging");
      writeFileSync(
        logging,
        `#!/bin/sh\nprintf '%s\\n' "$1" >> '${log}'\nexec '${gitBinary!}' "$@"\n`,
      );
      chmodSync(logging, 0o755);
      yield* pushStudioBranch({
        git: logging,
        folder: partial,
        baseBranch: "main",
        privateCopies: secretCopies(partial, git(partial, "rev-parse", "main")),
      });
      const calls = readFileSync(log, "utf8").split("\n");
      assert.deepStrictEqual(
        calls.filter((call) => ["ls-remote", "fetch", "push"].includes(call)),
        ["ls-remote", "push"],
      );
      // Nor did Git fetch by itself the other branches it was asked about.
      const [there] = execFileSync(gitBinary!, ["cat-file", "--batch-check"], {
        cwd: partial,
        encoding: "utf8",
        input: `${theirs}\n`,
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      }).split("\n");
      assert.strictEqual(there, `${theirs} missing`);
    }),
  );

  it.effect("takes no ref that was only written here for a branch of the repo", () =>
    Effect.gen(function* () {
      const { repo, fork, upstream, commit, copies, open, publish, merge, fake } = makePr();
      const leaked = commit({ ".env": "TOKEN=edited\n" }, "Oops");
      for (const remote of ["origin", "upstream"]) {
        for (const name of ["main", "backup"]) {
          git(repo, "update-ref", `refs/remotes/${remote}/${name}`, leaked);
        }
        git(repo, "symbolic-ref", `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/backup`);
      }
      yield* refusedAll([pushOf(repo, copies)]);
      assert.deepStrictEqual(branchesOf(fork), ["main"]);

      // Really on a remote, even as what its HEAD names, but the thread's own branch.
      git(repo, "push", "--quiet", "upstream", "feat/pr");
      git(upstream, "symbolic-ref", "HEAD", "refs/heads/feat/pr");
      yield* refusedAll([pushOf(repo, copies)]);
      // Pushed without `--set-upstream`, and to the only remote.
      git(repo, "push", "--quiet", "origin", "feat/pr");
      git(fork, "symbolic-ref", "HEAD", "refs/heads/feat/pr");
      git(repo, "remote", "remove", "upstream");
      publish(leaked);
      yield* refusedAll([open, merge(leaked)]);
      assert.isNull(fake.read("create-args"));
      assert.isNull(fake.read("merge-args"));
    }),
  );

  it.effect("asks each remote for its default branch, whatever its name and wherever it is", () =>
    Effect.gen(function* () {
      const { repo, fork, upstream, start, commit } = makeFork();
      const copies = secretCopies(repo, start);
      const theirs = path.join(path.dirname(repo), "theirs");
      git(path.dirname(repo), "clone", "--quiet", "--branch", "main", upstream, theirs);
      git(theirs, "checkout", "--quiet", "-b", "develop");
      const ship = (name: string) => {
        writeFileSync(path.join(theirs, name), "PUBLIC=1\n");
        git(theirs, "add", "--force", "--", name);
        git(theirs, "commit", "--quiet", "-m", `Ship ${name}`);
        git(theirs, "push", "--quiet", "origin", "develop");
      };
      ship(".env");
      git(upstream, "symbolic-ref", "HEAD", "refs/heads/develop");
      git(repo, "checkout", "--quiet", "-b", "feat/fork", start);
      commit({ "a.txt": "a\n" }, "Own work");
      git(repo, "fetch", "--quiet", "upstream");
      git(repo, "merge", "--quiet", "--no-edit", "upstream/develop");
      commit({ ".env": "PUBLIC=changed\n" }, "Edit the repo's file");

      const place = git(repo, "remote", "get-url", "upstream");
      git(repo, "remote", "set-url", "upstream", path.join(path.dirname(repo), "gone.git"));
      const unsure = failureOf(yield* Effect.exit(pushOf(repo, copies)));
      assert.include(unsure?.message ?? "", "couldn't check with upstream if the repo");
      assert.include(unsure?.message ?? "", ".env");
      assert.deepStrictEqual(branchesOf(fork), ["main"]);
      git(repo, "remote", "set-url", "upstream", place);

      // It moved on, to a commit that isn't here.
      ship("b.txt");
      const refs = git(repo, "for-each-ref", "refs/remotes/upstream");
      yield* pushOf(repo, copies);
      assert.strictEqual(git(repo, "for-each-ref", "refs/remotes/upstream"), refs);
      assert.deepStrictEqual(branchesOf(fork), ["feat/fork", "main"]);
    }),
  );

  it.effect("pushes over a file that the destination has, on a branch that moved on since", () =>
    Effect.gen(function* () {
      const { repo, fork, upstream, start, commit } = makeFork();
      const copies = secretCopies(repo, start);
      const theirs = path.join(path.dirname(repo), "theirs");
      git(path.dirname(repo), "clone", "--quiet", "--branch", "main", fork, theirs);
      const goOn = (name: string, content: string) => {
        writeFileSync(path.join(theirs, name), content);
        git(theirs, "add", "--force", "--", name);
        git(theirs, "commit", "--quiet", "-m", name);
      };
      // A teammate's file has the copy's very content, and the thread merged their branch.
      git(theirs, "checkout", "--quiet", "-b", "feat/theirs");
      goOn("sample.txt", secret);
      git(theirs, "push", "--quiet", "origin", "feat/theirs");
      git(repo, "checkout", "--quiet", "-b", "feat/mine", start);
      commit({ "a.txt": "a\n" }, "Own work");
      git(repo, "fetch", "--quiet", "origin");
      git(repo, "merge", "--quiet", "--no-edit", "origin/feat/theirs");

      // Only elsewhere, moved on or not: it would be sent.
      goOn("b.txt", "b\n");
      git(theirs, "push", "--quiet", "origin", ":feat/theirs");
      git(theirs, "push", "--quiet", upstream, "HEAD:main");
      const refused = failureOf(yield* Effect.exit(pushOf(repo, copies)));
      assert.include(refused?.message ?? "", "hold sample.txt, a private file");
      assert.deepStrictEqual(branchesOf(fork), ["main"]);

      // At the destination, though the commit its branch has now isn't here.
      git(theirs, "push", "--quiet", "origin", "feat/theirs");
      yield* pushOf(repo, copies);
      assert.deepStrictEqual(branchesOf(fork), ["feat/mine", "feat/theirs", "main"]);
    }),
  );

  it.effect("finds a teammate's merged branch on GitHub, also in a clone of a single branch", () =>
    Effect.gen(function* () {
      const made = makePr();
      const { repo, start, commit, copies, open, publish, merge, teammate } = made;
      git(repo, "remote", "remove", "upstream");
      git(repo, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
      git(teammate, "checkout", "--quiet", "-b", "feat/theirs");
      made.commitAsTeammate({ ".env": "THEIRS=1\n" }, "Ship env");
      git(teammate, "push", "--quiet", "origin", "feat/theirs");
      commit({ "a.txt": "a\n" }, "Add a");
      git(repo, "fetch", "--quiet", "origin", "feat/theirs");
      const merged = git(repo, "rev-parse", "FETCH_HEAD");
      git(repo, "merge", "--quiet", "--no-edit", "FETCH_HEAD");
      const tip = git(repo, "rev-parse", "HEAD");
      git(repo, "push", "--quiet", "origin", "HEAD:refs/pull/7/head");
      publish(tip);
      assert.isTrue((yield* merge(tip)).merged);

      let step = 0;
      const goOn = (branches: ReadonlyArray<string>) => {
        step += 1;
        const next = made.commitAsTeammate({ "next.txt": `${step}\n` }, "Go on");
        const refs = branches.map((name) => `HEAD:refs/heads/${name}`);
        git(teammate, "push", "--quiet", "origin", ...refs);
        return next;
      };
      const isHere = (id: string) =>
        git(repo, "cat-file", "--batch-all-objects", "--batch-check").includes(id);
      const next = goOn(["feat/theirs"]);
      const refs = git(repo, "for-each-ref");
      assert.isTrue((yield* merge(tip)).merged);
      assert.isTrue(isHere(next));
      assert.strictEqual(git(repo, "for-each-ref"), refs);

      // Among more branches than are fetched, the one that had the file when last seen comes first.
      git(repo, "update-ref", "refs/remotes/origin/feat/theirs", merged);
      const last = goOn(["feat/theirs"]);
      git(teammate, "checkout", "--quiet", "--detach", start);
      const other = goOn(Array.from({ length: 60 }, (_, index) => `a-${index}`));
      yield* pushOf(repo, copies);
      assert.isTrue(isHere(last));
      git(repo, "branch", "--quiet", "--unset-upstream");
      assert.strictEqual((yield* open).number, 7);

      git(teammate, "checkout", "--quiet", "feat/theirs");
      goOn(["feat/theirs"]);
      assert.isTrue(isHere(other));
      git(repo, "remote", "set-url", "origin", path.join(path.dirname(repo), "gone.git"));
      const unsure = failureOf(yield* Effect.exit(merge(tip)));
      assert.include(unsure?.message ?? "", "couldn't check with origin");
      assert.include(unsure?.message ?? "", "it wasn't merged");
    }),
  );

  it.effect("checks the very address it pushes to, whatever rules rewrite addresses", () =>
    Effect.gen(function* () {
      const { repo, fork, upstream, start, commit } = makeFork();
      git(repo, "checkout", "--quiet", "-b", "feat/rewritten", start);
      commit({ ".env": secret }, "Oops");
      git(repo, "push", "--quiet", "upstream", "feat/rewritten");
      // `git push` applies one rule once: `work:app` is the fork, never upstream.
      git(repo, "config", `url.${upstream}.insteadOf`, fork);
      git(repo, "config", `url.${fork}.insteadOf`, "work:app");
      for (const isPushAddress of [false, true]) {
        git(repo, "remote", "set-url", "origin", isPushAddress ? upstream : "work:app");
        if (isPushAddress) {
          git(repo, "remote", "set-url", "--push", "origin", "work:app");
        }
        const refused = failureOf(yield* Effect.exit(pushOf(repo, secretCopies(repo, start))));
        assert.include(refused?.message ?? "", "hold .env, a private file");
      }
      git(repo, "reset", "--quiet", "--hard", start);
      commit({ "a.txt": "a\n" }, "Add a");
      yield* pushOf(repo, secretCopies(repo, start));
      assert.deepStrictEqual(branchesOf(fork), ["feat/rewritten", "main"]);
    }),
  );

  it.effect("goes by the base commit the PR names, and by GitHub's only if it can get it", () =>
    Effect.gen(function* () {
      const { repo, commit, fake, publish, merge, teammate, commitAsTeammate } = makePr();
      const base = commitAsTeammate({ "sample.txt": secret }, "Ship a sample");
      git(teammate, "push", "--quiet", "origin", "main");
      git(repo, "fetch", "--quiet", "origin");
      commit({ "a.txt": "a\n" }, "Add a");
      git(repo, "merge", "--quiet", "--no-edit", "origin/main");
      const updated = git(repo, "rev-parse", "HEAD");
      git(repo, "push", "--quiet", "origin", "HEAD:refs/pull/7/head");
      publish(updated, base);
      const api = path.join(fake.dir, "api-fail");
      writeFileSync(api, "");
      assert.isTrue((yield* merge(updated)).merged);
      rmSync(api);

      // No remote has the base GitHub names now.
      const elsewhere = path.join(path.dirname(repo), "elsewhere.git");
      git(path.dirname(repo), "init", "--quiet", "--bare", "elsewhere.git");
      commitAsTeammate({ "c.txt": "c\n" }, "Go on");
      git(teammate, "push", "--quiet", elsewhere, "main");
      fake.setGitHub(elsewhere);
      const leaked = commit({ ".env": "TOKEN=edited\n" }, "Oops");
      git(repo, "push", "--quiet", "origin", "HEAD:refs/pull/7/head");
      publish(leaked, base);
      const unsure = failureOf(yield* Effect.exit(merge(leaked)));
      assert.include(unsure?.message ?? "", "couldn't check this branch's commits");
      assert.include(unsure?.message ?? "", "against main");
    }),
  );

  it.effect("sends nothing after an answer of the remote that was cut off", () =>
    Effect.gen(function* () {
      const { repo, fork, start, commit } = makeFork();
      git(repo, "checkout", "--quiet", "-b", "feat/clean", start);
      commit({ "a.txt": "a\n" }, "Add a");
      const endless = path.join(path.dirname(repo), "git-endless");
      writeFileSync(
        endless,
        `#!/bin/sh\nif [ "$1" = ls-remote ]; then '${gitBinary!}' "$@"; exec yes; fi\nexec '${gitBinary!}' "$@"\n`,
      );
      chmodSync(endless, 0o755);
      const push = pushStudioBranch({
        git: endless,
        folder: repo,
        baseBranch: "main",
        privateCopies: secretCopies(repo, start),
      });
      const unknown = failureOf(yield* Effect.exit(push));
      assert.include(unknown?.message ?? "", "couldn't check this branch's commits");
      assert.deepStrictEqual(branchesOf(fork), ["main"]);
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
        "https://github.com/example/repo/pull/7",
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

describe("a pull request an agent reads about", () => {
  it.effect("is the one of the thread's own branch, or said to be unknown", () =>
    Effect.gen(function* () {
      const { repo } = makeRepoWithRemote();
      const gh = makeFakeGh();
      const answers: Array<string> = [];
      const harness = makeStudioHarness({
        ghBinary: gh.gh,
        pickFolder: () => Effect.succeed(repo),
        adapters: () => [
          {
            ...makeFakeAdapter({ provider: "claude-code" }),
            startRun: async (input) => {
              input.emitter.emitStarted();
              const work = async () => {
                gh.setPr(samplePr("abc1234", git(input.workDir, "branch", "--show-current")));
                const here = await input.zekeTools!.execute("zeke_current_thread", {});
                const thread: unknown = here.ok ? Reflect.get(Object(here.data), "threadId") : "";
                const read = () => input.zekeTools!.execute("zeke_read_thread", { thread });
                answers.push(JSON.stringify(await read()));
                gh.signOut();
                answers.push(JSON.stringify(await read()));
                rmSync(input.workDir, { recursive: true, force: true });
                answers.push(JSON.stringify(await read()));
                input.emitter.emitTerminal({ status: "completed" });
              };
              return { cancel: async () => {}, done: work() };
            },
          },
        ],
      });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const project = yield* studio.createProject({ name: "Shop" });
        assert.isTrue(project.ok);
        if (!project.ok) return;
        const { projectId } = project.data;
        yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
        const codebase = yield* studio.attachProjectCodebase({
          projectId,
          rootPath: repo,
          trustConfirmed: true,
        });
        assert.isTrue(codebase.ok);
        if (!codebase.ok) return;
        const { codebaseId } = codebase.data;
        const chat = yield* studio.createChat({ projectId, codebaseId });
        assert.isTrue(chat.ok);
        if (!chat.ok) return;
        yield* studio.startRun({
          chatId: chat.data.chatId,
          clientRequestId: "request",
          prompt: "Fix the scroll jump",
          target: makeBaseTarget(),
        });
        yield* Effect.promise(() => waitFor(() => answers.length === 3));
      }).pipe(Effect.provide(harness.layer));
      assert.include(answers[0], '"url":"https://github.com/example/repo/pull/7"');
      assert.notInclude(answers[0], repo);
      assert.include(answers[1], "could not ask GitHub");
      assert.include(answers[2], "could not ask GitHub");
    }),
  );
});
