import { Effect } from "effect";
import { spawn } from "node:child_process";
import { resolveFinderSafePathAsync } from "../../runner/pathResolver.ts";
import { escalateKillProcessGroup, isSafeTargetPgid } from "../../runner/ProcessHost.ts";

/**
 * Runs the person's own `git` or `gh` for a coding thread (`Effect 4`).
 *
 * Always `spawn` with an argument list, never a shell, so a commit message,
 * branch, or PR title can never become a command; text that may be long or
 * odd (a commit message, a PR body) goes in on stdin. Prompts are off, so a
 * missing credential fails at once instead of waiting on a hidden terminal.
 * Output is read up to a byte cap: past it the child is stopped and the
 * answer says it was cut short, so a huge diff never fills memory.
 *
 * Each command runs in its own process group with no terminal: `ssh`, `gpg`,
 * or a hook it starts can never prompt, and stopping it (timeout, cut-off,
 * or interrupt) stops them too. The answer comes once the command exits,
 * even if a child it left running (a credential cache) still holds its output.
 */

export interface StudioGitCommandResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  /** Raw output, not trimmed: porcelain `-z` output starts with significant spaces. */
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** Output passed `maxStdoutBytes`; `stdout` holds only its start. */
  readonly truncated: boolean;
  /** The program could not start (missing, not executable). */
  readonly spawnFailed: boolean;
}

export interface StudioGitCommandOptions {
  readonly cwd: string;
  readonly timeoutMillis?: number;
  readonly maxStdoutBytes?: number;
  readonly input?: string;
  /** Read-only commands skip optional index locks so they never block a run's own Git. */
  readonly readOnly?: boolean;
  /**
   * The person didn't ask for this command, so it never opens a sign-in window
   * either: it uses a sign-in that already works, or fails.
   */
  readonly unattended?: boolean;
  /**
   * Extra environment (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`) for a
   * command aimed at Studio's own private object store rather than the
   * person's repository.
   */
  readonly env?: Readonly<Record<string, string>>;
}

const defaultTimeoutMillis = 15_000;
/** How long after exit to wait for output a leftover child may still be holding. */
const exitGraceMillis = 1_000;
const killGraceMillis = 2_000;
const defaultMaxStdoutBytes = 8 * 1024 * 1024;
const maxStderrBytes = 16 * 1024;

let cachedPath: Promise<string> | null = null;

/** A Finder-safe `PATH`, so `gh` and the `git` it calls are found when Zeke starts from the Dock. */
const finderSafePath = (): Promise<string> => {
  cachedPath ??= resolveFinderSafePathAsync().catch(() => process.env.PATH ?? "");
  return cachedPath;
};

const withoutGitVariables = (source: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(source).filter(([key]) => !key.startsWith("GIT_")));

