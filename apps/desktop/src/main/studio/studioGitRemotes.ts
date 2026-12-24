import { studioBranchNameMaxLength } from "@zeke/shared/studioState";
import { Effect } from "effect";
import { firstOutputLine, runStudioGitCommand } from "./studioGitCommand.ts";

/** Which remote a repository's default branch comes from, for new worktrees and commit counts alike. */

const gitReadTimeoutMillis = 15_000;

/**
 * Whether a name is one Git allows for a branch or remote (`git check-ref-format`),
 * in any alphabet. A leading dash is refused too, so it never reads as a flag.
 */
export const isGitRefName = (name: string): boolean =>
  name.length > 0 &&
  name.length <= studioBranchNameMaxLength &&
  name !== "@" &&
  name !== "HEAD" &&
  !/^-|\.\.|@\{|\.$|[\p{Cc} ~^:?*[\\]/u.test(name) &&
  name
    .split("/")
    .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));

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
            .filter(isGitRefName)
        : [],
    ),
  );

/** The remote Git's own config says a branch follows, when the repository still has it. */
export const configuredBranchRemote = (
  git: string,
  folder: string,
  branch: string,
  remotes: ReadonlyArray<string>,
): Effect.Effect<string | null> =>
  gitRead(git, folder, ["config", "--get", `branch.${branch}.remote`]).pipe(
    Effect.map((result) => {
      const configured = firstOutputLine(result);
      return remotes.includes(configured) ? configured : null;
    }),
  );

/**
 * The remote the default branch follows (in a fork, often `upstream`), else the
 * one its name was learned from, else `origin`, else the only one. Several with
 * none of these name no remote.
 */
export const defaultBranchRemote = (args: {
  readonly git: string;
  readonly folder: string;
  readonly defaultBranch: string | null;
  /** The remote saved with that name, which config doesn't know after a rename. */
  readonly savedRemote: string | null;
}): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const { git, folder, defaultBranch, savedRemote } = args;
    const remotes = yield* listRemotes(git, folder);
    const configured =
      defaultBranch === null || remotes.length === 0
        ? null
        : yield* configuredBranchRemote(git, folder, defaultBranch, remotes);
    if (configured !== null) {
      return configured;
    }
    if (savedRemote !== null && remotes.includes(savedRemote)) {
      return savedRemote;
    }
    return remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0]! : null;
  });
