import {
  parseUnifiedDiff,
  splitStudioTextLines,
  type StudioChatDiffSummary,
  type StudioChatFileDiff,
  type StudioGitChangedFile,
  type StudioGitFileStatus,
  synthesizeAddedFileDiff,
} from "@zeke/shared/studioDiff";
import { Data, Effect } from "effect";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { isWithinDirectory } from "../../studio/pathContainment.ts";
import { firstOutputLine, runStudioGitCommand } from "./studioGitCommand.ts";
import {
  noPrivateCopies,
  type PrivateCopies,
  privateCopiesAmongFiles,
} from "./studioPrivatePaths.ts";

/**
 * What a coding thread changed in its Git checkout (`Effect 4`): staged,
 * unstaged, and new files together, against the last commit. Every read has a
 * cap (files listed, bytes per file, bytes counted overall), so a giant
 * lockfile or a folder of build output never stalls Main. Runs only on a
 * folder the caller already verified, and never under `scopeSyncMutex`.
 */

export class StudioGitError extends Data.TaggedError("StudioGitError")<{
  readonly code:
    | "git_unavailable"
    | "invalid_path"
    | "not_changed"
    | "git_failed"
    | "default_branch"
    | "detached"
    | "nothing_to_commit"
    | "no_remote"
    | "push_failed"
    | "commit_failed"
    | "gh_unavailable"
    | "not_authenticated"
    | "pr_failed"
    | "stale_head"
    | "not_confirmed";
  readonly message: string;
}> {}

export interface StudioDiffLimits {
  /** Changed files listed; past it the summary is `truncated`. */
  readonly maxFiles: number;
  /** Bytes of one file's diff read for the viewer. */
  readonly maxDiffBytes: number;
  /** Bytes read from one new file to count its lines. */
  readonly maxCountBytesPerFile: number;
  /** Bytes read from new files, all together, to count their lines. */
  readonly maxCountBytesTotal: number;
}

export const defaultStudioDiffLimits: StudioDiffLimits = {
  maxFiles: 200,
  maxDiffBytes: 256 * 1024,
  maxCountBytesPerFile: 1024 * 1024,
  maxCountBytesTotal: 16 * 1024 * 1024,
};

const gitReadTimeoutMillis = 15_000;
/** Status of a big checkout can be long; past this it's cut and the list truncated. */
const maxStatusBytes = 8 * 1024 * 1024;
const binarySniffBytes = 8_000;

const emptyTreeSha1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const emptyTreeSha256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";

export interface StudioStatusEntry {
  /** Index (staged) status letter, or `?` for an untracked file. */
  readonly x: string;
  /** Working tree status letter. */
  readonly y: string;
  readonly path: string;
  readonly origPath: string | null;
}

/** Parses `git status --porcelain=v1 -z`; a rename or copy carries its original path next. */
export const parsePorcelainStatusZ = (output: string): ReadonlyArray<StudioStatusEntry> => {
  const fields = output.split("\0");
  const entries: Array<StudioStatusEntry> = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    if (field.length < 4 || field.charAt(2) !== " ") {
      continue;
    }
    const x = field.charAt(0);
    const y = field.charAt(1);
    const entryPath = field.slice(3);
    let origPath: string | null = null;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const candidate = fields[index + 1];
      origPath = candidate !== undefined && candidate.length > 0 ? candidate : null;
      index += 1;
    }
    entries.push({ x, y, path: entryPath, origPath });
  }
  return entries;
};

/**
 * `entries` without the private files Zeke copied in. Git may pair a new one
 * with a file the thread deleted and call it a rename: that delete stays.
 */
