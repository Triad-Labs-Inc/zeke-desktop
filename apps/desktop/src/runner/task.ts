import type { PersonalCommand, PersonalResult, PersonalTaskUpdate } from "@zeke/shared";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { argumentsFor, readTurn } from "./providers.ts";

type Start = Extract<PersonalCommand, { kind: "Start" }>;
type Failure = Extract<PersonalResult, { kind: "Failed" }>["reason"];

// The desktop ships on macOS. A separate process group lets Stop reach
// the native binary too when the installed CLI is a Node wrapper.
export function startTask(
  { taskId, provider, prompt }: Start,
  emit: (update: PersonalTaskUpdate) => void,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) {
  const failed = (reason: Failure): PersonalResult => ({ kind: "Failed", taskId, reason });
  const cwd = mkdtempSync(join(tmpdir(), "zeke-agent-"));
  const cleanup = () => rmSync(cwd, { recursive: true, force: true });
  const launch = () =>
    spawn(provider, argumentsFor(provider), {
      cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
  let child: ReturnType<typeof launch>;
  try {
    child = launch();
  } catch (error) {
    cleanup();
    throw error;
  }

  let terminal: PersonalResult | undefined;
  const killGroup = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group may already have exited.
      child.kill("SIGKILL");
    }
  };
  const abort = (update: PersonalResult) => {
    if (terminal) return;
    terminal = update;
    killGroup();
    child.stdout.destroy();
    child.stdin.destroy();
  };
  // Covers orderly exit only. A hard crash of the utility process can
  // leave the detached CLI alive. Keep this boundary private to main.
  process.once("exit", killGroup);
  const timer = setTimeout(() => abort(failed("timeout")), timeoutMs);
  const turn = readTurn(provider, () => emit({ kind: "Responding", taskId }));
  let pending = "";
  let size = 0;
  const invalid = () => abort(failed("provider"));
  child.once("error", () => abort(failed("unavailable")));
  child.stdin.on("error", invalid);
  child.stdout.on("error", invalid);
  child.once("spawn", () => {
    if (terminal) return;
    emit({ kind: "Working", taskId });
    child.stdin.end(prompt);
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (terminal) return;
    size += chunk.length;
    if (size > 4_194_304) return invalid();
    if (!chunk.includes("\n")) {
      pending += chunk;
      return;
    }
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    try {
      for (const line of lines) turn.line(line);
    } catch {
      invalid();
    }
  });
  child.once("close", (code) => {
    clearTimeout(timer);
    process.off("exit", killGroup);
    try {
      if (!terminal) turn.line(pending);
    } catch {
      terminal = failed("provider");
    }
    const answer = turn.answer();
    terminal ??=
      code === 0 && answer !== undefined
        ? { kind: "Completed", taskId, answer }
        : failed("provider");
    try {
      cleanup();
    } catch {
      terminal = failed("provider");
    }
    emit(terminal);
  });
  return () => abort({ kind: "Stopped", taskId });
}
