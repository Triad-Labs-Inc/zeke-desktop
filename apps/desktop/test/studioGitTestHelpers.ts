import type { StudioProjectCodebase } from "@zeke/shared";
import { Effect } from "effect";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveGitBinary } from "../src/main/studio/studioCodebases.ts";
import { makeTempDir } from "./studioRunnerTestHelpers.ts";

export const gitBinary = await Effect.runPromise(resolveGitBinary());

export const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync(
    gitBinary!,
    ["-c", "user.name=Zeke Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();

let baseRepoTemplate: string | null = null;
const getBaseRepoTemplate = (): string => {
  if (baseRepoTemplate !== null && existsSync(baseRepoTemplate)) return baseRepoTemplate;
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-git-template-"));
  process.once("exit", () => {
    rmSync(dir, { recursive: true, force: true });
  });
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main");
  writeFileSync(path.join(repo, "README.md"), "# Repo\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "--quiet", "-m", "Initial commit");
  baseRepoTemplate = repo;
  return repo;
};

/** A real Git checkout on `main` with one commit, in a fresh temp folder. */
export const makeGitRepo = (name = "zeke-desktop"): string => {
  const parent = makeTempDir("zeke-worktree-repo-");
  const repo = path.join(parent, name);
  cpSync(getBaseRepoTemplate(), repo, { recursive: true });
  return realpathSync.native(repo);
};

export const commitFile = (repo: string, name: string, message: string): string => {
  writeFileSync(path.join(repo, name), `${message}\n`);
  git(repo, "add", name);
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
};

/** Adds a remote whose `main` has one commit the checkout hasn't fetched. */
export const addRemoteAhead = (repo: string, remote = "origin") => {
  const parent = path.dirname(repo);
  const bare = path.join(parent, `${remote}.git`);
  git(parent, "init", "--quiet", "--bare", "--initial-branch=main", bare);
  git(repo, "remote", "add", remote, bare);
  git(repo, "push", "--quiet", remote, "main");
  const teammate = path.join(parent, `teammate-${remote}`);
  git(parent, "clone", "--quiet", bare, teammate);
  const latest = commitFile(teammate, `${remote}.md`, `A teammate's change on ${remote}`);
  git(teammate, "push", "--quiet", "origin", "main");
  return { bare, latest };
};

/** Points `origin` at a server that never answers, noting each process that waits for it. */
export const makeRemoteHang = (repo: string, options?: { readonly add: boolean }) => {
  const parent = path.dirname(repo);
  const script = path.join(parent, "hang.sh");
  const log = path.join(parent, "hang.log");
  writeFileSync(
    script,
    `#!/bin/sh\necho "$$ $GIT_TERMINAL_PROMPT $SSH_ASKPASS_REQUIRE" >> '${log}'\nexec sleep 60\n`,
  );
  chmodSync(script, 0o755);
  git(repo, "config", "core.sshCommand", script);
  git(
    repo,
    "remote",
    options?.add === true ? "add" : "set-url",
    "origin",
    "ssh://git.example.invalid/repo.git",
  );
  return {
    calls: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => {
              const [pid, terminalPrompt, askpass] = line.split(" ");
              return { pid: Number(pid), terminalPrompt, askpass };
            })
        : [],
  };
};

export const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const codebaseFor = (
  rootPath: string,
  overrides: Partial<StudioProjectCodebase> = {},
): StudioProjectCodebase => ({
  codebaseId: "cb-1",
  projectId: "project-1",
  name: path.basename(rootPath),
  rootPath,
  isGitRepo: true,
  defaultBranch: "main",
  gitCommonDir: realpathSync.native(path.join(rootPath, ".git")),
  defaultMode: "worktree",
  setupCommand: null,
  setupApprovedAt: null,
  trustedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});
