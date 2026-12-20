import { Effect } from "effect";
import { makeAntigravityAdapter } from "./adapters/antigravityAdapter.ts";
import { makeClaudeCodeAdapter } from "./adapters/claudeCodeAdapter.ts";
import { makeCodexAdapter } from "./adapters/codexAdapter.ts";
import { makeCredentialLock } from "./adapters/credentialLock.ts";
import { makeOpenCodeAdapter } from "./adapters/opencodeAdapter.ts";
import { makePiAdapter } from "./adapters/piAdapter.ts";
import { makeFakeAdapter, shouldEnableFakeAdapter } from "./FakeAdapter.ts";
import {
  type HarnessAdapter,
  makeHarnessRegistry,
  makeProviderSessions,
} from "./HarnessAdapter.ts";
import { isEpermError } from "./ProcessHost.ts";
import { type RunnerPort, startRunnerRuntime } from "./RunnerRuntime.ts";

/**
 * Electron `utilityProcess` entry point (`out/main/runner.js`).
 *
 * Emits the single `Runner started` log line required by
 * `scripts/packaged-app-launch-check.sh` and immediately connects
 * `RunnerRuntime` to Electron's `process.parentPort` when launched as a
 * utility process.
 *
 * Parent-death self-termination:
 * Electron `utilityProcess` uses Mojo `process.parentPort` rather than Node
 * IPC, so `process` `"disconnect"` does not fire if Main crashes. We combine:
 * 1. `SIGTERM` / `SIGINT` handlers
 * 2. An `.unref()`'d parent-PID liveness watchdog (`ZEKE_MAIN_PID`, 2s interval)
 * so orphaned detached child process groups are always reaped if Main dies.
 */

// Preserved verbatim for `packaged-app-launch-check.sh:89-94`.
Effect.runFork(Effect.logInfo("Runner started"));

const isParentAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isEpermError(error);
  }
};

const createElectronParentPort = (): RunnerPort | undefined => {
  const parentPort = process.parentPort;
  if (parentPort === undefined) {
    return undefined;
  }
  const rawMainPid = Number(process.env.ZEKE_MAIN_PID);
  const mainPid = Number.isInteger(rawMainPid) && rawMainPid > 1 ? rawMainPid : undefined;

  return {
    send: (message) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron ParentPort.postMessage takes no targetOrigin
      parentPort.postMessage(message);
    },
    onMessage: (handler) => {
      const listener = (event: { readonly data: unknown }) => handler(event.data);
      parentPort.on("message", listener);
      return () => parentPort.off("message", listener);
    },
    onClose: (handler) => {
      let triggered = false;
      const triggerOnce = () => {
        if (triggered) {
          return;
        }
        triggered = true;
        cleanup();
        handler();
      };

      let watchdog: ReturnType<typeof setInterval> | undefined;
      if (mainPid !== undefined) {
        watchdog = setInterval(() => {
          if (!isParentAlive(mainPid)) {
            triggerOnce();
          }
        }, 2_000);
        watchdog.unref();
      }

      process.once("SIGTERM", triggerOnce);
      process.once("SIGINT", triggerOnce);
      process.once("disconnect", triggerOnce);

      const cleanup = () => {
        if (watchdog !== undefined) {
          clearInterval(watchdog);
          watchdog = undefined;
        }
        process.off("SIGTERM", triggerOnce);
        process.off("SIGINT", triggerOnce);
        process.off("disconnect", triggerOnce);
      };

      return cleanup;
    },
  };
};

const port = createElectronParentPort();
if (port !== undefined) {
  const credentialLock = makeCredentialLock();
  const adapters: ReadonlyArray<HarnessAdapter> = shouldEnableFakeAdapter()
    ? [makeFakeAdapter()]
    : [
        makeClaudeCodeAdapter({ credentialLock }),
        makeCodexAdapter({ credentialLock }),
        makeAntigravityAdapter({ credentialLock }),
        makeOpenCodeAdapter({ credentialLock }),
        makePiAdapter({ credentialLock }),
      ];
  startRunnerRuntime({
    port,
    registry: makeHarnessRegistry(adapters),
    sessions: makeProviderSessions(),
    onPortClosed: () => {
      process.exit(0);
    },
  });
}
