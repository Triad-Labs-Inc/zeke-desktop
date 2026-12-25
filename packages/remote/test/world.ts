import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaults, writeConfig } from "../src/config.ts";
import { insideVariable } from "../src/here.ts";

export const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  })
    .toString()
    .trim();

/** A checkout one commit ahead of its `origin/main`. */
export const makeCheckout = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), "zeke-remote-test-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "remote", "add", "origin", "git@github.com:example/zeke.git");
  writeFileSync(path.join(root, "kept.txt"), "one\n");
  writeFileSync(path.join(root, "removed.txt"), "gone soon\n");
  writeFileSync(path.join(root, ".gitignore"), "ignored/\nnode_modules/\n");
  mkdirSync(path.join(root, "inner"));
  writeFileSync(path.join(root, "inner", "file.txt"), "inner\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(path.join(root, "kept.txt"), "two\n");
  git(root, "commit", "-qam", "work");
  return root;
};

export const limits = (change: Readonly<Record<string, unknown>> = {}) =>
  JSON.stringify({
    canStart: true,
    starts: { unlimited: false, hour: { remaining: 60 }, day: { remaining: 200 } },
    wallet: { balanceDollars: 9 },
    planIncluded: { vmHoursRemaining: 0 },
    overagePrices: { vmHourDollars: 0.036 },
    ...change,
  });

export type Ran = {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

/** This computer as the tool sees it: its settings, a fake Boat, and a fake pnpm. */
export const makeWorld = (options: { readonly on: boolean }) => {
  const root = makeCheckout();
  const home = mkdtempSync(path.join(tmpdir(), "zeke-remote-home-"));
  const fake = mkdtempSync(path.join(tmpdir(), "zeke-remote-boat-"));
  const bin = path.join(home, "bin");
  mkdirSync(bin);
  // Says what it was asked, and fails when the file `fail` names a part of it.
  writeFileSync(
    path.join(bin, "pnpm"),
    `#!/bin/bash\necho "pnpm $*"\n[ ! -f "${fake}/fail" ] || ! echo "$*" | grep -q -- "$(cat "${fake}/fail")"\n`,
  );
  chmodSync(path.join(bin, "pnpm"), 0o755);
  writeFileSync(path.join(fake, "limits.json"), limits());
  const boat = path.resolve(import.meta.dirname, "fakeBoat.ts");
  if (options.on) {
    writeConfig(home, { ...defaults, on: true, boat });
  }
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
    ZEKE_REMOTE_HOME: home,
    FAKE_BOAT: fake,
    NODE_OPTIONS: "",
    // These tests can themselves be run through `pnpm remote`.
    [insideVariable]: undefined,
  };
  const start = (args: ReadonlyArray<string>, more: NodeJS.ProcessEnv = {}, detached = false) => {
    const child = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        path.resolve(import.meta.dirname, "../src/main.ts"),
        ...args,
      ],
      { cwd: root, env: { ...env, ...more }, detached, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => (stdout += data.toString()));
    child.stderr.on("data", (data: Buffer) => (stderr += data.toString()));
    const ended = new Promise<Ran>((resolve) => {
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    return { child, ended, stdout: () => stdout };
  };
  return {
    root,
    home,
    fake,
    boat,
    start,
    run: (args: ReadonlyArray<string>, more?: NodeJS.ProcessEnv) => start(args, more).ended,
    tellBoat: (file: string, content: string) => writeFileSync(path.join(fake, file), content),
    calls: (): ReadonlyArray<string> =>
      existsSync(path.join(fake, "calls.log"))
        ? readFileSync(path.join(fake, "calls.log"), "utf8").trimEnd().split("\n")
        : [],
  };
};
