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
import {
  countUnpushedCommits,
  parsePorcelainStatusZ,
  readCurrentBranch,
  StudioGitError,
  withoutPrivateCopies,
} from "./studioGitDiff.ts";
import {
  foldsNames,
  forgetIndexPaths,
  listCommittedEntries,
  listStagedEntries,
  namePrivateCopies,
  noPrivateCopies,
  pickPrivateCopies,
  type BranchPoint,
  type CopiesInCommits,
  type PrivateCopies,
  privateCopiesInCommits,
  readBranchPoint,
  resolveCommits,
} from "./studioPrivatePaths.ts";

/**
 * The minimum GitHub loop for a coding thread (`Effect 4`): commit, push, open
 * a PR, read its checks and comments, and merge after an explicit confirm.
 * Only the person's own `git` and `gh` sign-ins are used; Zeke never reads,
 * stores, or passes a token. Without `gh` (or signed out of it) commit and
 * push still work, and PR status says why it can't show more.
 */

const gitReadTimeoutMillis = 15_000;
export const gitWriteTimeoutMillis = 120_000;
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

export const shortDetail = (stderr: string): string => {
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

const isSafeRefName = (name: string): boolean =>
  name.length > 0 &&
  name.length <= 255 &&
  !name.startsWith("-") &&
  !name.includes("..") &&
  /^[\w./@+-]+$/u.test(name);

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
    if (recorded !== null && isSafeRefName(recorded)) {
      return recorded;
    }
    const remoteHead = yield* gitRead(git, folder, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    const named = firstOutputLine(remoteHead).replace(/^origin\//u, "");
    return remoteHead.ok && isSafeRefName(named) ? named : "main";
  });

const listRemotes = (git: string, folder: string): Effect.Effect<ReadonlyArray<string>> =>
  gitRead(git, folder, ["remote"]).pipe(
    Effect.map((result) =>
      result.ok
        ? result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(isSafeRefName)
        : [],
    ),
  );

const readUpstream = (git: string, folder: string): Effect.Effect<string | null> =>
  gitRead(git, folder, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).pipe(
    Effect.map((result) => {
      const upstream = firstOutputLine(result);
      return result.ok && upstream.length > 0 ? upstream : null;
    }),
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

const hasUncommittedChanges = (
  git: string,
  folder: string,
  copies: PrivateCopies,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    // Git names a new folder rather than the private file in it unless asked for all.
    const untracked = copies.files.length > 0 ? "all" : "normal";
    const status = yield* gitRead(git, folder, [
      "status",
      "--porcelain=v1",
      "-z",
      `--untracked-files=${untracked}`,
    ]);
    const entries = status.ok ? parsePorcelainStatusZ(status.stdout) : [];
    return (yield* withoutPrivateCopies(git, folder, copies, entries)).length > 0;
  });

export const ghAuthenticated = (gh: string, folder: string): Effect.Effect<boolean> =>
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
  /** Private files Zeke copied into the worktree. */
  readonly privateCopies?: PrivateCopies;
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
    const dirty = yield* hasUncommittedChanges(git, folder, args.privateCopies ?? noPrivateCopies);
    // Before its first push the branch has no copy to be behind.
    const counts =
      upstream !== null
        ? yield* aheadBehind(git, folder, "@{upstream}")
        : { ahead: (yield* countUnpushedCommits(git, folder, baseBranch)) ?? 0, behind: 0 };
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
    const pr = isSafeRefName(branch) ? yield* viewBranchPr(gh, folder, branch) : null;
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
    if (isDefaultBranchName(branch, baseBranch) || !isSafeRefName(branch)) {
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
  /** Private files Zeke copied into the worktree: never committed unless the branch has them. */
  readonly privateCopies?: PrivateCopies;
}

export interface StudioCommitResult {
  readonly sha: string;
  readonly branch: string | null;
  /** Copied private files that would have been committed, had Zeke not left them out. */
  readonly leftOut: ReadonlyArray<string>;
  /**
   * Copied private files the commit holds all the same, because a Git hook added them;
   * `null` when Zeke couldn't check.
   */
  readonly addedByHook: ReadonlyArray<string> | null;
}

const cannotCheckStaged = new StudioGitError({
  code: "commit_failed",
  message: "Zeke couldn't check these changes for private files, so nothing was committed.",
});

/**
 * Takes copied private files out of what is staged, whoever staged them, and
 * answers which. Done after staging: `git add` with an exclude fails while
 * the file is still ignored.
 */
const unstagePrivateCopies = (
  git: string,
  folder: string,
  copies: PrivateCopies,
  point: BranchPoint,
): Effect.Effect<ReadonlyArray<string>, StudioGitError> =>
  Effect.gen(function* () {
    const entries = yield* listStagedEntries(git, folder);
    const leftOut =
      entries === null ? null : yield* pickPrivateCopies({ git, folder, copies, entries, point });
    return leftOut !== null && (yield* forgetIndexPaths({ git, folder, names: leftOut }))
      ? leftOut
      : yield* cannotCheckStaged;
  });

const couldNotCheck = (
  code: "push_failed" | "pr_failed",
  where: string,
  outcome: string,
): StudioGitError =>
  new StudioGitError({
    code,
    message: `Zeke couldn't check this branch's commits for private files${where}, so ${outcome}. Try again.`,
  });

/** How Git reaches a remote: by its name, or at one address of it. */
interface RemotePlace {
  readonly remote: string;
  readonly config: ReadonlyArray<string>;
  readonly address: string;
}

/** By its name, so that everything set for the remote (a proxy, `uploadpack`) counts. */
const placeOf = (remote: string): RemotePlace => ({ remote, config: [], address: remote });

/**
 * At the very `url` Git answered with. Given as it is, Git would apply the person's `insteadOf`
 * rules to it once more; the stand-in's own rule is the longest that matches, so the only one used.
 */
const placeAt = (remote: string, url: string): RemotePlace => {
  const standIn = "zeke-remote-address";
  return { remote, config: ["-c", `url.${url}.insteadOf=${standIn}`], address: standIn };
};

interface RemoteHead {
  readonly commit: string;
  readonly branch: string;
}

/**
 * The branches a remote has right now, or its default ones alone (the one it names, and
 * `defaultBranch`), asked of the remote itself: `refs/remotes` may be out of date, comes from the
 * fetch URL alone, and an agent can write it. `null` without an answer, or without all of it.
 */
const readRemoteHeads = (
  git: string,
  folder: string,
  place: RemotePlace,
  defaultBranch?: string,
): Effect.Effect<ReadonlyArray<RemoteHead> | null> =>
  runStudioGitCommand(
    git,
    [
      ...place.config,
      "ls-remote",
      defaultBranch === undefined ? "--heads" : "--symref",
      "--",
      place.address,
      ...(defaultBranch === undefined ? [] : ["HEAD", `refs/heads/${defaultBranch}`]),
    ],
    {
      cwd: folder,
      timeoutMillis: gitWriteTimeoutMillis,
      maxStdoutBytes: 64 * 1024 * 1024,
      readOnly: true,
    },
  ).pipe(
    Effect.map((result) => {
      if (!result.ok || result.truncated) {
        return null;
      }
      const named = /^ref: refs\/heads\/(.+)\tHEAD$/mu.exec(result.stdout)?.[1];
      return result.stdout.split("\n").flatMap((line) => {
        const [commit = "", ref = ""] = line.split("\t");
        const branch = ref === "HEAD" ? named : /^refs\/heads\/(.+)$/u.exec(ref)?.[1];
        // A pattern also finds `refs/heads/any/HEAD`.
        const isAsked = defaultBranch === undefined || branch === defaultBranch || branch === named;
        return branch !== undefined && isAsked && !commit.startsWith("ref:")
          ? [{ commit, branch }]
          : [];
      });
    }),
  );

/** Of a repository's branches, how many that aren't here are fetched to look for a file. */
const maxFetchedHeads = 50;

/**
 * Fetches, in one request, those of `heads` that aren't here, first the ones whose branch had one
 * of `commits` when it was last fetched; says whether that worked.
 */
const fetchHeads = (args: {
  readonly git: string;
  readonly folder: string;
  readonly place: RemotePlace;
  readonly heads: ReadonlyArray<RemoteHead>;
  readonly commits: ReadonlyArray<string>;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const { git, folder, place } = args;
    const ids = args.heads.map((head) => head.commit);
    const here = new Set(yield* resolveCommits(git, folder, ids));
    let missing = args.heads.filter((head) => !here.has(head.commit));
    if (missing.length > maxFetchedHeads) {
      const prefix = `refs/remotes/${place.remote}/`;
      const had = yield* gitRead(git, folder, [
        "for-each-ref",
        "--format=%(refname)",
        ...args.commits.slice(0, maxFetchedHeads).map((commit) => `--contains=${commit}`),
        prefix,
      ]);
      const first = new Set(had.stdout.split("\n").map((ref) => ref.slice(prefix.length)));
      missing = [
        ...missing.filter((head) => first.has(head.branch)),
        ...missing.filter((head) => !first.has(head.branch)),
      ].slice(0, maxFetchedHeads);
    }
    if (missing.length === 0) {
      return true;
    }
    const fetched = yield* runStudioGitCommand(
      git,
      [
        ...place.config,
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--",
        place.address,
        ...new Set(missing.map((head) => head.commit)),
      ],
      { cwd: folder, timeoutMillis: gitWriteTimeoutMillis },
    );
    return fetched.ok;
  });

/** Branches that may show a file with a copy's name to be the repo's own. */
interface Voucher {
  readonly place: RemotePlace;
  readonly heads: Effect.Effect<ReadonlyArray<RemoteHead> | null>;
  /** The repo's own history, so the thread may also edit its files; else other people's branches. */
  readonly isDefault: boolean;
  /** What is there isn't sent, so it also settles a copy's content, which nothing else excuses. */
  readonly isDestination?: boolean;
}

/**
 * Refuses to send or merge commits that hold a private file Zeke copied into the worktree.
 * `vouchers` are asked one by one, and only while they can settle a file that looks like a copy, so
 * a branch without one costs no request.
 */
const refuseCopies = (args: {
  readonly git: string;
  readonly folder: string;
  readonly copies: PrivateCopies;
  readonly tips: ReadonlyArray<string>;
  /** What the destination has, of which `published` is the repo's own. */
  readonly atDestination: ReadonlyArray<string>;
  readonly published: ReadonlyArray<string>;
  readonly vouchers: ReadonlyArray<Voucher>;
  readonly code: "push_failed" | "pr_failed";
  readonly outcome: string;
}): Effect.Effect<void, StudioGitError> =>
  Effect.gen(function* () {
    const { git, folder, copies, tips, atDestination, code, outcome } = args;
    const published = [...args.published];
    const othersBranches: Array<string> = [];
    const find = (): Effect.Effect<CopiesInCommits, StudioGitError> =>
      privateCopiesInCommits({
        git,
        folder,
        copies,
        tips,
        atDestination,
        published,
        othersBranches,
      }).pipe(
        Effect.flatMap((found) =>
          found === null ? Effect.fail(couldNotCheck(code, "", outcome)) : Effect.succeed(found),
        ),
      );
    let found = yield* find();
    let unsure: string | null = null;
    for (const { place, heads: ask, isDefault, isDestination } of args.vouchers) {
      const canSettle = () =>
        found.byName.length > 0 || (isDestination === true && found.byContent.length > 0);
      if (!canSettle()) {
        continue;
      }
      const heads = yield* ask;
      if (heads !== null) {
        (isDefault ? published : othersBranches).push(...heads.map((head) => head.commit));
        found = yield* find();
      }
      if (canSettle()) {
        const { commits } = found;
        if (heads !== null && (yield* fetchHeads({ git, folder, place, heads, commits }))) {
          found = yield* find();
        } else if (found.byName.length > 0) {
          unsure ??= place.remote;
        }
      }
    }
    if (found.byName.length > 0 && found.byContent.length === 0 && unsure !== null) {
      return yield* new StudioGitError({
        code,
        message: `Zeke couldn't check with ${unsure} if the repo itself has ${namePrivateCopies(found.byName)}, which this branch's commits hold, so ${outcome}. Try again.`,
      });
    }
    const held = [...found.byContent, ...(unsure === null ? found.byName : [])];
    if (held.length === 0) {
      return yield* Effect.void;
    }
    const [it, files] = held.length > 1 ? ["them", "private files"] : ["it", "a private file"];
    return yield* new StudioGitError({
      code,
      message: `This branch's commits hold ${namePrivateCopies(held)}, ${files} Zeke copied into this worktree, so ${outcome}. Take ${it} out of those commits, then try again. A new commit that deletes ${it} isn't enough.`,
    });
  });

/** Where a push to `remote` goes, which may be several places and none that it fetches from. */
const pushUrlsOf = (
  git: string,
  folder: string,
  remote: string,
): Effect.Effect<ReadonlyArray<string>> =>
  gitRead(git, folder, ["remote", "get-url", "--push", "--all", remote]).pipe(
    Effect.map((result) =>
      result.ok ? result.stdout.split("\n").filter((line) => line !== "") : [],
    ),
  );

/** The remote the branch is pushed to: its own, else `origin`, else the first one. */
const pushRemoteOf = (
  git: string,
  folder: string,
  branch: string,
): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    const remotes = yield* listRemotes(git, folder);
    const configured = firstOutputLine(
      yield* gitRead(git, folder, ["config", "--get", `branch.${branch}.remote`]),
    );
    return remotes.includes(configured)
      ? configured
      : remotes.includes("origin")
        ? "origin"
        : remotes[0];
  });

