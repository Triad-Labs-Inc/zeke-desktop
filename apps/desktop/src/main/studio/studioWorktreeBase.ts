import { Deferred, Effect, Fiber } from "effect";
import { firstOutputLine, runStudioGitCommand } from "./studioGitCommand.ts";
import { defaultBranchRemote, isGitRefName } from "./studioGitRemotes.ts";

/**
 * What a new worktree starts from (`Effect 4`): the remote's latest default
 * branch, or the best local copy when it can't be fetched in time. One remote
 * is chosen at the start and never swapped, so a branch and remote saved
 * together always come from that remote's own answer. Threads that ask it the
 * same thing at once share one fetch, and none of this holds the repository's
 * checkout lease, so a remote that hangs never blocks a commit, push, or undo.
 */

export interface WorktreeBase {
  readonly ref: string;
  /** The same in words, for the thread's activity. */
  readonly label: string;
}

export interface ResolvedWorktreeBase {
  readonly base: WorktreeBase;
  /**
   * The remote's own default branch, only when it said so and was just fetched:
   * saved any sooner, it could leave the next thread nothing to start from.
   */
  readonly remoteDefault: SavedDefault | null;
}

/** A default branch and the remote it was learned from. */
export interface SavedDefault {
  readonly branch: string;
  readonly remote: string;
}

/** A new thread waits this long for the remote, over every command together. */
const remoteTimeoutMillis = 10_000;
const localReadTimeoutMillis = 10_000;

interface RemoteAnswer {
  /** The default branch the remote names; `null` when it wasn't reached or didn't say. */
  readonly namedBranch: string | null;
  /** The branch fetched: the one it names, else the saved one. */
  readonly fetchedBranch: string | null;
  readonly timedOut: boolean;
}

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
  readonly savedDefaultBranch: string | null;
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
    const branch = named ?? args.savedDefaultBranch;
    // One it names but Zeke can't use fails here, so the saved one never passes for the latest.
    if (!head.ok || branch === null || !isGitRefName(branch)) {
      return { namedBranch: null, fetchedBranch: null, timedOut: head.timedOut };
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
      // Git refuse to write it; once that one is done there is nothing left to refuse.
      fetched = yield* fetch;
    }
    return {
      namedBranch: named,
      fetchedBranch: fetched.ok ? branch : null,
      timedOut: fetched.timedOut,
    };
  });

const refExists = (git: string, repoRoot: string, ref: string): Effect.Effect<boolean> =>
  runStudioGitCommand(git, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd: repoRoot,
    timeoutMillis: localReadTimeoutMillis,
    readOnly: true,
  }).pipe(Effect.map((result) => result.ok));

/** The local default branch, else the remote's as last fetched, else whatever is checked out. */
const resolveKnownBase = (
  git: string,
  repoRoot: string,
  remote: string | null,
  branches: ReadonlyArray<string | null>,
): Effect.Effect<WorktreeBase> =>
  Effect.gen(function* () {
    for (const branch of branches) {
      if (branch === null) {
        continue;
      }
      if (yield* refExists(git, repoRoot, `refs/heads/${branch}`)) {
        return { ref: `refs/heads/${branch}`, label: `local ${branch}` };
      }
      const tracked = `refs/remotes/${remote}/${branch}`;
      if (remote !== null && (yield* refExists(git, repoRoot, tracked))) {
        return { ref: tracked, label: `the last known ${remote}/${branch}` };
      }
    }
    return { ref: "HEAD", label: "this folder's current commit" };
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
    readonly savedDefaultBranch: string | null;
    /** The remote saved with that name, if any. */
    readonly savedRemote: string | null;
  }): Effect.Effect<ResolvedWorktreeBase> =>
    Effect.gen(function* () {
      const { git, repoRoot, savedDefaultBranch } = args;
      const remote = yield* defaultBranchRemote({
        git,
        folder: repoRoot,
        defaultBranch: savedDefaultBranch,
        savedRemote: args.savedRemote,
      });
      if (remote === null) {
        return {
          base: yield* resolveKnownBase(git, repoRoot, remote, [savedDefaultBranch]),
          remoteDefault: null,
        };
      }
      const { namedBranch, fetchedBranch, timedOut } = yield* sharedFetch(
        // Everything the answer depends on: two attachments of one repository may differ.
        JSON.stringify([args.repoKey, remote, savedDefaultBranch]),
        askRemote({
          git,
          repoRoot,
          remote,
          savedDefaultBranch,
          timeoutMillis: options?.timeoutMillis ?? remoteTimeoutMillis,
        }),
      );
      if (fetchedBranch !== null) {
        return {
          base: {
            ref: `refs/remotes/${remote}/${fetchedBranch}`,
            label: `the latest ${remote}/${fetchedBranch}`,
          },
          remoteDefault: namedBranch === null ? null : { branch: namedBranch, remote },
        };
      }
      const known = yield* resolveKnownBase(git, repoRoot, remote, [
        namedBranch,
        savedDefaultBranch,
      ]);
      return {
        base: {
          ref: known.ref,
          label: `${known.label}, because fetching from ${remote} ${timedOut ? "took too long" : "failed"}`,
        },
        remoteDefault: null,
      };
    });

  return { resolve };
};

export type StudioWorktreeBases = ReturnType<typeof makeStudioWorktreeBases>;
