import {
  sameStudioScope,
  type StudioChat,
  type StudioPickedCodebaseFolder,
  type StudioProjectCodebase,
  type StudioScope,
  type StudioSettings,
} from "@zeke/shared";
import type { StudioPrivateFilesFound } from "@zeke/shared/studioPrivateFiles";
import { isManagedStudioCodebaseOrigin } from "@zeke/shared/studioState";
import { Data, Effect } from "effect";
import { execFile } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { isWithinDirectoryCaseInsensitive } from "../../studio/pathContainment.ts";
import type {
  StudioAnswer,
  StudioAttachProjectCodebaseRequest,
  StudioCodebaseRemovalInfo,
  StudioCodebaseStorageUsage,
  StudioDetachProjectCodebaseRequest,
  StudioFindPrivateFilesRequest,
  StudioMoveCodebaseToProjectRequest,
  StudioPatch,
  StudioPickCodebaseFolderRequest,
  StudioRemoveManagedCodebaseResult,
  StudioSetChatExecutionTargetRequest,
  StudioUpdateProjectCodebaseRequest,
} from "../../studioIpc.ts";
import {
  type DetachCodebaseResult,
  type MoveCodebaseToProjectResult,
  StudioInvalidInputError,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  buildSingleChatSummary,
  scopeKeyOf,
  studioDisabledAnswer,
  type StudioProjection,
} from "./studioProjection.ts";
import { findPrivateFiles } from "./studioPrivateFiles.ts";

/**
 * Folders and Git checkouts a project's threads may work in (`Effect 4`).
 *
 * Every path is canonicalized before it is trusted, so a symlink can never
 * stand in for Zeke's own storage. Git is asked only through a binary that is
 * really installed: on a Mac without developer tools `/usr/bin/git` is a stub
 * that opens the "install command line tools" prompt, so it is used only when
 * `xcode-select` reports tools that hold a real `git`.
 */

export class StudioCodebaseError extends Data.TaggedError("StudioCodebaseError")<{
  readonly code:
    | "invalid_path"
    | "not_found"
    | "not_directory"
    | "containment"
    | "changed"
    | "git_inspection_failed"
    | "io_error";
  readonly message: string;
}> {}

/** What `canonicalizeCodebaseFolder` needs from `StudioDirectories`. */
export type StudioCodebaseRootGuard = Pick<
  StudioDirectoriesService,
  "isInsideManagedOrDeniedRoot" | "enclosesManagedOrDeniedRoot"
> & {
  readonly isInsideScopeCodebasesDir?: StudioDirectoriesService["isInsideScopeCodebasesDir"];
};

const gitTimeoutMillis = 3_000;

/**
 * The folder's real absolute path. Refuses anything that is not a directory,
 * and any folder inside, or holding, Zeke's own storage or a denied root
 * (unless `allowManagedScope` is passed for a Studio-managed codebase living
 * inside that scope's `codebases/` directory).
 */
export const canonicalizeCodebaseFolder = (
  rawPath: string,
  guard: StudioCodebaseRootGuard,
  options?: { readonly allowManagedScope?: StudioScope },
): string => {
  if (rawPath.length === 0 || rawPath.includes("\0") || !path.isAbsolute(rawPath)) {
    throw new StudioCodebaseError({
      code: "invalid_path",
      message: "Choose a folder on this computer.",
    });
  }
  let canonical: string;
  try {
    lstatSync(rawPath);
    canonical = realpathSync.native(rawPath);
  } catch {
    throw new StudioCodebaseError({
      code: "not_found",
      message: "That folder could not be found.",
    });
  }
  let isDirectory = false;
  try {
    isDirectory = lstatSync(canonical).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new StudioCodebaseError({
      code: "not_directory",
      message: "Choose a folder, not a file.",
    });
  }
  if (path.dirname(canonical) === canonical) {
    throw new StudioCodebaseError({
      code: "containment",
      message: "Choose a project folder, not the whole disk.",
    });
  }
  const allowedManaged =
    options?.allowManagedScope !== undefined &&
    guard.isInsideScopeCodebasesDir?.(options.allowManagedScope, canonical) === true;
  if (
    guard.enclosesManagedOrDeniedRoot(canonical) ||
    (!allowedManaged && guard.isInsideManagedOrDeniedRoot(canonical))
  ) {
    throw new StudioCodebaseError({
      code: "containment",
      message: "Zeke's own folders can't be linked. Choose a project folder.",
    });
  }
  return canonical;
};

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

export type RunFileResult =
  | { readonly ok: true; readonly stdout: string }
  | {
      readonly ok: false;
      readonly stdout: string;
      readonly stderr: string;
      readonly timedOut: boolean;
    };

/** Runs `file` without a shell; never fails, and kills the child when interrupted. */
export const runFileDetailed = (
  file: string,
  args: ReadonlyArray<string>,
  cwd?: string,
  timeoutMillis: number = gitTimeoutMillis,
): Effect.Effect<RunFileResult> =>
  Effect.callback<RunFileResult>((resume) => {
    const child = execFile(
      file,
      [...args],
      {
        ...(cwd !== undefined ? { cwd } : {}),
        timeout: timeoutMillis,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
          LC_ALL: "C",
        },
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resume(Effect.succeed({ ok: true, stdout: stdout.trim() }));
        } else {
          resume(
            Effect.succeed({
              ok: false,
              stdout: typeof stdout === "string" ? stdout.trim() : "",
              stderr: typeof stderr === "string" ? stderr.trim() : "",
              timedOut: Boolean((error as { killed?: boolean }).killed),
            }),
          );
        }
      },
    );
    return Effect.sync(() => {
      child.kill();
    });
  });

const runFile = (
  file: string,
  args: ReadonlyArray<string>,
  cwd?: string,
): Effect.Effect<string | null> =>
  runFileDetailed(file, args, cwd).pipe(Effect.map((result) => (result.ok ? result.stdout : null)));

const macosStubGit = "/usr/bin/git";

/**
 * A `git` that runs without asking to install anything, or `null`. Looks on
 * `PATH` and in the usual Homebrew places; on macOS the system stub counts
 * only when `xcode-select -p` names tools that hold their own `git`.
 */