export const withoutPrivateCopies = (
  git: string,
  folder: string,
  copies: PrivateCopies,
  entries: ReadonlyArray<StudioStatusEntry>,
): Effect.Effect<ReadonlyArray<StudioStatusEntry>> =>
  privateCopiesAmongFiles(
    git,
    folder,
    copies,
    entries.map((entry) => entry.path),
  ).pipe(
    Effect.map((hidden) =>
      entries.flatMap((entry) =>
        !hidden.has(entry.path)
          ? [entry]
          : entry.origPath !== null && (entry.x === "R" || entry.y === "R")
            ? [
                {
                  x: entry.x === "R" ? "D" : " ",
                  y: entry.y === "R" ? "D" : " ",
                  path: entry.origPath,
                  origPath: null,
                },
              ]
            : [],
      ),
    ),
  );

export interface StudioNumstatEntry {
  readonly path: string;
  readonly oldPath: string | null;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

/** Parses `git diff --numstat -z`; a rename is `a\td\t\0old\0new\0`, binary counts are `-`. */
export const parseNumstatZ = (output: string): ReadonlyArray<StudioNumstatEntry> => {
  const fields = output.split("\0");
  const entries: Array<StudioNumstatEntry> = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!.replace(/^\n+/u, "");
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/su.exec(field);
    if (match === null) {
      continue;
    }
    const binary = match[1] === "-" || match[2] === "-";
    const additions = binary ? 0 : Number(match[1]);
    const deletions = binary ? 0 : Number(match[2]);
    let entryPath = match[3]!;
    let oldPath: string | null = null;
    if (entryPath.length === 0) {
      oldPath = fields[index + 1] ?? null;
      entryPath = fields[index + 2] ?? "";
      index += 2;
    }
    if (entryPath.length > 0) {
      entries.push({ path: entryPath, oldPath, additions, deletions, binary });
    }
  }
  return entries;
};

/** A relative path inside the checkout: no absolute path, no `..`, no NUL. */
export const isSafeChangedFilePath = (filePath: string): boolean => {
  if (
    filePath.length === 0 ||
    filePath.length > 4_096 ||
    filePath.includes("\0") ||
    (process.platform === "win32" && filePath.includes("\\")) ||
    path.isAbsolute(filePath) ||
    path.win32.isAbsolute(filePath)
  ) {
    return false;
  }
  return filePath.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
};

const gitFailed = (message: string) => new StudioGitError({ code: "git_failed", message });

const readStatus = (
  git: string,
  folder: string,
  copies: PrivateCopies = noPrivateCopies,
): Effect.Effect<
  { readonly entries: ReadonlyArray<StudioStatusEntry>; readonly cut: boolean },
  StudioGitError
> =>
  runStudioGitCommand(git, ["status", "--porcelain=v1", "-z", "-uall"], {
    cwd: folder,
    timeoutMillis: gitReadTimeoutMillis,
    maxStdoutBytes: maxStatusBytes,
    readOnly: true,
  }).pipe(
    Effect.flatMap((result) => {
      if (!result.ok) {
        return Effect.fail(
          gitFailed(
            result.timedOut
              ? "Reading this checkout's changes took too long. Try again."
              : "Could not read this checkout's changes. Try again.",
          ),
        );
      }
      let output = result.stdout;
      if (result.truncated) {
        // Drop the entry the cap cut in half.
        output = output.slice(0, output.lastIndexOf("\0") + 1);
      }
      return withoutPrivateCopies(git, folder, copies, parsePorcelainStatusZ(output)).pipe(
        Effect.map((entries) => ({ entries, cut: result.truncated })),
      );
    }),
  );

/** `HEAD`, or Git's empty tree in a repository with no commit yet. */
const diffBase = (git: string, folder: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const head = yield* runStudioGitCommand(git, ["rev-parse", "--verify", "--quiet", "HEAD"], {
      cwd: folder,
      timeoutMillis: gitReadTimeoutMillis,
      readOnly: true,
    });
    if (head.ok && firstOutputLine(head).length > 0) {
      return "HEAD";
    }
    const format = yield* runStudioGitCommand(git, ["rev-parse", "--show-object-format"], {
      cwd: folder,
      timeoutMillis: gitReadTimeoutMillis,
      readOnly: true,
    });
    return format.ok && firstOutputLine(format) === "sha256" ? emptyTreeSha256 : emptyTreeSha1;
  });

