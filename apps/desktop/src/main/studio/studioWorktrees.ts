import type { StudioProjectCodebase } from "@zeke/shared";
import { isUntitledStudioChat } from "@zeke/shared/studioTitles";
import { Data, Effect, Semaphore } from "effect";
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { buildSanitizedChildEnv, resolveFinderSafePathAsync } from "../../runner/pathResolver.ts";
import { escalateKillProcessGroup, isSafeTargetPgid } from "../../runner/ProcessHost.ts";
import { isSafeIdSegment } from "../../studio/fsHelpers.ts";
import { isWithinDirectory } from "../../studio/pathContainment.ts";
import { type ListedWorktree, parseWorktreeList, runFileDetailed } from "./studioCodebases.ts";
import { runStudioGitCommand } from "./studioGitCommand.ts";
import {
  countCommitsNotOn,
  countUnpushedCommits,
  parsePorcelainStatusZ,
  withoutPrivateCopies,
} from "./studioGitDiff.ts";
import { noPrivateCopies, type PrivateCopies } from "./studioPrivatePaths.ts";

export { parseWorktreeList };

/**
 * A thread's own Git worktree (`Effect 4`).
 *
 * Worktrees live in Studio's storage at `<scopeDir>/worktrees/<chatId>/`, never
 * beside the person's checkout, so they stay inside the scope's account and
 * workspace. Zeke only ever removes a folder there that Git itself lists as a
 * linked worktree of the thread's own repository. Git runs through a binary
 * `resolveGitBinary` found (never the macOS stub that asks to install tools).
 */

export class StudioWorktreeError extends Data.TaggedError("StudioWorktreeError")<{
  readonly code:
    | "git_unavailable"
    | "missing"
    | "not_owned"
    | "create_failed"
    | "setup_failed"
    | "remove_failed"
    | "io_error";
  readonly message: string;
}> {}

const worktreeAddTimeoutMillis = 120_000;
const worktreeRemoveTimeoutMillis = 60_000;
const gitQueryTimeoutMillis = 10_000;
/** A setup command (dependency install) may take a while, but never forever. */
export const worktreeSetupTimeoutMillis = 15 * 60_000;
const setupOutputTailBytes = 8 * 1024;
const maxSlugLength = 40;

export const worktreesRootDir = (scopeDir: string): string => path.join(scopeDir, "worktrees");

export const chatWorktreeContainerDir = (scopeDir: string, chatId: string): string =>
  path.join(worktreesRootDir(scopeDir), chatId);

/**
 * Worktree path namespaced per `(chatId, codebaseId)` so switching a thread to
 * another codebase never collides with or bricks its prior worktree.
 */
export const chatWorktreeDir = (scopeDir: string, chatId: string, codebaseId?: string): string =>
  codebaseId !== undefined
    ? path.join(worktreesRootDir(scopeDir), chatId, codebaseId)
    : path.join(worktreesRootDir(scopeDir), chatId);

/** A branch-safe slug of a thread title: lowercase words joined by `-`, or `thread`. */
export const worktreeBranchSlug = (title: string): string => {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, maxSlugLength)
    .replace(/-+$/gu, "");
  return isUntitledStudioChat(title) || slug.length === 0 ? "thread" : slug;
};

const realpathOrNull = (candidate: string): string | null => {
  try {
    return realpathSync.native(candidate);
  } catch {
    return null;
  }
};

const isRealDirectory = (candidate: string): boolean => {
  try {
    return lstatSync(candidate).isDirectory();
  } catch {
    return false;
  }
};

const lstatOrNull = (candidate: string) => {
  try {
    return lstatSync(candidate);
  } catch {
    return null;
  }
};

const firstLine = (text: string): string => text.split("\n")[0]?.trim() ?? "";

const listWorktrees = (
  git: string,
  repoRoot: string,
): Effect.Effect<ReadonlyArray<ListedWorktree>, StudioWorktreeError> =>
  runFileDetailed(git, ["worktree", "list", "--porcelain"], repoRoot, gitQueryTimeoutMillis).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed(parseWorktreeList(result.stdout))
        : Effect.fail(
            new StudioWorktreeError({
              code: "io_error",
              message: "Could not read this repository's worktrees. Try again.",
            }),
          ),
    ),
  );

export interface OwnedWorktree {
  /** The worktree's canonical folder. */
  readonly path: string;
  readonly branch: string | null;
  /** The repository's canonical Git common dir, which `git commit` writes into. */
  readonly gitCommonDir: string;
}