export const resolveGitBinary = (
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const exe = platform === "win32" ? "git.exe" : "git";
    const searchDirs = [
      ...(env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0),
      ...(platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
    ];
    for (const dir of searchDirs) {
      const candidate = path.join(dir, exe);
      if (platform === "darwin" && candidate === macosStubGit) {
        continue;
      }
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
    if (platform !== "darwin") {
      return null;
    }
    const developerDir = yield* runFile("/usr/bin/xcode-select", ["-p"]);
    if (
      developerDir !== null &&
      developerDir.length > 0 &&
      existsSync(path.join(developerDir, "usr", "bin", "git")) &&
      isExecutableFile(macosStubGit)
    ) {
      return macosStubGit;
    }
    return null;
  });

/** `ref: refs/heads/<branch>` from `<root>/.git/HEAD`, for when no `git` is installed. */
const readHeadBranch = (gitDir: string): string | null => {
  try {
    const head = readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    const match = /^ref: refs\/heads\/(.+)$/u.exec(head);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
};

const lstatOrNull = (candidate: string): Stats | null => {
  try {
    return lstatSync(candidate);
  } catch {
    return null;
  }
};

const realpathOrNull = (candidate: string): string | null => {
  try {
    return realpathSync.native(candidate);
  } catch {
    return null;
  }
};

const maxGitConfigBytes = 1024 * 1024;

/** Whether `<gitDir>/config` declares at least one `[remote ...]`. */
const readHasGitRemoteFromConfig = (gitDir: string): boolean => {
  try {
    const configPath = path.join(gitDir, "config");
    const stat = lstatSync(configPath);
    return (
      stat.isFile() &&
      stat.size <= maxGitConfigBytes &&
      /^\s*\[remote\s/m.test(readFileSync(configPath, "utf8"))
    );
  } catch {
    return false;
  }
};

const notGit = (rootPath: string): StudioPickedCodebaseFolder => ({
  name: path.basename(rootPath),
  rootPath,
  isGitRepo: false,
  hasRemote: false,
  defaultBranch: null,
  gitCommonDir: null,
});

/**
 * What Git says about a canonical folder. Only a checkout's own top folder
 * counts as a Git repository; a folder inside one is attached as a plain folder.
 */
export const discoverGitInfo = (
  rootPath: string,
  options?: { readonly gitBinary?: string | null },
): Effect.Effect<StudioPickedCodebaseFolder, StudioCodebaseError> =>
  Effect.gen(function* () {
    const dotGit = path.join(rootPath, ".git");
    const dotGitStat = lstatOrNull(dotGit);
    if (dotGitStat === null) {
      return notGit(rootPath);
    }
    const git = options?.gitBinary !== undefined ? options.gitBinary : yield* resolveGitBinary();
    if (git === null) {
      // No usable git: read `.git/HEAD` directly; a `.git` file (a worktree) stays a folder.
      return dotGitStat.isDirectory()
        ? {
            ...notGit(rootPath),
            isGitRepo: true,
            hasRemote: readHasGitRemoteFromConfig(dotGit),
            defaultBranch: readHeadBranch(dotGit),
            gitCommonDir: dotGit,
          }
        : notGit(rootPath);
    }
    const topLevelResult = yield* runFileDetailed(git, ["rev-parse", "--show-toplevel"], rootPath);
    if (!topLevelResult.ok) {
      // Distinguish a genuine non-repo from ownership, config, permission, or timeout failures
      // so a broken Git inspection never silently downgrades `worktree` mode to plain `folder`.
      if (!topLevelResult.timedOut && /not a git repository/iu.test(topLevelResult.stderr)) {
        return notGit(rootPath);
      }
      return yield* new StudioCodebaseError({
        code: "git_inspection_failed",
        message:
          "Could not inspect this Git repository. Check its ownership, permissions, or Git configuration and try again.",
      });
    }
    if (topLevelResult.stdout.length === 0 || realpathOrNull(topLevelResult.stdout) !== rootPath) {
      return notGit(rootPath);
    }
    const commonDirResult = yield* runFileDetailed(
      git,
      ["rev-parse", "--git-common-dir"],
      rootPath,
    );
    if (!commonDirResult.ok || commonDirResult.stdout.length === 0) {
      return yield* new StudioCodebaseError({
        code: "git_inspection_failed",
        message:
          "Could not inspect this Git repository's metadata. Check its permissions or Git configuration and try again.",
      });
    }
    const gitCommonDir = realpathOrNull(path.resolve(rootPath, commonDirResult.stdout));
    const remoteHead = yield* runFile(
      git,
      ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
      rootPath,
    );
    const remotesOutput = yield* runFile(git, ["remote"], rootPath);
    const hasRemote =
      (remotesOutput !== null && remotesOutput.trim().length > 0) ||
      (gitCommonDir !== null && readHasGitRemoteFromConfig(gitCommonDir));
    const currentBranch =
      remoteHead !== null && remoteHead.length > 0
        ? null
        : yield* runFile(git, ["symbolic-ref", "--quiet", "--short", "HEAD"], rootPath);
    const defaultBranch =
      remoteHead !== null && remoteHead.startsWith("origin/") && remoteHead.length > 7
        ? remoteHead.slice("origin/".length)
        : currentBranch !== null && currentBranch.length > 0
          ? currentBranch
          : null;
    return {
      name: path.basename(rootPath),
      rootPath,
      isGitRepo: true,
      hasRemote,
      defaultBranch,
      gitCommonDir,
    };
  });

/** Canonicalizes a picked folder and asks Git about it. */
export const inspectCodebaseFolder = (
  rawPath: string,
  guard: StudioCodebaseRootGuard,
  options?: { readonly gitBinary?: string | null },
): Effect.Effect<StudioPickedCodebaseFolder, StudioCodebaseError> =>
  Effect.try({
    try: () => canonicalizeCodebaseFolder(rawPath, guard),
    catch: (error) =>
      error instanceof StudioCodebaseError
        ? error
        : new StudioCodebaseError({ code: "io_error", message: "Could not read that folder." }),
  }).pipe(Effect.flatMap((rootPath) => discoverGitInfo(rootPath, options)));

/**
 * Where a thread's run works: Studio's managed chat folder, or an attached
 * codebase checked again right before the run. Attachments always stay in the
 * managed chat folder, which the run may read as its inputs folder.
 */
export type StudioExecutionDirectory =
  | { readonly kind: "managed" }
  | {
      readonly kind: "codebase";
      readonly dir: string;
      readonly codebase: StudioProjectCodebase;
    }
  | {
      /** The thread's own worktree, made or verified right before the run starts. */
      readonly kind: "worktree";
      readonly codebase: StudioProjectCodebase;
    };

const movedCodebase = (codebase: StudioProjectCodebase) =>
  new StudioCodebaseError({
    code: "changed",
    message: `${codebase.name} moved since it was linked. Link it again to keep working in it.`,
  });

/** The codebase's folder, refused unless it is still exactly where it was trusted. */
export const requireTrustedRoot = (
  codebase: StudioProjectCodebase,
  guard: StudioCodebaseRootGuard,
  scope: StudioScope | undefined,
): Effect.Effect<string, StudioCodebaseError> =>
  Effect.try({
    try: () =>
      canonicalizeCodebaseFolder(
        codebase.rootPath,
        guard,
        scope !== undefined && isManagedStudioCodebaseOrigin(codebase.origin)
          ? { allowManagedScope: scope }
          : undefined,
      ),
    catch: () =>
      new StudioCodebaseError({
        code: "changed",
        message: `${codebase.name} could not be found where it was linked. Link it again to keep working in it.`,
      }),
  }).pipe(
    Effect.flatMap((root) =>
      root === codebase.rootPath ? Effect.succeed(root) : Effect.fail(movedCodebase(codebase)),
    ),
  );

/**
 * Proves the folder is still the repository that was trusted, before anything
 * reaches the network with its config: another one put in its place could name
 * any remote, or run any `core.sshCommand`.
 */
export const requireTrustedRepository = (args: {
  readonly git: string;
  readonly codebase: StudioProjectCodebase;
  readonly guard: StudioCodebaseRootGuard;
  readonly scope: StudioScope;
}): Effect.Effect<void, StudioCodebaseError> =>
  Effect.gen(function* () {
    const { git, codebase } = args;
    const root = yield* requireTrustedRoot(codebase, args.guard, args.scope);
    const found = yield* runFileDetailed(
      git,
      ["rev-parse", "--show-toplevel", "--git-common-dir"],
      root,
    );
    if (!found.ok && found.timedOut) {
      return yield* new StudioCodebaseError({
        code: "git_inspection_failed",
        message: `Reading ${codebase.name} took too long. Try again.`,
      });
    }
    const [topLevel, commonDir] = found.ok ? found.stdout.split("\n") : [];
    if (
      topLevel === undefined ||
      commonDir === undefined ||
      realpathOrNull(topLevel) !== root ||
      codebase.gitCommonDir === null ||
      realpathOrNull(path.resolve(root, commonDir)) !== codebase.gitCommonDir
    ) {
      return yield* movedCodebase(codebase);
    }
    return undefined;
  });

export const resolveExecutionDirectory = (args: {
  readonly chat: StudioChat;
  readonly codebase: StudioProjectCodebase | undefined;
  readonly guard: StudioCodebaseRootGuard;
  readonly scope?: StudioScope;
}): Effect.Effect<StudioExecutionDirectory, StudioCodebaseError> =>
  Effect.gen(function* () {
    const { chat, codebase } = args;
    if (chat.executionMode === "project_only" || chat.codebaseId === null) {
      return { kind: "managed" as const };
    }
    if (codebase === undefined || codebase.projectId !== chat.projectId) {
      return yield* new StudioCodebaseError({
        code: "changed",
        message:
          "This thread's folder is no longer linked to its project. Choose another folder or No repo.",
      });
    }
    if (chat.executionMode === "worktree") {
      if (!codebase.isGitRepo) {
        return yield* new StudioCodebaseError({
          code: "changed",
          message: `This thread can't work in ${codebase.name} any more. Start a new thread there.`,
        });
      }
      // The main checkout must still be where it was trusted; the worktree itself
      // is made or verified by `studioWorktrees.ts` right before the run starts.
      yield* requireTrustedRoot(codebase, args.guard, args.scope);
      return { kind: "worktree" as const, codebase };
    }
    const modeFits = codebase.isGitRepo
      ? chat.executionMode === "main"
      : chat.executionMode === "folder";
    if (!modeFits) {
      return yield* new StudioCodebaseError({
        code: "changed",
        message: `This thread can't work in ${codebase.name} any more. Start a new thread there.`,
      });
    }
    // The folder must still be where it was trusted: never follow a swapped symlink or a moved folder.
    const dir = yield* requireTrustedRoot(codebase, args.guard, args.scope);
    return { kind: "codebase" as const, dir, codebase };
  });

/** One line telling the agent where this thread's attached files are, when it works in a codebase. */
export const codebaseRunNote = (managedWorkDir: string): string =>
  `Files attached to this thread are in ${managedWorkDir} (read them there; keep your changes in the current folder).`;

/** Plain words for the store's refusals about codebases and execution targets. */
const codebaseRefusalMessages: Readonly<Record<string, string>> = {
  already_attached: "That folder is already linked to this project.",
  codebase_not_in_chat_project: "That folder belongs to another project.",
  codebase_required: "Choose a folder for this thread, or No repo.",
  mode_not_allowed_for_codebase: "That folder can't be used that way.",
  worktree_required: "Threads in a Git repository always work in their own copy.",
};

const toCodebaseAnswer =
  <A>(
    runStoreAnswer: (effect: Effect.Effect<A, StudioStoreError>) => Effect.Effect<StudioAnswer<A>>,
  ) =>
  (effect: Effect.Effect<A, StudioStoreError>): Effect.Effect<StudioAnswer<A>> =>
    effect.pipe(
      Effect.map((data): StudioAnswer<A> => ({ ok: true, data })),
      Effect.catch((error) =>
        error instanceof StudioInvalidInputError &&
        codebaseRefusalMessages[error.reason] !== undefined
          ? Effect.succeed<StudioAnswer<A>>({
              ok: false,
              error: "invalid_request",
              message: codebaseRefusalMessages[error.reason]!,
            })
          : runStoreAnswer(Effect.fail(error)),
      ),
    );

const codebaseErrorAnswer = (error: StudioCodebaseError) => ({
  ok: false as const,
  error: "invalid_request" as const,
  message: error.message,
});

const maxDiskUsageEntries = 50_000;
const maxDiskUsageDepth = 24;

/** Bounded, non-symlink-following folder size sum for managed codebase disk usage. */
const measureFolderBytesAsync = async (rootPath: string): Promise<number> => {
  const rootStat = await lstat(rootPath).catch(() => null);
  if (rootStat === null || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return 0;
  }
  let total = 0;
  let visited = 0;
  const stack: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: rootPath, depth: 0 },
  ];
  while (stack.length > 0 && visited < maxDiskUsageEntries) {
    const current = stack.pop()!;
    const entries = await readdir(current.dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      visited += 1;
      if (visited > maxDiskUsageEntries) {
        break;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < maxDiskUsageDepth) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (entry.isFile()) {
        const stat = await lstat(fullPath).catch(() => null);
        if (stat !== null && !stat.isSymbolicLink() && stat.isFile()) {
          total += stat.size;
        }
      }
    }
  }
  return total;
};

export interface ListedWorktree {
  readonly path: string;
  readonly branch: string | null;
  readonly isMain: boolean;
}

/** Parses `git worktree list --porcelain`; the first entry is the main checkout. */
export const parseWorktreeList = (porcelain: string): ReadonlyArray<ListedWorktree> => {
  const entries: Array<ListedWorktree> = [];
  let current: { path: string; branch: string | null } | null = null;
  const flush = () => {
    if (current !== null) {
      entries.push({ ...current, isMain: entries.length === 0 });
      current = null;
    }
  };
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: line.slice("worktree ".length), branch: null };
    } else if (line.startsWith("branch ") && current !== null) {
      const ref = line.slice("branch ".length);
      current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    } else if (line.length === 0) {
      flush();
    }
  }
  flush();
  return entries;
};