/** The checked-out branch, or `null` on a detached HEAD. */
export const readCurrentBranch = (git: string, folder: string): Effect.Effect<string | null> =>
  runStudioGitCommand(git, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    cwd: folder,
    timeoutMillis: gitReadTimeoutMillis,
    readOnly: true,
  }).pipe(
    Effect.map((result) => {
      const branch = firstOutputLine(result);
      return result.ok && branch.length > 0 ? branch : null;
    }),
  );

/** Commits on HEAD and on none of `refs` (such as `--remotes`), or `null` when Git can't say. */
export const countCommitsNotOn = (
  git: string,
  folder: string,
  refs: ReadonlyArray<string>,
): Effect.Effect<number | null> =>
  runStudioGitCommand(git, ["rev-list", "--count", "HEAD", "--not", ...refs, "--"], {
    cwd: folder,
    timeoutMillis: gitReadTimeoutMillis,
    readOnly: true,
  }).pipe(
    Effect.map((result) => {
      const count = firstOutputLine(result);
      return result.ok && /^\d+$/u.test(count) ? Number(count) : null;
    }),
  );

/**
 * Commits on HEAD that no remote has, whichever remote or branch it started
 * from. With no remote branch known here, those the local default branch
 * lacks. `null` when Git can't say.
 */
export const countUnpushedCommits = (
  git: string,
  folder: string,
  defaultBranch: string | null,
): Effect.Effect<number | null> =>
  Effect.gen(function* () {
    const known = yield* runStudioGitCommand(
      git,
      ["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes"],
      { cwd: folder, timeoutMillis: gitReadTimeoutMillis, readOnly: true },
    );
    if (!known.ok) {
      return null;
    }
    if (firstOutputLine(known).length > 0 || defaultBranch === null) {
      return yield* countCommitsNotOn(git, folder, ["--remotes"]);
    }
    const localDefault = `refs/heads/${defaultBranch}`;
    const found = yield* runStudioGitCommand(
      git,
      ["rev-parse", "--verify", "--quiet", `${localDefault}^{commit}`],
      { cwd: folder, timeoutMillis: gitReadTimeoutMillis, readOnly: true },
    );
    // Renamed or deleted since the repository was attached: then every commit is unpushed.
    return yield* countCommitsNotOn(git, folder, found.ok ? [localDefault] : ["--remotes"]);
  });

/** Whether this Git checkout currently has at least one configured remote (`git remote`). */
const readHasRemote = (git: string, folder: string): Effect.Effect<boolean | undefined> =>
  runStudioGitCommand(git, ["remote"], {
    cwd: folder,
    timeoutMillis: gitReadTimeoutMillis,
    readOnly: true,
  }).pipe(Effect.map((result) => (result.ok ? result.stdout.trim().length > 0 : undefined)));

const readNumstat = (
  git: string,
  folder: string,
  base: string,
  paths?: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<StudioNumstatEntry>, StudioGitError> =>
  runStudioGitCommand(
    git,
    [
      "diff",
      "--numstat",
      "-z",
      "-M",
      "--no-color",
      "--no-ext-diff",
      base,
      ...(paths !== undefined ? ["--", ...paths] : []),
    ],
    {
      cwd: folder,
      timeoutMillis: gitReadTimeoutMillis,
      maxStdoutBytes: maxStatusBytes,
      readOnly: true,
    },
  ).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed(parseNumstatZ(result.stdout))
        : Effect.fail(gitFailed("Could not count this checkout's changes. Try again.")),
    ),
  );

type WorkingFile =
  | {
      readonly kind: "text";
      readonly text: string;
      readonly truncated: boolean;
      readonly bytesRead: number;
    }
  | { readonly kind: "binary"; readonly bytesRead: number }
  | { readonly kind: "missing" };

/**
 * Reads up to `maxBytes` of a new file in the checkout. Only a regular file
 * whose real folder stays inside the checkout is read; a link, a device, or
 * a path that escapes through a linked folder is never opened.
 */
