import { Deferred, Effect, Fiber } from "effect";
import { firstOutputLine, runStudioGitCommand } from "./studioGitCommand.ts";

/**
 * What a new worktree starts from (`Effect 4`): the remote's latest default
 * branch, or the best local copy when it can't be fetched in time. Threads
 * that ask the same thing at once share one fetch.
 */

export interface WorktreeBase {
  readonly ref: string;
  /** The same in words, for the thread's activity. */
  readonly label: string;
  /** It holds nothing the default branch doesn't, so no agent's own commits. */
  readonly isClean: boolean;
  /** It came from the remote just now, so no agent on this computer moved it. */
  readonly isFetched?: boolean;
}

/** A new thread waits this long for the remote, over every command together. */
const remoteTimeoutMillis = 10_000;
const localReadTimeoutMillis = 10_000;

interface RemoteAnswer {
  readonly fetchedBranch: string | null;
  readonly timedOut: boolean;
}

/**
 * Whether Git allows a name for a branch or remote (`git check-ref-format`), in
 * any alphabet. A leading dash is refused too, so it never reads as a flag.
 */
export const isGitRefName = (name: string): boolean =>
  name !== "@" &&
  name !== "HEAD" &&
  !/^-|\.\.|@\{|\.$|[\p{Cc} ~^:?*[\\]/u.test(name) &&
  name
    .split("/")
    .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));

const localRead = (git: string, repoRoot: string, command: ReadonlyArray<string>) =>
  runStudioGitCommand(git, command, {
    cwd: repoRoot,
    timeoutMillis: localReadTimeoutMillis,
    readOnly: true,
  });

/** The remote Git's config names for the default branch (in a fork, often `upstream`), else `origin`, else the only one. */
const remoteToAsk = (
  git: string,
  repoRoot: string,
  defaultBranch: string | null,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const listed = yield* localRead(git, repoRoot, ["remote"]);
    const remotes = listed.ok ? listed.stdout.split("\n").filter(isGitRefName) : [];
    const configured =
      defaultBranch === null
        ? ""
        : firstOutputLine(
            yield* localRead(git, repoRoot, ["config", "--get", `branch.${defaultBranch}.remote`]),
          );
    return (
      [configured, "origin"].find((remote) => remotes.includes(remote)) ??
      (remotes.length === 1 ? remotes[0]! : null)
    );
  });

/** One fetch in progress, and how many threads wait for it. */
interface SharedFetch {
  readonly result: Deferred.Deferred<RemoteAnswer>;
  fiber: Fiber.Fiber<unknown> | null;
  waiting: number;
}

const askRemote = (args: {
  readonly git: string;
  readonly repoRoot: string;
  readonly remote: string;
  readonly defaultBranch: string | null;
  readonly timeoutMillis: number;
}): Effect.Effect<RemoteAnswer> =>
  Effect.gen(function* () {
    const { git, repoRoot, remote } = args;
    const deadline = Date.now() + args.timeoutMillis;
    const run = (command: ReadonlyArray<string>) =>
      Effect.suspend(() =>
        runStudioGitCommand(
          git,
          // No askpass window, and no clean-up of the person's repository left running.
          [
            ...["core.askPass=", "gc.auto=0", "maintenance.auto=false"].flatMap((option) => [
              "-c",
              option,
            ]),
            ...command,
          ],
          {
            cwd: repoRoot,
            timeoutMillis: Math.max(1, deadline - Date.now()),
            unattended: true,
          },
        ),
      );

    const head = yield* run(["ls-remote", "--symref", "--", remote, "HEAD"]);
    const named = /^ref: refs\/heads\/(.+)\tHEAD$/u.exec(firstOutputLine(head))?.[1] ?? null;
    const branch = named ?? args.defaultBranch;
    // One it names but Zeke can't use fails here, so the saved one never passes for the latest.
    if (!head.ok || branch === null || !isGitRefName(branch)) {
      return { fetchedBranch: null, timedOut: head.timedOut };
    }
    const fetch = run([
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-prune",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      // Ignores the remote's configured refspecs, which may write local branches (a mirror's do).
      "--refmap=",
      "--",
      remote,
      `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
    ]);
    let fetched = yield* fetch;
    if (!fetched.ok && !fetched.timedOut) {
      // Another fetch of this ref (the person's, or a thread with another saved branch) makes
      // Git refuse to write it, and leaves nothing to write the second time.
      fetched = yield* fetch;
    }
    return { fetchedBranch: fetched.ok ? branch : null, timedOut: fetched.timedOut };
  });

/** The local default branch, else the remote's as last fetched, else whatever is checked out. */
const resolveLocalBase = (
  git: string,
  repoRoot: string,
  remote: string | null,
  defaultBranch: string | null,
): Effect.Effect<WorktreeBase> =>
  Effect.gen(function* () {
    const copies =
      defaultBranch === null
        ? []
        : [
            { ref: `refs/heads/${defaultBranch}`, label: `local ${defaultBranch}` },
            ...(remote === null
              ? []
              : [
                  {
                    ref: `refs/remotes/${remote}/${defaultBranch}`,
                    label: `the last known ${remote}/${defaultBranch}`,
                  },
                ]),
          ];
    for (const copy of copies) {
      const found = yield* localRead(git, repoRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${copy.ref}^{commit}`,
      ]);
      if (found.ok) {
        return { ...copy, isClean: true };
      }
    }
    return { ref: "HEAD", label: "this folder's current commit", isClean: false };
  });