const isExistingDirectory = (candidate: string): boolean => {
  const stat = lstatOrNull(candidate);
  return stat !== null && !stat.isSymbolicLink() && stat.isDirectory();
};

const listOnDiskWorktreeAdminEntries = (codebase: StudioProjectCodebase): ReadonlyArray<string> => {
  const gitCommonDir = codebase.gitCommonDir ?? path.join(codebase.rootPath, ".git");
  try {
    return readdirSync(path.join(gitCommonDir, "worktrees"));
  } catch {
    return [];
  }
};

const countOnDiskWorktreeAdminEntries = (codebase: StudioProjectCodebase): number =>
  listOnDiskWorktreeAdminEntries(codebase).length;

/**
 * Finds all existing linked worktrees attached to a Git codebase. Fails closed
 * (`ok: false`) if Git cannot be queried while worktree metadata may exist, so
 * removing the main repository never silently breaks linked thread worktrees.
 */
const inspectLinkedWorktrees = (
  codebase: StudioProjectCodebase,
  options?: { readonly gitBinary?: string | null },
): Effect.Effect<
  | { readonly ok: true; readonly worktrees: ReadonlyArray<ListedWorktree> }
  | { readonly ok: false; readonly count: number; readonly message: string }
> =>
  Effect.gen(function* () {
    if (!codebase.isGitRepo || !isExistingDirectory(codebase.rootPath)) {
      return { ok: true as const, worktrees: [] as ReadonlyArray<ListedWorktree> };
    }
    const git = options?.gitBinary !== undefined ? options.gitBinary : yield* resolveGitBinary();
    if (git === null) {
      const adminCount = countOnDiskWorktreeAdminEntries(codebase);
      if (adminCount > 0) {
        return {
          ok: false as const,
          count: adminCount,
          message:
            "This repository has linked worktrees, and Git isn't available to verify them. Delete their threads or remove those worktrees first.",
        };
      }
      return { ok: true as const, worktrees: [] as ReadonlyArray<ListedWorktree> };
    }
    const listed = yield* runFileDetailed(
      git,
      ["worktree", "list", "--porcelain"],
      codebase.rootPath,
      gitTimeoutMillis,
    );
    if (!listed.ok) {
      const adminCount = countOnDiskWorktreeAdminEntries(codebase);
      return {
        ok: false as const,
        count: Math.max(1, adminCount),
        message: "Could not inspect this repository's linked worktrees. Try again.",
      };
    }
    const worktrees = parseWorktreeList(listed.stdout).filter(
      (entry) => !entry.isMain && isExistingDirectory(entry.path),
    );
    return { ok: true as const, worktrees };
  });

