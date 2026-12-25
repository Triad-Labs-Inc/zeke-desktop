import { isStudioEnvFileName, listStudioPrivateFileNames } from "@zeke/shared/studioPrivateFiles";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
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

/** What is saved about one file before it is copied; more than one ID when Git may store it differently. */
export interface PrivateCopyNote {
  readonly path: string;
  readonly blobIds: ReadonlyArray<string>;
  readonly sizeBytes: number;
}

/** One file as a tree, an index or a commit holds it. */
export interface GitFileEntry {
  readonly name: string;
  readonly blobId: string;
}

/** The same for two names a Mac takes for one file, such as `.env` and `.ENV`. */
export const privatePathKey = (file: string): string =>
  file.normalize("NFC").toUpperCase().toLowerCase();

const baseNameKey = (file: string): string => privatePathKey(file.slice(file.lastIndexOf("/") + 1));

/**
 * The IDs Git gives `content` as a blob: as it is, and with the line endings a
 * repo may ask for. `likeId` is any ID of the repo, whose length names its hash.
 */
export const blobIdsOf = (content: Buffer, likeId: string): ReadonlyArray<string> => {
  if (content.length === 0) {
    return [];
  }
  const algorithm = likeId.length === 64 ? "sha256" : "sha1";
  const idOf = (bytes: Buffer): string =>
    createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  return content.includes("\r\n")
    ? [
        idOf(content),
        idOf(Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1")),
      ]
    : [idOf(content)];
};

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

/** Parses `--raw -z --no-renames --no-abbrev`; a merge's entry has one more colon per parent. */
export const parseRawEntries = (output: string): ReadonlyArray<GitFileEntry> => {
  const fields = output.split("\0");
  const entries: Array<GitFileEntry> = [];
  for (let index = 0; index + 1 < fields.length; index += 1) {
    const meta = /^(:+)(.*)$/u.exec(fields[index]!.trimStart());
    if (meta !== null) {
      // N parents' modes and the new one, N parents' IDs and the new one, the status.
      const blobId = meta[2]!.split(" ").at(-2);
      index += 1;
      entries.push({ name: fields[index]!, blobId: blobId ?? "" });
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
  readonly head: string;
  readonly incoming: ReadonlyArray<string>;
}

export const readBranchPoint = (git: string, folder: string): Effect.Effect<BranchPoint> =>
  Effect.gen(function* () {
    const read = yield* runStudioGitCommand(git, ["rev-parse", "--absolute-git-dir", "HEAD"], {
      cwd: folder,
      timeoutMillis: gitTimeoutMillis,
      readOnly: true,
    });
    const [gitDir = "", head = ""] = read.stdout.split("\n");
    const idsIn = (name: string) =>
      Effect.tryPromise(() => readFile(path.join(gitDir, name), "utf8")).pipe(
        Effect.map((text) => text.split("\n").filter((line) => /^[0-9a-f]{40,64}$/u.test(line))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
    if (gitDir === "") {
      return { head: "HEAD", incoming: [] };
    }
    const brought = yield* Effect.forEach(["MERGE_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD"], idsIn);
    const reverted = yield* idsIn("REVERT_HEAD");
    return {
      head: read.ok && head !== "" ? head : "HEAD",
      incoming: [...brought.flat(), ...reverted.map((id) => `${id}^`)],
    };
  });

/**
 * The keys of every file the repo tracks at `point`. When Git can't read that
 * is none: leaving a file out is the safe mistake. Slow in a very large repo,
 * so only for something that already looks like a copy.
 */
const readTrackedKeys = (
  git: string,
  folder: string,
  copies: PrivateCopies,
  point: BranchPoint,
): Effect.Effect<ReadonlySet<string>> =>
  Effect.gen(function* () {
    const head = (yield* listTreeEntries(git, folder, point.head)) ?? [];
    const keys = new Set(head.map((entry) => privatePathKey(entry.name)));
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
          keys.add(privatePathKey(entry.name));
        }
      }
    }
    return keys;
  });

/** Which of `entries` are copies the repo doesn't track, now or at an earlier `point`. */
export const pickPrivateCopies = (args: {
  readonly git: string;
  readonly folder: string;
  readonly copies: PrivateCopies;
  readonly entries: ReadonlyArray<GitFileEntry>;
  readonly point?: BranchPoint;
}): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const { git, folder, copies } = args;
    const likely = pickLikelyCopies(folder, copies, args.entries);
    if (likely.length === 0) {
      return [];
    }
    const point = args.point ?? (yield* readBranchPoint(git, folder));
    const tracked = yield* readTrackedKeys(git, folder, copies, point);
    return likely.map((entry) => entry.name).filter((name) => !tracked.has(privatePathKey(name)));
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
              blobId: isCandidate ? (blobIdsOf(await readFile(file), likeId)[0] ?? "") : "",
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
 * commit that takes a file out again names nothing.
 */
export const listCommittedEntries = (
  git: string,
  folder: string,
  range: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<GitFileEntry> | null> =>
  runStudioGitCommand(
    git,
    [
      "-c",
      "log.showSignature=false",
      "-c",
      "log.showRoot=true",
      "log",
      // The commit a worktree started from may be gone, after a force push and a clean-up.
      "--ignore-missing",
      "-z",
      "--format=",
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
    },
  ).pipe(
    Effect.map((result) =>
      result.ok && !result.truncated ? parseRawEntries(result.stdout) : null,
    ),
  );

/**
 * Copies that commits on HEAD hold, leaving out commits the worktree started
 * from and those `notOn` has. A file the branch shares with `publishedRefs` is
 * the repo's own. `null` when Git can't say.
 */
export const privateCopiesInCommits = (args: {
  readonly git: string;
  readonly folder: string;
  readonly copies: PrivateCopies;
  readonly notOn: ReadonlyArray<string>;
  readonly publishedRefs: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string> | null> =>
  Effect.gen(function* () {
    const { git, folder, copies } = args;
    if (copies.files.length === 0) {
      return [];
    }
    const left = [
      ...(copies.startCommit !== null ? [copies.startCommit] : []),
      ...args.publishedRefs,
      ...args.notOn,
    ];
    const committed = yield* listCommittedEntries(git, folder, ["HEAD", "--not", ...left]);
    if (committed === null) {
      return null;
    }
    let held = pickLikelyCopies(folder, copies, committed);
    const { blobIds } = copyMatcher(folder, copies);
    for (const ref of held.length > 0 ? args.publishedRefs : []) {
      // Only what this branch has of it: one that never merged the repo's `.env` holds a copy.
      const shared = firstOutputLine(
        yield* runStudioGitCommand(git, ["merge-base", "HEAD", ref], {
          cwd: folder,
          timeoutMillis: gitTimeoutMillis,
          readOnly: true,
        }),
      );
      const published = shared === "" ? null : yield* listTreeEntries(git, folder, shared);
      const names = new Set(published?.map((entry) => privatePathKey(entry.name)));
      held = held.filter(
        (entry) => blobIds.has(entry.blobId) || !names.has(privatePathKey(entry.name)),
      );
    }
    return [...new Set(held.map((entry) => entry.name))];
  });

/** `.env`, or `.env and certs/key.pem`, for a sentence. */
export const namePrivateCopies = (names: ReadonlyArray<string>): string =>
  listStudioPrivateFileNames(names, 5);