interface GitHubRepository {
  readonly host: string;
  /** `owner/repo` */
  readonly name: string;
}

/** The repository a page on GitHub belongs to: its own, or a PR's. */
const repositoryOfPage = (url: string | null): GitHubRepository | null => {
  const found = /^https:\/\/([^/]+)\/([\w.-]+\/[\w.-]+)(?:\/|$)/u.exec(url ?? "");
  return found === null ? null : { host: found[1]!, name: found[2]! };
};

/**
 * The remotes that may be the PR's repository: those whose address, over HTTPS or SSH, is that
 * repository's, else (a rewritten address, say) all of them. A mirror is not asked when the
 * repository itself is there.
 */
const remotesOfRepository = (
  git: string,
  folder: string,
  repository: GitHubRepository,
): Effect.Effect<{ readonly remotes: ReadonlyArray<string>; readonly isCertain: boolean }> =>
  Effect.gen(function* () {
    const remotes = yield* listRemotes(git, folder);
    if (remotes.length === 1) {
      return { remotes, isCertain: true };
    }
    const host = repository.host.toLowerCase();
    const onHost: Array<string> = [];
    const onAlias: Array<string> = [];
    for (const remote of remotes) {
      const url = yield* gitRead(git, folder, ["config", "--get", `remote.${remote}.url`]);
      const address = firstOutputLine(url).toLowerCase();
      const found =
        /^(?:(?:https?|ssh|git):\/\/)?(?:[^/@]*@)?([^/:]+)(?::\d+(?=\/))?[/:]\/?(.+?)(?:\.git)?\/*$/u.exec(
          address,
        );
      if (found?.[2] !== repository.name.toLowerCase()) {
        continue;
      }
      // GitHub's SSH over the HTTPS port.
      if (found[1] === host || found[1] === `ssh.${host}`) {
        onHost.push(remote);
      } else if (/^(?:ssh:\/\/(?:[^/@]*@)?[^/:.]+[/:]|(?:[^/@]*@)?[^/:.]+:(?!\/))/u.test(address)) {
        // `git@github-work:owner/repo`: without a dot, a name from the person's SSH settings.
        onAlias.push(remote);
      }
    }
    const named = onHost.length > 0 ? onHost : onAlias;
    return named.length > 0 ? { remotes: named, isCertain: true } : { remotes, isCertain: false };
  });

const hasCommit = (git: string, folder: string, commit: string): Effect.Effect<boolean> =>
  resolveCommits(git, folder, [commit]).pipe(
    Effect.map((found) => found !== null && found.length === 1),
  );

/** Fetches `ref` from `remotes`, one after the other, until `commit` is here; says whether it is. */
const fetchCommit = (args: {
  readonly git: string;
  readonly folder: string;
  readonly remotes: ReadonlyArray<string>;
  readonly ref: string;
  readonly commit: string;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const { git, folder, commit } = args;
    for (const remote of args.remotes) {
      if (yield* hasCommit(git, folder, commit)) {
        return true;
      }
      yield* runStudioGitCommand(
        git,
        ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, args.ref],
        { cwd: folder, timeoutMillis: ghReadTimeoutMillis },
      );
    }
    return yield* hasCommit(git, folder, commit);
  });

type PrOutcome = "nothing was sent" | "it wasn't merged";

/** The repository `gh` opens a PR in, which in a fork may be any of the remotes', or another. */
const readPrRepository = (
  gh: string,
  folder: string,
): Effect.Effect<GitHubRepository, StudioGitError> =>
  runStudioGitCommand(gh, ["repo", "view", "--json", "url"], {
    cwd: folder,
    timeoutMillis: ghReadTimeoutMillis,
    maxStdoutBytes: 64 * 1024,
  }).pipe(
    Effect.flatMap((read) => {
      const repository = read.ok
        ? repositoryOfPage(asString(asRecord(parseJson(read.stdout))?.url))
        : null;
      return repository === null
        ? Effect.fail(couldNotCheck("pr_failed", " on GitHub", "nothing was sent"))
        : Effect.succeed(repository);
    }),
  );

/**
 * The commit a branch has on GitHub now, or `null` without such a branch. No remote can stand in
 * for this answer, and the repository is always named: `gh api` would pick one by other rules
 * than `gh pr` does.
 */
const readBranchOnGitHub = (args: {
  readonly gh: string;
  readonly folder: string;
  readonly repository: GitHubRepository;
  readonly branch: string;
  readonly outcome: PrOutcome;
}): Effect.Effect<string | null, StudioGitError> =>
  Effect.gen(function* () {
    const { host, name } = args.repository;
    const read = yield* runStudioGitCommand(
      args.gh,
      ["api", `repos/${name}/git/ref/heads/${args.branch}`, `--hostname=${host}`],
      { cwd: args.folder, timeoutMillis: ghReadTimeoutMillis, maxStdoutBytes: 64 * 1024 },
    );
    if (!read.ok && /HTTP (?:404|409)/u.test(read.stderr)) {
      return null;
    }
    const data = read.ok ? asRecord(parseJson(read.stdout)) : null;
    return (
      asString(asRecord(data?.object)?.sha) ??
      (yield* couldNotCheck("pr_failed", " on GitHub", args.outcome))
    );
  });

/**
 * Refuses a PR, to open or to merge, whose commits hold a private copy. `heads` are the commits
 * it offers. They are checked with what is here; GitHub is asked for its base only when something
 * looks like a copy, since a base that moved on may have brought that file in itself.
 */
const refusePrivateCopiesInPr = (args: {
  readonly git: string;
  readonly gh: string;
  readonly folder: string;
  readonly copies: PrivateCopies;
  readonly heads: ReadonlyArray<{ readonly commit: string; readonly ref: string | null }>;
  readonly branch: string;
  readonly baseBranch: string;
  /** The base's commit as the PR names it, which may be an older one. */
  readonly baseCommit: string | null;
  readonly repository: GitHubRepository;
  readonly outcome: PrOutcome;
}): Effect.Effect<void, StudioGitError> =>
  Effect.gen(function* () {
    const { git, gh, folder, copies, branch, baseBranch, repository, outcome } = args;
    const { remotes, isCertain } = yield* remotesOfRepository(git, folder, repository);
    for (const { commit, ref } of args.heads) {
      // A teammate's commit, or one GitHub made itself ("Update branch"), may not be here yet.
      if (ref !== null) {
        yield* fetchCommit({ git, folder, remotes, ref, commit });
      }
    }
    const tips = args.heads.map((head) => head.commit);
    const check = { git, folder, copies, tips };
    const base = args.baseCommit !== null ? [args.baseCommit] : [];
    const found = yield* privateCopiesInCommits({ ...check, atDestination: base, published: base });
    if (found !== null && found.byContent.length + found.byName.length === 0) {
      return yield* Effect.void;
    }
    const commit = yield* readBranchOnGitHub({
      gh,
      folder,
      repository,
      outcome,
      branch: baseBranch,
    });
    if (commit !== null) {
      const ref = `refs/heads/${baseBranch}`;
      if (!(yield* fetchCommit({ git, folder, remotes, ref, commit }))) {
        return yield* couldNotCheck("pr_failed", ` against ${baseBranch}`, outcome);
      }
      base.push(commit);
    }
    // A teammate's branch merged in may hold a file with a copy's name; the thread's own can't
    // speak for itself, nor can a remote that may be another repository.
    const upstream = firstOutputLine(
      yield* gitRead(git, folder, ["config", "--get", `branch.${branch}.merge`]),
    );
    const own = new Set([branch, upstream.replace(/^refs\/heads\//u, "")]);
    return yield* refuseCopies({
      ...check,
      atDestination: base,
      published: base,
      vouchers: (isCertain ? remotes : []).map((remote) => ({
        place: placeOf(remote),
        heads: readRemoteHeads(git, folder, placeOf(remote)).pipe(
          Effect.map((heads) => heads?.filter((head) => !own.has(head.branch)) ?? null),
        ),
        isDefault: false,
      })),
      code: "pr_failed",
      outcome,
    });
  });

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
    const copies = args.privateCopies ?? noPrivateCopies;
    const isGuarded = copies.files.length > 0;
    if (args.stageAll !== false) {
      // Where `env` and `ENV` are two files, a wrong `core.ignorecase`, which an agent can set,
      // would have Git stage a copy's content under the name of the repo's own file.
      const disk = isGuarded ? ["-c", `core.ignorecase=${foldsNames(args.folder)}`] : [];
      const added = yield* runStudioGitCommand(args.git, [...disk, "add", "--all"], write);
      if (!added.ok) {
        return yield* new StudioGitError({
          code: "commit_failed",
          message: "Git couldn't stage these changes. Try again.",
        });
      }
    }
    // Read before the commit, which ends a merge and may itself add a copy to HEAD.
    const point = isGuarded ? yield* readBranchPoint(args.git, args.folder) : null;
    if (isGuarded && point === null) {
      return yield* cannotCheckStaged;
    }
    const leftOut =
      point !== null ? yield* unstagePrivateCopies(args.git, args.folder, copies, point) : [];
    const staged = yield* runStudioGitCommand(
      args.git,
      ["diff", "--cached", "--quiet", "--no-ext-diff"],
      write,
    );
    if (staged.ok) {
      return yield* new StudioGitError({
        code: "nothing_to_commit",
        message:
          leftOut.length > 0
            ? `There's nothing else to commit. Zeke left out ${namePrivateCopies(leftOut)}, copied into this worktree and private.`
            : "There's nothing to commit.",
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
    // A `pre-commit` hook that stages files itself runs after they were left out.
    const entries =
      point === null
        ? []
        : yield* listCommittedEntries(args.git, args.folder, ["-1", firstOutputLine(sha)]);
    const addedByHook =
      entries === null || (isGuarded && !sha.ok)
        ? null
        : yield* pickPrivateCopies({
            git: args.git,
            folder: args.folder,
            copies,
            entries,
            point,
          });
    return {
      sha: firstOutputLine(sha),
      branch: yield* readCurrentBranch(args.git, args.folder),
      leftOut,
      addedByHook,
    };
  });

export interface PushArgs {
  readonly git: string;
  readonly folder: string;
  readonly baseBranch: string | null;
  /** Private files Zeke copied into the worktree: a commit holding one is never pushed. */
  readonly privateCopies?: PrivateCopies;
}

export interface StudioPushResult {
  readonly branch: string;
  readonly remote: string;
}

export const pushStudioBranch = (args: PushArgs): Effect.Effect<StudioPushResult, StudioGitError> =>
  Effect.gen(function* () {
    const branch = yield* requireFeatureBranch(args.git, args.folder, args.baseBranch);
    const remote = yield* pushRemoteOf(args.git, args.folder, branch);
    if (remote === undefined) {
      return yield* new StudioGitError({
        code: "no_remote",
        message: "This repository has no remote to push to yet.",
      });
    }
    // One commit is checked and that same one is pushed, whatever is committed in between.
    const [head] = (yield* resolveCommits(args.git, args.folder, ["HEAD"])) ?? [];
    if (head === undefined) {
      return yield* new StudioGitError({
        code: "push_failed",
        message: "Git couldn't read this branch's latest commit. Try again.",
      });
    }
    const copies = args.privateCopies ?? noPrivateCopies;
    if (copies.files.length > 0) {
      const { git, folder } = args;
      const outcome = "nothing was sent";
      const urls = yield* pushUrlsOf(git, folder, remote);
      if (urls.length === 0) {
        return yield* couldNotCheck("push_failed", "", outcome);
      }
      const defaultBranch = yield* resolveDefaultBranch(git, folder, args.baseBranch);
      // Any remote's default branch vouches for a file's name, never for its content. An agent
      // that pushes its copy there by itself is out of scope.
      const vouchers = (yield* listRemotes(git, folder)).map((name) => ({
        place: placeOf(name),
        heads: readRemoteHeads(git, folder, placeOf(name), defaultBranch).pipe(
          Effect.map((heads) => heads?.filter((there) => there.branch !== branch) ?? null),
        ),
        isDefault: true,
      }));
      const fetchUrl = firstOutputLine(yield* gitRead(git, folder, ["remote", "get-url", remote]));
      for (const url of urls) {
        const place = url === fetchUrl ? placeOf(remote) : placeAt(remote, url);
        const heads = yield* readRemoteHeads(git, folder, place);
        if (heads === null) {
          return yield* couldNotCheck("push_failed", ` with ${remote}`, outcome);
        }
        yield* refuseCopies({
          git,
          folder,
          copies,
          outcome,
          tips: [head],
          atDestination: heads.map((there) => there.commit),
          published: [],
          // Last, what the destination has already but isn't here, such as a branch that moved on.
          vouchers: [
            ...vouchers,
            { place, heads: Effect.succeed(heads), isDefault: false, isDestination: true },
          ],
          code: "push_failed",
        });
      }
    }
    const pushed = yield* runStudioGitCommand(
      args.git,
      ["push", remote, `${head}:refs/heads/${branch}`],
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
    // What `--set-upstream` does, which needs a branch's name rather than its commit.
    for (const [key, value] of [
      ["remote", remote],
      ["merge", `refs/heads/${branch}`],
    ] as const) {
      yield* runStudioGitCommand(args.git, ["config", `branch.${branch}.${key}`, value], {
        cwd: args.folder,
        timeoutMillis: gitReadTimeoutMillis,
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
  /** The branch the PR merges into; missing uses the default branch. */
  readonly baseBranch: string | null;
  readonly title: string;
  readonly body: string;
  readonly draft?: boolean;
  /** Private files Zeke copied into the worktree: a PR never offers a commit holding one. */
  readonly privateCopies?: PrivateCopies;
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
    const baseBranch =
      args.baseBranch ?? (yield* resolveDefaultBranch(args.git, args.folder, args.defaultBranch));
    if (!isSafeRefName(baseBranch)) {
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
    const copies = args.privateCopies ?? noPrivateCopies;
    let checked: GitHubRepository | null = null;
    if (copies.files.length > 0) {
      // An agent may have pushed a copy there and dropped it here since. Other places the branch
      // is pushed to are no part of a PR, and Push checks each of them itself.
      const outcome = "nothing was sent";
      const repository = yield* readPrRepository(gh, args.folder);
      checked = repository;
      const there = yield* readBranchOnGitHub({
        gh,
        folder: args.folder,
        repository,
        branch,
        outcome,
      });
      yield* refusePrivateCopiesInPr({
        git: args.git,
        gh,
        folder: args.folder,
        copies,
        heads: [
          { commit: "HEAD", ref: null },
          ...(there !== null ? [{ commit: there, ref: `refs/heads/${branch}` }] : []),
        ],
        branch,
        baseBranch,
        baseCommit: null,
        repository,
        outcome,
      });
    }
    const upstream = yield* readUpstream(args.git, args.folder);
    const ahead =
      upstream === null ? 1 : (yield* aheadBehind(args.git, args.folder, "@{upstream}")).ahead;
    if (upstream === null || ahead > 0) {
      yield* args.push;
    }
    // Title and branches go as single `--flag=value` arguments and the body on
    // stdin: none of them can become a flag or a command.
    const created = yield* runStudioGitCommand(
      gh,
      [
        "pr",
        "create",
        // The one that was checked, whatever `GH_REPO` says.
        ...(checked !== null ? [`--repo=${checked.host}/${checked.name}`] : []),
        `--head=${branch}`,
        `--base=${baseBranch}`,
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
  /** Private files Zeke copied into the worktree: a PR holding one, opened elsewhere, isn't merged. */
  readonly privateCopies?: PrivateCopies;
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
      [
        "pr",
        "view",
        prRef,
        "--json",
        "number,state,url,headRefOid,headRefName,baseRefName,baseRefOid",
      ],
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
    const copies = args.privateCopies ?? noPrivateCopies;
    const url = asString(data.url);
    const repository = repositoryOfPage(url);
    if (copies.files.length > 0) {
      if (repository === null) {
        return yield* couldNotCheck("pr_failed", " on GitHub", "it wasn't merged");
      }
      yield* refusePrivateCopiesInPr({
        git: args.git,
        gh,
        folder: args.folder,
        copies,
        // Exactly what `--match-head-commit` lets GitHub merge, wherever else the branch is.
        heads: [{ commit: args.expectedHeadSha, ref: `refs/pull/${args.prNumber}/head` }],
        branch,
        baseBranch:
          asString(data.baseRefName) ??
          (yield* resolveDefaultBranch(args.git, args.folder, args.defaultBranch)),
        baseCommit: asString(data.baseRefOid),
        repository,
        outcome: "it wasn't merged",
      });
    }
    // `--match-head-commit` makes GitHub refuse too if a push lands in between.
    const merged = yield* runStudioGitCommand(
      gh,
      // By its page, which no `GH_REPO` can turn into another repository's PR.
      [
        "pr",
        "merge",
        repository !== null && url !== null ? url : prRef,
        `--${args.method}`,
        `--match-head-commit=${args.expectedHeadSha}`,
      ],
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