/** Inspects uncommitted & unpushed counts in a codebase checkout (best-effort, bounded). */
const inspectGitDirtyCounts = (
  rootPath: string,
  options?: { readonly gitBinary?: string | null },
): Effect.Effect<{ readonly modifiedCount: number; readonly unpushedCount: number }> =>
  Effect.gen(function* () {
    const git = options?.gitBinary !== undefined ? options.gitBinary : yield* resolveGitBinary();
    if (git === null) {
      return { modifiedCount: 0, unpushedCount: 0 };
    }
    const statusOut = yield* runFile(git, ["status", "--porcelain"], rootPath);
    const modifiedCount =
      statusOut === null || statusOut.length === 0
        ? 0
        : statusOut.split(/\r?\n/u).filter((line) => line.length > 0).length;
    const unpushedOut = yield* runFile(git, ["rev-list", "--count", "@{u}..HEAD"], rootPath);
    const fallbackLocalCommits =
      unpushedOut === null
        ? yield* runFile(git, ["rev-list", "--count", "HEAD", "--not", "--remotes"], rootPath)
        : null;
    const rawCount = unpushedOut ?? fallbackLocalCommits;
    const parsedUnpushed = rawCount !== null ? Number.parseInt(rawCount, 10) : 0;
    const unpushedCount =
      Number.isSafeInteger(parsedUnpushed) && parsedUnpushed > 0 ? parsedUnpushed : 0;
    return { modifiedCount, unpushedCount };
  });

