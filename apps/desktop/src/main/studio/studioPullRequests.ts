import {
  type StudioChatPrStatus,
  type StudioChatPullRequest,
  type StudioPrCheck,
  type StudioPrCheckStatus,
  type StudioPrComment,
  type StudioPrMergeMethod,
  type StudioPrState,
  studioStaleMergeMessage,
} from "@zeke/shared/studioPrLoop";
import { Effect } from "effect";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { resolveFinderSafePathAsync } from "../../runner/pathResolver.ts";
import { firstOutputLine, runStudioGitCommand } from "./studioGitCommand.ts";
import { readCurrentBranch, StudioGitError } from "./studioGitDiff.ts";
import { defaultBranchRemote, isGitRefName, listRemotes } from "./studioGitRemotes.ts";

/**
 * The minimum GitHub loop for a coding thread (`Effect 4`): commit, push, open
 * a PR, read its checks and comments, and merge after an explicit confirm.
 * Only the person's own `git` and `gh` sign-ins are used; Zeke never reads,
 * stores, or passes a token. Without `gh` (or signed out of it) commit and
 * push still work, and PR status says why it can't show more.
 */

const gitReadTimeoutMillis = 15_000;
const gitWriteTimeoutMillis = 120_000;
const ghReadTimeoutMillis = 30_000;
const ghWriteTimeoutMillis = 120_000;
const maxGhOutputBytes = 8 * 1024 * 1024;
const maxCommentBodyChars = 4_000;
const maxComments = 50;
const maxChecks = 100;
const maxErrorDetailChars = 300;

