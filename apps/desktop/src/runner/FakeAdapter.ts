import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import type { AdapterRunHandle, AdapterRunInput, HarnessAdapter } from "./HarnessAdapter.ts";

/**
 * Deterministic test harness implementing `HarnessAdapter` for Stack A chaos
 * and supervision verification.
 *
 * Scenarios (selected via `target.options.extra.fakeScenario`):
 * - `"normal"` (default): streams text chunks and completes.
 * - `"approval_and_crash_after_delivery"`: spawns a real detached child
 *   process via `ProcessHost`, streams chunks, emits `ApprovalRequested`,
 *   waits for `DecideApproval`, and immediately triggers `onSimulateCrash`
 *   before emitting `ApprovalSettled`.
 * - `"approval_allow_and_complete"`: streams chunks, requests approval, emits
 *   `ApprovalSettled`, streams continuation text, and completes.
 * - `"stall_for_cancel"`: spawns a real detached child via `ProcessHost`,
 *   streams an initial chunk, and stays alive until cancelled.
 */

export type FakeScenario =
  | "normal"
  | "approval_and_crash_after_delivery"
  | "approval_allow_and_complete"
  | "stall_for_cancel";

export interface FakeAdapterOptions {
  readonly provider?: StudioProvider;
  /** Invoked by `"approval_and_crash_after_delivery"` right after approval delivery. */
  readonly onSimulateCrash?: (info: { readonly runId: string; readonly pgid: number }) => void;
  /** Optional hook to observe the spawned detached child PGID in tests. */
  readonly onChildSpawned?: (info: { readonly runId: string; readonly pgid: number }) => void;
}

const scenarioOf = (input: AdapterRunInput): FakeScenario => {
  const raw = input.target.options.extra?.fakeScenario;
  if (
    raw === "approval_and_crash_after_delivery" ||
    raw === "approval_allow_and_complete" ||
    raw === "stall_for_cancel"
  ) {
    return raw;
  }
  return "normal";
};

const waitAbortable = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

export const makeFakeAdapter = (options: FakeAdapterOptions = {}): HarnessAdapter => {
  const provider: StudioProvider = options.provider ?? "claude-code";

  return {
    kind: "fake",
    provider,

    probeCapability: async (): Promise<RunnerProviderCapability> => ({
      provider,
      status: "ready",
      binaryPath: process.execPath,
      version: "1.0.0-fake",
      minimumVersion: "1.0.0",
      configDir: null,
      models: ["fake-model-v1"],
      authCommand: null,
      installCommand: null,
      detail: "Deterministic FakeAdapter",
    }),

    retireSessions: async () => {},

    startRun: async (input: AdapterRunInput): Promise<AdapterRunHandle> => {
      const scenario = scenarioOf(input);
      let cancelled = false;
      let cancelResolve: (() => void) | undefined;

      const cancel = async () => {
        cancelled = true;
        cancelResolve?.();
      };

      const done = (async () => {
        input.emitter.emitStarted();
        input.emitter.emitProviderSessionBound({
          providerSessionId: input.providerSessionId ?? randomUUID(),
          nativeSessionRef: input.nativeSessionRef ?? `fake-native-${input.chatId}`,
          configDir: null,
          credentialGeneration: input.resumeGeneration,
        });

        if (scenario === "normal") {
          input.emitter.emitTextDelta("Echo: ");
          await waitAbortable(5, input.abortSignal);
          if (cancelled || input.abortSignal.aborted) {
            input.emitter.emitTerminal({ status: "cancelled" });
            return;
          }
          input.emitter.emitTextDelta(input.prompt);
          input.emitter.emitTerminal({ status: "completed" });
          return;
        }

        if (scenario === "approval_allow_and_complete") {
          input.emitter.emitTextDelta("Before approval. ");
          const approvalId =
            typeof input.target.options.extra?.fakeApprovalId === "string"
              ? input.target.options.extra.fakeApprovalId
              : randomUUID();
          const outcome = await input.emitter.requestApproval({
            approvalId,
            kind: "command",
            title: "Run verification command",
            plainSummary: "Allow FakeAdapter to continue the task.",
            technicalDetails: { command: "echo ok" },
            targetPath: null,
          });
          if (cancelled || input.abortSignal.aborted) {
            input.emitter.emitTerminal({ status: "cancelled" });
            return;
          }
          input.emitter.emitApprovalSettled(approvalId);
          if (outcome.decision === "denied") {
            input.emitter.emitTextDelta("Action denied by user.");
            input.emitter.emitTerminal({ status: "completed" });
            return;
          }
          input.emitter.emitTextDelta("After approval.");
          input.emitter.emitTerminal({ status: "completed" });
          return;
        }

        if (scenario === "approval_and_crash_after_delivery") {
          // Spawn a real detached child process so Main's PGID cleanup is proven against the OS.
          const spawned = await Effect.runPromise(
            input.processHost.spawnTracked({
              runId: input.runId,
              command: process.execPath,
              args: ["-e", "setInterval(() => {}, 1000);"],
              cwd: input.workDir,
            }),
          );
          options.onChildSpawned?.({ runId: input.runId, pgid: spawned.pgid });

          input.emitter.emitTextDelta("Chunk one. ");
          input.emitter.emitTextDelta("Chunk two. ");

          const approvalId =
            typeof input.target.options.extra?.fakeApprovalId === "string"
              ? input.target.options.extra.fakeApprovalId
              : randomUUID();
          await input.emitter.requestApproval({
            approvalId,
            kind: "file_write",
            title: "Write analysis file",
            plainSummary: "Save the generated summary into this chat's work folder.",
            technicalDetails: { path: "work/summary.md" },
            targetPath: "work/summary.md",
          });

          // Simulate sudden runner crash immediately after approval delivery, BEFORE ApprovalSettled.
          options.onSimulateCrash?.({ runId: input.runId, pgid: spawned.pgid });
          await new Promise<void>((resolve) => {
            if (cancelled || input.abortSignal.aborted) {
              resolve();
              return;
            }
            cancelResolve = resolve;
            input.abortSignal.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }

        // scenario === "stall_for_cancel"
        const spawned = await Effect.runPromise(
          input.processHost.spawnTracked({
            runId: input.runId,
            command: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000);"],
            cwd: input.workDir,
          }),
        );
        options.onChildSpawned?.({ runId: input.runId, pgid: spawned.pgid });
        input.emitter.emitTextDelta("Working...");

        await new Promise<void>((resolve) => {
          if (cancelled || input.abortSignal.aborted) {
            resolve();
            return;
          }
          cancelResolve = resolve;
          input.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });

        await Effect.runPromise(input.processHost.terminateRun(input.runId, 300));
        input.emitter.emitTerminal({ status: "cancelled" });
      })();

      return { cancel, done };
    },
  };
};