const commandEnv = (
  pathValue: string,
  readOnly: boolean,
  unattended: boolean,
  extra?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv => {
  // The person's own environment, so `git` and `gh` find their own sign-in
  // (credential helpers, `GH_CONFIG_DIR`, `SSH_AUTH_SOCK`); Zeke adds none.
  // A command aimed at Studio's own store sees none of the person's `GIT_*`
  // settings (a stray `GIT_DIR` or `GIT_INDEX_FILE` would reach their repository).
  const inherited = extra === undefined ? process.env : withoutGitVariables(process.env);
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    PATH: pathValue,
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_SPINNER_DISABLED: "1",
    NO_COLOR: "1",
    CLICOLOR: "0",
    GIT_PAGER: "cat",
    PAGER: "cat",
    LC_ALL: "C",
    // A changed file named `[id].tsx` or `:x` is that file, never a pattern.
    GIT_LITERAL_PATHSPECS: "1",
    // History as it is and as a push sends it, not as `refs/replace` or a grafts file retells it.
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: "",
    ...(readOnly ? { GIT_OPTIONAL_LOCKS: "0" } : {}),
    ...(unattended ? { GCM_INTERACTIVE: "never", SSH_ASKPASS_REQUIRE: "never" } : {}),
    ...extra,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.GIT_ASKPASS;
  delete env.SSH_ASKPASS;
  return env;
};

export const runStudioGitCommand = (
  file: string,
  args: ReadonlyArray<string>,
  options: StudioGitCommandOptions,
): Effect.Effect<StudioGitCommandResult> =>
  Effect.gen(function* () {
    const pathValue = yield* Effect.promise(finderSafePath);
    return yield* Effect.callback<StudioGitCommandResult>((resume) => {
      const maxStdout = options.maxStdoutBytes ?? defaultMaxStdoutBytes;
      const stdoutChunks: Array<Buffer> = [];
      let stdoutBytes = 0;
      let stderr = "";
      let truncated = false;
      let timedOut = false;
      let settled = false;
      let exitCode: number | null = null;
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      const detached = process.platform !== "win32";
      const child = spawn(file, [...args], {
        cwd: options.cwd,
        env: commandEnv(
          pathValue,
          options.readOnly === true,
          options.unattended === true,
          options.env,
        ),
        stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
        detached,
        windowsHide: true,
      });
      const pgid = child.pid ?? 0;
      const closed = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        child.once("close", () => resolve());
        child.once("error", () => resolve());
      });
      let stopPromise: Promise<void> | null = null;
      const stopGroupAndWait = (): Promise<void> => {
        if (stopPromise !== null) {
          return stopPromise;
        }
        stopPromise = (async () => {
          if (detached && isSafeTargetPgid(pgid)) {
            await escalateKillProcessGroup(pgid, killGraceMillis);
          } else if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
          await Promise.race([
            closed,
            new Promise<void>((resolve) => {
              setTimeout(resolve, exitGraceMillis);
            }),
          ]);
        })();
        return stopPromise;
      };
      const result = (): StudioGitCommandResult => ({
        ok: truncated ? !timedOut : exitCode === 0 && !timedOut,
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: stderr.trim(),
        timedOut,
        truncated,
        spawnFailed: false,
      });
      const finish = (answer: StudioGitCommandResult) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (graceTimer !== null) {
          clearTimeout(graceTimer);
        }
        resume(Effect.succeed(answer));
      };
      const timer = setTimeout(() => {
        timedOut = true;
        void stopGroupAndWait().then(() => {
          finish(result());
        });
      }, options.timeoutMillis ?? defaultTimeoutMillis);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (truncated) {
          return;
        }
        const room = maxStdout - stdoutBytes;
        if (chunk.length > room) {
          stdoutChunks.push(chunk.subarray(0, Math.max(0, room)));
          stdoutBytes = maxStdout;
          truncated = true;
          void stopGroupAndWait().then(() => {
            finish(result());
          });
          return;
        }
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < maxStderrBytes) {
          stderr = (stderr + chunk.toString("utf8")).slice(0, maxStderrBytes);
        }
      });
      if (options.input !== undefined && child.stdin !== null) {
        // A command that exits before reading stdin must not crash Main.
        child.stdin.on("error", () => undefined);
        child.stdin.end(options.input, "utf8");
      }
      child.on("error", (error) => {
        finish({
          ok: false,
          exitCode: null,
          stdout: "",
          stderr: error.message,
          timedOut: false,
          truncated: false,
          spawnFailed: true,
        });
      });
      child.on("exit", (code) => {
        exitCode = code;
        // When `stopGroupAndWait` is killing the whole group (timeout/truncation),
        // wait for it to finish before resolving so leases don't release early.
        if (stopPromise !== null) {
          return;
        }
        // `close` waits for every holder of the pipes; a leftover child must not hold the answer.
        graceTimer ??= setTimeout(() => finish(result()), exitGraceMillis);
      });
      child.on("close", (code) => {
        exitCode ??= code;
        if (stopPromise !== null) {
          return;
        }
        finish(result());
      });
      return Effect.promise(async () => {
        clearTimeout(timer);
        if (graceTimer !== null) {
          clearTimeout(graceTimer);
        }
        if (!settled) {
          settled = true;
          await stopGroupAndWait();
        }
      });
    });
  });

/** The first line of a command's stdout, trimmed. */
export const firstOutputLine = (result: StudioGitCommandResult): string =>
  result.stdout.split("\n")[0]?.trim() ?? "";