const readWorkingFile = (
  folder: string,
  relativePath: string,
  maxBytes: number,
): Effect.Effect<WorkingFile> =>
  Effect.promise(async (): Promise<WorkingFile> => {
    if (!isSafeChangedFilePath(relativePath)) {
      return { kind: "missing" };
    }
    const fullPath = path.join(folder, relativePath);
    try {
      const stats = await lstat(fullPath);
      if (stats.isSymbolicLink()) {
        return { kind: "binary", bytesRead: 0 };
      }
      if (!stats.isFile()) {
        return { kind: "missing" };
      }
      const [realFolder, realParent] = await Promise.all([
        realpath(folder),
        realpath(path.dirname(fullPath)),
      ]);
      if (realParent !== realFolder && !isWithinDirectory(realFolder, realParent)) {
        return { kind: "missing" };
      }
      // No-follow and non-blocking, so a file swapped for a link or a pipe after
      // the check is never read through it, and never stalls Main's file reads.
      const handle = await open(
        fullPath,
        process.platform === "win32"
          ? constants.O_RDONLY
          : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        // What was opened must be the very file checked above.
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== stats.dev || opened.ino !== stats.ino) {
          return { kind: "missing" };
        }
        const limit = Math.max(0, Math.min(maxBytes, stats.size));
        // Sniff the first `binarySniffBytes` before reading the rest so large binary
        // files stop early and charge only the sniff bytes against the summary budget.
        const probeLimit = Math.min(limit, binarySniffBytes);
        const probeBuffer = Buffer.alloc(probeLimit);
        let bytesRead = 0;
        while (bytesRead < probeLimit) {
          const { bytesRead: count } = await handle.read(
            probeBuffer,
            bytesRead,
            probeLimit - bytesRead,
            bytesRead,
          );
          if (count === 0) {
            break;
          }
          bytesRead += count;
        }
        if (probeBuffer.subarray(0, bytesRead).includes(0)) {
          return { kind: "binary", bytesRead };
        }
        let content: Buffer;
        if (bytesRead < limit) {
          const buffer = Buffer.alloc(limit);
          probeBuffer.copy(buffer, 0, 0, bytesRead);
          while (bytesRead < limit) {
            const { bytesRead: count } = await handle.read(
              buffer,
              bytesRead,
              limit - bytesRead,
              bytesRead,
            );
            if (count === 0) {
              break;
            }
            bytesRead += count;
          }
          content = buffer.subarray(0, bytesRead);
        } else {
          content = probeBuffer.subarray(0, bytesRead);
        }
        const truncated = stats.size > bytesRead;
        let text = content.toString("utf8");
        if (truncated) {
          // Keep whole lines only.
          const lastNewline = text.lastIndexOf("\n");
          text = lastNewline === -1 ? "" : text.slice(0, lastNewline + 1);
        }
        return { kind: "text", text, truncated, bytesRead };
      } finally {
        await handle.close();
      }
    } catch {
      return { kind: "missing" };
    }
  });

const statusOf = (entry: StudioStatusEntry): StudioGitFileStatus => {
  const { x, y } = entry;
  if (x === "?") {
    return "untracked";
  }
  if (x === "R" || y === "R") {
    return "renamed";
  }
  if (x === "A" || x === "C") {
    return "added";
  }
  if (x === "D" || y === "D") {
    return "deleted";
  }
  return "modified";
};

const compareByPath = (a: { readonly path: string }, b: { readonly path: string }): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/** The changed files Git reports, one per path, ignored files left out. */
const changedEntries = (
  entries: ReadonlyArray<StudioStatusEntry>,
): { readonly entries: ReadonlyArray<StudioStatusEntry>; readonly skippedUnsafe: boolean } => {
  const byPath = new Map<string, StudioStatusEntry>();
  let skippedUnsafe = false;
  for (const entry of entries) {
    if (entry.x === "!") {
      continue;
    }
    if (!isSafeChangedFilePath(entry.path)) {
      skippedUnsafe = true;
      continue;
    }
    const existing = byPath.get(entry.path);
    // A staged delete and a new file at the same path: the tracked change wins.
    if (existing === undefined || existing.x === "?") {
      byPath.set(entry.path, entry);
    }
  }
  return { entries: [...byPath.values()].toSorted(compareByPath), skippedUnsafe };
};

