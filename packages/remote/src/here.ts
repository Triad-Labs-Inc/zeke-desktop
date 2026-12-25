import { type ChildProcess, spawn } from "node:child_process";
import { constants, setPriority } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { State } from "./state.ts";

const exitCode = (code: number | null, signal: NodeJS.Signals | null) =>
  code ?? 128 + (signal === null ? 1 : constants.signals[signal]);

let current: ChildProcess | null = null;

/** Passes on a signal that reached only this process. */
export const stopHere = (signal: NodeJS.Signals): void => {
  current?.kill(signal);
};

/** Set for commands run here: one that uses this tool itself must not queue behind its own parent. */
export const insideVariable = "ZEKE_REMOTE_INSIDE";

/** Runs a command on this computer, as if this tool were not there. */
export const runHere = (
  command: ReadonlyArray<string>,
  cwd: string,
  options: { readonly low?: boolean } = {},
): Promise<number> =>
  new Promise((resolve) => {
    const [program = "", ...args] = command;
    const child = spawn(program, args, {
      cwd,
      stdio: "inherit",
      env: { ...process.env, [insideVariable]: "1" },
    });
    current = child;
    if (options.low === true && child.pid !== undefined) {
      try {
        setPriority(child.pid, 10);
      } catch {
        // It already ended.
      }
    }
    child.on("error", (error) => {
      process.stderr.write(`${program}: ${error.message}\n`);
      resolve(127);
    });
    child.on("close", (code, signal) => resolve(exitCode(code, signal)));
  });

/** What would have gone to a machine: one at a time, behind the person's own work. */
export const runHereInTurn = async (
  state: State,
  command: ReadonlyArray<string>,
  cwd: string,
  stopped: () => boolean,
  say: (line: string) => void,
): Promise<number> => {
  let told = false;
  while (!state.tryTakeHere()) {
    if (stopped()) {
      return 130;
    }
    if (!told) {
      told = true;
      say("waiting for another command on this computer to end");
    }
    await sleep(500);
  }
  try {
    return stopped() ? 130 : await runHere(command, cwd, { low: true });
  } finally {
    state.leaveHere();
  }
};