/**
 * Where a thread's saved worktree is, if that is a real folder in the thread's own place. For
 * reading there only: whether Git knows it as well is `verifyOwnedWorktree`'s to say.
 */
export const savedWorktreeFolder = (args: {
  readonly scopeDir: string;
  readonly chatId: string;
  readonly codebaseId: string;
  readonly worktreePath: string;
}): string | null => {
  const root = realpathOrNull(worktreesRootDir(args.scopeDir));
  if (
    root === null ||
    !isSafeIdSegment(args.chatId) ||
    !isSafeIdSegment(args.codebaseId) ||
    !isRealDirectory(args.worktreePath)
  ) {
    return null;
  }
  const folder = realpathOrNull(args.worktreePath);
  const own = path.join(root, args.chatId);
  return folder === own || folder === path.join(own, args.codebaseId) ? folder : null;
};

/**
 * Proves `worktreePath` is this thread's linked worktree of `codebase`: a real
 * folder at exactly `<worktreesRoot>/<chatId>`, listed by `git worktree list`
 * in the codebase's own checkout (and not that checkout itself), sharing the
 * codebase's Git common dir. Anything else is refused, never removed or run in.
 */
export const verifyOwnedWorktree = (args: {
  readonly git: string;
  readonly codebase: StudioProjectCodebase;
  readonly scopeDir: string;
  readonly chatId: string;
  readonly worktreePath: string;
}): Effect.Effect<OwnedWorktree, StudioWorktreeError> =>
  Effect.gen(function* () {
    const missing = new StudioWorktreeError({
      code: "missing",
      message: `This thread's own copy is missing or moved. Put it back, or start a new thread in ${args.codebase.name}.`,
    });
    const notOwned = new StudioWorktreeError({
      code: "not_owned",
      message: "This thread's worktree folder isn't one Zeke made for it, so Zeke won't use it.",
    });
    const canonicalRoot = realpathOrNull(worktreesRootDir(args.scopeDir));
    if (canonicalRoot === null) {
      return yield* missing;
    }
    if (!isSafeIdSegment(args.chatId) || !isSafeIdSegment(args.codebase.codebaseId)) {
      return yield* notOwned;
    }
    const expectedScoped = path.join(canonicalRoot, args.chatId, args.codebase.codebaseId);
    const expectedLegacy = path.join(canonicalRoot, args.chatId);
    if (!isRealDirectory(args.worktreePath)) {
      return yield* missing;
    }
    const canonical = realpathOrNull(args.worktreePath);
    if (canonical === null) {
      return yield* missing;
    }
    if (
      (canonical !== expectedScoped && canonical !== expectedLegacy) ||
      !isWithinDirectory(canonicalRoot, canonical)
    ) {
      return yield* notOwned;
    }
    const listed = yield* listWorktrees(args.git, args.codebase.rootPath);
    const entry = listed.find((item) => realpathOrNull(item.path) === canonical);
    if (entry === undefined || entry.isMain) {
      return yield* notOwned;
    }
    const commonDirResult = yield* runFileDetailed(
      args.git,
      ["rev-parse", "--git-common-dir"],
      canonical,
      gitQueryTimeoutMillis,
    );
    const gitCommonDir = commonDirResult.ok
      ? realpathOrNull(path.resolve(canonical, commonDirResult.stdout))
      : null;
    const expectedCommonDir =
      args.codebase.gitCommonDir === null ? null : realpathOrNull(args.codebase.gitCommonDir);
    if (gitCommonDir === null || expectedCommonDir === null || gitCommonDir !== expectedCommonDir) {
      return yield* notOwned;
    }
    return { path: canonical, branch: entry.branch, gitCommonDir };
  });

const branchExists = (git: string, repoRoot: string, branch: string): Effect.Effect<boolean> =>
  runFileDetailed(
    git,
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    repoRoot,
    gitQueryTimeoutMillis,
  ).pipe(Effect.map((result) => result.ok));

