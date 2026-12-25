import { isStudioEnvFileName, listStudioPrivateFileNames } from "@zeke/shared/studioPrivateFiles";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { firstOutputLine, runStudioGitCommand } from "./studioGitCommand.ts";

/**
 * Tells a thread's copied private files (`.env`) apart from its work.
 *
 * Git's ignore rules can't: an agent may rewrite `.gitignore` in its worktree
 * at any time, or move the file. So what was copied into each worktree is kept
 * in the Studio database, where no agent can edit it, and everything Zeke
 * itself does with the worktree (Changes, commit, push, a PR, undo) goes by
 * that. A new file is a copy when it is at a copied path, holds a copy's very
 * content (its Git blob ID), or is an env file with the name of a copy that is
 * gone from its place. A file the repo itself tracks never is.
 */

const gitTimeoutMillis = 30_000;
/** Every path of a very large repository. */
const maxPathListBytes = 128 * 1024 * 1024;
const filesReadAtOnce = 32;

export interface PrivateCopy {
  /** Where it was copied to, from the worktree's root. */
  readonly path: string;
  /** `""` when its content says nothing: an empty file, or one the repo has publicly. */
  readonly blobId: string;
  readonly sizeBytes: number;
}

export interface PrivateCopies {
  readonly files: ReadonlyArray<PrivateCopy>;
  /** The commit the worktree started from, before which nothing is the thread's. */
  readonly startCommit: string | null;
}

export const noPrivateCopies: PrivateCopies = { files: [], startCommit: null };

/** A content's Git blob ID and its size, by which files in the worktree are picked to be hashed. */
export interface BlobVariant {
  readonly blobId: string;
  readonly sizeBytes: number;
}

/** What is saved about one file before it is copied; no variants when its content tells nothing. */
export interface PrivateCopyNote {
  readonly path: string;
  readonly variants: ReadonlyArray<BlobVariant>;
}

/** One file as a tree, an index or a commit holds it. */
export interface GitFileEntry {
  readonly name: string;
  readonly blobId: string;
}

/** The same for two names a Mac takes for one file, such as `.env` and `.ENV`. */
export const privatePathKey = (file: string): string =>
  file.normalize("NFC").toUpperCase().toLowerCase();

/**
 * Whether the disk `folder` is on takes `.git` and `.GIT` for one file. Asked of the disk: an
 * agent can change `core.ignorecase`, and can add a `.GIT`, which then shows up beside `.git`.
 */
export const foldsNames = (folder: string): boolean => {
  try {
    return existsSync(path.join(folder, ".GIT")) && !readdirSync(folder).includes(".GIT");
  } catch {
    return false;
  }
};

/**
 * Whether one of `names` is the same file as the one asked about, on this disk. Unlike a copy's
 * own path, which is matched folded to be safe, a file that vouches for another must be that file.
 */
export const makeSameFileTest = (
  folder: string,
  names: Iterable<string>,
): ((name: string) => boolean) => {
  if (!foldsNames(folder)) {
    const exact = new Set(names);
    return (name) => exact.has(name);
  }
  const keys = new Set(Array.from(names, privatePathKey));
  return (name) => keys.has(privatePathKey(name));
};

const baseNameKey = (file: string): string => privatePathKey(file.slice(file.lastIndexOf("/") + 1));

/** `content` just as it is. */
export const blobVariantOf = (content: Buffer, likeId: string): BlobVariant => ({
  // `likeId` is any ID of the repo, whose length names its hash.
  blobId: createHash(likeId.length === 64 ? "sha256" : "sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex"),
  sizeBytes: content.length,
});

/**
 * `content` as Git would hold it: as it is first, then with each kind of line
 * ending, which an editor, an agent or the repo's own settings may change.
 */
export const blobVariantsOf = (content: Buffer, likeId: string): ReadonlyArray<BlobVariant> => {
  const text = content.toString("latin1");
  const unix = text.replaceAll("\r\n", "\n");
  return [...new Set([text, unix, unix.replaceAll("\n", "\r\n")])].map((variant) =>
    blobVariantOf(Buffer.from(variant, "latin1"), likeId),
  );
};

