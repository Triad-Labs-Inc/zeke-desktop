import { Effect, Schema } from "effect";
import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
import { buildSanitizedChildEnv } from "./pathResolver.ts";

export { buildSanitizedChildEnv };

/**
 * Supervises detached OS child processes spawned by Studio harness adapters.
 *
 * Security & crash-safety invariants:
 * - Always spawns with `shell: false` and `detached: true` (POSIX) so every
 *   child is its own process-group leader (`pgid === pid`).
 * - Strictly refuses `pgid <= 1`, `pgid === process.pid`, and `pgid === process.ppid`
 *   so `process.kill(-1, ...)` can NEVER signal the user's session, runner, or parent.
 * - Sanitizes child env via an allowlist and never inherits `ELECTRON_RUN_AS_NODE`
 *   or any provider credential an adapter did not opt in to via `options.env`
 *   (`pickProviderEnv` in `providerEnv.ts`).
 * - Attaches `exit` and persistent `error` listeners immediately upon `spawn()`
 *   so fast-exiting children never leak PGIDs or crash on unhandled errors.
 * - Emits `ChildRegistered(pgid)` to Main and awaits `ChildRegisteredAck`
 *   BEFORE returning the handle (and before submitting any prompt).
 * - Keeps entries tracked through `escalateKillProcessGroup` on ack rejection
 *   and shares one `reapPromise` per entry so `terminateAll` waits for cleanup.
 */

export class ProcessSpawnError extends Schema.TaggedError<
  ProcessSpawnError,
  { readonly brand: unique symbol }
>()("ProcessSpawnError", {
  command: Schema.String,
  reason: Schema.String,
}) {}

export interface ChildRegistrationInfo {
  readonly runId: string;
  readonly pid: number;
  readonly pgid: number;
  readonly binary: string;
  /**
   * Set to `true` for long-lived pooled provider daemons (e.g. shared
   * `codex app-server --stdio`) whose lifecycle spans multiple turns rather
   * than a single `StartRunCommand.runId`.
   */
  readonly sharedDaemon?: boolean;
}

export interface ChildExitInfo {
  readonly runId: string;
  readonly pid: number;
  readonly pgid: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
}

export interface SpawnTrackedOptions {
  readonly runId: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdio?: StdioOptions;
  readonly sharedDaemon?: boolean;
  /**
   * Synchronous hook invoked immediately after `spawn()` (before `ChildRegisteredAck`),
   * allowing adapters to attach `stdout`/`stderr` listeners before a fast-exiting child
   * closes its stdio pipes. Never write prompt input to `stdin` until `spawnTracked` resolves.
   */
  readonly onSpawned?: (child: ChildProcess) => void;
  readonly onExit?: (info: ChildExitInfo) => void;
}

export interface TrackedChildHandle {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly pgid: number;
}

export interface ProcessHostCallbacks {
  readonly registerAndAwaitAck: (info: ChildRegistrationInfo) => Promise<void>;
  readonly notifyExited: (info: ChildExitInfo) => void;
}

export interface ProcessHostService {
  readonly spawnTracked: (
    options: SpawnTrackedOptions,
  ) => Effect.Effect<TrackedChildHandle, ProcessSpawnError>;
  readonly registerNativeInterrupt: (
    runId: string,
    interrupt: (reason: string) => Promise<void> | void,
  ) => void;
  readonly unregisterNativeInterrupt: (runId: string) => void;
  readonly terminateRun: (
    runId: string,
    graceMillis?: number,
    reason?: string,
  ) => Effect.Effect<void>;
  /**
   * Escalates OS termination (`SIGTERM -pgid` -> grace -> `SIGKILL -pgid`) for a
   * single tracked child process group without re-entering `nativeInterrupt` hooks.
   */
  readonly terminateChild: (pgid: number, graceMillis?: number) => Effect.Effect<void>;
  readonly terminateAll: (graceMillis?: number) => Effect.Effect<void>;
  readonly hasTrackedChildren: (runId: string) => boolean;
  readonly hadAbnormalChildExit: (runId: string) => boolean;
  readonly forgetRun: (runId: string) => void;
  readonly isRunAlive: (runId: string) => boolean;
  readonly activePgids: () => ReadonlyArray<number>;
}

interface TrackedEntry {
  readonly runId: string;
  readonly child: ChildProcess;
  readonly pid: number;
  readonly pgid: number;
  readonly sharedDaemon: boolean;
  exited: boolean;
  reapPromise: Promise<void> | undefined;
}

