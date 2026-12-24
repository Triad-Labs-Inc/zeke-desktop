import { Effect } from "effect";
import { firstOutputLine, runStudioGitCommand } from "./studioGitCommand.ts";

/** Which remote a repository's default branch comes from, for new worktrees and commit counts alike. */

const gitReadTimeoutMillis = 15_000;

export const isSafeRefName = (name: string): boolean =>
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

export const listRemotes = (git: string, folder: string): Effect.Effect<ReadonlyArray<string>> =>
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

/**
 * The remote the default branch follows (in a fork, often `upstream`), else
 * `origin`, else the only one. Several with none of these name no remote.
 */
export const defaultBranchRemote = (
  git: string,
  folder: string,
  defaultBranch: string | null,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const remotes = yield* listRemotes(git, folder);
    if (remotes.length > 0 && defaultBranch !== null) {
      const configured = firstOutputLine(
        yield* gitRead(git, folder, ["config", "--get", `branch.${defaultBranch}.remote`]),
      );
      if (remotes.includes(configured)) {
        return configured;
      }
    }
    return remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0]! : null;
  });