const readGit = (git: string, folder: string, args: ReadonlyArray<string>) =>
  runStudioGitCommand(git, args, {
    cwd: folder,
    timeoutMillis: gitTimeoutMillis,
    readOnly: true,
  });

const listEntries = (
  git: string,
  folder: string,
  args: ReadonlyArray<string>,
  env?: Readonly<Record<string, string>>,
): Effect.Effect<ReadonlyArray<GitFileEntry> | null> =>
  runStudioGitCommand(git, args, {
    cwd: folder,
    timeoutMillis: gitTimeoutMillis,
    maxStdoutBytes: maxPathListBytes,
    readOnly: true,
    ...(env !== undefined ? { env } : {}),
  }).pipe(
    Effect.map((result) =>
      !result.ok || result.truncated
        ? null
        : result.stdout.split("\0").flatMap((line) => {
            // `<mode> <type> <id>\t<name>` from a tree, `<mode> <id> <stage>\t<name>` from an index.
            const tab = line.indexOf("\t");
            const fields = line.slice(0, tab).split(" ");
            const blobId = args[0] === "ls-tree" ? fields[2] : fields[1];
            return tab === -1 || blobId === undefined
              ? []
              : [{ name: line.slice(tab + 1), blobId }];
          }),
    ),
  );

export const listTreeEntries = (git: string, folder: string, treeish: string) =>
  listEntries(git, folder, ["ls-tree", "-r", "-z", "--full-tree", treeish]);

/** Every file in an index, or `null` when Git can't say. */
export const listIndexEntries = (
  git: string,
  folder: string,
  env?: Readonly<Record<string, string>>,
) => listEntries(git, folder, ["ls-files", "--stage", "-z"], env);

interface RawEntry extends GitFileEntry {
  /** The commit that adds or changes the file; `""` for what is only staged. */
  readonly commit: string;
}

/**
 * Parses `--raw -z --no-renames --no-abbrev`, each commit's entries after its ID (`%H`); a merge's
 * entry has one more colon per parent.
 */
const parseRawEntries = (output: string): ReadonlyArray<RawEntry> => {
  const fields = output.split("\0");
  const entries: Array<RawEntry> = [];
  let commit = "";
  for (let index = 0; index + 1 < fields.length; index += 1) {
    const field = fields[index]!.trimStart();
    const meta = /^(:+)(.*)$/u.exec(field);
    if (meta === null) {
      commit = field;
    } else {
      // N parents' modes and the new one, N parents' IDs and the new one, the status.
      const blobId = meta[2]!.split(" ").at(-2);
      index += 1;
      entries.push({ name: fields[index]!, blobId: blobId ?? "", commit });
    }
  }
  return entries;
};

const copyMatcher = (folder: string, copies: PrivateCopies) => {
  const paths = new Set(copies.files.map((file) => privatePathKey(file.path)));
  const blobIds = new Set(copies.files.map((file) => file.blobId).filter((id) => id !== ""));
  // A moved file that was also edited has only its name left to go by.
  const goneNames = new Set(
    [...new Set(copies.files.map((file) => file.path))]
      .filter(
        (file) =>
          isStudioEnvFileName(path.posix.basename(file)) && !existsSync(path.join(folder, file)),
      )
      .map(baseNameKey),
  );
  return {
    blobIds,
    isCopy: (entry: GitFileEntry): boolean =>
      paths.has(privatePathKey(entry.name)) ||
      blobIds.has(entry.blobId) ||
      goneNames.has(baseNameKey(entry.name)),
  };
};

/** Where a branch stands: its commit, and what a merge under way brings in. */
export interface BranchPoint {
  /** `null` before the first commit. */
  readonly head: string | null;
  readonly incoming: ReadonlyArray<string>;
}

/**
 * `null` when Git can't say. Never a stand-in such as `HEAD`: after a commit that would name the
 * new one, which holds whatever a hook added.
 */