/** `feat/<slug>`, or `feat/<slug>-<suffix>` when that branch already exists. */
export const pickWorktreeBranch = (args: {
  readonly git: string;
  readonly repoRoot: string;
  readonly title: string;
  readonly chatId: string;
}): Effect.Effect<string, StudioWorktreeError> =>
  Effect.gen(function* () {
    const base = `feat/${worktreeBranchSlug(args.title)}`;
    const chatSuffix = args.chatId
      .replace(/[^a-z0-9]/giu, "")
      .slice(0, 6)
      .toLowerCase();
    const candidates = [
      base,
      ...(chatSuffix.length > 0 ? [`${base}-${chatSuffix}`] : []),
      ...Array.from({ length: 4 }, () => `${base}-${Math.random().toString(36).slice(2, 8)}`),
    ];
    for (const candidate of candidates) {
      if (!(yield* branchExists(args.git, args.repoRoot, candidate))) {
        return candidate;
      }
    }
    return yield* new StudioWorktreeError({
      code: "create_failed",
      message: "Could not pick a free branch name for this thread. Try again.",
    });
  });

const appendBounded = (current: string, chunk: Buffer | string): string =>
  (current + chunk.toString()).slice(-setupOutputTailBytes);

/**
 * Runs a slow Git command (such as `git worktree add`) in its own process group
 * so interrupting or timing out stops Git AND any child filter/LFS processes and
 * awaits their exit before partial-directory cleanup or lease release runs.
 */
const runGitWorktreeAddProcess = (
  git: string,
  args: ReadonlyArray<string>,
  cwd: string,
  timeoutMillis: number,
): Effect.Effect<
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly stderr: string; readonly timedOut: boolean }
> =>
  Effect.callback((resume) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const child = spawn(git, [...args], {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
        // The commit asked for, never what an agent's `refs/replace` puts in its place.
        GIT_NO_REPLACE_OBJECTS: "1",
        LC_ALL: "C",
      },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const pgid = child.pid ?? 0;
    const closed = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("close", () => resolve());
      child.once("error", () => resolve());
    });
    const killGroupAndWait = async (): Promise<void> => {
      if (process.platform !== "win32" && isSafeTargetPgid(pgid)) {
        await escalateKillProcessGroup(pgid, 2_000);
      } else if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await closed;
    };
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = appendBounded(stderr, chunk);
    });
    const finish = (
      result:
        | { readonly ok: true; readonly stdout: string }
        | { readonly ok: false; readonly stderr: string; readonly timedOut: boolean },
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resume(Effect.succeed(result));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void killGroupAndWait().then(() => {
        finish({ ok: false, stderr: stderr.trim(), timedOut: true });
      });
    }, timeoutMillis);
    child.on("error", (error) => {
      finish({ ok: false, stderr: error.message, timedOut: false });
    });
    child.on("close", (code) => {
      if (code === 0 && !timedOut) {
        finish({ ok: true, stdout: stdout.trim() });
      } else {
        finish({ ok: false, stderr: stderr.trim(), timedOut });
      }
    });
    return Effect.promise(async () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        await killGroupAndWait();
      }
    });
  });

export interface ProvisionedWorktree extends OwnedWorktree {
  /** `true` when this call made the worktree; `false` when it adopted an earlier one. */
  readonly created: boolean;
}

/**
 * Makes (or adopts) this thread's worktree at `<scopeDir>/worktrees/<chatId>`
 * on a new `feat/<slug>` branch from `baseRef`.
 * A folder already there is adopted only when Git lists it as this
 * repository's worktree; anything else is refused and left alone.
 */
