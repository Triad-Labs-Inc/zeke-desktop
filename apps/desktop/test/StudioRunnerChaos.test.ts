import { assert, describe, it } from "@effect/vitest";
import type { RunTarget, StudioScope } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { closeActionFor } from "../src/main/macOptions/windowClosing.ts";
import {
  type RunnerProcessFactory,
  type RunnerProcessHandle,
  RunnerSupervisor,
} from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import { makeHarnessRegistry, makeProviderSessions } from "../src/runner/HarnessAdapter.ts";
import {
  buildSanitizedChildEnv,
  extractDelimitedPath,
  mergePathEntries,
} from "../src/runner/pathResolver.ts";
import {
  isProcessGroupAlive,
  isSafeTargetPgid,
  killProcessGroup,
  makeProcessHost,
} from "../src/runner/ProcessHost.ts";
import { type RunnerPort, startRunnerRuntime } from "../src/runner/RunnerRuntime.ts";
import { createTextCoalescer } from "../src/runner/textCoalescer.ts";

const tempFolders: Array<string> = [];

const makeTempRoot = () => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-studio-chaos-"));
  tempFolders.push(folder);
  return folder;
};

afterEach(() => {
  while (tempFolders.length > 0) {
    rmSync(tempFolders.pop()!, { recursive: true, force: true });
  }
});

const scope: StudioScope = { accountId: "acct-chaos", workspaceId: "ws-chaos" };

const baseTarget = (extra?: Record<string, unknown>): RunTarget => ({
  providerInstanceId: "claude-code:fake",
  provider: "claude-code",
  model: "fake-model-v1",
  options: {
    permissionMode: "supervised",
    reasoningEffort: "medium",
    ...(extra !== undefined ? { extra } : {}),
  },
});

const waitFor = async (
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition.");
};

/**
 * Pairs a `RunnerProcessHandle` (Main side) with a live `RunnerRuntime` + `FakeAdapter`
 * running in-process over asynchronous message delivery, allowing deterministic crash
 * injection that simulates abrupt runner process exit without graceful teardown.
 */
const makePairedRunnerFactory = (hooks?: {
  readonly onSpawnedPgid?: (pgid: number) => void;
  readonly coalesceMillis?: number;
  readonly coalesceMaxBytes?: number;
  readonly onRunnerFrame?: (frame: unknown) => void;
}) => {
  let spawnCount = 0;
  let crashCurrent: (() => void) | undefined;

  const factory: RunnerProcessFactory = (): RunnerProcessHandle => {
    spawnCount += 1;
    let exited = false;
    const mainListeners = new Set<(message: unknown) => void>();
    const runnerListeners = new Set<(message: unknown) => void>();
    const runnerCloseListeners = new Set<() => void>();
    const exitListeners = new Set<(code: number | null) => void>();

    const runnerPort: RunnerPort = {
      send: (message) => {
        if (exited) {
          return;
        }
        hooks?.onRunnerFrame?.(message);
        queueMicrotask(() => {
          if (exited) {
            return;
          }
          for (const listener of mainListeners) {
            listener(message);
          }
        });
      },
      onMessage: (handler) => {
        runnerListeners.add(handler);
        return () => runnerListeners.delete(handler);
      },
      onClose: (handler) => {
        runnerCloseListeners.add(handler);
        return () => runnerCloseListeners.delete(handler);
      },
    };

    const simulateAbruptCrash = () => {
      if (exited) {
        return;
      }
      exited = true;
      // Intentionally do NOT invoke runnerCloseListeners so we prove Main's PGID killer
      // (not just Runner's self-cleanup) reaps detached child process groups on hard crash!
      queueMicrotask(() => {
        for (const listener of exitListeners) {
          listener(137);
        }
      });
    };
    crashCurrent = simulateAbruptCrash;

    const fakeAdapter = makeFakeAdapter({
      provider: "claude-code",
      onChildSpawned: ({ pgid }) => hooks?.onSpawnedPgid?.(pgid),
      onSimulateCrash: () => simulateAbruptCrash(),
    });

    const runtime = startRunnerRuntime({
      port: runnerPort,
      registry: makeHarnessRegistry([fakeAdapter]),
      sessions: makeProviderSessions(),
      coalesceMillis: hooks?.coalesceMillis ?? 5,
      ...(hooks?.coalesceMaxBytes !== undefined
        ? { coalesceMaxBytes: hooks.coalesceMaxBytes }
        : {}),
    });

    return {
      send: (message) => {
        if (exited) {
          return;
        }
        queueMicrotask(() => {
          if (exited) {
            return;
          }
          for (const listener of runnerListeners) {
            listener(message);
          }
        });
      },
      onMessage: (handler) => {
        mainListeners.add(handler);
        return () => mainListeners.delete(handler);
      },
      onExit: (handler) => {
        exitListeners.add(handler);
        return () => exitListeners.delete(handler);
      },
      kill: () => {
        if (exited) {
          return;
        }
        exited = true;
        void runtime.stop();
        for (const listener of runnerCloseListeners) {
          listener();
        }
        for (const listener of exitListeners) {
          listener(0);
        }
      },
    };
  };

  return {
    factory,
    getSpawnCount: () => spawnCount,
    crashCurrent: () => crashCurrent?.(),
  };
};