const isExecutableFile = (candidate: string): boolean => {
  try {
    if (!lstatSync(realpathSync.native(candidate)).isFile()) {
      return false;
    }
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** A `gh` that is really installed: on `PATH`, a Finder-safe `PATH`, or the usual Homebrew places. */
export const resolveGhBinary = (
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const finderPath = yield* Effect.promise(() =>
      resolveFinderSafePathAsync().catch(() => env.PATH ?? ""),
    );
    const exe = platform === "win32" ? "gh.exe" : "gh";
    const dirs = [
      ...(env.PATH ?? "").split(path.delimiter),
      ...finderPath.split(path.delimiter),
      ...(platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
    ].filter((dir) => dir.length > 0 && path.isAbsolute(dir));
    for (const dir of new Set(dirs)) {
      const candidate = path.join(dir, exe);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
    return null;
  });

const redactSecrets = (text: string): string =>
  text
    .replace(/\b(https?:\/\/)[^@\s/]+@/giu, "$1***@")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/gu, "***");

const shortDetail = (stderr: string): string => {
  const line = redactSecrets(
    stderr
      .split("\n")
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && !/^hint:/iu.test(item))
      .slice(-2)
      .join(" "),
  );
  return line.length > maxErrorDetailChars ? `${line.slice(0, maxErrorDetailChars)}…` : line;
};

/** `main`, `master`, or the repository's own default branch. */
export const isDefaultBranchName = (branch: string, baseBranch: string | null): boolean =>
  branch === baseBranch || branch === "main" || branch === "master";

const gitRead = (git: string, folder: string, args: ReadonlyArray<string>) =>
  runStudioGitCommand(git, args, {
    cwd: folder,
    timeoutMillis: gitReadTimeoutMillis,
    readOnly: true,
  });

/**
 * The repository's default branch: the codebase's own record, else what
 * `origin/HEAD` names, else `main`. Push and PR refuse it as a source.
 */
const resolveDefaultBranch = (
  git: string,
  folder: string,
  recorded: string | null,
): Effect.Effect<string> =>
  Effect.gen(function* () {
    if (recorded !== null && isGitRefName(recorded)) {
      return recorded;
    }
    const remoteHead = yield* gitRead(git, folder, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    const named = firstOutputLine(remoteHead).replace(/^origin\//u, "");
    return remoteHead.ok && isGitRefName(named) ? named : "main";
  });

const readUpstream = (git: string, folder: string): Effect.Effect<string | null> =>
  gitRead(git, folder, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).pipe(
    Effect.map((result) => {
      const upstream = firstOutputLine(result);
      return result.ok && upstream.length > 0 ? upstream : null;
    }),
  );

const refExists = (git: string, folder: string, ref: string): Effect.Effect<boolean> =>
  gitRead(git, folder, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).pipe(
    Effect.map((result) => result.ok && firstOutputLine(result).length > 0),
  );

/** Commits on HEAD not on `ref` (ahead), and on `ref` not on HEAD (behind). */
const aheadBehind = (
  git: string,
  folder: string,
  ref: string,
): Effect.Effect<{ readonly ahead: number; readonly behind: number }> =>
  gitRead(git, folder, ["rev-list", "--left-right", "--count", `${ref}...HEAD`]).pipe(
    Effect.map((result) => {
      const [behind, ahead] = firstOutputLine(result).split(/\s+/u).map(Number);
      return result.ok && Number.isFinite(behind) && Number.isFinite(ahead)
        ? { ahead: ahead ?? 0, behind: behind ?? 0 }
        : { ahead: 0, behind: 0 };
    }),
  );

const hasUncommittedChanges = (git: string, folder: string): Effect.Effect<boolean> =>
  gitRead(git, folder, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]).pipe(
    Effect.map((result) => result.ok && result.stdout.length > 0),
  );

const ghAuthenticated = (gh: string, folder: string): Effect.Effect<boolean> =>
  runStudioGitCommand(gh, ["auth", "status"], {
    cwd: folder,
    timeoutMillis: ghReadTimeoutMillis,
  }).pipe(Effect.map((result) => result.ok));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asRecord = (value: unknown): Record<string, unknown> | null =>
  isRecord(value) ? value : null;

const upper = (value: unknown): string => (typeof value === "string" ? value.toUpperCase() : "");

const idOf = (value: unknown, fallback: string): string =>
  typeof value === "string" || typeof value === "number" ? String(value) : fallback;

const asString = (value: unknown): string | null => (typeof value === "string" ? value : null);

const loginOf = (value: unknown): string =>
  asString(asRecord(value)?.login) ?? asString(asRecord(value)?.name) ?? "Someone";

const boundBody = (body: string): string =>
  body.length > maxCommentBodyChars ? `${body.slice(0, maxCommentBodyChars)}…` : body;

const checkStatusOf = (item: Record<string, unknown>): StudioPrCheckStatus => {
  // A commit status (`StatusContext`) names itself `context`; a check run, `name`.
  if (typeof item.context === "string") {
    const state = upper(item.state);
    if (state === "SUCCESS") return "passed";
    if (state === "FAILURE" || state === "ERROR") return "failed";
    return "pending";
  }
  const status = upper(item.status);
  if (status !== "COMPLETED") {
    return "pending";
  }
  const conclusion = upper(item.conclusion);
  if (conclusion === "SUCCESS" || conclusion === "NEUTRAL") return "passed";
  if (conclusion === "SKIPPED") return "skipped";
  return "failed";
};

/** Reads `statusCheckRollup` from `gh pr view --json`: check runs and commit statuses alike. */
export const parsePrChecks = (rollup: unknown): ReadonlyArray<StudioPrCheck> => {
  if (!Array.isArray(rollup)) {
    return [];
  }
  const checks: Array<StudioPrCheck> = [];
  for (const raw of rollup.slice(0, maxChecks)) {
    const item = asRecord(raw);
    if (item === null) {
      continue;
    }
    const name = asString(item.name) ?? asString(item.context) ?? "Check";
    checks.push({
      name,
      status: checkStatusOf(item),
      url: asString(item.detailsUrl) ?? asString(item.targetUrl),
    });
  }
  return checks;
};

/**
 * Conversation comments, review summaries with text, and inline review
 * comments, oldest first; only the newest `maxComments`, each body bounded.
 */
export const parsePrComments = (
  view: Record<string, unknown>,
  inline: unknown,
): ReadonlyArray<StudioPrComment> => {
  const comments: Array<StudioPrComment> = [];
  for (const raw of Array.isArray(view.comments) ? view.comments : []) {
    const item = asRecord(raw);
    const body = asString(item?.body)?.trim() ?? "";
    if (item === null || body.length === 0) continue;
    comments.push({
      id: idOf(item.id, `comment-${comments.length}`),
      author: loginOf(item.author),
      path: null,
      line: null,
      body: boundBody(body),
      url: asString(item.url),
      createdAt: asString(item.createdAt) ?? "",
    });
  }
  for (const raw of Array.isArray(view.reviews) ? view.reviews : []) {
    const item = asRecord(raw);
    const body = asString(item?.body)?.trim() ?? "";
    if (item === null || body.length === 0) continue;
    comments.push({
      id: idOf(item.id, `review-${comments.length}`),
      author: loginOf(item.author),
      path: null,
      line: null,
      body: boundBody(body),
      url: asString(item.url),
      createdAt: asString(item.submittedAt) ?? asString(item.createdAt) ?? "",
    });
  }
  for (const raw of Array.isArray(inline) ? inline : []) {
    const item = asRecord(raw);
    const body = asString(item?.body)?.trim() ?? "";
    if (item === null || body.length === 0) continue;
    const line =
      typeof item.line === "number"
        ? item.line
        : typeof item.original_line === "number"
          ? item.original_line
          : null;
    comments.push({
      id: idOf(item.id, `inline-${comments.length}`),
      author: loginOf(item.user),
      path: asString(item.path),
      line,
      body: boundBody(body),
      url: asString(item.html_url),
      createdAt: asString(item.created_at) ?? "",
    });
  }
  return comments
    .toSorted((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
    .slice(-maxComments);
};

const prStateOf = (value: unknown): StudioPrState => {
  const state = upper(value);
  return state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open";
};

const prViewFields =
  "number,title,url,state,isDraft,headRefOid,headRefName,baseRefName,mergeable,statusCheckRollup,comments,reviews";

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const prReadFailed = new StudioGitError({
  code: "pr_failed",
  message: "Could not read this branch's pull request from GitHub. Try again.",
});

/** The branch's pull request (open, merged, or closed), or `null` when it has none. */
const viewBranchPr = (
  gh: string,
  folder: string,
  branch: string,
): Effect.Effect<StudioChatPullRequest | null, StudioGitError> =>
  Effect.gen(function* () {
    // Omit a positional branch argument because `gh pr view 42` interprets an all-digit
    // branch name as PR #42; inspecting the current checkout in `cwd` and verifying
    // `headRefName` avoids resolving an unrelated PR.
    const view = yield* runStudioGitCommand(gh, ["pr", "view", "--json", prViewFields], {
      cwd: folder,
      timeoutMillis: ghReadTimeoutMillis,
      maxStdoutBytes: maxGhOutputBytes,
    });
    if (!view.ok) {
      if (/no (open )?pull requests? found/iu.test(view.stderr)) {
        return null;
      }
      return yield* prReadFailed;
    }
    const data = asRecord(parseJson(view.stdout));
    const prNumber = data?.number;
    if (data === null || typeof prNumber !== "number") {
      return yield* prReadFailed;
    }
    const headRefName = asString(data.headRefName);
    if (headRefName !== null && headRefName !== branch) {
      return null;
    }
    const state = prStateOf(data.state);
    let inline: unknown = [];
    if (state === "open") {
      // `{owner}/{repo}` is filled in by `gh` from this checkout's remote.
      // Sort descending so even on heavily reviewed PRs (>100 comments), the
      // newest inline review comments are always fetched within one bounded call.
      const inlineAnswer = yield* runStudioGitCommand(
        gh,
        [
          "api",
          `repos/{owner}/{repo}/pulls/${prNumber}/comments?sort=created&direction=desc&per_page=100`,
        ],
        { cwd: folder, timeoutMillis: ghReadTimeoutMillis, maxStdoutBytes: maxGhOutputBytes },
      );
      inline = inlineAnswer.ok ? parseJson(inlineAnswer.stdout) : [];
    }
    return {
      number: prNumber,
      title: asString(data.title) ?? `PR #${prNumber}`,
      url: asString(data.url) ?? "",
      state,
      isDraft: data.isDraft === true,
      headSha: asString(data.headRefOid),
      baseBranch: asString(data.baseRefName),
      mergeable: asString(data.mergeable),
      checks: parsePrChecks(data.statusCheckRollup),
      comments: parsePrComments(data, inline),
    };
  });

export interface PrStatusArgs {
  readonly git: string;
  readonly gh: string | null;
  readonly folder: string;
  readonly baseBranch: string | null;
  /** The remote saved with `baseBranch`, if any. */
  readonly baseRemote?: string | null;
}

export const inspectStudioPrStatus = (
  args: PrStatusArgs,
): Effect.Effect<StudioChatPrStatus, StudioGitError> =>
  Effect.gen(function* () {
    const { git, gh, folder } = args;
    const baseBranch = yield* resolveDefaultBranch(git, folder, args.baseBranch);
    const branch = yield* readCurrentBranch(git, folder);
    const remotes = yield* listRemotes(git, folder);
    const upstream = yield* readUpstream(git, folder);
    const dirty = yield* hasUncommittedChanges(git, folder);
    let counts = { ahead: 0, behind: 0 };
    if (upstream !== null) {
      counts = yield* aheadBehind(git, folder, "@{upstream}");
    } else if (isGitRefName(baseBranch)) {
      const remote = yield* defaultBranchRemote({
        git,
        folder,
        defaultBranch: baseBranch,
        savedRemote: args.baseRemote ?? null,
      });
      const remoteBase = remote !== null ? `refs/remotes/${remote}/${baseBranch}` : null;
      const compareRef =
        remoteBase !== null && (yield* refExists(git, folder, remoteBase))
          ? remoteBase
          : (yield* refExists(git, folder, `refs/heads/${baseBranch}`))
            ? `refs/heads/${baseBranch}`
            : null;
      if (compareRef !== null) {
        counts = yield* aheadBehind(git, folder, compareRef);
      }
    }
    const base = {
      branch,
      baseBranch,
      hasUncommittedChanges: dirty,
      aheadCount: counts.ahead,
      behindCount: counts.behind,
      hasUpstream: upstream !== null,
    };
    const unavailable = (reason: StudioChatPrStatus["unavailableReason"]): StudioChatPrStatus => ({
      available: false,
      unavailableReason: reason,
      ...base,
      pr: null,
    });
    if (remotes.length === 0) {
      return unavailable("no_remote");
    }
    if (branch === null || isDefaultBranchName(branch, baseBranch)) {
      return unavailable("on_default_branch");
    }
    if (gh === null) {
      return unavailable("no_gh");
    }
    if (!(yield* ghAuthenticated(gh, folder))) {
      return unavailable("not_authenticated");
    }
    // A branch name that could read as a flag is never handed to `gh`.
    const pr = isGitRefName(branch) ? yield* viewBranchPr(gh, folder, branch) : null;
    return { available: true, unavailableReason: null, ...base, pr };
  });

const requireFeatureBranch = (
  git: string,
  folder: string,
  recordedDefault: string | null,
): Effect.Effect<string, StudioGitError> =>
  Effect.gen(function* () {
    const baseBranch = yield* resolveDefaultBranch(git, folder, recordedDefault);
    const branch = yield* readCurrentBranch(git, folder);
    if (branch === null) {
      return yield* new StudioGitError({
        code: "detached",
        message: "This checkout isn't on a branch. Switch to a branch, then try again.",
      });
    }
    if (isDefaultBranchName(branch, baseBranch) || !isGitRefName(branch)) {
      return yield* new StudioGitError({
        code: "default_branch",
        message: `This thread works on ${branch}. Studio only pushes and opens PRs from a feature branch, so start a worktree thread for this change.`,
      });
    }
    return branch;
  });

export interface CommitArgs {
  readonly git: string;
  readonly folder: string;
  readonly message: string;
  /** Stage every change (new files too) first. Missing means `true`. */
  readonly stageAll?: boolean;
}

export interface StudioCommitResult {
  readonly sha: string;
  readonly branch: string | null;
}

export const commitStudioChanges = (
  args: CommitArgs,
): Effect.Effect<StudioCommitResult, StudioGitError> =>
  Effect.gen(function* () {
    const message = args.message.trim();
    if (message.length === 0 || message.includes("\0")) {
      return yield* new StudioGitError({
        code: "commit_failed",
        message: "Write a short commit message first.",
      });
    }
    const write = { cwd: args.folder, timeoutMillis: gitWriteTimeoutMillis };
    if (args.stageAll !== false) {
      const added = yield* runStudioGitCommand(args.git, ["add", "--all"], write);
      if (!added.ok) {
        return yield* new StudioGitError({
          code: "commit_failed",
          message: "Git couldn't stage these changes. Try again.",
        });
      }
    }
    const staged = yield* runStudioGitCommand(
      args.git,
      ["diff", "--cached", "--quiet", "--no-ext-diff"],
      write,
    );
    if (staged.ok) {
      return yield* new StudioGitError({
        code: "nothing_to_commit",
        message: "There's nothing to commit.",
      });
    }
    if (staged.exitCode !== 1) {
      return yield* new StudioGitError({
        code: "commit_failed",
        message: "Git couldn't read what's staged. Try again.",
      });
    }
    // The message goes in on stdin, so quotes, backticks, or `$(…)` stay text.
    const committed = yield* runStudioGitCommand(args.git, ["commit", "--quiet", "--file=-"], {
      ...write,
      input: `${message}\n`,
    });
    if (!committed.ok) {
      const detail = shortDetail(committed.stderr);
      return yield* new StudioGitError({
        code: "commit_failed",
        message:
          detail.length > 0 ? `Git didn't commit: ${detail}` : "Git didn't commit. Try again.",
      });
    }
    const sha = yield* gitRead(args.git, args.folder, ["rev-parse", "HEAD"]);
    return {
      sha: firstOutputLine(sha),
      branch: yield* readCurrentBranch(args.git, args.folder),
    };
  });

export interface PushArgs {
  readonly git: string;
  readonly folder: string;
  readonly baseBranch: string | null;
}

export interface StudioPushResult {
  readonly branch: string;
  readonly remote: string;
}

export const pushStudioBranch = (args: PushArgs): Effect.Effect<StudioPushResult, StudioGitError> =>
  Effect.gen(function* () {
    const branch = yield* requireFeatureBranch(args.git, args.folder, args.baseBranch);
    const remotes = yield* listRemotes(args.git, args.folder);
    const configured = yield* gitRead(args.git, args.folder, [
      "config",
      "--get",
      `branch.${branch}.remote`,
    ]);
    const configuredRemote = firstOutputLine(configured);
    const remote = remotes.includes(configuredRemote)
      ? configuredRemote
      : remotes.includes("origin")
        ? "origin"
        : remotes[0];
    if (remote === undefined) {
      return yield* new StudioGitError({
        code: "no_remote",
        message: "This repository has no remote to push to yet.",
      });
    }
    const pushed = yield* runStudioGitCommand(
      args.git,
      ["push", "--set-upstream", remote, `HEAD:refs/heads/${branch}`],
      { cwd: args.folder, timeoutMillis: gitWriteTimeoutMillis },
    );
    if (!pushed.ok) {
      const detail = shortDetail(pushed.stderr);
      return yield* new StudioGitError({
        code: "push_failed",
        message: pushed.timedOut
          ? "Pushing took too long. Check your connection and try again."
          : detail.length > 0
            ? `Git couldn't push this branch: ${detail}`
            : "Git couldn't push this branch. Check your access to the repository and try again.",
      });
    }
    return { branch, remote };
  });

const requireGh = (gh: string | null, folder: string): Effect.Effect<string, StudioGitError> =>
  Effect.gen(function* () {
    if (gh === null) {
      return yield* new StudioGitError({
        code: "gh_unavailable",
        message: "Install and sign in to GitHub CLI (gh auth login) to open and track PRs here.",
      });
    }
    if (!(yield* ghAuthenticated(gh, folder))) {
      return yield* new StudioGitError({
        code: "not_authenticated",
        message: "Sign in to GitHub CLI (gh auth login) to open and track PRs here.",
      });
    }
    return gh;
  });

export interface CreatePrArgs {
  readonly git: string;
  readonly gh: string | null;
  readonly folder: string;
  /** The repository's default branch as the codebase recorded it. */
  readonly defaultBranch: string | null;
  /**
   * The branch the person chose to merge into; `null` leaves it to `gh`, whose
   * repository may be a fork's parent with another default branch.
   */
  readonly baseBranch: string | null;
  readonly title: string;
  readonly body: string;
  readonly draft?: boolean;
  /** Pushes the branch first; the caller holds the checkout lease around it. */
  readonly push: Effect.Effect<StudioPushResult, StudioGitError>;
}

export interface StudioCreatePrResult {
  readonly url: string;
  readonly number: number | null;
}

export const createStudioPr = (
  args: CreatePrArgs,
): Effect.Effect<StudioCreatePrResult, StudioGitError> =>
  Effect.gen(function* () {
    const title = args.title.trim();
    if (title.length === 0 || /[\0\r\n]/u.test(title)) {
      return yield* new StudioGitError({
        code: "pr_failed",
        message: "Give the PR a one-line title first.",
      });
    }
    const { baseBranch } = args;
    if (baseBranch !== null && !isGitRefName(baseBranch)) {
      return yield* new StudioGitError({
        code: "pr_failed",
        message: "That base branch name isn't one Git allows.",
      });
    }
    const gh = yield* requireGh(args.gh, args.folder);
    const branch = yield* requireFeatureBranch(args.git, args.folder, args.defaultBranch);
    if (branch === baseBranch) {
      return yield* new StudioGitError({
        code: "default_branch",
        message: "A PR needs a base branch other than the one it comes from.",
      });
    }
    const upstream = yield* readUpstream(args.git, args.folder);
    const counts =
      upstream === null ? null : yield* aheadBehind(args.git, args.folder, "@{upstream}");
    if (counts === null || counts.ahead > 0) {
      yield* args.push;
    } else if (counts.behind > 0) {
      return yield* new StudioGitError({
        code: "pr_failed",
        message: "This branch has newer commits on GitHub. Pull them first, then open the PR.",
      });
    }
    // No `--head`: a bare branch name there means one in the repository the PR
    // goes to, so `gh` finds it by the upstream the push set, a fork's too.
    // Title and base go as single `--flag=value` arguments and the body on
    // stdin: none of them can become a flag or a command.
    const created = yield* runStudioGitCommand(
      gh,
      [
        "pr",
        "create",
        ...(baseBranch !== null ? [`--base=${baseBranch}`] : []),
        `--title=${title}`,
        "--body-file=-",
        ...(args.draft === true ? ["--draft"] : []),
      ],
      { cwd: args.folder, timeoutMillis: ghWriteTimeoutMillis, input: args.body },
    );
    if (!created.ok) {
      const detail = shortDetail(created.stderr);
      return yield* new StudioGitError({
        code: "pr_failed",
        message:
          detail.length > 0
            ? `GitHub didn't open the PR: ${detail}`
            : "GitHub didn't open the PR. Try again.",
      });
    }
    const url =
      created.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^https?:\/\//u.test(line))
        .at(-1) ?? "";
    const numberMatch = /\/pull\/(\d+)/u.exec(url);
    return { url, number: numberMatch !== null ? Number(numberMatch[1]) : null };
  });

export interface MergePrArgs {
  readonly git: string;
  readonly gh: string | null;
  readonly folder: string;
  readonly defaultBranch: string | null;
  readonly prNumber: number;
  readonly expectedHeadSha: string;
  readonly method: StudioPrMergeMethod;
  /** Only an explicit Confirm merge passes `true`. */
  readonly confirmed: boolean;
}

export const mergeStudioPr = (
  args: MergePrArgs,
): Effect.Effect<{ readonly merged: true }, StudioGitError> =>
  Effect.gen(function* () {
    if (!args.confirmed) {
      return yield* new StudioGitError({
        code: "not_confirmed",
        message: "Confirm the merge first.",
      });
    }
    if (!Number.isSafeInteger(args.prNumber) || args.prNumber <= 0) {
      return yield* new StudioGitError({
        code: "pr_failed",
        message: "Invalid pull request number.",
      });
    }
    if (!/^[0-9a-f]{7,64}$/iu.test(args.expectedHeadSha)) {
      return yield* new StudioGitError({
        code: "stale_head",
        message: studioStaleMergeMessage,
      });
    }
    const branch = yield* requireFeatureBranch(args.git, args.folder, args.defaultBranch);
    const gh = yield* requireGh(args.gh, args.folder);
    const prRef = String(args.prNumber);
    const view = yield* runStudioGitCommand(
      gh,
      ["pr", "view", prRef, "--json", "number,state,headRefOid,headRefName"],
      { cwd: args.folder, timeoutMillis: ghReadTimeoutMillis, maxStdoutBytes: 64 * 1024 },
    );
    const data = view.ok ? asRecord(parseJson(view.stdout)) : null;
    if (data === null) {
      return yield* prReadFailed;
    }
    if (prStateOf(data.state) !== "open") {
      return yield* new StudioGitError({
        code: "stale_head",
        message: "This PR isn't open anymore. Refresh to see where it stands.",
      });
    }
    // Only this thread's own PR: one whose head is the branch checked out here.
    if (asString(data.headRefName) !== branch) {
      return yield* new StudioGitError({
        code: "pr_failed",
        message: "That PR isn't for this thread's branch. Refresh and try again.",
      });
    }
    if (asString(data.headRefOid)?.toLowerCase() !== args.expectedHeadSha.toLowerCase()) {
      return yield* new StudioGitError({ code: "stale_head", message: studioStaleMergeMessage });
    }
    // `--match-head-commit` makes GitHub refuse too if a push lands in between.
    const merged = yield* runStudioGitCommand(
      gh,
      ["pr", "merge", prRef, `--${args.method}`, `--match-head-commit=${args.expectedHeadSha}`],
      { cwd: args.folder, timeoutMillis: ghWriteTimeoutMillis },
    );
    if (!merged.ok) {
      const detail = shortDetail(merged.stderr);
      return yield* new StudioGitError({
        code: "pr_failed",
        message:
          detail.length > 0
            ? `GitHub didn't merge this PR: ${detail}`
            : "GitHub didn't merge this PR. Try again.",
      });
    }
    return { merged: true as const };
  });
