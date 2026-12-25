import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** The worktree as it is now: a public commit, and one patch on top of it. */
export type Pack = {
  readonly root: string;
  /** Where the person was, relative to the root. */
  readonly folder: string;
  readonly repository: string;
  readonly base: string;
  readonly patch: Buffer;
  /** The commit, and whether uncommitted changes are on top. */
  readonly title: string;
};

/** Something the person has to fix first; nothing was sent. */
export class Refused extends Error {}
/** This checkout cannot be sent, but the command can still run here. */
export class CannotPack extends Error {}

const git = (cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = process.env) =>
  execFileSync("git", args, {
    cwd,
    env,
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

/** Spelled out, so the person's own diff settings never change the patch. */
const patchCommand =
  "diff --binary --full-index --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/";

const line = (cwd: string, args: ReadonlyArray<string>) => git(cwd, args).toString().trim();

/** Only the owner and name: a remote's address can hold a token. */
export const publicAddress = (remote: string): string | null => {
  const match = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(remote);
  return match === null ? null : `https://github.com/${match[1]}/${match[2]}`;
};

const secretName =
  /(^|\/)(\.env(\..+)?|\.dev\.vars|\.npmrc|\.netrc|id_(rsa|ed25519|ecdsa)|[^/]*credentials[^/]*\.json|[^/]*service-?account[^/]*\.json|[^/]+\.(pem|key|p8|p12|pfx|jks|keystore|mobileprovision))$/i;

/** New files whose name says they hold a secret. Ignored files are never sent at all. */
export const secretFiles = (names: ReadonlyArray<string>): ReadonlyArray<string> =>
  names.filter((name) => secretName.test(name) && !name.endsWith(".env.example"));

export const pack = (cwd: string): Pack => {
  let root: string;
  let folder: string;
  let base: string;
  let repository: string | null;
  try {
    root = line(cwd, ["rev-parse", "--show-toplevel"]);
    folder = line(cwd, ["rev-parse", "--show-prefix"]);
    base = line(root, ["merge-base", "HEAD", "origin/main"]);
    repository = publicAddress(line(root, ["remote", "get-url", "origin"]));
  } catch {
    throw new CannotPack("this checkout has no commit in common with origin/main");
  }
  if (repository === null) {
    throw new CannotPack("origin is not a GitHub repository");
  }
  const scratch = mkdtempSync(path.join(tmpdir(), "zeke-remote-pack-"));
  try {
    // A copy of the index, so the person's own staging stays as it is.
    const index = path.join(scratch, "index");
    const ownIndex = path.resolve(root, line(root, ["rev-parse", "--git-path", "index"]));
    if (existsSync(ownIndex)) {
      copyFileSync(ownIndex, index);
    }
    const env = { ...process.env, GIT_INDEX_FILE: index };
    git(root, ["add", "-A", "."], env);
    const tree = git(root, ["write-tree"], env).toString().trim();
    const added = git(
      root,
      "diff --name-only --no-renames --diff-filter=A -z HEAD".split(" ").concat(tree),
    )
      .toString()
      .split("\0");
    const secrets = secretFiles(added);
    if (secrets.length > 0) {
      throw new Refused(
        `not sent: ${secrets.join(", ")} may hold a secret. Move it out of the repository or add it to .gitignore.`,
      );
    }
    const patch = git(root, [...patchCommand.split(" "), base, tree]);
    const changed = line(root, ["rev-parse", "HEAD^{tree}"]) !== tree;
    const commit = line(root, ["rev-parse", "--short", "HEAD"]);
    return {
      root,
      folder,
      repository,
      base,
      patch,
      title: changed ? `${commit} + uncommitted changes` : commit,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Everything a job sends, in one folder: always the same names, so nothing old is left over. */
export const writeUpload = (
  folder: string,
  options: {
    readonly pack: Pick<Pack, "repository" | "base" | "patch">;
    readonly command: ReadonlyArray<string>;
    readonly settings: Readonly<Record<string, string>>;
  },
): void => {
  const machine = path.resolve(import.meta.dirname, "../machine");
  for (const name of ["job.sh", "speed.mjs"]) {
    copyFileSync(path.join(machine, name), path.join(folder, name));
  }
  writeFileSync(path.join(folder, "change.patch"), options.pack.patch);
  writeFileSync(path.join(folder, "command.sh"), `${options.command.map(quote).join(" ")}\n`);
  const settings = {
    ...options.settings,
    repository: options.pack.repository,
    base: options.pack.base,
  };
  writeFileSync(
    path.join(folder, "settings.sh"),
    Object.entries(settings)
      .map(([name, value]) => `${name}=${quote(value)}\n`)
      .join(""),
  );
};