export const makeStudioWorktreeBases = (options?: { readonly timeoutMillis?: number }) => {
  const inFlight = new Map<string, SharedFetch>();

  /** Joins the same fetch in progress or starts one; the last thread to stop waiting stops it. */
  const sharedFetch = (
    key: string,
    start: Effect.Effect<RemoteAnswer>,
  ): Effect.Effect<RemoteAnswer> => {
    const forget = (shared: SharedFetch) => {
      if (inFlight.get(key) === shared) {
        inFlight.delete(key);
      }
    };
    return Effect.acquireUseRelease(
      Effect.gen(function* () {
        const joined = inFlight.get(key);
        if (joined !== undefined) {
          joined.waiting += 1;
          return joined;
        }
        const shared: SharedFetch = { result: Deferred.makeUnsafe(), fiber: null, waiting: 1 };
        inFlight.set(key, shared);
        // Detached, so the thread that started it can stop while others still wait.
        shared.fiber = yield* Effect.forkDetach(
          Effect.interruptible(start).pipe(
            Effect.onExit((exit) =>
              Effect.suspend(() => {
                forget(shared);
                return Deferred.done(shared.result, exit);
              }),
            ),
          ),
        );
        return shared;
      }),
      (shared) => Deferred.await(shared.result),
      (shared) =>
        Effect.suspend(() => {
          shared.waiting -= 1;
          if (shared.waiting > 0 || shared.fiber === null) {
            return Effect.void;
          }
          forget(shared);
          return Fiber.interrupt(shared.fiber);
        }),
    );
  };

  const resolve = (args: {
    readonly git: string;
    readonly repoRoot: string;
    /** Names the repository, however many codebases it is attached as. */
    readonly repoKey: string;
    /** The default branch saved when the codebase was attached. */
    readonly defaultBranch: string | null;
  }): Effect.Effect<WorktreeBase> =>
    Effect.gen(function* () {
      const { git, repoRoot, defaultBranch } = args;
      const remote = yield* remoteToAsk(git, repoRoot, defaultBranch);
      if (remote === null) {
        return yield* resolveLocalBase(git, repoRoot, remote, defaultBranch);
      }
      const { fetchedBranch, timedOut } = yield* sharedFetch(
        // Everything the answer depends on: two attachments of one repository may differ.
        JSON.stringify([args.repoKey, remote, defaultBranch]),
        askRemote({
          git,
          repoRoot,
          remote,
          defaultBranch,
          timeoutMillis: options?.timeoutMillis ?? remoteTimeoutMillis,
        }),
      );
      if (fetchedBranch !== null) {
        return {
          ref: `refs/remotes/${remote}/${fetchedBranch}`,
          label: `the latest ${remote}/${fetchedBranch}`,
          isClean: true,
          isFetched: true,
        };
      }
      const local = yield* resolveLocalBase(git, repoRoot, remote, defaultBranch);
      return {
        ...local,
        label: `${local.label}, because fetching from ${remote} ${timedOut ? "took too long" : "failed"}`,
      };
    });

  return { resolve };
};

export type StudioWorktreeBases = ReturnType<typeof makeStudioWorktreeBases>;
