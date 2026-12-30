import {
  isStudioEnvFileName,
  isStudioPrivateFilePath,
  listStudioPrivateFileNames,
  pickStudioPrivateFiles,
  type StudioPrivateFilesChoiceValue,
  type StudioPrivateFilesFound,
  studioMaxPrivateFiles,
  studioWorktreeIncludeFile,
} from "@zeke/shared/studioPrivateFiles";
import { Data, Effect } from "effect";
import { lstatSync, realpathSync, type Stats } from "node:fs";
import { link, mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import {
  cleanupStaleTempFiles,
  lstatIfExists,
  sha256FileNoFollowAsync,
  stageVerifiedCopyToDirAsync,
  StudioFileTooLargeError,
} from "../../studio/fsHelpers.ts";
import { assertContainedPath, isWithinDirectory } from "../../studio/pathContainment.ts";
import { firstOutputLine, runStudioGitCommand } from "./studioGitCommand.ts";
import { blobVariantsOf, listTreeEntries, type PrivateCopyNote } from "./studioPrivatePaths.ts";

/**
 * The private files Git ignores, such as `.env`, that a repo's new worktrees
 * get a copy of (`Effect 4`).
 *
 * Git decides what is ignored, what is tracked, and what `.worktreeinclude`
 * matches; nothing here reimplements its patterns. Only the main folder's
 * `.worktreeinclude` is ever read, so one an agent edits in a worktree does
 * nothing. A file is copied only if the worktree ignores it too: the worktree
 * can start from a commit whose `.gitignore` is not the main folder's, and a
 * copy Git doesn't ignore would end up in the agent's next commit.
 *
 * File names are for the person on this computer: never log or send them.
 */

export class StudioPrivateFilesError extends Data.TaggedError("StudioPrivateFilesError")<{
  readonly message: string;
}> {}

const gitTimeoutMillis = 10_000;
const maxGitOutputBytes = 1024 * 1024;
const maxIncludeFileBytes = 64 * 1024;
const maxSearchMillis = 3_000;
const maxSearchedFolders = 20_000;
const foldersReadAtOnce = 32;
/** Shorter content (`{}`) is in too many files to say that one of them is a copy. */
const minTellingBytes = 16;
/** The most bytes copied into one worktree. */
export const maxPrivateFilesTotalBytes = 100 * 1024 * 1024;

/** Holds installed packages, which a worktree's setup command brings back. */
const dependencyFolders: ReadonlySet<string> = new Set([
  "node_modules",
  "bower_components",
  ".pnpm-store",
  ".venv",
  "venv",
  "site-packages",
  "__pycache__",
  "pods",
]);

/** Folders the search for env files doesn't look in. */
const unsearchedFolders: ReadonlySet<string> = new Set([
  ...dependencyFolders,
  ".git",
  "vendor",
  "carthage",
  "deriveddata",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".gradle",
  ".terraform",
]);

const statOrNull = (filePath: string): Stats | null => {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
};

const failure = (message: string) => new StudioPrivateFilesError({ message });

/** What makes `check-ignore` give up on every path over one of them. */
const singlePathFailure = /is in submodule|is beyond a symbolic link/u;

/** Which of `files` Git ignores and doesn't track in `folder`; they need not exist. */
const onlyIgnored = (
  git: string,
  folder: string,
  files: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, StudioPrivateFilesError> =>
  files.length === 0
    ? Effect.succeed([])
    : runStudioGitCommand(git, ["check-ignore", "-z", "--stdin"], {
        cwd: folder,
        timeoutMillis: gitTimeoutMillis,
        maxStdoutBytes: 4 * maxGitOutputBytes,
        // `check-ignore` refuses literal pathspecs, so `./` keeps a name like `:x` a plain path.
        input: files.map((file) => `./${file}\0`).join(""),
        readOnly: true,
        env: { GIT_LITERAL_PATHSPECS: "0" },
      }).pipe(
        Effect.flatMap((result) => {
          if (result.exitCode === 128 && singlePathFailure.test(result.stderr)) {
            // One such path (in a submodule nobody checked out, say) must not hide the rest.
            const middle = Math.ceil(files.length / 2);
            return files.length === 1
              ? Effect.succeed([])
              : Effect.zipWith(
                  onlyIgnored(git, folder, files.slice(0, middle)),
                  onlyIgnored(git, folder, files.slice(middle)),
                  (first, second) => [...first, ...second],
                );
          }
          // Exit code 1 only says that none of them is ignored.
          if ((!result.ok && result.exitCode !== 1) || result.timedOut || result.truncated) {
            return Effect.fail(failure("Git couldn't say which files it ignores."));
          }
          const ignored = new Set(result.stdout.split("\0"));
          return Effect.succeed(files.filter((file) => ignored.has(`./${file}`)));
        }),
      );

interface Candidates {
  readonly files: ReadonlyArray<string>;
  readonly isComplete: boolean;
}

/** The untracked files the main folder's `.worktreeinclude` matches, as Git reads it. */
const listIncluded = (
  git: string,
  root: string,
): Effect.Effect<Candidates, StudioPrivateFilesError> =>
  runStudioGitCommand(
    git,
    [
      "ls-files",
      "-z",
      "--others",
      "--ignored",
      `--exclude-from=${studioWorktreeIncludeFile}`,
      "--",
      // A pattern such as `.env*` also matches inside installed packages. Git leaves those
      // out itself, or they could fill the output before the repo's own files.
      ...[...dependencyFolders].map((name) => `:(top,exclude,icase,glob)**/${name}/**`),
    ],
    {
      cwd: root,
      timeoutMillis: gitTimeoutMillis,
      maxStdoutBytes: maxGitOutputBytes,
      readOnly: true,
      env: { GIT_LITERAL_PATHSPECS: "0" },
    },
  ).pipe(
    Effect.flatMap((result) => {
      if (!result.ok) {
        return Effect.fail(
          failure(
            result.timedOut
              ? `Looking for the files ${studioWorktreeIncludeFile} lists took too long.`
              : `Git couldn't read ${studioWorktreeIncludeFile}.`,
          ),
        );
      }
      const listed = result.stdout.split("\0");
      // What follows the last NUL is empty, or a name cut short at the output limit.
      listed.pop();
      return Effect.succeed({
        files: listed.filter((file) => !file.endsWith("/")),
        isComplete: !result.truncated,
      });
    }),
  );

/** `.env` and `.env.*` files by name alone, never read, outside nested repositories. */
const searchEnvFiles = async (root: string, signal: AbortSignal): Promise<Candidates> => {
  const deadline = Date.now() + maxSearchMillis;
  const files: Array<string> = [];
  let level: ReadonlyArray<string> = [""];
  let searched = 0;
  while (level.length > 0) {
    const next: Array<string> = [];
    for (let start = 0; start < level.length; start += foldersReadAtOnce) {
      const batch = level.slice(start, start + foldersReadAtOnce);
      searched += batch.length;
      if (signal.aborted || searched > maxSearchedFolders || Date.now() > deadline) {
        return { files, isComplete: false };
      }
      const listings = await Promise.all(
        batch.map((folder) =>
          readdir(path.join(root, folder), { withFileTypes: true }).catch(() => []),
        ),
      );
      for (const [index, entries] of listings.entries()) {
        const folder = batch[index]!;
        const isNestedRepository = folder !== "" && entries.some((entry) => entry.name === ".git");
        if (isNestedRepository || entries.some((entry) => entry.name === "pyvenv.cfg")) {
          continue;
        }
        for (const entry of entries) {
          const relative = folder === "" ? entry.name : `${folder}/${entry.name}`;
          if (entry.isDirectory()) {
            if (!unsearchedFolders.has(entry.name.toLowerCase())) {
              next.push(relative);
            }
          } else if (isStudioEnvFileName(entry.name)) {
            files.push(relative);
          }
        }
      }
    }
    level = next;
  }
  return { files, isComplete: true };
};

/**
 * The regular file to copy for `file`, following it when it is a symlink to
 * another file of the repo. `null` for anything else: a link that leaves the
 * repo or points into `.git`, a folder, a socket.
 */
const resolveSource = (root: string, file: string): { path: string; stat: Stats } | null => {
  if (!isStudioPrivateFilePath(file)) {
    return null;
  }
  try {
    const full = path.join(root, file);
    let source: string;
    if (lstatSync(full).isSymbolicLink()) {
      assertContainedPath(root, path.dirname(full));
      source = realpathSync.native(full);
      const target = path.relative(root, source).split(path.sep).join("/");
      if (!isWithinDirectory(root, source) || !isStudioPrivateFilePath(target)) {
        return null;
      }
    } else {
      source = assertContainedPath(root, full);
    }
    const stat = lstatSync(source);
    return stat.isFile() ? { path: source, stat } : null;
  } catch {
    return null;
  }
};

const hasIncludeFile = (root: string): boolean =>
  statOrNull(path.join(root, studioWorktreeIncludeFile)) !== null;

/** Files near the root first, then by name. */
const byDepthThenName = (a: string, b: string): number =>
  a.split("/").length - b.split("/").length || a.localeCompare(b, "en");

interface InspectedPrivateFiles extends StudioPrivateFilesFound {
  /** Of the files asked for by name, those that are there but that Git doesn't ignore. */
  readonly notIgnored: ReadonlyArray<string>;
}

const inspectPrivateFiles = (args: {
  readonly git: string;
  readonly root: string;
  readonly named: ReadonlyArray<string>;
  /** Whether to also search the repo for env files, when it has no `.worktreeinclude`. */
  readonly search: boolean;
}): Effect.Effect<InspectedPrivateFiles, StudioPrivateFilesError> =>
  Effect.gen(function* () {
    const { git, root } = args;
    const include = statOrNull(path.join(root, studioWorktreeIncludeFile));
    if (include !== null && (!include.isFile() || include.size > maxIncludeFileBytes)) {
      return yield* failure(
        `This repo's ${studioWorktreeIncludeFile} isn't an ordinary, small text file.`,
      );
    }
    const candidates: Candidates =
      include !== null
        ? yield* listIncluded(git, root)
        : args.search
          ? yield* Effect.tryPromise({
              try: (signal) => searchEnvFiles(root, signal),
              catch: () => failure("The folder couldn't be read."),
            })
          : { files: [], isComplete: true };
    const exists = (file: string): boolean =>
      isStudioPrivateFilePath(file) && statOrNull(path.join(root, file)) !== null;
    // Files the person decided about are looked at by name, so no search limit can lose one.
    const listed = new Set(candidates.files);
    const named = new Set(
      args.named.filter((file) => (include !== null ? listed.has(file) : exists(file))),
    );
    const others = candidates.files.filter((file) => !named.has(file));
    const ignored = new Set(yield* onlyIgnored(git, root, [...named, ...others]));
    const inOrder = [
      // First, and in the caller's order, or the limit could drop one that was allowed.
      ...named,
      ...others.toSorted(byDepthThenName),
    ].filter((file) => ignored.has(file));
    const files: Array<string> = [];
    const refused: Array<string> = [];
    for (const file of inOrder.slice(0, studioMaxPrivateFiles)) {
      if (resolveSource(root, file) !== null) {
        files.push(file);
      } else if (statOrNull(path.join(root, file)) !== null) {
        refused.push(file);
      }
    }
    return {
      source: include !== null ? "worktreeinclude" : "env_files",
      files: files.toSorted(byDepthThenName),
      refused,
      isComplete: candidates.isComplete && inOrder.length <= studioMaxPrivateFiles,
      notIgnored: [...named].filter((file) => !ignored.has(file)),
    };
  });

/**
 * The private files in a repo's main folder that a new worktree could get:
 * what its `.worktreeinclude` lists, or without one the files already decided
 * about (`decided`) and the env files found. Every one exists, is ignored by
 * Git, and is not tracked. `root` is canonical.
 */
export const findPrivateFiles = (args: {
  readonly git: string;
  readonly root: string;
  readonly decided?: ReadonlyArray<string>;
}): Effect.Effect<StudioPrivateFilesFound, StudioPrivateFilesError> =>
  inspectPrivateFiles({
    git: args.git,
    root: args.root,
    named: args.decided ?? [],
    search: true,
  }).pipe(Effect.map(({ notIgnored: _notIgnored, ...found }) => found));

/** What happened to each private file; one already in the worktree is in none of these. */
export interface PrivateFilesCopyResult {
  readonly copied: ReadonlyArray<string>;
  /** `.worktreeinclude` lists them, but the person hasn't allowed them yet. */
  readonly needsApproval: ReadonlyArray<string>;
  /** The worktree's own Git rules don't ignore them. */
  readonly notIgnored: ReadonlyArray<string>;
  readonly refused: ReadonlyArray<string>;
  readonly overLimit: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
  /** `false` when there were more files than Zeke looks at. */
  readonly isComplete: boolean;
  /** Why nothing could be decided, in plain words; `null` when it could. */
  readonly problem: string | null;
}

const nothingToCopy: PrivateFilesCopyResult = {
  copied: [],
  needsApproval: [],
  notIgnored: [],
  refused: [],
  overLimit: [],
  failed: [],
  isComplete: true,
  problem: null,
};

const isAlreadyThere = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "EEXIST";

/**
 * Copies one file, whole or not at all, and never over another. The copy is
 * staged beside the worktree rather than in it, so a crash can't leave a
 * half-copied secret where Git would pick it up.
 */
const copyOne = async (args: {
  readonly root: string;
  readonly worktreePath: string;
  readonly file: string;
  readonly maxBytes: number;
}): Promise<
  | { readonly kind: "copied"; readonly sizeBytes: number }
  | { readonly kind: "present" | "over_limit" | "failed" }
> => {
  const { root, worktreePath, file, maxBytes } = args;
  const source = resolveSource(root, file);
  if (source === null) {
    return { kind: "failed" };
  }
  try {
    const hashed = await sha256FileNoFollowAsync(source.path, maxBytes, { containmentRoot: root });
    const staged = await stageVerifiedCopyToDirAsync(source.path, path.dirname(worktreePath), {
      mode: source.stat.mode & 0o777,
      maxBytes,
      sourceContainmentRoot: root,
      expectedIdentity: { dev: hashed.dev, ino: hashed.ino },
      expectedSha256: hashed.sha256,
      preferCoW: true,
    });
    try {
      const target = path.join(worktreePath, file);
      assertContainedPath(worktreePath, target, { allowNonExistent: true });
      await mkdir(path.dirname(target), { recursive: true });
      assertContainedPath(worktreePath, target, { allowNonExistent: true });
      await link(staged.tmpPath, target);
    } finally {
      await rm(staged.tmpPath, { force: true }).catch(() => undefined);
    }
    return { kind: "copied", sizeBytes: staged.sizeBytes };
  } catch (error) {
    return {
      kind: isAlreadyThere(error)
        ? "present"
        : error instanceof StudioFileTooLargeError
          ? "over_limit"
          : "failed",
    };
  }
};

/** A file's bytes, or none when it can't be read or is over the limit for a copy. */
const readBytes = (file: string): Effect.Effect<Buffer> =>
  Effect.tryPromise(async () =>
    lstatSync(file).size <= maxPrivateFilesTotalBytes ? await readFile(file) : Buffer.alloc(0),
  ).pipe(Effect.orElseSucceed(() => Buffer.alloc(0)));

/**
 * What to save about `files` before copying them: the commit the worktree is
 * at, and each file's content by its Git blob ID, both as the main folder has
 * it and as an earlier try left it. Content that commit already holds, such as
 * an `.env` just made from `.env.example`, tells nothing apart, nor does `{}`.
 */
const noteCopies = (args: {
  readonly git: string;
  readonly root: string;
  readonly worktreePath: string;
  readonly files: ReadonlyArray<string>;
}): Effect.Effect<{
  readonly startCommit: string;
  readonly files: ReadonlyArray<PrivateCopyNote>;
} | null> =>
  Effect.gen(function* () {
    const { git, root, worktreePath } = args;
    const startCommit = firstOutputLine(
      yield* runStudioGitCommand(git, ["rev-parse", "--verify", "HEAD^{commit}"], {
        cwd: worktreePath,
        timeoutMillis: gitTimeoutMillis,
        readOnly: true,
        env: {},
      }),
    );
    const started = yield* listTreeEntries(git, worktreePath, "HEAD");
    if (startCommit === "" || started === null) {
      return null;
    }
    const publicBlobIds = new Set(started.map((entry) => entry.blobId));
    const files: Array<PrivateCopyNote> = [];
    for (const file of args.files) {
      const source = resolveSource(root, file)?.path;
      const earlier = path.join(worktreePath, file);
      const found = [
        ...(source === undefined ? [] : [source]),
        ...(statOrNull(earlier) === null ? [] : [earlier]),
      ];
      if (found.length === 0) {
        files.push({ path: file, variants: [] });
      }
      for (const from of found) {
        const content = yield* readBytes(from);
        const isPublic = (variant: { readonly blobId: string }) =>
          publicBlobIds.has(variant.blobId);
        const [asItIs, ...rewritten] =
          content.toString("latin1").trim().length < minTellingBytes
            ? []
            : blobVariantsOf(content, startCommit);
        files.push({
          path: file,
          // The repo may have the same words with other line endings: the copy is still known as it is.
          variants:
            asItIs === undefined || isPublic(asItIs)
              ? []
              : [asItIs, ...rewritten.filter((variant) => !isPublic(variant))],
        });
      }
    }
    return { startCommit, files };
  });

/**
 * Copies the repo's chosen private files from its main folder (`root`) into a
 * worktree just made, or adopted after a setup that failed. Never fails: what
 * went wrong is in the result, for the thread to say.
 */
export const copyPrivateFiles = (args: {
  readonly git: string;
  /** The repo's main folder, canonical. */
  readonly root: string;
  readonly worktreePath: string;
  readonly choice: StudioPrivateFilesChoiceValue | null;
  /** The person's `copyPrivateFiles` setting. */
  readonly always: boolean;
  /**
   * Saves which files the worktree holds copies of, before the first is made: a copy
   * nobody noted could be committed (`studioPrivatePaths.ts`). `false` copies nothing.
   */
  readonly record: (note: {
    readonly startCommit: string;
    readonly files: ReadonlyArray<PrivateCopyNote>;
  }) => Effect.Effect<boolean>;
  /** Tests pass a small one. */
  readonly maxTotalBytes?: number;
}): Effect.Effect<PrivateFilesCopyResult> =>
  Effect.gen(function* () {
    const { git, root, worktreePath, choice, always } = args;
    const addsNew = always && (choice === null || choice.addsNew);
    const named = choice?.files ?? [];
    if (!addsNew && named.length === 0 && !hasIncludeFile(root)) {
      return nothingToCopy;
    }
    const found = yield* inspectPrivateFiles({ git, root, named, search: addsNew });
    const pick = (files: ReadonlyArray<string>) =>
      pickStudioPrivateFiles({ source: found.source, files, choice, always });
    const isMissingThere = (file: string): boolean => {
      try {
        return lstatIfExists(path.join(worktreePath, file)) === undefined;
      } catch {
        return true;
      }
    };
    const { copied: chosen, needsApproval } = pick(found.files);
    const isReachableThere = (file: string): boolean => {
      try {
        assertContainedPath(worktreePath, file, { allowNonExistent: true });
        return true;
      } catch {
        return false;
      }
    };
    const missing = new Set(chosen.filter(isMissingThere));
    const failed = [...missing].filter((file) => !isReachableThere(file));
    const ignoredThere = new Set(
      yield* onlyIgnored(git, worktreePath, chosen.filter(isReachableThere)),
    );
    // One already there counts as a copy too: an earlier try may have made it.
    const isNoted =
      ignoredThere.size === 0 ||
      (yield* noteCopies({ git, root, worktreePath, files: [...ignoredThere] }).pipe(
        Effect.flatMap((note) => (note === null ? Effect.succeed(false) : args.record(note))),
      ));
    if (!isNoted) {
      return {
        ...nothingToCopy,
        problem: "Zeke couldn't save which files it copies, so it copied none.",
      };
    }

    yield* Effect.promise((signal) =>
      cleanupStaleTempFiles(path.dirname(worktreePath), { maxDepth: 0, signal }),
    );
    const copied: Array<string> = [];
    const overLimit: Array<string> = [];
    let bytesLeft = args.maxTotalBytes ?? maxPrivateFilesTotalBytes;
    for (const file of [...ignoredThere].filter((name) => missing.has(name))) {
      const outcome = yield* Effect.uninterruptible(
        Effect.promise(() => copyOne({ root, worktreePath, file, maxBytes: bytesLeft })),
      );
      if (outcome.kind === "copied") {
        copied.push(file);
        bytesLeft -= outcome.sizeBytes;
      } else if (outcome.kind === "over_limit") {
        overLimit.push(file);
      } else if (outcome.kind === "failed") {
        failed.push(file);
      }
    }
    if (copied.length > 0) {
      // The main folder's file may have changed since it was noted: what was copied counts.
      const note = yield* noteCopies({ git, root, worktreePath, files: copied });
      if (note !== null) {
        yield* args.record(note);
      }
    }
    return {
      copied,
      needsApproval: needsApproval.filter(isMissingThere),
      notIgnored: [
        ...found.notIgnored.filter(isMissingThere),
        ...[...missing].filter((file) => !ignoredThere.has(file) && !failed.includes(file)),
      ],
      refused: pick(found.refused).copied,
      overLimit,
      failed,
      isComplete: found.isComplete,
      problem: null,
    };
  }).pipe(
    Effect.catch((error) => Effect.succeed({ ...nothingToCopy, problem: error.message })),
    // A name Git or the disk answers oddly for must not stop the thread.
    Effect.catchDefect(() =>
      Effect.succeed({ ...nothingToCopy, problem: "Something went wrong while copying them." }),
    ),
  );

const maxNamesShown = 10;

const filesWord = (count: number): string => `${count} private ${count === 1 ? "file" : "files"}`;

const names = (files: ReadonlyArray<string>): string =>
  listStudioPrivateFileNames(files, maxNamesShown);

/** What the thread says about the copy, or `null` when there is nothing to say. */
export const describePrivateFilesCopy = (
  result: PrivateFilesCopyResult,
): {
  readonly title: string;
  readonly detail: string | null;
  readonly status: "completed" | "failed";
} | null => {
  const notes = [
    ...(result.problem !== null ? [result.problem] : []),
    ...(result.failed.length > 0 ? [`Couldn't copy ${names(result.failed)}.`] : []),
    ...(result.needsApproval.length > 0
      ? [
          `Not copied, because you haven't allowed them yet: ${names(result.needsApproval)}. This repo's ${studioWorktreeIncludeFile} lists them. To allow them, find the repo in Settings › Studio.`,
        ]
      : []),
    ...(result.notIgnored.length > 0
      ? [
          `Not copied, because Git doesn't ignore them on this branch and they could end up in a commit: ${names(result.notIgnored)}.`,
        ]
      : []),
    ...(result.refused.length > 0
      ? [
          `Not copied, because they aren't ordinary files inside this repo: ${names(result.refused)}.`,
        ]
      : []),
    ...(result.overLimit.length > 0
      ? [`Not copied, because the files are too big together: ${names(result.overLimit)}.`]
      : []),
    ...(result.isComplete
      ? []
      : ["Zeke stopped looking for more, because this repo has too many files."]),
  ];
  if (result.copied.length === 0 && notes.length === 0) {
    return null;
  }
  const isBroken = result.problem !== null || result.failed.length > 0;
  return {
    title:
      result.copied.length > 0
        ? `Copied ${filesWord(result.copied.length)}${notes.length > 0 ? ", but not all" : ""}`
        : "Private files weren't copied",
    detail: [...(result.copied.length > 0 ? [names(result.copied)] : []), ...notes].join("\n"),
    status: isBroken ? "failed" : "completed",
  };
};