describe("Stack A Chaos Acceptance & Runner Supervision", () => {
  it.effect(
    "survives window close, records approval before crash, reaps detached child PGID, and recovers cleanly on reopen",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const workDir = makeTempRoot();
        const spawnedPgids: Array<number> = [];
        const paired = makePairedRunnerFactory({
          onSpawnedPgid: (pgid) => spawnedPgids.push(pgid),
        });

        let originalChatId = "";
        let originalRunId = "";
        const approvalId = "appr-chaos-1";

        // --- App Session 1 ---
        yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          const supervisor = yield* RunnerSupervisor;
          yield* supervisor.start;
          assert.isTrue(yield* supervisor.waitUntilReady(3_000));

          const chat = yield* store.createChat(scope, { title: "Chaos Chat", workDir });
          originalChatId = chat.chatId;

          const { run } = yield* store.startRun(scope, {
            chatId: chat.chatId,
            clientRequestId: "req-chaos-1",
            prompt: "Run chaos scenario",
            target: baseTarget({
              fakeScenario: "approval_and_crash_after_delivery",
              fakeApprovalId: approvalId,
            }),
          });
          originalRunId = run.runId;

          const dispatched = yield* supervisor.dispatchRun(scope, {
            runId: run.runId,
            chatId: chat.chatId,
            prompt: "Run chaos scenario",
            workDir,
            inputsDir: null,
            attachments: [],
            target: run.target,
            providerSessionId: null,
            nativeSessionRef: null,
            resumeGeneration: 0,
          });
          assert.isTrue(dispatched);

          // Wait until chunks are committed and approval is pending in SQLite.
          const runPromise = Effect.runPromiseWith(yield* Effect.context());
          yield* Effect.promise(() =>
            waitFor(async () => {
              const appr = await runPromise(store.getApproval(scope, approvalId));
              return appr !== undefined && appr.status === "pending";
            }),
          );

          // Verify detached child process is genuinely alive and tracked by Main.
          assert.strictEqual(spawnedPgids.length, 1);
          const childPgid = spawnedPgids[0]!;
          assert.isTrue(isProcessGroupAlive(childPgid));
          assert.strictEqual(supervisor.activeRunCount(), 1);

          // Closing the window while run is active hides it even when macOS "Keep running" is OFF.
          assert.strictEqual(
            closeActionFor({
              onMac: true,
              keepRunning: false,
              hasActiveRuns: supervisor.activeRunCount() > 0,
              quitting: false,
              installingUpdate: false,
            }),
            "hide",
          );

          // User clicks Approve -> Main durably writes `decided` -> delivers to Runner ->
          // FakeAdapter crashes Runner immediately BEFORE ApprovalSettled.
          const decided = yield* supervisor.decideApproval(scope, {
            runId: run.runId,
            approvalId,
            decision: "approved",
            decisionNote: "proceed safely",
          });
          assert.strictEqual(decided.status, "decided");
          assert.strictEqual(decided.decision, "approved");

          // Wait for supervisor to detect crash, reap PGID, interrupt run, orphan approval, and respawn fresh epoch.
          yield* Effect.promise(() =>
            waitFor(async () => {
              const currentRun = await runPromise(store.getRun(scope, originalRunId));
              const currentAppr = await runPromise(store.getApproval(scope, approvalId));
              return (
                currentRun?.status === "interrupted" &&
                currentAppr?.status === "orphaned" &&
                supervisor.state().phase === "ready" &&
                supervisor.state().epoch >= 2
              );
            }, 6_000),
          );

          // Zero orphan child processes remain in OS!
          assert.isFalse(isProcessGroupAlive(childPgid));
          assert.strictEqual(supervisor.activeRunCount(), 0);
          // Zero duplicate runs created (never auto-restarts interrupted runs).
          assert.strictEqual((yield* store.listRunsForChat(scope, originalChatId)).length, 1);
        }).pipe(
          Effect.provide(
            RunnerSupervisor.layer({
              spawnRunner: paired.factory,
              baseBackoffMillis: 25,
              pgidKillGraceMillis: 200,
            }).pipe(Layer.provideMerge(StudioStore.layer({ storageRoot: root }))),
          ),
        );

        // --- App Session 2 (Reopen from disk) ---
        const pairedReopen = makePairedRunnerFactory();
        yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          const supervisor = yield* RunnerSupervisor;
          yield* supervisor.start;
          assert.isTrue(yield* supervisor.waitUntilReady(3_000));

          const messages = yield* store.listMessages(scope, originalChatId);
          assert.strictEqual(messages.length, 2);
          assert.strictEqual(messages[0]?.role, "user");
          assert.strictEqual(messages[1]?.role, "assistant");
          assert.strictEqual(messages[1]?.content, "Chunk one. Chunk two. ");

          const crashedRun = yield* store.getRun(scope, originalRunId);
          assert.strictEqual(crashedRun?.status, "interrupted");
          assert.strictEqual(crashedRun?.errorCode, "runner_crashed");

          const orphanedApproval = yield* store.getApproval(scope, approvalId);
          assert.strictEqual(orphanedApproval?.status, "orphaned");
          assert.strictEqual(orphanedApproval?.decision, "approved");
          assert.strictEqual(orphanedApproval?.decisionNote, "proceed safely");

          // Explicit user recovery run completes cleanly with recoveryOfRunId linked.
          const recovered = yield* store.startRun(scope, {
            chatId: originalChatId,
            clientRequestId: "req-chaos-recover",
            prompt: "Continue where we left off",
            target: baseTarget({ fakeScenario: "normal" }),
            recoveryOfRunId: originalRunId,
          });
          assert.strictEqual(recovered.run.recoveryOfRunId, originalRunId);

          const dispatched = yield* supervisor.dispatchRun(scope, {
            runId: recovered.run.runId,
            chatId: originalChatId,
            prompt: "Continue where we left off",
            workDir,
            inputsDir: null,
            attachments: [],
            target: recovered.run.target,
            providerSessionId: null,
            nativeSessionRef: null,
            resumeGeneration: 0,
          });
          assert.isTrue(dispatched);

          const runPromise = Effect.runPromiseWith(yield* Effect.context());
          yield* Effect.promise(() =>
            waitFor(
              async () =>
                (await runPromise(store.getRun(scope, recovered.run.runId)))?.status ===
                "completed",
            ),
          );

          const finalMessages = yield* store.listMessages(scope, originalChatId);
          assert.strictEqual(finalMessages[3]?.content, "Echo: Continue where we left off");
        }).pipe(
          Effect.provide(
            RunnerSupervisor.layer({
              spawnRunner: pairedReopen.factory,
              baseBackoffMillis: 25,
            }).pipe(Layer.provideMerge(StudioStore.layer({ storageRoot: root }))),
          ),
        );
      }),
  );

  it.effect(
    "fences new dispatches on suspend, probes liveness on resume, and interrupts dead runs",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const workDir = makeTempRoot();
        let spawnedPgid: number | undefined;
        const paired = makePairedRunnerFactory({
          onSpawnedPgid: (pgid) => {
            spawnedPgid = pgid;
          },
        });

        yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          const supervisor = yield* RunnerSupervisor;
          yield* supervisor.start;
          assert.isTrue(yield* supervisor.waitUntilReady(3_000));

          const chat = yield* store.createChat(scope, { title: "Sleep test", workDir });
          const { run } = yield* store.startRun(scope, {
            chatId: chat.chatId,
            clientRequestId: "req-sleep-1",
            prompt: "Stay running across sleep",
            target: baseTarget({ fakeScenario: "stall_for_cancel" }),
          });

          assert.isTrue(
            yield* supervisor.dispatchRun(scope, {
              runId: run.runId,
              chatId: chat.chatId,
              prompt: "Stay running across sleep",
              workDir,
              inputsDir: null,
              attachments: [],
              target: run.target,
              providerSessionId: null,
              nativeSessionRef: null,
              resumeGeneration: 0,
            }),
          );

          const runPromise = Effect.runPromiseWith(yield* Effect.context());
          yield* Effect.promise(() =>
            waitFor(
              async () =>
                spawnedPgid !== undefined &&
                (await runPromise(store.getRun(scope, run.runId)))?.status === "running",
            ),
          );

          // Suspend stamps suspendedAt and refuses new dispatches.
          yield* supervisor.onSuspend;
          assert.isTrue(supervisor.state().suspended);
          assert.isNotNull((yield* store.getRun(scope, run.runId))?.suspendedAt);

          const second = yield* store.startRun(scope, {
            chatId: chat.chatId,
            clientRequestId: "req-sleep-blocked",
            prompt: "Blocked while sleeping",
            target: baseTarget({ fakeScenario: "normal" }),
          });
          assert.isFalse(
            yield* supervisor.dispatchRun(scope, {
              runId: second.run.runId,
              chatId: chat.chatId,
              prompt: "Blocked while sleeping",
              workDir,
              inputsDir: null,
              attachments: [],
              target: second.run.target,
              providerSessionId: null,
              nativeSessionRef: null,
              resumeGeneration: 0,
            }),
          );

          // Resume probes liveness -> active run responds alive -> suspendedAt cleared!
          yield* supervisor.onResume;
          assert.isFalse(supervisor.state().suspended);
          assert.isNull((yield* store.getRun(scope, run.runId))?.suspendedAt);
          assert.strictEqual((yield* store.getRun(scope, run.runId))?.status, "running");

          // Second suspend where the detached child dies while asleep -> resume detects dead child
          // and marks the run interrupted with reason "sleep_stalled".
          yield* supervisor.onSuspend;
          assert.isDefined(spawnedPgid);
          const targetPgid = spawnedPgid;
          killProcessGroup(targetPgid, "SIGKILL");
          yield* Effect.promise(() => waitFor(() => !isProcessGroupAlive(targetPgid), 3_000));

          yield* supervisor.onResume;
          yield* Effect.promise(() =>
            waitFor(
              async () =>
                (await runPromise(store.getRun(scope, run.runId)))?.status === "interrupted",
            ),
          );
          const deadRun = yield* store.getRun(scope, run.runId);
          assert.strictEqual(deadRun?.errorCode, "sleep_stalled");
        }).pipe(
          Effect.provide(
            RunnerSupervisor.layer({
              spawnRunner: paired.factory,
              baseBackoffMillis: 20,
            }).pipe(Layer.provideMerge(StudioStore.layer({ storageRoot: root }))),
          ),
        );
      }),
  );

  it.effect(
    "trips circuit breaker after repeated crashes and recovers on resetCircuitBreaker",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        let exitsTriggered = 0;
        let shouldCrash = true;
        const healthy = makePairedRunnerFactory();

        const flakyFactory: RunnerProcessFactory = () => {
          if (!shouldCrash) {
            return healthy.factory();
          }
          const exitHandlers = new Set<(code: number | null) => void>();
          queueMicrotask(() => {
            exitsTriggered += 1;
            for (const h of exitHandlers) {
              h(1);
            }
          });
          return {
            send: () => {},
            onMessage: () => () => {},
            onExit: (h) => {
              exitHandlers.add(h);
              return () => exitHandlers.delete(h);
            },
            kill: () => {},
          };
        };

        yield* Effect.gen(function* () {
          const supervisor = yield* RunnerSupervisor;
          yield* supervisor.start;
          yield* Effect.promise(() =>
            waitFor(() => supervisor.state().phase === "circuit_open", 3_000),
          );
          assert.strictEqual(exitsTriggered, 3);
          assert.strictEqual(supervisor.state().phase, "circuit_open");

          // Flip to healthy runner and prove resetCircuitBreaker transitions cleanly to ready.
          shouldCrash = false;
          yield* supervisor.resetCircuitBreaker;
          assert.isTrue(yield* supervisor.waitUntilReady(3_000));
          assert.strictEqual(supervisor.state().phase, "ready");
        }).pipe(
          Effect.provide(
            RunnerSupervisor.layer({
              spawnRunner: flakyFactory,
              baseBackoffMillis: 10,
              maxBackoffMillis: 20,
              circuitBreakerMaxCrashes: 3,
              circuitBreakerWindowMillis: 10_000,
            }).pipe(Layer.provideMerge(StudioStore.layer({ storageRoot: root }))),
          ),
        );
      }),
  );

  it.effect("preserves FIFO TextDelta -> RunTerminal ordering under tight backpressure", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const workDir = makeTempRoot();
      const observedTags: Array<string> = [];
      const observedSeqs: Array<number> = [];
      const paired = makePairedRunnerFactory({
        coalesceMillis: 1,
        coalesceMaxBytes: 32,
        onRunnerFrame: (raw) => {
          if (typeof raw === "object" && raw !== null && "payload" in raw && "seq" in raw) {
            const payload = raw.payload;
            if (typeof payload === "object" && payload !== null && "_tag" in payload) {
              const tag = String(payload["_tag"]);
              if (tag === "TextDelta" || tag === "RunTerminal") {
                observedTags.push(tag);
                observedSeqs.push(Number(raw.seq));
              }
            }
          }
        },
      });

      yield* Effect.gen(function* () {
        const store = yield* StudioStore;
        const supervisor = yield* RunnerSupervisor;
        yield* supervisor.start;
        assert.isTrue(yield* supervisor.waitUntilReady(3_000));

        const chat = yield* store.createChat(scope, { title: "Backpressure FIFO", workDir });
        const longPrompt = "A".repeat(400);
        const { run } = yield* store.startRun(scope, {
          chatId: chat.chatId,
          clientRequestId: "req-fifo-1",
          prompt: longPrompt,
          target: baseTarget({ fakeScenario: "normal" }),
        });

        assert.isTrue(
          yield* supervisor.dispatchRun(scope, {
            runId: run.runId,
            chatId: chat.chatId,
            prompt: longPrompt,
            workDir,
            inputsDir: null,
            attachments: [],
            target: run.target,
            providerSessionId: null,
            nativeSessionRef: null,
            resumeGeneration: 0,
          }),
        );

        const runPromise = Effect.runPromiseWith(yield* Effect.context());
        yield* Effect.promise(() =>
          waitFor(
            async () => (await runPromise(store.getRun(scope, run.runId)))?.status === "completed",
          ),
        );

        // Multiple TextDelta frames must be chunked, queued under the 80-byte per-run cap,
        // and emitted strictly before RunTerminal with monotonically increasing wire seq.
        assert.isTrue(observedTags.filter((tag) => tag === "TextDelta").length >= 4);
        assert.strictEqual(observedTags.at(-1), "RunTerminal");
        for (let i = 1; i < observedSeqs.length; i += 1) {
          assert.isTrue((observedSeqs[i] ?? 0) > (observedSeqs[i - 1] ?? 0));
        }

        const messages = yield* store.listMessages(scope, chat.chatId);
        assert.lengthOf(messages, 2);
        assert.strictEqual(messages[1]?.content, `Echo: ${longPrompt}`);
      }).pipe(
        Effect.provide(
          RunnerSupervisor.layer({
            spawnRunner: paired.factory,
            baseBackoffMillis: 20,
            limits: {
              maxInFlightBytesPerRun: 80,
              maxInFlightBytesGlobal: 160,
              controlReserveBytes: 64,
            },
          }).pipe(Layer.provideMerge(StudioStore.layer({ storageRoot: root }))),
        ),
      );
    }),
  );

  it.effect(
    "delivers ChildExited and onExit when a fast child exits while awaiting ChildRegisteredAck",
    () =>
      Effect.gen(function* () {
        const workDir = makeTempRoot();
        const notifiedExits: Array<number> = [];
        const onExitCallbacks: Array<number> = [];

        const host = makeProcessHost({
          registerAndAwaitAck: async () => {
            // Delay ack long enough for `node -e ""` to exit before ack arrives.
            await new Promise((resolve) => setTimeout(resolve, 150));
          },
          notifyExited: (info) => {
            notifiedExits.push(info.pgid);
          },
        });

        const spawned = yield* host.spawnTracked({
          runId: "run-fast-exit",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          cwd: workDir,
          onExit: (info) => {
            onExitCallbacks.push(info.pgid);
          },
        });

        yield* Effect.promise(() => waitFor(() => notifiedExits.length === 1, 2_000));
        assert.deepStrictEqual(notifiedExits, [spawned.pgid]);
        assert.deepStrictEqual(onExitCallbacks, [spawned.pgid]);
        assert.isFalse(host.hasTrackedChildren("run-fast-exit"));
      }),
  );

  it("replies with matching epoch when Shutdown arrives before Initialize", async () => {
    const outbound: Array<unknown> = [];
    const listeners = new Set<(message: unknown) => void>();
    const port: RunnerPort = {
      send: (message) => outbound.push(message),
      onMessage: (handler) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      onClose: () => () => {},
    };

    const runtime = startRunnerRuntime({
      port,
      registry: makeHarnessRegistry([]),
      sessions: makeProviderSessions(),
    });

    // Send Shutdown with epoch 7 BEFORE sending Initialize.
    for (const listener of listeners) {
      listener({
        protocolVersion: 1,
        epoch: 7,
        seq: 1,
        payload: { _tag: "Shutdown", reason: "early_quit", graceMillis: 250 },
      });
    }

    await waitFor(() =>
      outbound.some(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          "epoch" in m &&
          m.epoch === 7 &&
          "payload" in m &&
          typeof m.payload === "object" &&
          m.payload !== null &&
          "_tag" in m.payload &&
          m.payload["_tag"] === "ShutdownComplete",
      ),
    );
    assert.isTrue(
      outbound.some(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          "epoch" in m &&
          m.epoch === 7 &&
          "payload" in m &&
          typeof m.payload === "object" &&
          m.payload !== null &&
          "_tag" in m.payload &&
          m.payload["_tag"] === "ShutdownComplete",
      ),
    );
    await runtime.stop();
  });

  it.effect(
    "classifies active runs as app_shutdown (never runner_crashed) on intentional shutdown",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        const workDir = makeTempRoot();
        const paired = makePairedRunnerFactory();

        yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          const supervisor = yield* RunnerSupervisor;
          yield* supervisor.start;
          assert.isTrue(yield* supervisor.waitUntilReady(3_000));

          const chat = yield* store.createChat(scope, {
            title: "Shutdown classification",
            workDir,
          });
          const { run } = yield* store.startRun(scope, {
            chatId: chat.chatId,
            clientRequestId: "req-shutdown-1",
            prompt: "Stall until app shutdown",
            target: baseTarget({ fakeScenario: "stall_for_cancel" }),
          });

          assert.isTrue(
            yield* supervisor.dispatchRun(scope, {
              runId: run.runId,
              chatId: chat.chatId,
              prompt: "Stall until app shutdown",
              workDir,
              inputsDir: null,
              attachments: [],
              target: run.target,
              providerSessionId: null,
              nativeSessionRef: null,
              resumeGeneration: 0,
            }),
          );

          const approvalChat = yield* store.createChat(scope, {
            title: "Approval shutdown classification",
            workDir,
          });
          const { run: approvalRun } = yield* store.startRun(scope, {
            chatId: approvalChat.chatId,
            clientRequestId: "req-shutdown-approval-1",
            prompt: "Wait on approval until app shutdown",
            target: baseTarget({
              fakeScenario: "approval_allow_and_complete",
              fakeApprovalId: "approval-shutdown-1",
            }),
          });
          assert.isTrue(
            yield* supervisor.dispatchRun(scope, {
              runId: approvalRun.runId,
              chatId: approvalChat.chatId,
              prompt: "Wait on approval until app shutdown",
              workDir,
              inputsDir: null,
              attachments: [],
              target: approvalRun.target,
              providerSessionId: null,
              nativeSessionRef: null,
              resumeGeneration: 0,
            }),
          );

          const runPromise = Effect.runPromiseWith(yield* Effect.context());
          yield* Effect.promise(() =>
            waitFor(
              async () =>
                (await runPromise(store.getRun(scope, run.runId)))?.status === "running" &&
                (await runPromise(store.getApproval(scope, "approval-shutdown-1")))?.status ===
                  "pending",
            ),
          );

          // Mismatched runId on decideApproval must fail WITHOUT mutating SQLite.
          const mismatch = yield* Effect.flip(
            supervisor.decideApproval(scope, {
              runId: run.runId,
              approvalId: "approval-shutdown-1",
              decision: "approved",
            }),
          );
          assert.strictEqual(mismatch["_tag"], "StudioNotFoundError");
          assert.strictEqual(
            (yield* store.getApproval(scope, "approval-shutdown-1"))?.status,
            "pending",
          );

          yield* supervisor.shutdown(1_000);
          const stored = yield* store.getRun(scope, run.runId);
          assert.strictEqual(stored?.status, "interrupted");
          assert.strictEqual(stored?.errorCode, "app_shutdown");

          const storedApprovalRun = yield* store.getRun(scope, approvalRun.runId);
          assert.strictEqual(storedApprovalRun?.status, "interrupted");
          assert.strictEqual(storedApprovalRun?.errorCode, "app_shutdown");
          assert.strictEqual(
            (yield* store.getApproval(scope, "approval-shutdown-1"))?.status,
            "orphaned",
          );
        }).pipe(
          Effect.provide(
            RunnerSupervisor.layer({
              spawnRunner: paired.factory,
              baseBackoffMillis: 20,
            }).pipe(Layer.provideMerge(StudioStore.layer({ storageRoot: root }))),
          ),
        );
      }),
  );

  it("coalesces TextDelta chunks by byte threshold and flushes immediately on boundaries", () => {
    const flushed: Array<{ runId: string; text: string }> = [];
    const coalescer = createTextCoalescer({
      maxMillis: 5_000,
      maxBytes: 10,
      onFlush: (runId, text) => flushed.push({ runId, text }),
    });

    coalescer.push("r1", "12345");
    assert.lengthOf(flushed, 0);
    coalescer.push("r1", "67890");
    assert.deepStrictEqual(flushed, [{ runId: "r1", text: "1234567890" }]);

    coalescer.push("r1", "tail");
    assert.lengthOf(flushed, 1);
    coalescer.flush("r1");
    assert.deepStrictEqual(flushed, [
      { runId: "r1", text: "1234567890" },
      { runId: "r1", text: "tail" },
    ]);
  });

  it("sanitizes child env, strips provider keys globally, parses delimited PATH, and guards PGIDs", () => {
    const merged = mergePathEntries([
      "/opt/homebrew/bin:/usr/local/bin",
      "/usr/local/bin:/usr/bin",
      ["/Users/test/.local/bin", "/opt/homebrew/bin"],
    ]);
    assert.strictEqual(merged, "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/Users/test/.local/bin");

    assert.strictEqual(
      extractDelimitedPath(
        "Welcome banner\n__ZEKE_PATH_START__/opt/homebrew/bin:/usr/bin__ZEKE_PATH_END__\nbye",
      ),
      "/opt/homebrew/bin:/usr/bin",
    );
    assert.isUndefined(extractDelimitedPath("no sentinel here"));

    assert.isFalse(isSafeTargetPgid(-1));
    assert.isFalse(isSafeTargetPgid(0));
    assert.isFalse(isSafeTargetPgid(1));
    assert.isFalse(isSafeTargetPgid(process.pid));
    assert.isTrue(isSafeTargetPgid(process.pid + 10));

    const env = buildSanitizedChildEnv({
      baseEnv: {
        HOME: "/Users/test",
        PATH: "/usr/bin:/bin",
        ELECTRON_RUN_AS_NODE: "1",
        UNRELATED_SECRET: "nope",
        OPENAI_API_KEY: "should-not-leak-globally",
        ANTHROPIC_API_KEY: "should-not-leak-globally",
        CLAUDE_CONFIG_DIR: "/Users/test/.claude",
      },
      extraEnv: {
        ELECTRON_RUN_AS_NODE: "1",
        CUSTOM_FLAG: "ok",
        PROVIDER_SCOPED_DIR: "/Users/test/.claude",
      },
      resolvedPath: "/opt/homebrew/bin:/usr/bin",
    });

    assert.isUndefined(env.ELECTRON_RUN_AS_NODE);
    assert.isUndefined(env.UNRELATED_SECRET);
    assert.isUndefined(env.OPENAI_API_KEY);
    assert.isUndefined(env.ANTHROPIC_API_KEY);
    assert.isUndefined(env.CLAUDE_CONFIG_DIR);
    assert.strictEqual(env.PROVIDER_SCOPED_DIR, "/Users/test/.claude");
    assert.strictEqual(env.CUSTOM_FLAG, "ok");
    assert.strictEqual(env.PATH, "/opt/homebrew/bin:/usr/bin");
  });
});
