import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { isRecord, resolveEffectivePrompt } from "./adapters/adapterUtils.ts";
import type {
  AdapterRunHandle,
  AdapterRunInput,
  AdapterTitleInput,
  HarnessAdapter,
  HarnessAdapterDescriptor,
} from "./HarnessAdapter.ts";

/**
 * Deterministic test-only harness implementing `HarnessAdapter` for chaos,
 * supervision, and durability verification.
 *
 * Strictly gated out of packaged / production builds via `shouldEnableFakeAdapter`.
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
  | "stall_for_cancel"
  | "resume_failure_fallback"
  | "document_ops_workflow";

export interface FakeAdapterOptions {
  readonly provider?: StudioProvider;
  readonly displayName?: string;
  readonly models?: ReadonlyArray<string>;
  readonly descriptorOverrides?: Partial<Omit<HarnessAdapterDescriptor, "provider">>;
  /** Invoked by `"approval_and_crash_after_delivery"` right after approval delivery. */
  readonly onSimulateCrash?: (info: { readonly runId: string; readonly pgid: number }) => void;
  /** Optional hook to observe the spawned detached child PGID in tests. */
  readonly onChildSpawned?: (info: { readonly runId: string; readonly pgid: number }) => void;
  /**
   * Answers a `GenerateTitle` turn. Missing answers `"Fake generated title."`
   * (quoted, so tests see Main's cleanup); `null` turns titling off.
   */
  readonly generateTitle?: ((input: AdapterTitleInput) => Promise<string | null>) | null;
}

/**
 * Fail-closed release gate for the test-only `FakeAdapter`.
 * Requires explicit opt-in (`ZEKE_STUDIO_ENABLE_FAKE_ADAPTER=1`), non-production
 * `NODE_ENV`, and explicit unpackaged (`ZEKE_APP_IS_PACKAGED=0`) or test mode.
 */
export const shouldEnableFakeAdapter = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean =>
  env.ZEKE_STUDIO_ENABLE_FAKE_ADAPTER === "1" &&
  env.NODE_ENV !== "production" &&
  env.ZEKE_APP_IS_PACKAGED !== "1" &&
  (env.ZEKE_APP_IS_PACKAGED === "0" || env.NODE_ENV === "test");

const scenarioOf = (input: AdapterRunInput): FakeScenario => {
  const raw = input.target.options.extra?.fakeScenario;
  if (
    raw === "approval_and_crash_after_delivery" ||
    raw === "approval_allow_and_complete" ||
    raw === "stall_for_cancel" ||
    raw === "resume_failure_fallback" ||
    raw === "document_ops_workflow"
  ) {
    return raw;
  }
  return "normal";
};

const approvalIdOf = (input: AdapterRunInput): string =>
  typeof input.target.options.extra?.fakeApprovalId === "string"
    ? input.target.options.extra.fakeApprovalId
    : randomUUID();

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