export const readBranchPoint = (git: string, folder: string): Effect.Effect<BranchPoint | null> =>
  Effect.gen(function* () {
    const gitDir = firstOutputLine(
      yield* readGit(git, folder, ["rev-parse", "--absolute-git-dir"]),
    );
    const head = yield* readGit(git, folder, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    // Exit code 1 says that there is no commit yet.
    if (gitDir === "" || (!head.ok && head.exitCode !== 1)) {
      return null;
    }
    const idsIn = (name: string) =>
      Effect.tryPromise(() => readFile(path.join(gitDir, name), "utf8")).pipe(
        Effect.map((text) => text.split("\n").filter((line) => /^[0-9a-f]{40,64}$/u.test(line))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
    const brought = yield* Effect.forEach(["MERGE_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD"], idsIn);
    const reverted = yield* idsIn("REVERT_HEAD");
    return {
      head: head.ok ? firstOutputLine(head) : null,
      incoming: [...brought.flat(), ...reverted.map((id) => `${id}^`)],
    };
  });

/**
 * Which files the repo tracks at `point`. When Git can't read that
 * is none: leaving a file out is the safe mistake. Slow in a very large repo,
 * so only for something that already looks like a copy.
 */
const readTracked = (
  git: string,
  folder: string,
  copies: PrivateCopies,
  point: BranchPoint,
): Effect.Effect<(name: string) => boolean> =>
  Effect.gen(function* () {
    const head = point.head === null ? null : yield* listTreeEntries(git, folder, point.head);
    const names = new Set(head?.map((entry) => entry.name));
    const blobIds = new Set(copies.files.map((file) => file.blobId).filter((id) => id !== ""));
    for (const commit of point.incoming) {
      const brought = (yield* listTreeEntries(git, folder, commit)) ?? [];
      const suspects = brought.filter((entry) => blobIds.has(entry.blobId));
      // The repo may well hold a copy's very content. It is an agent's doing only when a commit
      // that nobody published, and that the person's own checkout lacks, added it.
      const unpublished =
        suspects.length === 0
          ? []
          : yield* listCommittedEntries(git, folder, [
              commit,
              "--ignore-missing",
              "--not",
              ...(copies.startCommit !== null ? [copies.startCommit] : []),
              "main-worktree/HEAD",
              "--remotes",
            ]);
      const added = new Set(
        (unpublished ?? suspects)
          .filter((entry) => blobIds.has(entry.blobId))
          .map((entry) => entry.name),
      );
      for (const entry of brought) {
        if (!added.has(entry.name)) {
          names.add(entry.name);
        }
      }
    }
    return makeSameFileTest(folder, names);
  });

/** Which of `entries` are copies the repo doesn't track, now or at an earlier `point`. */
export const pickPrivateCopies = (args: {
  readonly git: string;
  readonly folder: string;
  readonly copies: PrivateCopies;
  readonly entries: ReadonlyArray<GitFileEntry>;
  readonly point?: BranchPoint | null;
}): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const { git, folder, copies } = args;
    const likely = pickLikelyCopies(folder, copies, args.entries);
    if (likely.length === 0) {
      return [];
    }
    const point = args.point ?? (yield* readBranchPoint(git, folder));
    const isTracked = point === null ? () => false : yield* readTracked(git, folder, copies, point);
    return likely.map((entry) => entry.name).filter((name) => !isTracked(name));
  });

/** Which of `entries` look like copies, whether or not the repo tracks them by now. */
export const pickLikelyCopies = (
  folder: string,
  copies: PrivateCopies,
  entries: ReadonlyArray<GitFileEntry>,
): ReadonlyArray<GitFileEntry> => entries.filter(copyMatcher(folder, copies).isCopy);

/** The blob IDs of files in the worktree that are as big as some copy; the others can't be one. */
const readWorkingEntries = async (
  folder: string,
  copies: PrivateCopies,
  names: ReadonlyArray<string>,
): Promise<ReadonlyArray<GitFileEntry>> => {
  const withContent = copies.files.filter((file) => file.blobId !== "");
  const sizes = new Set(withContent.map((file) => file.sizeBytes));
  const likeId = withContent[0]?.blobId ?? "";
  const entries: Array<GitFileEntry> = [];
  for (let start = 0; start < names.length; start += filesReadAtOnce) {
    entries.push(
      ...(await Promise.all(
        names.slice(start, start + filesReadAtOnce).map(async (name) => {
          const file = path.join(folder, name);
          try {
            const stat = await lstat(file);
            const isCandidate = stat.isFile() && sizes.has(stat.size);
            return {
              name,
              blobId: isCandidate ? blobVariantOf(await readFile(file), likeId).blobId : "",
            };
          } catch {
            return { name, blobId: "" };
          }
        }),
      )),
    );
  }
  return entries;
};

/** Which of the changed files `names` in the worktree are copies the repo doesn't track. */
export const privateCopiesAmongFiles = (
  git: string,
  folder: string,
  copies: PrivateCopies,
  names: ReadonlyArray<string>,
): Effect.Effect<ReadonlySet<string>> =>
  Effect.gen(function* () {
    if (copies.files.length === 0 || names.length === 0) {
      return new Set<string>();
    }
    const entries = yield* Effect.promise(() => readWorkingEntries(folder, copies, names));
    return new Set(yield* pickPrivateCopies({ git, folder, copies, entries }));
  });

/** Takes `names` out of the index; the files themselves stay. */
export const forgetIndexPaths = (args: {
  readonly git: string;
  readonly folder: string;
  readonly names: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
}): Effect.Effect<boolean> =>
  args.names.length === 0
    ? Effect.succeed(true)
    : runStudioGitCommand(args.git, ["update-index", "--force-remove", "-z", "--stdin"], {
        cwd: args.folder,
        timeoutMillis: gitTimeoutMillis,
        maxStdoutBytes: 64 * 1024,
        input: args.names.map((name) => `${name}\0`).join(""),
        ...(args.env !== undefined ? { env: args.env } : {}),
      }).pipe(Effect.map((result) => result.ok));

/** What is staged against HEAD, deletions aside; `null` when Git can't say. */
export const listStagedEntries = (
  git: string,
  folder: string,
): Effect.Effect<ReadonlyArray<GitFileEntry> | null> =>
  runStudioGitCommand(
    git,
    [
      "diff",
      "--cached",
      "--raw",
      "-z",
      "--no-renames",
      "--no-abbrev",
      "--no-ext-diff",
      "--diff-filter=d",
    ],
    {
      cwd: folder,
      timeoutMillis: gitTimeoutMillis,
      maxStdoutBytes: maxPathListBytes,
      readOnly: true,
    },
  ).pipe(
    Effect.map((result) =>
      result.ok && !result.truncated ? parseRawEntries(result.stdout) : null,
    ),
  );

/**
 * What the commits `range` names add or change, also in a merge's own edits. A
 * commit that takes a file out again names nothing. `null` when Git can't say, also
 * where a shallow clone's history ends: a push or a PR has what comes before it.
 */
export const listCommittedEntries = (
  git: string,
  folder: string,
  range: ReadonlyArray<string>,
  /** More revisions, one a line, for more than a command line holds. */
  input?: string,
): Effect.Effect<ReadonlyArray<RawEntry> | null> =>
  runStudioGitCommand(
    git,
    [
      "-c",
      "log.showSignature=false",
      "-c",
      "log.showRoot=true",
      "log",
      "-z",
      "--format=%H",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "--no-ext-diff",
      "--diff-filter=d",
      "-c",
      ...range,
    ],
    {
      cwd: folder,
      timeoutMillis: 2 * gitTimeoutMillis,
      maxStdoutBytes: maxPathListBytes,
      readOnly: true,
      env: { GIT_SHALLOW_FILE: "" },
      ...(input !== undefined ? { input } : {}),
    },
  ).pipe(
    Effect.map((result) =>
      result.ok && !result.truncated ? parseRawEntries(result.stdout) : null,
    ),
  );

/** The IDs of those `revisions` that name a commit this repository has; `null` when Git can't say. */
export const resolveCommits = (
  git: string,
  folder: string,
  revisions: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string> | null> =>
  revisions.length === 0
    ? Effect.succeed([])
    : runStudioGitCommand(git, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
        cwd: folder,
        timeoutMillis: gitTimeoutMillis,
        maxStdoutBytes: maxPathListBytes,
        readOnly: true,
        // A partial clone would ask its remote for each one it lacks, one connection at a time.
        env: { GIT_NO_LAZY_FETCH: "1" },
        input: revisions.map((revision) => `${revision}^{commit}\n`).join(""),
      }).pipe(
        Effect.map((result) =>
          result.ok && !result.truncated
            ? result.stdout
                .split("\n")
                .flatMap((line) => (line.endsWith(" commit") ? [line.split(" ")[0]!] : []))
            : null,
        ),
      );

interface PrivateCopiesInCommitsArgs {
  readonly git: string;
  readonly folder: string;
  readonly copies: PrivateCopies;
  /** The commits to send. */
  readonly tips: ReadonlyArray<string>;
  /** What the destination itself has, so nothing in it is sent. */
  readonly atDestination: ReadonlyArray<string>;
  /**
   * The repo's own history elsewhere, such as `upstream/main` of a fork: its files are no copies
   * for having a copy's name. It says nothing about a copy's content, which anyone may have pushed.
   */
  readonly published: ReadonlyArray<string>;
  /** Other people's branches at the destination, whose files are no copies for their names either. */
  readonly othersBranches?: ReadonlyArray<string>;
}

/** Files in commits that are copies, or look like it. */
export interface CopiesInCommits {
  /** With a copy's very content, which nothing but the destination's own history excuses. */
  readonly byContent: ReadonlyArray<string>;
  /** At a copy's place or with its name, unless the repo's own history has them. */
  readonly byName: ReadonlyArray<string>;
  /** The commits that hold any of these. */
  readonly commits: ReadonlyArray<string>;
}

/** Copies held by the commits that would be sent; `null` when Git can't say. */
export const privateCopiesInCommits = (
  args: PrivateCopiesInCommitsArgs,
): Effect.Effect<CopiesInCommits | null> =>
  Effect.gen(function* () {
    const { git, folder, copies } = args;
    const none = { byContent: [], byName: [], commits: [] };
    if (copies.files.length === 0) {
      return none;
    }
    const tips = yield* resolveCommits(git, folder, args.tips);
    // One the worktree started from may be gone, after a force push and a clean-up.
    const start = yield* resolveCommits(
      git,
      folder,
      copies.startCommit !== null ? [copies.startCommit] : [],
    );
    const atDestination = yield* resolveCommits(git, folder, args.atDestination);
    const published = yield* resolveCommits(git, folder, args.published);
    const others = yield* resolveCommits(git, folder, args.othersBranches ?? []);
    if (
      tips === null ||
      tips.length < args.tips.length ||
      start === null ||
      atDestination === null ||
      published === null ||
      others === null
    ) {
      return null;
    }
    const listSent = (known: ReadonlyArray<string>) =>
      listCommittedEntries(
        git,
        folder,
        ["--stdin"],
        [...tips, ...known.map((id) => `^${id}`)].map((line) => `${line}\n`).join(""),
      );
    const sent = yield* listSent([...start, ...atDestination]);
    if (sent === null) {
      return null;
    }
    const matcher = copyMatcher(folder, copies);
    if (!sent.some(matcher.isCopy)) {
      return none;
    }
    const sameContent = sent.filter((entry) => matcher.blobIds.has(entry.blobId));
    const byContent = new Set(sameContent.map((entry) => entry.name));
    const own = yield* listSent([...start, ...atDestination, ...published, ...others]);
    if (own === null) {
      return null;
    }
    // A file of the repo that this branch went on to edit. One it never merged is no excuse.
    const repoNames = new Set<string>();
    const shared = yield* Effect.forEach(
      tips.flatMap((tip) => published.map((ref) => [tip, ref] as const)),
      ([tip, ref]) =>
        readGit(git, folder, ["merge-base", tip, ref]).pipe(Effect.map(firstOutputLine)),
    );
    for (const commit of new Set([...start, ...shared.filter((id) => id !== "")])) {
      for (const entry of (yield* listTreeEntries(git, folder, commit)) ?? []) {
        repoNames.add(entry.name);
      }
    }
    const isRepoFile = makeSameFileTest(folder, repoNames);
    const named = own.filter(
      (entry) => matcher.isCopy(entry) && !byContent.has(entry.name) && !isRepoFile(entry.name),
    );
    return {
      byContent: [...byContent],
      byName: [...new Set(named.map((entry) => entry.name))],
      commits: [...new Set([...sameContent, ...named].map((entry) => entry.commit))],
    };
  });

/** `.env`, or `.env and certs/key.pem`, for a sentence. */
export const namePrivateCopies = (names: ReadonlyArray<string>): string =>
  listStudioPrivateFileNames(names, 5);