export const provisionChatWorktree = (args: {
  readonly git: string;
  readonly codebase: StudioProjectCodebase;
  readonly scopeDir: string;
  readonly chatId: string;
  readonly title: string;
  readonly baseRef: string;
  /** `git worktree add` runs hooks, which with a `core.hooksPath` such as `.husky` come with the commit. */
  readonly withoutHooks?: boolean;
}): Effect.Effect<ProvisionedWorktree, StudioWorktreeError> =>
  Effect.gen(function* () {
    if (!isSafeIdSegment(args.chatId) || !isSafeIdSegment(args.codebase.codebaseId)) {
      return yield* new StudioWorktreeError({
        code: "io_error",
        message: "Invalid identifier for this thread's worktree.",
      });
    }
    const root = worktreesRootDir(args.scopeDir);
    const chatContainer = chatWorktreeContainerDir(args.scopeDir, args.chatId);
    const target = chatWorktreeDir(args.scopeDir, args.chatId, args.codebase.codebaseId);
    yield* Effect.try({
      try: () => {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        if (!isRealDirectory(root)) {
          throw new Error("worktrees root is not a real directory");
        }
        mkdirSync(chatContainer, { recursive: true, mode: 0o700 });
        if (!isRealDirectory(chatContainer)) {
          throw new Error("chat worktree container is not a real directory");
        }
      },
      catch: () =>
        new StudioWorktreeError({
          code: "io_error",
          message: "Could not prepare a folder for this thread's worktree.",
        }),
    });
    if (lstatOrNull(target) !== null) {
      const adopted = yield* verifyOwnedWorktree({ ...args, worktreePath: target }).pipe(
        Effect.mapError(
          () =>
            new StudioWorktreeError({
              code: "not_owned",
              message:
                "A folder for this thread's worktree already exists and isn't one Zeke can use. Move it out of Zeke's storage, then try again.",
            }),
        ),
      );
      return { ...adopted, created: false };
    }
    const branch = yield* pickWorktreeBranch({
      git: args.git,
      repoRoot: args.codebase.rootPath,
      title: args.title,
      chatId: args.chatId,
    });
    const cleanupPartialWorktree = Effect.gen(function* () {
      // Clean up any partial directory left behind by a failed/timed-out/interrupted
      // `git worktree add` (we verified `lstatOrNull(target) === null` beforehand under
      // `checkoutLeases`) so retries aren't permanently blocked by an un-adoptable stub folder.
      const canonicalRoot = realpathOrNull(root);
      const statAfter = lstatOrNull(target);
      const canonicalTarget =
        statAfter !== null && !statAfter.isSymbolicLink() ? realpathOrNull(target) : null;
      if (
        canonicalRoot !== null &&
        canonicalTarget !== null &&
        isWithinDirectory(canonicalRoot, canonicalTarget) &&
        canonicalTarget !== canonicalRoot
      ) {
        try {
          rmSync(canonicalTarget, { recursive: true, force: true });
        } catch {
          // Best-effort partial cleanup before returning the original Git failure.
        }
        yield* runFileDetailed(
          args.git,
          ["worktree", "prune"],
          args.codebase.rootPath,
          gitQueryTimeoutMillis,
        );
      }
    });
    const added = yield* runGitWorktreeAddProcess(
      args.git,
      // Without `--no-track` the branch would follow the default branch it starts
      // from, and count and push its commits against that instead of its own.
      [
        ...(args.withoutHooks === true ? ["-c", `core.hooksPath=${devNull}`] : []),
        "worktree",
        "add",
        "--no-track",
        "-b",
        branch,
        "--",
        target,
        args.baseRef,
      ],
      args.codebase.rootPath,
      worktreeAddTimeoutMillis,
    ).pipe(Effect.onInterrupt(() => cleanupPartialWorktree));
    if (!added.ok) {
      yield* cleanupPartialWorktree;
      const detail = firstLine(added.stderr);
      return yield* new StudioWorktreeError({
        code: "create_failed",
        message: added.timedOut
          ? "Creating this thread's worktree took too long. Try again."
          : `Could not create this thread's worktree${detail.length > 0 ? `: ${detail}` : "."}`,
      });
    }
    const owned = yield* verifyOwnedWorktree({ ...args, worktreePath: target });
    return { ...owned, created: true };
  });

/**
 * Removes this thread's worktree folder with `git worktree remove --force`,
 * only after `verifyOwnedWorktree` proves Zeke made it. The branch stays.
 */
export const removeOwnedWorktree = (args: {
  readonly git: string;
  readonly codebase: StudioProjectCodebase;
  readonly scopeDir: string;
  readonly chatId: string;
  readonly worktreePath: string;
}): Effect.Effect<void, StudioWorktreeError> =>
  Effect.gen(function* () {
    const owned = yield* verifyOwnedWorktree(args);
    const removed = yield* runFileDetailed(
      args.git,
      ["worktree", "remove", "--force", "--", owned.path],
      args.codebase.rootPath,
      worktreeRemoveTimeoutMillis,
    );
    return yield* removed.ok
      ? Effect.void
      : Effect.fail(
          new StudioWorktreeError({
            code: "remove_failed",
            message: "Could not remove this thread's worktree folder. It's still on disk.",
          }),
        );
  });

export interface WorktreeChanges {
  readonly modifiedCount: number;
  readonly unpushedCount: number;
  /** Some commits are on no branch, so they go with the folder. */
  readonly hasBranchlessCommits: boolean;
  /** Git couldn't say, so the counts may be too low. */
  readonly couldNotCheck: boolean;
}

/**
 * What a worktree holds that no remote has: uncommitted files, and commits.
 */