export const defaultKillGraceMillis = 1_500;
const defaultNativeInterruptTimeoutMillis = 1_000;
/** How much of a shutdown's time agents get to end their turns before a server they share ends. */
export const shareForInterrupts = 0.6;
const survivorCleanupGraceMillis = 250;
const ackFailureKillGraceMillis = 500;

export const awaitWithDeadline = async (
  result: Promise<void> | void,
  timeoutMillis: number,
): Promise<void> => {
  if (result === undefined) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve(result).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMillis));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export const isEpermError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";

/**
 * Validates that `pgid` is a safe target (`>= 2`, not our own PID, not our parent PID).
 * Prevents catastrophic `process.kill(-1, ...)` signaling the user's entire session.
 */
export const isSafeTargetPgid = (pgid: number): boolean =>
  Number.isInteger(pgid) && pgid > 1 && pgid !== process.pid && pgid !== process.ppid;

/** Sends `signal` to a POSIX process group (`-pgid`), falling back to `pid` on Windows. */
export const killProcessGroup = (pgid: number, signal: NodeJS.Signals): boolean => {
  if (!isSafeTargetPgid(pgid)) {
    return false;
  }
  try {
    process.kill(process.platform === "win32" ? pgid : -pgid, signal);
    return true;
  } catch {
    return false;
  }
};

export const isProcessGroupAlive = (pgid: number): boolean => {
  if (!isSafeTargetPgid(pgid)) {
    return false;
  }
  try {
    process.kill(process.platform === "win32" ? pgid : -pgid, 0);
    return true;
  } catch (error) {
    // EPERM means the group exists even if we cannot signal it; ESRCH means gone.
    return isEpermError(error);
  }
};

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const escalateKillProcessGroup = async (
  pgid: number,
  graceMillis = defaultKillGraceMillis,
): Promise<void> => {
  if (!isProcessGroupAlive(pgid)) {
    return;
  }
  killProcessGroup(pgid, "SIGTERM");
  const deadline = Date.now() + Math.max(0, graceMillis);
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid)) {
      return;
    }
    await sleepMs(Math.min(50, Math.max(10, deadline - Date.now())));
  }
  if (isProcessGroupAlive(pgid)) {
    killProcessGroup(pgid, "SIGKILL");
    // Brief bounded settle poll so kernel teardown finishes before callers emit ChildExited.
    const killSettleDeadline = Date.now() + 200;
    while (Date.now() < killSettleDeadline) {
      if (!isProcessGroupAlive(pgid)) {
        return;
      }
      await sleepMs(10);
    }
  }
};

const sanitizeErrorReason = (error: unknown): string => {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  if (error instanceof Error && error.message.length > 0 && error.message.length <= 128) {
    return error.message;
  }
  return "spawn_failed";
};

const awaitSpawnedPid = (
  child: ChildProcess,
  getSpawnError: () => Error | undefined,
): Promise<number> =>
  new Promise<number>((resolve, reject) => {
    const existingError = getSpawnError();
    if (existingError !== undefined) {
      reject(existingError);
      return;
    }
    if (typeof child.pid === "number" && isSafeTargetPgid(child.pid)) {
      resolve(child.pid);
      return;
    }
    const onSpawn = () => {
      child.off("error", onFirstError);
      if (typeof child.pid === "number" && isSafeTargetPgid(child.pid)) {
        resolve(child.pid);
      } else {
        reject(new Error("spawn_invalid_pid"));
      }
    };
    const onFirstError = (err: Error) => {
      child.off("spawn", onSpawn);
      reject(err);
    };
    child.once("spawn", onSpawn);
    child.once("error", onFirstError);
  });

const reapEntry = (entry: TrackedEntry, graceMillis: number): Promise<void> => {
  if (entry.reapPromise !== undefined) {
    return entry.reapPromise;
  }
  const promise = escalateKillProcessGroup(entry.pgid, graceMillis)
    .catch(() => undefined)
    .finally(() => {
      if (entry.reapPromise === promise) {
        entry.reapPromise = undefined;
      }
    });
  entry.reapPromise = promise;
  return promise;
};