export interface InspectDiffSummaryArgs {
  readonly git: string;
  readonly folder: string;
  readonly baseBranch: string | null;
  /** Private files Zeke copied into the worktree, left out unless the branch tracks them. */
  readonly privateCopies?: PrivateCopies;
  readonly limits?: Partial<StudioDiffLimits>;
  readonly now?: () => Date;
}

export const inspectStudioDiffSummary = (
  args: InspectDiffSummaryArgs,
): Effect.Effect<StudioChatDiffSummary, StudioGitError> =>
  Effect.gen(function* () {
    const limits = { ...defaultStudioDiffLimits, ...args.limits };
    const status = yield* readStatus(args.git, args.folder, args.privateCopies);
    const { entries, skippedUnsafe } = changedEntries(status.entries);
    const branch = yield* readCurrentBranch(args.git, args.folder);
    const hasRemote = yield* readHasRemote(args.git, args.folder);
    const hasTracked = entries.some((entry) => entry.x !== "?");
    const base = hasTracked ? yield* diffBase(args.git, args.folder) : "HEAD";
    const numstat = hasTracked ? yield* readNumstat(args.git, args.folder, base) : [];
    const countsByPath = new Map(numstat.map((entry) => [entry.path, entry]));

    let totalAdditions = 0;
    let totalDeletions = 0;
    for (const entry of entries) {
      const counts = entry.x === "?" ? undefined : countsByPath.get(entry.path);
      if (counts !== undefined) {
        totalAdditions += counts.additions;
        totalDeletions += counts.deletions;
      }
    }

    const listed = entries.slice(0, limits.maxFiles);
    let countBudget = limits.maxCountBytesTotal;
    let countsPartial = false;
    const files: Array<StudioGitChangedFile> = [];
    for (const entry of listed) {
      const fileStatus = statusOf(entry);
      if (fileStatus === "untracked") {
        let additions = 0;
        let binary = false;
        let fileCountPartial = false;
        if (countBudget > 0) {
          const read = yield* readWorkingFile(
            args.folder,
            entry.path,
            Math.min(limits.maxCountBytesPerFile, countBudget),
          );
          if (read.kind === "text") {
            additions = splitStudioTextLines(read.text).length;
            countBudget = Math.max(0, countBudget - read.bytesRead);
            if (read.truncated) {
              fileCountPartial = true;
              countsPartial = true;
            }
          } else if (read.kind === "binary") {
            binary = true;
            countBudget = Math.max(0, countBudget - read.bytesRead);
          }
        } else {
          fileCountPartial = true;
          countsPartial = true;
        }
        totalAdditions += additions;
        files.push({
          path: entry.path,
          oldPath: null,
          status: "untracked",
          additions,
          deletions: 0,
          binary,
          ...(fileCountPartial ? { countPartial: true } : {}),
          staged: false,
          unstaged: true,
        });
        continue;
      }
      const counts = countsByPath.get(entry.path);
      files.push({
        path: entry.path,
        oldPath: fileStatus === "renamed" ? (entry.origPath ?? counts?.oldPath ?? null) : null,
        status: fileStatus,
        additions: counts?.additions ?? 0,
        deletions: counts?.deletions ?? 0,
        binary: counts?.binary ?? false,
        staged: entry.x !== " ",
        unstaged: entry.y !== " ",
      });
    }

    return {
      hasGitRepo: true,
      ...(hasRemote !== undefined ? { hasRemote } : {}),
      workingFolder: args.folder,
      branch,
      baseBranch: args.baseBranch,
      totalAdditions,
      totalDeletions,
      files,
      truncated: status.cut || skippedUnsafe || entries.length > listed.length,
      ...(countsPartial ? { countsPartial: true } : {}),
      clean: entries.length === 0 && !status.cut && !skippedUnsafe,
      inspectedAt: (args.now?.() ?? new Date()).toISOString(),
    };
  });