export const inspectWorktreeChanges = (args: {
  readonly git: string;
  readonly worktreePath: string;
  readonly defaultBranch: string | null;
  /** The branch checked out there, or `null` on a detached HEAD. */
  readonly branch: string | null;
  /** Private files copied in, which are not the thread's work. */
  readonly privateCopies?: PrivateCopies;
}): Effect.Effect<WorktreeChanges> =>
  Effect.gen(function* () {
    const { git, worktreePath, defaultBranch } = args;
    const privateCopies = args.privateCopies ?? noPrivateCopies;
    const status = yield* runStudioGitCommand(
      git,
      // Git names a new folder rather than the private file in it unless asked for all.
      [
        "status",
        "--porcelain=v1",
        "-z",
        `--untracked-files=${privateCopies.files.length > 0 ? "all" : "normal"}`,
      ],
      { cwd: worktreePath, timeoutMillis: gitQueryTimeoutMillis, readOnly: true },
    );
    const modifiedCount = status.ok
      ? (yield* withoutPrivateCopies(
          git,
          worktreePath,
          privateCopies,
          parsePorcelainStatusZ(status.stdout),
        )).length
      : 0;
    const unpushedCount = yield* countUnpushedCommits(git, worktreePath, defaultBranch);
    const branchlessCount =
      args.branch === null
        ? yield* countCommitsNotOn(git, worktreePath, ["--branches", "--remotes"])
        : 0;
    return {
      modifiedCount,
      unpushedCount: unpushedCount ?? 0,
      hasBranchlessCommits: (branchlessCount ?? 0) > 0,
      couldNotCheck: !status.ok || unpushedCount === null || branchlessCount === null,
    };
  });

export interface SetupCommandResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  /** The last few KB of combined output, for a plain error. */
  readonly outputTail: string;
}

/**
 * Runs an approved setup command in a new worktree with `/bin/sh -c`, a
 * Finder-safe `PATH`, and an allowlisted environment. Output is bounded, the
 * command runs in its own process group, and interrupting this Effect (Stop,
 * quit) kills that whole group.
 */
export const runWorktreeSetupCommand = (args: {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMillis?: number;
}): Effect.Effect<SetupCommandResult> =>
  Effect.gen(function* () {
    const resolvedPath = yield* Effect.promise(() => resolveFinderSafePathAsync());
    return yield* Effect.callback<SetupCommandResult>((resume) => {
      let tail = "";
      let settled = false;
      let timedOut = false;
      const append = (chunk: Buffer | string) => {
        tail = (tail + chunk.toString()).slice(-setupOutputTailBytes);
      };
      const child = spawn("/bin/sh", ["-c", args.command], {
        cwd: args.cwd,
        env: buildSanitizedChildEnv({ resolvedPath }),
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const pgid = child.pid ?? 0;
      const killGroupAndWait = (): Promise<void> => {
        if (process.platform !== "win32" && isSafeTargetPgid(pgid)) {
          return escalateKillProcessGroup(pgid, 2_000).then(() => undefined);
        }
        return new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          child.once("close", () => resolve());
          child.kill("SIGKILL");
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        void killGroupAndWait();
      }, args.timeoutMillis ?? worktreeSetupTimeoutMillis);
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      const finish = (result: SetupCommandResult) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resume(Effect.succeed(result));
      };
      child.on("error", (error) => {
        finish({ ok: false, exitCode: null, timedOut: false, outputTail: error.message });
      });
      child.on("close", (code) => {
        finish({ ok: code === 0 && !timedOut, exitCode: code, timedOut, outputTail: tail });
      });
      return Effect.promise(async () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          await killGroupAndWait();
        }
      });
    });
  });

/**
 * One lease per repository (keyed by its canonical Git common dir or root), so
 * `git worktree add` and `git worktree remove` for two threads never race in
 * the same repository's metadata.
 */
export const makeCheckoutLeases = () => {
  const semaphores = new Map<string, Semaphore.Semaphore>();
  const leaseFor = (key: string): Semaphore.Semaphore => {
    let semaphore = semaphores.get(key);
    if (semaphore === undefined) {
      semaphore = Semaphore.makeUnsafe(1);
      semaphores.set(key, semaphore);
    }
    return semaphore;
  };
  return {
    withCheckoutLease: <A, E, R>(
      key: string,
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> => leaseFor(key).withPermits(1)(effect),
  };
};

export type StudioCheckoutLeases = ReturnType<typeof makeCheckoutLeases>;

/** The lease key for a codebase's repository. */
export const checkoutLeaseKey = (codebase: StudioProjectCodebase): string =>
  codebase.gitCommonDir ?? codebase.rootPath;