export interface StudioCodebaseService {
  readonly pickCodebaseFolder: (
    request?: StudioPickCodebaseFolderRequest,
  ) => Effect.Effect<StudioAnswer<StudioPickedCodebaseFolder | null>>;
  readonly attachProjectCodebase: (
    request: StudioAttachProjectCodebaseRequest,
  ) => Effect.Effect<StudioAnswer<StudioProjectCodebase>>;
  readonly updateProjectCodebase: (
    request: StudioUpdateProjectCodebaseRequest,
  ) => Effect.Effect<StudioAnswer<StudioProjectCodebase>>;
  readonly moveCodebaseToProject: (
    request: StudioMoveCodebaseToProjectRequest,
  ) => Effect.Effect<StudioAnswer<StudioProjectCodebase>>;
  readonly detachProjectCodebase: (
    request: StudioDetachProjectCodebaseRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly detached: boolean }>>;
  readonly inspectCodebaseRemoval: (
    request: StudioDetachProjectCodebaseRequest,
  ) => Effect.Effect<StudioAnswer<StudioCodebaseRemovalInfo>>;
  readonly removeManagedCodebase: (
    request: StudioDetachProjectCodebaseRequest,
  ) => Effect.Effect<StudioAnswer<StudioRemoveManagedCodebaseResult>>;
  readonly revealCodebaseFolder: (
    request: StudioDetachProjectCodebaseRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly revealed: boolean }>>;
  readonly openCodebaseInTerminal: (
    request: StudioDetachProjectCodebaseRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly opened: boolean }>>;
  readonly pickCodebaseStorageFolder: (
    request?: StudioPickCodebaseFolderRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly rootPath: string } | null>>;
  readonly getCodebaseStorageUsage: (
    request?: StudioPickCodebaseFolderRequest,
  ) => Effect.Effect<StudioAnswer<StudioCodebaseStorageUsage>>;
  readonly findPrivateFiles: (
    request: StudioFindPrivateFilesRequest,
  ) => Effect.Effect<StudioAnswer<StudioPrivateFilesFound>>;
  readonly setChatExecutionTarget: (
    request: StudioSetChatExecutionTargetRequest,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  /** Internal helper for `studioOrganize.ts` to verify picker-chosen custom storage folders. */
  readonly validatePickedStorageFolder: (
    scope: StudioScope,
    rawPath: string,
    currentCustomRootPath?: string | null,
  ) =>
    | { readonly ok: true; readonly rootPath: string }
    | { readonly ok: false; readonly message: string };
}

const recordInScopeSet = (
  map: Map<string, Set<string>>,
  scope: StudioScope,
  canonicalRootPath: string,
): void => {
  const key = scopeKeyOf(scope);
  let set = map.get(key);
  if (set === undefined) {
    set = new Set<string>();
    map.set(key, set);
  }
  if (set.size >= 32) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(canonicalRootPath);
};

export const makeStudioCodebaseService = (deps: {
  readonly enabled?: boolean;
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly projection: StudioProjection;
  readonly resolveActiveScope?: Effect.Effect<StudioScope | null>;
  readonly withActiveScope: <A>(
    expectedScope: StudioScope | undefined,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ) => Effect.Effect<StudioAnswer<A>>;
  readonly runStoreAnswer: <A>(
    scope: StudioScope,
    effect: Effect.Effect<A, StudioStoreError>,
  ) => Effect.Effect<StudioAnswer<A>>;
  readonly hasActiveRunForChat: (scope: StudioScope, chatId: string) => boolean;
  /** Tests pass a fixed `git` (or `null` for none); the app looks one up. */
  readonly gitBinary?: string | null;
}): StudioCodebaseService => {
  const { store, directories, projection, withActiveScope } = deps;
  const enabled = deps.enabled ?? true;
  const gitOptions = deps.gitBinary !== undefined ? { gitBinary: deps.gitBinary } : undefined;
  /**
   * Canonical folder paths returned by Main's native OS folder picker per scope.
   * `attachProjectCodebase` refuses any renderer-supplied path that did not come
   * through `pickCodebaseFolder` in the same active scope.
   */
  const pickedFoldersByScope = new Map<string, Set<string>>();
  const pickedStorageFoldersByScope = new Map<string, Set<string>>();
  const recordPickedFolder = (scope: StudioScope, canonicalRootPath: string): void =>
    recordInScopeSet(pickedFoldersByScope, scope, canonicalRootPath);
  const recordPickedStorageFolder = (scope: StudioScope, canonicalRootPath: string): void =>
    recordInScopeSet(pickedStorageFoldersByScope, scope, canonicalRootPath);
  const hasPickedFolder = (scope: StudioScope, canonicalRootPath: string): boolean =>
    pickedFoldersByScope.get(scopeKeyOf(scope))?.has(canonicalRootPath) === true;
  const consumePickedFolder = (scope: StudioScope, canonicalRootPath: string): boolean => {
    const key = scopeKeyOf(scope);
    const set = pickedFoldersByScope.get(key);
    if (set === undefined || !set.has(canonicalRootPath)) {
      return false;
    }
    set.delete(canonicalRootPath);
    if (set.size === 0) {
      pickedFoldersByScope.delete(key);
    }
    return true;
  };
  const hasPickedStorageFolder = (scope: StudioScope, canonicalRootPath: string): boolean =>
    pickedStorageFoldersByScope.get(scopeKeyOf(scope))?.has(canonicalRootPath) === true;
  const answerOf =
    <A>(scope: StudioScope) =>
    (effect: Effect.Effect<A, StudioStoreError>) =>
      toCodebaseAnswer<A>((inner) => deps.runStoreAnswer(scope, inner))(effect);

  const emitChatsChanged = (
    scope: StudioScope,
    chats: ReadonlyArray<StudioChat>,
  ): Effect.Effect<ReadonlyArray<StudioPatch>> =>
    Effect.forEach(chats, (chat) =>
      Effect.gen(function* () {
        const summary = yield* buildSingleChatSummary(store, scope, chat.chatId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (summary === null) {
          return [];
        }
        const patch: StudioPatch = { kind: "chat_upserted", summary };
        yield* projection.emitChatPatchesOrInvalidate(scope, chat.chatId, [patch]);
        return [patch];
      }),
    ).pipe(Effect.map((lists) => lists.flat()));

  return {
    pickCodebaseFolder: (request) =>
      Effect.gen(function* () {
        if (!enabled) {
          return studioDisabledAnswer();
        }
        // Validate active scope, open the blocking OS dialog, and inspect the
        // folder OUTSIDE `scopeSyncMutex` so runs, approvals, and sign-out
        // never stall while the picker is open.
        let preScope: StudioScope | null = null;
        if (deps.resolveActiveScope !== undefined) {
          preScope = yield* deps.resolveActiveScope;
          if (preScope === null) {
            return {
              ok: false as const,
              error: "not_signed_in" as const,
              message: "Sign in and select a workspace to use Studio.",
            };
          }
          if (
            request?.expectedScope !== undefined &&
            !sameStudioScope(preScope, request.expectedScope)
          ) {
            return {
              ok: false as const,
              error: "scope_mismatch" as const,
              message: "Active workspace changed. Please try again.",
            };
          }
        }
        const linkedCodebaseId = request?.linkedCodebaseId;
        const linked =
          linkedCodebaseId === undefined
            ? undefined
            : yield* withActiveScope(request?.expectedScope ?? preScope ?? undefined, (scope) =>
                answerOf<StudioProjectCodebase | undefined>(scope)(
                  store.getCodebase(scope, linkedCodebaseId),
                ),
              );
        if (linked?.ok === false) {
          return linked;
        }
        // A folder Zeke manages is moved between projects, never linked to a second one.
        if (
          linked !== undefined &&
          (linked.data === undefined || isManagedStudioCodebaseOrigin(linked.data.origin))
        ) {
          return { ok: false as const, error: "not_found" as const, message: "Repo not found." };
        }
        const known = linked?.data;
        const picked = yield* (
          known === undefined ? directories.pickFolder : Effect.succeed(known.rootPath)
        ).pipe(
          Effect.map((folder) => ({ ok: true as const, folder })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, message: error.message })),
        );
        if (!picked.ok) {
          return {
            ok: false as const,
            error: "internal_error" as const,
            message: picked.message,
          };
        }
        if (picked.folder === null) {
          return { ok: true as const, data: null };
        }
        const inspected = yield* inspectCodebaseFolder(picked.folder, directories, gitOptions).pipe(
          Effect.map((data): StudioAnswer<StudioPickedCodebaseFolder | null> => ({
            ok: true,
            data,
          })),
          Effect.catch((error) => Effect.succeed(codebaseErrorAnswer(error))),
        );
        if (!inspected.ok || inspected.data === null) {
          return inspected;
        }
        if (
          known !== undefined &&
          (inspected.data.rootPath !== known.rootPath ||
            inspected.data.gitCommonDir !== known.gitCommonDir)
        ) {
          return codebaseErrorAnswer(movedCodebase(known));
        }
        const targetGuard = request?.expectedScope ?? preScope ?? undefined;
        const verified = yield* withActiveScope(targetGuard, (scope) => {
          recordPickedFolder(scope, inspected.data!.rootPath);
          return Effect.succeed({ ok: true as const, data: inspected.data });
        });
        return verified;
      }),

    attachProjectCodebase: (request) =>
      Effect.gen(function* () {
        if (!enabled) {
          return studioDisabledAnswer();
        }
        let preScope: StudioScope | null = null;
        if (deps.resolveActiveScope !== undefined) {
          preScope = yield* deps.resolveActiveScope;
          if (preScope === null) {
            return {
              ok: false as const,
              error: "not_signed_in" as const,
              message: "Sign in and select a workspace to use Studio.",
            };
          }
          if (
            request.expectedScope !== undefined &&
            !sameStudioScope(preScope, request.expectedScope)
          ) {
            return {
              ok: false as const,
              error: "scope_mismatch" as const,
              message: "Active workspace changed. Please try again.",
            };
          }
        }
        // Inspect the folder & Git metadata OUTSIDE `scopeSyncMutex` so slow or
        // network-mounted checkouts never delay Stop, approvals, or scope switches.
        // `trustConfirmed: true` is required by the IPC decoder; nothing attaches without it.
        const inspected = yield* inspectCodebaseFolder(
          request.rootPath,
          directories,
          gitOptions,
        ).pipe(
          Effect.map((folder) => ({ ok: true as const, folder })),
          Effect.catch((error) => Effect.succeed(codebaseErrorAnswer(error))),
        );
        if (!inspected.ok) {
          return inspected;
        }
        const { folder } = inspected;
        const targetGuard = request.expectedScope ?? preScope ?? undefined;
        return yield* withActiveScope(targetGuard, (scope) =>
          Effect.gen(function* () {
            const stillCanonical = yield* Effect.try(
              () => canonicalizeCodebaseFolder(folder.rootPath, directories) === folder.rootPath,
            ).pipe(Effect.orElseSucceed(() => false));
            if (!stillCanonical) {
              return {
                ok: false as const,
                error: "invalid_request" as const,
                message: "That folder changed while linking. Pick it again.",
              };
            }
            if (!consumePickedFolder(scope, folder.rootPath)) {
              return {
                ok: false as const,
                error: "invalid_request" as const,
                message: "Choose this folder through the folder picker first.",
              };
            }
            const existingCodebases = yield* store
              .listCodebases(scope, { projectId: request.projectId })
              .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StudioProjectCodebase>));
            const overlapping = existingCodebases.find(
              (existing) =>
                existing.rootPath !== folder.rootPath &&
                (isWithinDirectoryCaseInsensitive(existing.rootPath, folder.rootPath) ||
                  isWithinDirectoryCaseInsensitive(folder.rootPath, existing.rootPath)),
            );
            if (overlapping !== undefined) {
              return {
                ok: false as const,
                error: "invalid_request" as const,
                message: `This folder overlaps with "${overlapping.name}" in this project. Link separate folders rather than nested ones.`,
              };
            }
            const setupCommand = folder.isGitRepo ? (request.setupCommand ?? null) : null;
            const attached = yield* answerOf<StudioProjectCodebase>(scope)(
              store.attachCodebase(scope, {
                projectId: request.projectId,
                name: folder.name,
                rootPath: folder.rootPath,
                origin: "attached",
                isGitRepo: folder.isGitRepo,
                hasRemote: folder.hasRemote === true,
                defaultBranch: folder.defaultBranch,
                gitCommonDir: folder.gitCommonDir,
                setupCommand,
                setupApproved: setupCommand !== null && request.setupApproved === true,
                ...(request.privateFiles !== undefined
                  ? { privateFiles: request.privateFiles }
                  : {}),
              }),
            );
            if (attached.ok) {
              yield* projection.emitScopePatches(scope, [
                { kind: "project_codebase_upserted", codebase: attached.data },
              ]);
            }
            return attached;
          }),
        );
      }),

    updateProjectCodebase: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          const updated = yield* answerOf<StudioProjectCodebase>(scope)(
            store.updateCodebase(scope, {
              codebaseId: request.codebaseId,
              ...(request.setupCommand !== undefined ? { setupCommand: request.setupCommand } : {}),
              ...(request.setupApproved !== undefined
                ? { setupApproved: request.setupApproved }
                : {}),
              ...(request.privateFiles !== undefined ? { privateFiles: request.privateFiles } : {}),
            }),
          );
          if (updated.ok) {
            yield* projection.emitScopePatches(scope, [
              { kind: "project_codebase_upserted", codebase: updated.data },
            ]);
          }
          return updated;
        }),
      ),

    moveCodebaseToProject: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          const existingAnswer = yield* answerOf<StudioProjectCodebase | undefined>(scope)(
            store.getCodebase(scope, request.codebaseId),
          );
          if (!existingAnswer.ok) {
            return existingAnswer;
          }
          const existing = existingAnswer.data;
          if (existing === undefined) {
            return {
              ok: false as const,
              error: "not_found" as const,
              message: "Repo not found.",
            };
          }
          if (existing.projectId !== request.projectId) {
            const destinationAnswer = yield* answerOf<ReadonlyArray<StudioProjectCodebase>>(scope)(
              store.listCodebases(scope, { projectId: request.projectId }),
            );
            if (!destinationAnswer.ok) {
              return destinationAnswer;
            }
            const overlapping = destinationAnswer.data.find(
              (other) =>
                other.codebaseId !== existing.codebaseId &&
                other.rootPath !== existing.rootPath &&
                (isWithinDirectoryCaseInsensitive(other.rootPath, existing.rootPath) ||
                  isWithinDirectoryCaseInsensitive(existing.rootPath, other.rootPath)),
            );
            if (overlapping !== undefined) {
              return {
                ok: false as const,
                error: "invalid_request" as const,
                message: `This folder overlaps with "${overlapping.name}" in the destination. Keep separate folders rather than nested ones.`,
              };
            }
          }
          const chatsAnswer = yield* answerOf<ReadonlyArray<StudioChat>>(scope)(
            store.listChats(scope),
          );
          if (!chatsAnswer.ok) {
            return chatsAnswer;
          }
          const working = chatsAnswer.data.some(
            (chat) =>
              chat.codebaseId === request.codebaseId &&
              chat.projectId !== request.projectId &&
              deps.hasActiveRunForChat(scope, chat.chatId),
          );
          if (working) {
            return {
              ok: false as const,
              error: "invalid_state" as const,
              message: "A thread is working in this repo. Stop it before moving it.",
            };
          }
          const moved = yield* answerOf<MoveCodebaseToProjectResult>(scope)(
            store.moveCodebaseToProject(scope, {
              codebaseId: request.codebaseId,
              projectId: request.projectId,
            }),
          );
          if (!moved.ok) {
            return moved;
          }
          const chatPatches = yield* emitChatsChanged(scope, moved.data.chats);
          yield* projection.emitScopePatches(scope, [
            { kind: "project_codebase_upserted", codebase: moved.data.codebase },
            ...chatPatches,
          ]);
          return { ok: true as const, data: moved.data.codebase };
        }),
      ),

    detachProjectCodebase: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          const chatsAnswer = yield* answerOf<ReadonlyArray<StudioChat>>(scope)(
            store.listChats(scope),
          );
          if (!chatsAnswer.ok) {
            return chatsAnswer;
          }
          const working = chatsAnswer.data.some(
            (chat) =>
              chat.codebaseId === request.codebaseId &&
              deps.hasActiveRunForChat(scope, chat.chatId),
          );
          if (working) {
            return {
              ok: false as const,
              error: "invalid_state" as const,
              message: "A thread is working in this folder. Stop it, then unlink it.",
            };
          }
          const detached = yield* answerOf<DetachCodebaseResult>(scope)(
            store.detachCodebase(scope, request.codebaseId),
          );
          if (!detached.ok) {
            return detached;
          }
          // The folder itself stays exactly as it is; only Zeke's record of it goes.
          const chatPatches = yield* emitChatsChanged(scope, detached.data.chats);
          yield* projection.emitScopePatches(scope, [
            {
              kind: "project_codebase_deleted",
              codebaseId: detached.data.codebase.codebaseId,
              projectId: detached.data.codebase.projectId,
            },
            ...chatPatches,
          ]);
          return { ok: true as const, data: { detached: true } };
        }),
      ),

    inspectCodebaseRemoval: (request) =>
      Effect.gen(function* () {
        if (!enabled) {
          return studioDisabledAnswer();
        }
        const loaded = yield* withActiveScope(request.expectedScope, (scope) =>
          Effect.gen(function* () {
            const codebaseAnswer = yield* answerOf<StudioProjectCodebase | undefined>(scope)(
              store.getCodebase(scope, request.codebaseId),
            );
            if (!codebaseAnswer.ok) {
              return codebaseAnswer;
            }
            if (codebaseAnswer.data === undefined) {
              return {
                ok: false as const,
                error: "not_found" as const,
                message: "Repo not found.",
              };
            }
            const chats = yield* store
              .listChats(scope)
              .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StudioChat>));
            const activeRunCount = chats.filter(
              (chat) =>
                chat.codebaseId === request.codebaseId &&
                deps.hasActiveRunForChat(scope, chat.chatId),
            ).length;
            const chatWorktreePaths = chats
              .filter(
                (chat) =>
                  chat.codebaseId === request.codebaseId &&
                  chat.worktreePath !== null &&
                  isExistingDirectory(chat.worktreePath),
              )
              .map((chat) => chat.worktreePath!);
            return {
              ok: true as const,
              data: { codebase: codebaseAnswer.data, activeRunCount, chatWorktreePaths },
            };
          }),
        );
        if (!loaded.ok) {
          return loaded;
        }
        const { codebase, activeRunCount, chatWorktreePaths } = loaded.data;
        const folderExists = isExistingDirectory(codebase.rootPath);
        let modifiedCount = 0;
        let unpushedCount = 0;
        let linkedWorktreeCount = 0;
        if (folderExists && codebase.isGitRepo) {
          const mainDirty = yield* inspectGitDirtyCounts(codebase.rootPath, gitOptions);
          modifiedCount += mainDirty.modifiedCount;
          unpushedCount += mainDirty.unpushedCount;

          const linked = yield* inspectLinkedWorktrees(codebase, gitOptions);
          const seenWorktrees = new Set<string>();
          if (linked.ok) {
            for (const wt of linked.worktrees) {
              const key = realpathOrNull(wt.path) ?? wt.path;
              if (seenWorktrees.has(key)) {
                continue;
              }
              seenWorktrees.add(key);
              const wtDirty = yield* inspectGitDirtyCounts(wt.path, gitOptions);
              modifiedCount += wtDirty.modifiedCount;
              unpushedCount += wtDirty.unpushedCount;
            }
            for (const wtPath of chatWorktreePaths) {
              const key = realpathOrNull(wtPath) ?? wtPath;
              if (seenWorktrees.has(key)) {
                continue;
              }
              seenWorktrees.add(key);
              const wtDirty = yield* inspectGitDirtyCounts(wtPath, gitOptions);
              modifiedCount += wtDirty.modifiedCount;
              unpushedCount += wtDirty.unpushedCount;
            }
            linkedWorktreeCount = seenWorktrees.size;
          } else {
            for (const wtPath of chatWorktreePaths) {
              seenWorktrees.add(realpathOrNull(wtPath) ?? wtPath);
            }
            linkedWorktreeCount = Math.max(linked.count, seenWorktrees.size);
          }
        } else {
          linkedWorktreeCount = chatWorktreePaths.length;
        }
        return {
          ok: true as const,
          data: {
            codebaseId: codebase.codebaseId,
            name: codebase.name,
            rootPath: codebase.rootPath,
            origin: codebase.origin ?? "attached",
            isGitRepo: codebase.isGitRepo,
            folderExists,
            modifiedCount,
            unpushedCount,
            activeRunCount,
            linkedWorktreeCount,
          },
        };
      }),

    removeManagedCodebase: (request) =>
      Effect.gen(function* () {
        if (!enabled) {
          return studioDisabledAnswer();
        }
        // Phase 1: fast read under `scopeSyncMutex` so we can run Git worktree inspection outside the lock.
        const initial = yield* withActiveScope(request.expectedScope, (scope) =>
          Effect.gen(function* () {
            const codebaseAnswer = yield* answerOf<StudioProjectCodebase | undefined>(scope)(
              store.getCodebase(scope, request.codebaseId),
            );
            if (!codebaseAnswer.ok) {
              return codebaseAnswer;
            }
            const codebase = codebaseAnswer.data;
            if (codebase === undefined) {
              return {
                ok: false as const,
                error: "not_found" as const,
                message: "Repo not found.",
              };
            }
            if (!isManagedStudioCodebaseOrigin(codebase.origin)) {
              return {
                ok: false as const,
                error: "invalid_request" as const,
                message: "Folders you linked stay on your computer. Use Unlink instead of Remove.",
              };
            }
            return { ok: true as const, data: codebase };
          }),
        );
        if (!initial.ok) {
          return initial;
        }
        const initialCodebase = initial.data;
        let seenAdminEntries: ReadonlySet<string> | null = null;

        // Phase 2: run Git outside `scopeSyncMutex` so slow Git never delays Stop, approvals, or workspace switches.
        if (initialCodebase.isGitRepo && isExistingDirectory(initialCodebase.rootPath)) {
          const linked = yield* inspectLinkedWorktrees(initialCodebase, gitOptions);
          if (!linked.ok) {
            return {
              ok: false as const,
              error: "invalid_state" as const,
              message: linked.message,
            };
          }
          if (linked.worktrees.length > 0) {
            const count = linked.worktrees.length;
            const noun = count === 1 ? "linked worktree" : "linked worktrees";
            return {
              ok: false as const,
              error: "invalid_state" as const,
              message: `This repository still has ${count} ${noun}. Delete ${count === 1 ? "its thread" : "their threads"} (removing the worktree) or remove ${count === 1 ? "it" : "them"} before moving this repository to Trash.`,
            };
          }
          seenAdminEntries = new Set(listOnDiskWorktreeAdminEntries(initialCodebase));
        }

        // Phase 3: re-verify all guards atomically under `scopeSyncMutex` before trashing and detaching.
        return yield* withActiveScope(request.expectedScope, (scope) =>
          Effect.gen(function* () {
            const codebaseAnswer = yield* answerOf<StudioProjectCodebase | undefined>(scope)(
              store.getCodebase(scope, request.codebaseId),
            );
            if (!codebaseAnswer.ok) {
              return codebaseAnswer;
            }
            const codebase = codebaseAnswer.data;
            if (codebase === undefined) {
              return {
                ok: false as const,
                error: "not_found" as const,
                message: "Repo not found.",
              };
            }
            if (!isManagedStudioCodebaseOrigin(codebase.origin)) {
              return {
                ok: false as const,
                error: "invalid_request" as const,
                message: "Folders you linked stay on your computer. Use Unlink instead of Remove.",
              };
            }
            if (
              codebase.rootPath !== initialCodebase.rootPath ||
              codebase.isGitRepo !== initialCodebase.isGitRepo
            ) {
              return {
                ok: false as const,
                error: "invalid_state" as const,
                message: "This repo changed while removing it. Try again.",
              };
            }
            const chatsAnswer = yield* answerOf<ReadonlyArray<StudioChat>>(scope)(
              store.listChats(scope),
            );
            if (!chatsAnswer.ok) {
              return chatsAnswer;
            }
            const working = chatsAnswer.data.some(
              (chat) =>
                chat.codebaseId === request.codebaseId &&
                deps.hasActiveRunForChat(scope, chat.chatId),
            );
            if (working) {
              return {
                ok: false as const,
                error: "invalid_state" as const,
                message: "A thread is working in this repo. Stop it, then remove.",
              };
            }
            // Check overlap against EVERY codebase in the scope (including archived projects)
            // and fail closed if the store cannot be read.
            const allCodebasesAnswer = yield* answerOf<ReadonlyArray<StudioProjectCodebase>>(scope)(
              store.listCodebases(scope, { includeArchived: true }),
            );
            if (!allCodebasesAnswer.ok) {
              return allCodebasesAnswer;
            }
            const overlapping = allCodebasesAnswer.data.find(
              (other) =>
                other.codebaseId !== codebase.codebaseId &&
                isWithinDirectoryCaseInsensitive(codebase.rootPath, other.rootPath),
            );
            if (overlapping !== undefined) {
              return {
                ok: false as const,
                error: "invalid_state" as const,
                message: `Can't move this folder to Trash while "${overlapping.name}" is registered inside it.`,
              };
            }
            if (codebase.isGitRepo && isExistingDirectory(codebase.rootPath)) {
              const remainingChatWorktrees = chatsAnswer.data.filter(
                (chat) =>
                  chat.codebaseId === request.codebaseId &&
                  chat.worktreePath !== null &&
                  isExistingDirectory(chat.worktreePath),
              );
              if (remainingChatWorktrees.length > 0) {
                const count = remainingChatWorktrees.length;
                const noun = count === 1 ? "linked worktree" : "linked worktrees";
                return {
                  ok: false as const,
                  error: "invalid_state" as const,
                  message: `This repository still has ${count} ${noun}. Delete ${count === 1 ? "its thread" : "their threads"} (removing the worktree) or remove ${count === 1 ? "it" : "them"} before moving this repository to Trash.`,
                };
              }
              const currentAdminEntries = listOnDiskWorktreeAdminEntries(codebase);
              if (
                seenAdminEntries === null ||
                currentAdminEntries.some((entry) => !seenAdminEntries.has(entry))
              ) {
                return {
                  ok: false as const,
                  error: "invalid_state" as const,
                  message: "A linked worktree changed while removing this repository. Try again.",
                };
              }
            }
            const settingsAnswer = yield* answerOf<StudioSettings>(scope)(store.getSettings(scope));
            if (!settingsAnswer.ok) {
              return settingsAnswer;
            }
            const customStorageRoot =
              settingsAnswer.data.codebaseStorage?.kind === "custom"
                ? settingsAnswer.data.codebaseStorage.rootPath
                : null;
            const trashed = yield* directories
              .trashManagedCodebaseFolder(scope, codebase.rootPath, { customStorageRoot })
              .pipe(
                Effect.map((trashedFolder) => ({ ok: true as const, trashedFolder })),
                Effect.catch((error) =>
                  Effect.succeed({
                    ok: false as const,
                    error: "storage_error" as const,
                    message: error.message,
                  }),
                ),
              );
            if (!trashed.ok) {
              return trashed;
            }
            const detached = yield* answerOf<DetachCodebaseResult>(scope)(
              store.detachCodebase(scope, request.codebaseId),
            );
            if (!detached.ok) {
              return detached;
            }
            const chatPatches = yield* emitChatsChanged(scope, detached.data.chats);
            yield* projection.emitScopePatches(scope, [
              {
                kind: "project_codebase_deleted",
                codebaseId: detached.data.codebase.codebaseId,
                projectId: detached.data.codebase.projectId,
              },
              ...chatPatches,
            ]);
            return {
              ok: true as const,
              data: { removed: true, trashedFolder: trashed.trashedFolder },
            };
          }),
        );
      }),

    revealCodebaseFolder: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          const codebaseAnswer = yield* answerOf<StudioProjectCodebase | undefined>(scope)(
            store.getCodebase(scope, request.codebaseId),
          );
          if (!codebaseAnswer.ok) {
            return codebaseAnswer;
          }
          const codebase = codebaseAnswer.data;
          if (codebase === undefined) {
            return {
              ok: false as const,
              error: "not_found" as const,
              message: "Repo not found.",
            };
          }
          if (lstatOrNull(codebase.rootPath) === null) {
            return {
              ok: false as const,
              error: "not_found" as const,
              message: "That folder is no longer on this computer.",
            };
          }
          yield* directories.revealPath(codebase.rootPath);
          return { ok: true as const, data: { revealed: true } };
        }),
      ),

    openCodebaseInTerminal: (request) =>
      Effect.gen(function* () {
        // Resolve the codebase row inside `scopeSyncMutex`, then run filesystem
        // canonicalization and spawn Terminal outside the lock so a slow
        // external launch never blocks Stop, approvals, or workspace switches.
        const lookedUp = yield* withActiveScope(request.expectedScope, (scope) =>
          Effect.gen(function* () {
            const codebaseAnswer = yield* answerOf<StudioProjectCodebase | undefined>(scope)(
              store.getCodebase(scope, request.codebaseId),
            );
            if (!codebaseAnswer.ok) {
              return codebaseAnswer;
            }
            const codebase = codebaseAnswer.data;
            if (codebase === undefined) {
              return {
                ok: false as const,
                error: "not_found" as const,
                message: "Repo not found.",
              };
            }
            return { ok: true as const, data: { scope, codebase } };
          }),
        );
        if (!lookedUp.ok) {
          return lookedUp;
        }
        const { scope, codebase } = lookedUp.data;
        const stat = lstatOrNull(codebase.rootPath);
        if (stat === null) {
          return {
            ok: false as const,
            error: "not_found" as const,
            message: "That folder is no longer on this computer.",
          };
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          return {
            ok: false as const,
            error: "invalid_state" as const,
            message: "That path is not a folder.",
          };
        }
        let canonical: string;
        try {
          canonical = canonicalizeCodebaseFolder(
            codebase.rootPath,
            directories,
            isManagedStudioCodebaseOrigin(codebase.origin)
              ? { allowManagedScope: scope }
              : undefined,
          );
        } catch (error) {
          return {
            ok: false as const,
            error: "invalid_state" as const,
            message:
              error instanceof StudioCodebaseError
                ? error.message
                : "That folder can no longer be opened.",
          };
        }
        if (canonical !== codebase.rootPath) {
          return {
            ok: false as const,
            error: "invalid_state" as const,
            message: "That folder path changed on disk and can no longer be opened.",
          };
        }
        return yield* directories.openFolderInTerminal(canonical).pipe(
          Effect.as({ ok: true as const, data: { opened: true } }),
          Effect.catch((error) =>
            Effect.succeed({
              ok: false as const,
              error: "internal_error" as const,
              message: error.message,
            }),
          ),
        );
      }),

    findPrivateFiles: (request) =>
      Effect.gen(function* () {
        if (!enabled) {
          return studioDisabledAnswer();
        }
        // Only a folder the person picked or attached is ever looked through.
        const allowed = yield* withActiveScope(request.expectedScope, (scope) =>
          Effect.gen(function* () {
            if ("rootPath" in request) {
              return hasPickedFolder(scope, request.rootPath)
                ? {
                    ok: true as const,
                    data: { rootPath: request.rootPath, guardOptions: undefined, decided: [] },
                  }
                : {
                    ok: false as const,
                    error: "invalid_request" as const,
                    message: "Choose this folder through the folder picker first.",
                  };
            }
            const answer = yield* answerOf<StudioProjectCodebase | undefined>(scope)(
              store.getCodebase(scope, request.codebaseId),
            );
            if (!answer.ok) {
              return answer;
            }
            return answer.data === undefined || !answer.data.isGitRepo
              ? { ok: false as const, error: "not_found" as const, message: "Repo not found." }
              : {
                  ok: true as const,
                  data: {
                    rootPath: answer.data.rootPath,
                    guardOptions: isManagedStudioCodebaseOrigin(answer.data.origin)
                      ? { allowManagedScope: scope }
                      : undefined,
                    decided: [
                      ...(answer.data.privateFiles?.files ?? []),
                      ...(answer.data.privateFiles?.skipped ?? []),
                    ],
                  },
                };
          }),
        );
        if (!allowed.ok) {
          return allowed;
        }
        const { rootPath, guardOptions, decided } = allowed.data;
        const isWhereItWas = yield* Effect.try(
          () => canonicalizeCodebaseFolder(rootPath, directories, guardOptions) === rootPath,
        ).pipe(Effect.orElseSucceed(() => false));
        const git = deps.gitBinary !== undefined ? deps.gitBinary : yield* resolveGitBinary();
        if (!isWhereItWas || git === null) {
          return {
            ok: false as const,
            error: "invalid_state" as const,
            message: isWhereItWas
              ? "Git isn't installed, so Zeke can't tell which files are private."
              : "That folder can no longer be found.",
          };
        }
        return yield* findPrivateFiles({ git, root: rootPath, decided }).pipe(
          Effect.map((data) => ({ ok: true as const, data })),
          Effect.catch((error) =>
            Effect.succeed({
              ok: false as const,
              error: "internal_error" as const,
              message: error.message,
            }),
          ),
        );
      }),

    pickCodebaseStorageFolder: (request) =>
      Effect.gen(function* () {
        if (!enabled) {
          return studioDisabledAnswer();
        }
        let preScope: StudioScope | null = null;
        if (deps.resolveActiveScope !== undefined) {
          preScope = yield* deps.resolveActiveScope;
          if (preScope === null) {
            return {
              ok: false as const,
              error: "not_signed_in" as const,
              message: "Sign in and select a workspace to use Studio.",
            };
          }
          if (
            request?.expectedScope !== undefined &&
            !sameStudioScope(preScope, request.expectedScope)
          ) {
            return {
              ok: false as const,
              error: "scope_mismatch" as const,
              message: "Active workspace changed. Please try again.",
            };
          }
        }
        const picked = yield* directories.pickFolder.pipe(
          Effect.map((folder) => ({ ok: true as const, folder })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, message: error.message })),
        );
        if (!picked.ok) {
          return {
            ok: false as const,
            error: "internal_error" as const,
            message: picked.message,
          };
        }
        if (picked.folder === null) {
          return { ok: true as const, data: null };
        }
        const canonical = yield* Effect.try({
          try: () => canonicalizeCodebaseFolder(picked.folder!, directories),
          catch: (error) =>
            error instanceof StudioCodebaseError
              ? error
              : new StudioCodebaseError({
                  code: "io_error",
                  message: "Could not read that folder.",
                }),
        }).pipe(
          Effect.map((rootPath) => ({ ok: true as const, rootPath })),
          Effect.catch((error) => Effect.succeed(codebaseErrorAnswer(error))),
        );
        if (!canonical.ok) {
          return canonical;
        }
        const targetGuard = request?.expectedScope ?? preScope ?? undefined;
        return yield* withActiveScope(targetGuard, (scope) => {
          recordPickedStorageFolder(scope, canonical.rootPath);
          return Effect.succeed({ ok: true as const, data: { rootPath: canonical.rootPath } });
        });
      }),

    getCodebaseStorageUsage: (request) =>
      Effect.gen(function* () {
        if (!enabled) {
          return studioDisabledAnswer();
        }
        const loaded = yield* withActiveScope(request?.expectedScope, (scope) =>
          Effect.gen(function* () {
            const listAnswer = yield* answerOf<ReadonlyArray<StudioProjectCodebase>>(scope)(
              store.listCodebases(scope, { includeArchived: true }),
            );
            if (!listAnswer.ok) {
              return listAnswer;
            }
            const managed = listAnswer.data.filter((codebase) =>
              isManagedStudioCodebaseOrigin(codebase.origin),
            );
            return {
              ok: true as const,
              data: {
                defaultPath: directories.codebasesRootDir(scope),
                managed,
              },
            };
          }),
        );
        if (!loaded.ok) {
          return loaded;
        }
        const { defaultPath, managed } = loaded.data;
        const byCodebaseId: Record<string, number> = {};
        let totalBytes = 0;
        for (const codebase of managed) {
          const bytes = yield* Effect.tryPromise({
            try: () => measureFolderBytesAsync(codebase.rootPath),
            catch: () => 0,
          }).pipe(Effect.orElseSucceed(() => 0));
          byCodebaseId[codebase.codebaseId] = bytes;
          totalBytes += bytes;
        }
        return {
          ok: true as const,
          data: {
            defaultPath,
            managedCount: managed.length,
            totalBytes,
            byCodebaseId,
          },
        };
      }),

    validatePickedStorageFolder: (scope, rawPath, currentCustomRootPath) => {
      try {
        const canonical = canonicalizeCodebaseFolder(rawPath, directories);
        if (canonical !== rawPath) {
          return { ok: false as const, message: "Choose this folder through the folder picker." };
        }
        if (currentCustomRootPath !== canonical && !hasPickedStorageFolder(scope, canonical)) {
          return {
            ok: false as const,
            message: "Choose this folder through the folder picker first.",
          };
        }
        return { ok: true as const, rootPath: canonical };
      } catch (error) {
        return {
          ok: false as const,
          message:
            error instanceof StudioCodebaseError
              ? error.message
              : "Choose a folder on this computer.",
        };
      }
    },

    setChatExecutionTarget: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          if (deps.hasActiveRunForChat(scope, request.chatId)) {
            return {
              ok: false as const,
              error: "invalid_state" as const,
              message: "Wait for this thread's task to finish, then change its folder.",
            };
          }
          const changed = yield* answerOf<StudioChat>(scope)(
            store.setChatExecutionTarget(scope, {
              chatId: request.chatId,
              codebaseId: request.codebaseId,
              executionMode: request.executionMode,
            }),
          );
          if (changed.ok) {
            yield* projection.emitScopePatches(
              scope,
              yield* emitChatsChanged(scope, [changed.data]),
            );
          }
          return changed;
        }),
      ),
  };
};