export interface ReadFileDiffArgs {
  readonly git: string;
  readonly folder: string;
  readonly filePath: string;
  readonly privateCopies?: PrivateCopies;
  readonly limits?: Partial<StudioDiffLimits>;
}

const notChanged = new StudioGitError({
  code: "not_changed",
  message: "This file has no changes to show. Refresh to see the latest.",
});

/**
 * One changed file's diff for the viewer. `filePath` must name a file Git
 * reports as changed right now, so no other path in or outside the checkout
 * can be read through it.
 */
export const readStudioFileDiff = (
  args: ReadFileDiffArgs,
): Effect.Effect<StudioChatFileDiff, StudioGitError> =>
  Effect.gen(function* () {
    if (!isSafeChangedFilePath(args.filePath)) {
      return yield* new StudioGitError({
        code: "invalid_path",
        message: "That file isn't part of this thread's changes.",
      });
    }
    const limits = { ...defaultStudioDiffLimits, ...args.limits };
    const status = yield* readStatus(args.git, args.folder, args.privateCopies);
    const entry = changedEntries(status.entries).entries.find(
      (item) => item.path === args.filePath,
    );
    if (entry === undefined) {
      return yield* notChanged;
    }
    const fileStatus = statusOf(entry);
    if (fileStatus === "untracked") {
      const read = yield* readWorkingFile(args.folder, entry.path, limits.maxDiffBytes);
      if (read.kind === "missing") {
        return yield* notChanged;
      }
      if (read.kind === "binary") {
        return {
          path: entry.path,
          oldPath: null,
          status: fileStatus,
          additions: 0,
          deletions: 0,
          binary: true,
          truncated: false,
          patch: "",
          hunks: [],
        };
      }
      const synthesized = synthesizeAddedFileDiff(entry.path, read.text);
      return {
        path: entry.path,
        oldPath: null,
        status: fileStatus,
        additions: synthesized.hunks[0]?.newLines ?? 0,
        deletions: 0,
        binary: false,
        truncated: read.truncated,
        patch: synthesized.patch,
        hunks: synthesized.hunks,
      };
    }
    const base = yield* diffBase(args.git, args.folder);
    const oldPath =
      fileStatus === "renamed" && entry.origPath !== null && isSafeChangedFilePath(entry.origPath)
        ? entry.origPath
        : null;
    const paths = oldPath !== null ? [oldPath, entry.path] : [entry.path];
    const diff = yield* runStudioGitCommand(
      args.git,
      ["diff", "--no-color", "--no-ext-diff", "-M", "--patch", base, "--", ...paths],
      {
        cwd: args.folder,
        timeoutMillis: gitReadTimeoutMillis,
        maxStdoutBytes: limits.maxDiffBytes,
        readOnly: true,
      },
    );
    if (!diff.ok) {
      return yield* gitFailed("Could not read this file's changes. Try again.");
    }
    let patch = diff.stdout;
    if (diff.truncated) {
      const lastNewline = patch.lastIndexOf("\n");
      patch = lastNewline === -1 ? "" : patch.slice(0, lastNewline + 1);
    }
    const parsed = parseUnifiedDiff(patch);
    const counts = (yield* readNumstat(args.git, args.folder, base, paths)).find(
      (item) => item.path === entry.path,
    );
    const binary = parsed.binary || counts?.binary === true;
    return {
      path: entry.path,
      oldPath,
      status: fileStatus,
      additions: counts?.additions ?? parsed.additions,
      deletions: counts?.deletions ?? parsed.deletions,
      binary,
      truncated: diff.truncated,
      patch: binary ? "" : patch,
      hunks: binary ? [] : parsed.hunks,
    };
  });