const waitForCancel = (
  signal: AbortSignal,
  isCancelled: () => boolean,
  setCancelTrigger: (trigger: (() => void) | undefined) => void,
): Promise<void> =>
  new Promise<void>((resolve) => {
    if (isCancelled() || signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      setCancelTrigger(undefined);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    setCancelTrigger(finish);
    signal.addEventListener("abort", finish, { once: true });
  });

const spawnSleeperChild = async (
  input: AdapterRunInput,
  onChildSpawned?: FakeAdapterOptions["onChildSpawned"],
) => {
  const spawned = await Effect.runPromise(
    input.processHost.spawnTracked({
      runId: input.runId,
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      cwd: input.workDir,
    }),
  );
  onChildSpawned?.({ runId: input.runId, pgid: spawned.pgid });
  return spawned;
};

export const makeFakeAdapter = (options: FakeAdapterOptions = {}): HarnessAdapter => {
  const provider: StudioProvider = options.provider ?? "claude-code";
  const models = options.models ?? ["fake-model-v1"];
  const descriptor: HarnessAdapterDescriptor = {
    provider,
    driverKind: "fake",
    defaultProviderInstanceId: `${provider}:default`,
    displayName: options.displayName ?? `Fake (${provider})`,
    supportsResume: true,
    supportsReasoningEffort: true,
    canEnforceNewFileOnly: true,
    supportsAllowOnce: true,
    supportsModelDiscovery: false,
    installHint: null,
    authHint: null,
    ...options.descriptorOverrides,
  };

  return {
    kind: "fake",
    provider,
    descriptor,

    probeCapability: async (): Promise<RunnerProviderCapability> => ({
      provider,
      status: "ready",
      binaryPath: process.execPath,
      version: "1.0.0-fake",
      minimumVersion: "1.0.0",
      configDir: null,
      models,
      authCommand: null,
      installCommand: null,
      detail: `Deterministic ${descriptor.displayName}`,
    }),

    retireSessions: async () => {},

    ...(options.generateTitle === null
      ? {}
      : {
          generateTitle:
            options.generateTitle ?? (async () => Promise.resolve('"Fake generated title."')),
        }),

    startRun: async (input: AdapterRunInput): Promise<AdapterRunHandle> => {
      const scenario = scenarioOf(input);
      let cancelled = false;
      let cancelTrigger: (() => void) | undefined;

      const cancel = async () => {
        cancelled = true;
        cancelTrigger?.();
      };

      const awaitCancel = () =>
        waitForCancel(
          input.abortSignal,
          () => cancelled,
          (trigger) => {
            cancelTrigger = trigger;
          },
        );

      const done = (async () => {
        input.emitter.emitStarted();
        const isResumeFallback =
          scenario === "resume_failure_fallback" && input.nativeSessionRef !== null;
        input.emitter.emitProviderSessionBound({
          providerSessionId: isResumeFallback
            ? randomUUID()
            : (input.providerSessionId ?? randomUUID()),
          nativeSessionRef: isResumeFallback
            ? `fake-fresh-${input.runId}`
            : (input.nativeSessionRef ?? `fake-native-${input.chatId}`),
          configDir: null,
          credentialGeneration: input.resumeGeneration,
        });
        input.emitter.emitPromptHandedOver();

        if (scenario === "normal" || scenario === "resume_failure_fallback") {
          const effectivePrompt = resolveEffectivePrompt(input, isResumeFallback);
          input.emitter.emitTextDelta("Echo: ");
          await waitAbortable(5, input.abortSignal);
          if (cancelled || input.abortSignal.aborted) {
            input.emitter.emitTerminal({ status: "cancelled" });
            return;
          }
          input.emitter.emitTextDelta(effectivePrompt);
          input.emitter.emitTerminal({ status: "completed" });
          return;
        }

        if (scenario === "document_ops_workflow") {
          const ops = input.documentOps;
          const rawSteps = input.target.options.extra?.documentOpsSteps;
          const results: Array<unknown> = [];
          if (ops !== undefined && Array.isArray(rawSteps)) {
            let lastFileId: string | undefined;
            let lastVersionId: string | undefined;
            let lastVersionNumber: number | undefined;
            for (const step of rawSteps) {
              if (!isRecord(step)) {
                continue;
              }
              const rec: Record<string, unknown> = { ...step };
              if (rec.fileId === "$lastFileId" && lastFileId !== undefined) {
                rec.fileId = lastFileId;
              }
              if (rec.expectedBaseVersionId === "$lastVersionId" && lastVersionId !== undefined) {
                rec.expectedBaseVersionId = lastVersionId;
              }
              if (
                rec.expectedBaseVersionNumber === "$lastVersionNumber" &&
                lastVersionNumber !== undefined
              ) {
                rec.expectedBaseVersionNumber = lastVersionNumber;
              }
              const res = await ops.execute(rec);
              results.push(res);
              if (
                res.ok &&
                (res.operation === "create" ||
                  res.operation === "read" ||
                  res.operation === "patch")
              ) {
                lastFileId = res.data.file.fileId;
                lastVersionId = res.data.version.versionId;
                lastVersionNumber = res.data.version.versionNumber;
              }
            }
          }
          input.emitter.emitTextDelta(JSON.stringify(results));
          input.emitter.emitTerminal({ status: "completed" });
          return;
        }

        if (scenario === "approval_allow_and_complete") {
          input.emitter.emitTextDelta("Before approval. ");
          const approvalId = approvalIdOf(input);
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
          const spawned = await spawnSleeperChild(input, options.onChildSpawned);

          input.emitter.emitTextDelta("Chunk one. ");
          input.emitter.emitTextDelta("Chunk two. ");

          await input.emitter.requestApproval({
            approvalId: approvalIdOf(input),
            kind: "file_write",
            title: "Write analysis file",
            plainSummary: "Save the generated summary into this chat's work folder.",
            technicalDetails: { path: "work/summary.md" },
            targetPath: "work/summary.md",
          });

          // Simulate sudden runner crash immediately after approval delivery, BEFORE ApprovalSettled.
          options.onSimulateCrash?.({ runId: input.runId, pgid: spawned.pgid });
          await awaitCancel();
          return;
        }

        // scenario === "stall_for_cancel"
        await spawnSleeperChild(input, options.onChildSpawned);
        input.emitter.emitTextDelta("Working...");
        await awaitCancel();

        await Effect.runPromise(input.processHost.terminateRun(input.runId, 300));
        input.emitter.emitTerminal({ status: "cancelled" });
      })();

      return { cancel, done };
    },
  };
};
