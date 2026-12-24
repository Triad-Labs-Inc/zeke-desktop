import { Deferred, Effect, Fiber } from "effect";
import { firstOutputLine, runStudioGitCommand } from "./studioGitCommand.ts";
import {
  configuredBranchRemote,
  defaultBranchRemote,
  isGitRefName,
  listRemotes,
} from "./studioGitRemotes.ts";

/**
 * What a new worktree starts from (`Effect 4`): the remote's latest default
 * branch, or the best local copy when it can't be fetched in time. Threads
 * starting together in one repository share one fetch, and none of this holds
 * the repository's checkout lease, so a remote that hangs never blocks a
 * commit, push, or undo.
 */

export interface WorktreeBase {
  readonly ref: string;
  /** The same in words, for the thread's activity. */
  readonly label: string;
}

export interface ResolvedWorktreeBase {
  readonly base: WorktreeBase;
  /**
   * The remote's own default branch, once this repository has a copy of it to
   * start from. `null` when the remote wasn't reached or didn't say.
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

interface RemoteDefault {
  /** `null` when the repository has no remote to ask. */
  readonly remote: string | null;
  /** The remote the saved default branch belongs to; another than `remote` when the new one follows that. */
  readonly savedBranchRemote: string | null;
  readonly remoteDefaultBranch: string | null;
  readonly fetchedBranch: string | null;
  readonly timedOut: boolean;
}

/** One fetch in progress, and how many threads wait for it. */
interface SharedFetch {
  readonly result: Deferred.Deferred<RemoteDefault>;
  fiber: Fiber.Fiber<unknown> | null;
  waiting: number;
}

const fetchRemoteDefault = (args: {
  readonly git: string;
  readonly repoRoot: string;
  readonly savedDefaultBranch: string | null;
  readonly savedRemote: string | null;
  readonly timeoutMillis: number;
}): Effect.Effect<RemoteDefault> =>
  Effect.gen(function* () {
    const { git, repoRoot, savedDefaultBranch } = args;
    const savedBranchRemote = yield* defaultBranchRemote({
      git,
      folder: repoRoot,
      defaultBranch: savedDefaultBranch,
      savedRemote: args.savedRemote,
    });
    if (savedBranchRemote === null) {
      return {
        remote: null,
        savedBranchRemote,
        remoteDefaultBranch: null,
        fetchedBranch: null,
        timedOut: false,
      };
    }
    let remote = savedBranchRemote;
    const deadline = Date.now() + args.timeoutMillis;
    const askRemote = (command: ReadonlyArray<string>) =>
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
      );
    const askDefaultBranch = (from: string) =>
      askRemote(["ls-remote", "--symref", "--", from, "HEAD"]).pipe(
        Effect.map((answer) => {
          const named = /^ref: refs\/heads\/(.+)\tHEAD$/u.exec(firstOutputLine(answer))?.[1];
          const isUsable = named === undefined || isGitRefName(named);
          return {
            // A default branch it names but Zeke can't use never passes the saved one off as the latest.
            ok: answer.ok && isUsable,
            timedOut: answer.timedOut,
            branch: named !== undefined && isUsable ? named : null,
          };
        }),
      );

    let asked = yield* askDefaultBranch(remote);
    let remoteDefaultBranch = asked.branch;
    if (remoteDefaultBranch !== null && remoteDefaultBranch !== savedDefaultBranch) {
      // Only config that names the new branch moves to another remote: a renamed one has none yet.
      const followed = yield* configuredBranchRemote(
        git,
        repoRoot,
        remoteDefaultBranch,
        yield* listRemotes(git, repoRoot),
      );
      if (followed !== null && followed !== remote) {
        remote = followed;
        asked = yield* askDefaultBranch(remote);
        remoteDefaultBranch = asked.branch ?? remoteDefaultBranch;
      }
    }
    const branch = remoteDefaultBranch ?? savedDefaultBranch;
    if (!asked.ok || branch === null) {
      return {
        remote,
        savedBranchRemote,
        remoteDefaultBranch,
        fetchedBranch: null,
        timedOut: asked.timedOut,
      };
    }
    const fetched = yield* askRemote([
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
    return {
      remote,
      savedBranchRemote,
      remoteDefaultBranch,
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
  candidates: ReadonlyArray<{ readonly branch: string | null; readonly remote: string | null }>,
): Effect.Effect<WorktreeBase> =>
  Effect.gen(function* () {
    for (const { branch, remote } of candidates) {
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

  /** Joins the repository's fetch in progress or starts one; the last thread to stop waiting stops it. */
  const sharedFetch = (
    key: string,
    start: Effect.Effect<RemoteDefault>,
  ): Effect.Effect<RemoteDefault> => {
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
      const { remote, savedBranchRemote, remoteDefaultBranch, fetchedBranch, timedOut } =
        yield* sharedFetch(
          args.repoKey,
          fetchRemoteDefault({
            git,
            repoRoot,
            savedDefaultBranch,
            savedRemote: args.savedRemote,
            timeoutMillis: options?.timeoutMillis ?? remoteTimeoutMillis,
          }),
        );
      const learned =
        remote === null || remoteDefaultBranch === null
          ? null
          : { branch: remoteDefaultBranch, remote };
      // Saved before there is a copy of it, the new name would leave the next thread nothing to start from.
      const remoteDefault =
        learned !== null &&
        (fetchedBranch === learned.branch ||
          (yield* refExists(git, repoRoot, `refs/heads/${learned.branch}`)) ||
          (yield* refExists(git, repoRoot, `refs/remotes/${learned.remote}/${learned.branch}`)))
          ? learned
          : null;
      if (remote !== null && fetchedBranch !== null) {
        return {
          base: {
            ref: `refs/remotes/${remote}/${fetchedBranch}`,
            label: `the latest ${remote}/${fetchedBranch}`,
          },
          remoteDefault,
        };
      }
      const known = yield* resolveKnownBase(git, repoRoot, [
        { branch: remoteDefaultBranch, remote },
        { branch: savedDefaultBranch, remote: savedBranchRemote },
      ]);
      return {
        base:
          remote === null
            ? known
            : {
                ...known,
                label: `${known.label}, because fetching from ${remote} ${timedOut ? "took too long" : "failed"}`,
              },
        remoteDefault,
      };
    });

  return { resolve };
};

export type StudioWorktreeBases = ReturnType<typeof makeStudioWorktreeBases>;