export const makeProcessHost = (callbacks: ProcessHostCallbacks): ProcessHostService => {
  const byRun = new Map<string, Set<TrackedEntry>>();
  const abnormalExitRuns = new Set<string>();
  const nativeInterrupts = new Map<string, (reason: string) => Promise<void> | void>();

  const trackEntry = (entry: TrackedEntry) => {
    abnormalExitRuns.delete(entry.runId);
    let set = byRun.get(entry.runId);
    if (set === undefined) {
      set = new Set();
      byRun.set(entry.runId, set);
    }
    set.add(entry);
  };

  const untrackEntry = (entry: TrackedEntry) => {
    const set = byRun.get(entry.runId);
    if (set === undefined) {
      return;
    }
    set.delete(entry);
    if (set.size === 0) {
      byRun.delete(entry.runId);
    }
  };

  const attachLifecycle = (child: ChildProcess, options: SpawnTrackedOptions) => {
    let spawnError: Error | undefined;
    let exitState: { readonly exitCode: number | null; readonly signal: string | null } | undefined;
    let trackedEntry: TrackedEntry | undefined;
    let registeredWithMain = false;
    let ackFailed = false;
    let exitNotified = false;

    const finalizeEntryExit = () => {
      if (trackedEntry === undefined || ackFailed) {
        return;
      }
      const finalCode = exitState?.exitCode ?? child.exitCode;
      const finalSignal = exitState?.signal ?? child.signalCode;
      if (!trackedEntry.exited) {
        trackedEntry.exited = true;
        untrackEntry(trackedEntry);
        if (
          !trackedEntry.sharedDaemon &&
          (finalSignal !== null || (finalCode !== null && finalCode !== 0))
        ) {
          abnormalExitRuns.add(options.runId);
        }
      }
      if (registeredWithMain && !exitNotified) {
        exitNotified = true;
        const info: ChildExitInfo = {
          runId: options.runId,
          pid: trackedEntry.pid,
          pgid: trackedEntry.pgid,
          exitCode: finalCode,
          signal: finalSignal,
        };
        callbacks.notifyExited(info);
        options.onExit?.(info);
      }
    };

    const deliverExit = (exitCode: number | null, signal: string | null) => {
      exitState = { exitCode, signal };
      if (trackedEntry === undefined || ackFailed) {
        return;
      }
      // If a reap is already in flight or grandchildren survived the direct child,
      // keep the PGID tracked and share one reap loop before emitting ChildExited.
      if (
        trackedEntry.reapPromise !== undefined ||
        (!trackedEntry.exited && isProcessGroupAlive(trackedEntry.pgid))
      ) {
        void reapEntry(trackedEntry, survivorCleanupGraceMillis).finally(finalizeEntryExit);
        return;
      }
      finalizeEntryExit();
    };

    // Attach `exit` and persistent `error` immediately upon `spawn()`.
    child.once("exit", deliverExit);
    child.on("error", (err) => {
      spawnError = err;
    });

    return {
      getSpawnError: () => spawnError,
      bindEntry: (entry: TrackedEntry) => {
        trackedEntry = entry;
        trackEntry(entry);
      },
      markRegistered: () => {
        registeredWithMain = true;
        if (exitState !== undefined || child.exitCode !== null || child.signalCode !== null) {
          deliverExit(exitState?.exitCode ?? child.exitCode, exitState?.signal ?? child.signalCode);
        }
      },
      abortAfterAckFailure: async (entry: TrackedEntry) => {
        ackFailed = true;
        // Keep `entry` tracked (`exited = false`) until the process group is reaped so
        // concurrent `terminateAll(...)` waits for child/grandchild teardown before exit.
        await reapEntry(entry, ackFailureKillGraceMillis);
        if (!entry.exited) {
          entry.exited = true;
          untrackEntry(entry);
        }
        if (!exitNotified) {
          exitNotified = true;
          callbacks.notifyExited({
            runId: options.runId,
            pid: entry.pid,
            pgid: entry.pgid,
            exitCode: exitState?.exitCode ?? child.exitCode,
            signal: exitState?.signal ?? child.signalCode,
          });
        }
      },
    };
  };

  const terminateRunPromise = async (
    runId: string,
    graceMillis = defaultKillGraceMillis,
    reason = "interrupted",
  ) => {
    const safeGrace = Math.max(0, graceMillis);
    const deadline = Date.now() + safeGrace;
    const initialEntries = byRun.get(runId);
    const hasPerRunChildren = initialEntries !== undefined && initialEntries.size > 0;
    const interrupt = nativeInterrupts.get(runId);
    if (interrupt !== undefined) {
      // Reserve half the grace budget for OS escalation only when per-run child
      // processes exist; pooled-daemon adapters own their full interrupt+retire path.
      const interruptBudgetMillis = hasPerRunChildren
        ? Math.min(defaultNativeInterruptTimeoutMillis, Math.floor(safeGrace / 2))
        : safeGrace;
      try {
        await awaitWithDeadline(interrupt(reason), interruptBudgetMillis);
      } catch {
        // Proceed to OS process-group escalation if native interrupt throws or times out.
      }
    }
    const entries = byRun.get(runId);
    if (entries === undefined || entries.size === 0) {
      return;
    }
    const remainingGrace = Math.max(0, deadline - Date.now());
    await Promise.all(Array.from(entries, (entry) => reapEntry(entry, remainingGrace)));
  };

  return {
    spawnTracked: (options) =>
      Effect.tryPromise({
        try: async () => {
          const child = spawn(options.command, [...options.args], {
            cwd: options.cwd,
            env: buildSanitizedChildEnv(
              options.env === undefined ? undefined : { extraEnv: options.env },
            ),
            detached: process.platform !== "win32",
            shell: false,
            stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
          });

          const lifecycle = attachLifecycle(child, options);
          options.onSpawned?.(child);
          const pid = await awaitSpawnedPid(child, lifecycle.getSpawnError);
          const pgid = pid;
          const entry: TrackedEntry = {
            runId: options.runId,
            child,
            pid,
            pgid,
            sharedDaemon: options.sharedDaemon === true,
            exited: false,
            reapPromise: undefined,
          };
          lifecycle.bindEntry(entry);

          try {
            // Wait for Main to record the PGID BEFORE releasing the child to the adapter.
            await callbacks.registerAndAwaitAck({
              runId: options.runId,
              pid,
              pgid,
              binary: options.command,
              ...(options.sharedDaemon === true ? { sharedDaemon: true } : {}),
            });
          } catch (error) {
            await lifecycle.abortAfterAckFailure(entry);
            throw error;
          }

          lifecycle.markRegistered();
          return { child, pid, pgid };
        },
        catch: (error) =>
          new ProcessSpawnError({
            command: options.command,
            reason: sanitizeErrorReason(error),
          }),
      }),

    registerNativeInterrupt: (runId, interrupt) => {
      nativeInterrupts.set(runId, interrupt);
    },

    unregisterNativeInterrupt: (runId) => {
      nativeInterrupts.delete(runId);
    },

    terminateRun: (runId, graceMillis, reason) =>
      Effect.promise(() => terminateRunPromise(runId, graceMillis, reason)),

    terminateChild: (pgid, graceMillis = defaultKillGraceMillis) =>
      Effect.promise(() => {
        for (const entries of byRun.values()) {
          for (const entry of entries) {
            if (entry.pgid === pgid) {
              return reapEntry(entry, graceMillis);
            }
          }
        }
        // Entry is already reaped/untracked: never signal a potentially recycled PID.
        return Promise.resolve();
      }),

    terminateAll: (graceMillis = defaultKillGraceMillis) =>
      Effect.promise(async () => {
        const isShared = (runId: string) =>
          Array.from(byRun.get(runId) ?? []).some((entry) => entry.sharedDaemon);
        const runIds = Array.from(new Set([...byRun.keys(), ...nativeInterrupts.keys()]));
        const servers = runIds.filter(isShared);
        const forInterrupts = Math.floor(graceMillis * shareForInterrupts);
        const runs = Promise.all(
          runIds
            .filter((runId) => !isShared(runId))
            .map((runId) => terminateRunPromise(runId, graceMillis)),
        );
        if (servers.length > 0) {
          // Only a server can end the commands of its turns, so it goes after them.
          await awaitWithDeadline(
            runs.then(() => undefined),
            forInterrupts,
          );
        }
        await Promise.all([
          runs,
          ...servers.map((runId) => terminateRunPromise(runId, graceMillis - forInterrupts)),
        ]);
      }),

    hasTrackedChildren: (runId) => {
      const entries = byRun.get(runId);
      return entries !== undefined && entries.size > 0;
    },

    hadAbnormalChildExit: (runId) => abnormalExitRuns.has(runId),

    forgetRun: (runId) => {
      abnormalExitRuns.delete(runId);
      nativeInterrupts.delete(runId);
    },

    isRunAlive: (runId) => {
      const entries = byRun.get(runId);
      if (entries === undefined || entries.size === 0) {
        return false;
      }
      for (const entry of entries) {
        if (!entry.exited && isProcessGroupAlive(entry.pgid)) {
          return true;
        }
      }
      return false;
    },

    activePgids: () => {
      const pgids: Array<number> = [];
      for (const set of byRun.values()) {
        for (const entry of set) {
          if (!entry.exited) {
            pgids.push(entry.pgid);
          }
        }
      }
      return pgids;
    },
  };
};
