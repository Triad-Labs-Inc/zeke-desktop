import { assert, describe, it } from "@effect/vitest";
import {
  type RunnerToMainEnvelope,
  studioRunnerProtocolVersion,
  type StudioScope,
} from "@zeke/shared";
import { Effect, Layer } from "effect";
import { afterEach } from "vitest";
import {
  type RunnerProcessFactory,
  type RunnerProcessHandle,
  RunnerSupervisor,
} from "../src/main/studio/RunnerSupervisor.ts";
import type { SupervisedStudioEvent } from "../src/main/studio/runnerSupervisorTypes.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { makeFakeAdapter, shouldEnableFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import {
  buildSanitizedChildEnv,
  isProcessGroupAlive,
  isSafeTargetPgid,
  killProcessGroup,
  makeProcessHost,
} from "../src/runner/ProcessHost.ts";
import { createTextCoalescer } from "../src/runner/textCoalescer.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeDirectRuntimeHarness,
  makePairedRunnerFactory,
  makeTempDir,
  startAndDispatchRun,
  waitFor,
  waitForEffect,
  withReadySupervisor,
} from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

const scope: StudioScope = { accountId: "acct-chaos", workspaceId: "ws-chaos" };

describe("Studio Runner Chaos & Supervision", () => {
  it.effect(
    "records approval before crash, reaps detached child PGID, compacts partial chunks, and recovers cleanly on reopen",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-chaos-");
        const workDir = makeTempDir("zeke-studio-chaos-work-");
        const spawnedPgids: Array<number> = [];
        const paired = makePairedRunnerFactory({
          onSpawnedPgid: (pgid) => spawnedPgids.push(pgid),
        });

        let originalChatId = "";
        let originalRunId = "";
        const approvalId = "appr-chaos-1";

        // --- App Session 1 ---
        yield* withReadySupervisor(
          root,
          { spawnRunner: paired.factory, baseBackoffMillis: 25, pgidKillGraceMillis: 200 },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const chat = yield* store.createChat(scope, { title: "Chaos Chat", workDir });
              originalChatId = chat.chatId;

              const { run, dispatched } = yield* startAndDispatchRun({
                scope,
                chatId: chat.chatId,
                clientRequestId: "req-chaos-1",
                prompt: "Run chaos scenario",
                workDir,
                target: makeBaseTarget({
                  fakeScenario: "approval_and_crash_after_delivery",
                  fakeApprovalId: approvalId,
                }),
              });
              originalRunId = run.runId;
              assert.isTrue(dispatched);

              yield* waitForEffect(() =>
                store
                  .getApproval(scope, approvalId)
                  .pipe(Effect.map((a) => a?.status === "pending")),
              );
              assert.strictEqual(spawnedPgids.length, 1);
              const childPgid = spawnedPgids[0];
              assert.isDefined(childPgid);
              assert.isTrue(isProcessGroupAlive(childPgid));
              assert.strictEqual(supervisor.activeRunCount(), 1);

              // Approve -> Main durably writes `decided` -> delivers to Runner -> FakeAdapter crashes BEFORE ApprovalSettled.
              const decided = yield* supervisor.decideApproval(scope, {
                runId: run.runId,
                approvalId,
                decision: "approved",
                decisionNote: "proceed safely",
              });
              assert.strictEqual(decided.status, "decided");
              assert.strictEqual(decided.decision, "approved");

              yield* waitForEffect(
                () =>
                  Effect.gen(function* () {
                    const currentRun = yield* store.getRun(scope, originalRunId);
                    const currentAppr = yield* store.getApproval(scope, approvalId);
                    return (
                      currentRun?.status === "interrupted" &&
                      currentAppr?.status === "orphaned" &&
                      supervisor.state().phase === "ready" &&
                      supervisor.state().epoch >= 2
                    );
                  }),
                6_000,
              );
              assert.isFalse(isProcessGroupAlive(childPgid));
              assert.strictEqual(supervisor.activeRunCount(), 0);
              assert.strictEqual((yield* store.listRuns(scope, originalChatId)).length, 1);
            }),
        );

        // --- App Session 2 (Reopen from disk) ---
        const pairedReopen = makePairedRunnerFactory();
        yield* withReadySupervisor(
          root,
          { spawnRunner: pairedReopen.factory, baseBackoffMillis: 25 },
          ({ store }) =>
            Effect.gen(function* () {
              const messages = yield* store.listMessages(scope, originalChatId);
              assert.strictEqual(messages.length, 2);
              assert.strictEqual(messages[0]?.role, "user");
              const assistantMsg = messages[1];
              assert.isDefined(assistantMsg);
              assert.strictEqual(assistantMsg.role, "assistant");
              assert.strictEqual(assistantMsg.content, "Chunk one. Chunk two. ");
              assert.isTrue(assistantMsg.finalized);
              assert.lengthOf(yield* store.getMessageChunks(scope, assistantMsg.messageId), 0);

              const crashedRun = yield* store.getRun(scope, originalRunId);
              assert.strictEqual(crashedRun?.status, "interrupted");
              assert.strictEqual(crashedRun?.errorCode, "runner_crashed");

              const orphanedApproval = yield* store.getApproval(scope, approvalId);
              assert.strictEqual(orphanedApproval?.status, "orphaned");
              assert.strictEqual(orphanedApproval?.decision, "approved");
              assert.strictEqual(orphanedApproval?.decisionNote, "proceed safely");

              const recovered = yield* startAndDispatchRun({
                scope,
                chatId: originalChatId,
                clientRequestId: "req-chaos-recover",
                prompt: "Continue where we left off",
                workDir,
                target: makeBaseTarget({ fakeScenario: "normal" }),
                recoveryOfRunId: originalRunId,
              });
              assert.strictEqual(recovered.run.recoveryOfRunId, originalRunId);
              assert.isTrue(recovered.dispatched);

              yield* waitForEffect(() =>
                store
                  .getRun(scope, recovered.run.runId)
                  .pipe(Effect.map((r) => r?.status === "completed")),
              );
              const finalMessages = yield* store.listMessages(scope, originalChatId);
              assert.strictEqual(finalMessages[3]?.content, "Echo: Continue where we left off");
            }),
        );
      }),
  );

  it.effect(
    "fences new dispatches on suspend, probes liveness on resume, and interrupts dead runs",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-sleep-");
        const workDir = makeTempDir("zeke-studio-sleep-work-");
        let spawnedPgid: number | undefined;
        const paired = makePairedRunnerFactory({
          onSpawnedPgid: (pgid) => {
            spawnedPgid = pgid;
          },
        });

        yield* withReadySupervisor(
          root,
          { spawnRunner: paired.factory, baseBackoffMillis: 20 },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const chat = yield* store.createChat(scope, { title: "Sleep test", workDir });
              const { run, dispatched } = yield* startAndDispatchRun({
                scope,
                chatId: chat.chatId,
                clientRequestId: "req-sleep-1",
                prompt: "Stay running across sleep",
                workDir,
                target: makeBaseTarget({ fakeScenario: "stall_for_cancel" }),
              });
              assert.isTrue(dispatched);

              yield* waitForEffect(() =>
                store
                  .getRun(scope, run.runId)
                  .pipe(Effect.map((r) => spawnedPgid !== undefined && r?.status === "running")),
              );

              yield* supervisor.onSuspend;
              assert.isTrue(supervisor.state().suspended);
              assert.isNotNull((yield* store.getRun(scope, run.runId))?.suspendedAt);

              const blocked = yield* startAndDispatchRun({
                scope,
                chatId: chat.chatId,
                clientRequestId: "req-sleep-blocked",
                prompt: "Blocked while sleeping",
                workDir,
                target: makeBaseTarget({ fakeScenario: "normal" }),
              });
              assert.isFalse(blocked.dispatched);

              yield* supervisor.onResume;
              assert.isFalse(supervisor.state().suspended);
              assert.isNull((yield* store.getRun(scope, run.runId))?.suspendedAt);
              assert.strictEqual((yield* store.getRun(scope, run.runId))?.status, "running");

              yield* supervisor.onSuspend;
              assert.isDefined(spawnedPgid);
              const targetPgid = spawnedPgid;
              killProcessGroup(targetPgid, "SIGKILL");
              yield* Effect.promise(() => waitFor(() => !isProcessGroupAlive(targetPgid), 3_000));

              yield* supervisor.onResume;
              yield* waitForEffect(() =>
                store.getRun(scope, run.runId).pipe(Effect.map((r) => r?.status === "interrupted")),
              );
              assert.strictEqual(
                (yield* store.getRun(scope, run.runId))?.errorCode,
                "sleep_stalled",
              );
            }),
        );
      }),
  );

  it.effect(
    "recovers after transient crashes, trips circuit breaker on repeated crashes, and recovers on resetCircuitBreaker",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-circuit-");
        let exitsTriggered = 0;
        let crashesRemaining = 2;
        const healthy = makePairedRunnerFactory();

        const flakyFactory: RunnerProcessFactory = () => {
          if (crashesRemaining <= 0) {
            return healthy.factory();
          }
          crashesRemaining -= 1;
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

        yield* withReadySupervisor(
          root,
          {
            spawnRunner: flakyFactory,
            baseBackoffMillis: 10,
            maxBackoffMillis: 20,
            circuitBreakerMaxCrashes: 3,
            circuitBreakerWindowMillis: 10_000,
          },
          ({ supervisor }) =>
            Effect.gen(function* () {
              assert.strictEqual(exitsTriggered, 2);
              assert.strictEqual(supervisor.state().phase, "ready");

              crashesRemaining = 1;
              healthy.crashCurrent();
              yield* Effect.promise(() =>
                waitFor(() => supervisor.state().phase === "circuit_open", 3_000),
              );
              assert.strictEqual(supervisor.state().phase, "circuit_open");

              crashesRemaining = 0;
              yield* supervisor.resetCircuitBreaker;
              assert.isTrue(yield* supervisor.waitUntilReady(3_000));
              assert.strictEqual(supervisor.state().phase, "ready");
            }),
        );
      }),
  );

  it.effect("preserves FIFO TextDelta -> RunTerminal ordering under tight backpressure", () =>
    Effect.gen(function* () {
      const root = makeTempDir("zeke-studio-fifo-");
      const workDir = makeTempDir("zeke-studio-fifo-work-");
      const observedTags: Array<string> = [];
      const observedSeqs: Array<number> = [];
      const paired = makePairedRunnerFactory({
        coalesceMillis: 1,
        coalesceMaxBytes: 32,
        onRunnerFrame: (frame) => {
          const tag = frame.payload["_tag"];
          if (tag === "TextDelta" || tag === "RunTerminal") {
            observedTags.push(tag);
            observedSeqs.push(frame.seq);
          }
        },
      });

      yield* withReadySupervisor(
        root,
        {
          spawnRunner: paired.factory,
          baseBackoffMillis: 20,
          limits: {
            maxInFlightBytesPerRun: 80,
            maxInFlightBytesGlobal: 160,
            controlReserveBytes: 64,
          },
        },
        ({ store }) =>
          Effect.gen(function* () {
            const chat = yield* store.createChat(scope, { title: "Backpressure FIFO", workDir });
            const longPrompt = "A".repeat(400);
            const { run, dispatched } = yield* startAndDispatchRun({
              scope,
              chatId: chat.chatId,
              clientRequestId: "req-fifo-1",
              prompt: longPrompt,
              workDir,
              target: makeBaseTarget({ fakeScenario: "normal" }),
            });
            assert.isTrue(dispatched);

            yield* waitForEffect(() =>
              store.getRun(scope, run.runId).pipe(Effect.map((r) => r?.status === "completed")),
            );
            assert.isTrue(observedTags.filter((tag) => tag === "TextDelta").length >= 4);
            assert.strictEqual(observedTags.at(-1), "RunTerminal");
            for (let i = 1; i < observedSeqs.length; i += 1) {
              assert.isTrue((observedSeqs[i] ?? 0) > (observedSeqs[i - 1] ?? 0));
            }
            const messages = yield* store.listMessages(scope, chat.chatId);
            assert.lengthOf(messages, 2);
            assert.strictEqual(messages[1]?.content, `Echo: ${longPrompt}`);
          }),
      );
    }),
  );

  it.effect(
    "rejects mismatched runId on decideApproval without mutating SQLite and interrupts active runs cleanly on shutdown",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-shut-");
        const workDir = makeTempDir("zeke-studio-shut-work-");
        const spawnedPgids: Array<number> = [];
        const paired = makePairedRunnerFactory({
          onSpawnedPgid: (pgid) => spawnedPgids.push(pgid),
        });

        yield* withReadySupervisor(
          root,
          { spawnRunner: paired.factory, baseBackoffMillis: 20 },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const chat = yield* store.createChat(scope, { title: "Shutdown test", workDir });
              const { run, dispatched: d1 } = yield* startAndDispatchRun({
                scope,
                chatId: chat.chatId,
                clientRequestId: "req-shut-1",
                prompt: "Stall until shutdown",
                workDir,
                target: makeBaseTarget({ fakeScenario: "stall_for_cancel" }),
              });
              const { run: approvalRun, dispatched: d2 } = yield* startAndDispatchRun({
                scope,
                chatId: chat.chatId,
                clientRequestId: "req-shut-2",
                prompt: "Wait on approval until app shutdown",
                workDir,
                target: makeBaseTarget({
                  fakeScenario: "approval_allow_and_complete",
                  fakeApprovalId: "approval-shutdown-1",
                }),
              });
              assert.isTrue(d1 && d2);

              yield* waitForEffect(() =>
                Effect.gen(function* () {
                  const r = yield* store.getRun(scope, run.runId);
                  const a = yield* store.getApproval(scope, "approval-shutdown-1");
                  return r?.status === "running" && a?.status === "pending";
                }),
              );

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
              assert.strictEqual((yield* store.getRun(scope, run.runId))?.status, "interrupted");
              assert.strictEqual(
                (yield* store.getRun(scope, run.runId))?.errorCode,
                "app_shutdown",
              );
              assert.strictEqual(
                (yield* store.getRun(scope, approvalRun.runId))?.errorCode,
                "app_shutdown",
              );
              assert.strictEqual(
                (yield* store.getApproval(scope, "approval-shutdown-1"))?.status,
                "orphaned",
              );
              for (const pgid of spawnedPgids) {
                assert.isFalse(isProcessGroupAlive(pgid));
              }
            }),
        );
      }),
  );

  it("keeps child tracked through escalateKillProcessGroup when registerAndAwaitAck rejects during shutdown", async () => {
    const workDir = makeTempDir("zeke-studio-ack-reject-");
    let rejectAck: ((err: Error) => void) | undefined;
    let registeredPgid: number | undefined;
    const host = makeProcessHost({
      registerAndAwaitAck: (info) =>
        new Promise<void>((_resolve, reject) => {
          registeredPgid = info.pgid;
          rejectAck = reject;
        }),
      notifyExited: () => {},
    });

    try {
      const spawnPromise = Effect.runPromise(
        Effect.flip(
          host.spawnTracked({
            runId: "run-ack-reject",
            command: process.execPath,
            args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
            cwd: workDir,
          }),
        ),
      );
      await waitFor(() => registeredPgid !== undefined, 2_000);
      const pgid = registeredPgid;
      assert.isDefined(pgid);
      await new Promise((resolve) => setTimeout(resolve, 80));

      rejectAck?.(new Error("runner_shutting_down"));
      await Promise.resolve();
      assert.isTrue(host.hasTrackedChildren("run-ack-reject"));

      await Effect.runPromise(host.terminateAll(500));
      assert.isFalse(isProcessGroupAlive(pgid));
      const spawnErr = await spawnPromise;
      assert.strictEqual(spawnErr["_tag"], "ProcessSpawnError");
      assert.isFalse(host.hasTrackedChildren("run-ack-reject"));
    } finally {
      await Effect.runPromise(host.terminateAll(500));
    }
  });

  it.effect("delivers ChildExited when a child exits before ChildRegisteredAck arrives", () =>
    Effect.gen(function* () {
      const workDir = makeTempDir("zeke-studio-fast-exit-");
      const fastExits: Array<number> = [];
      const fastCallbacks: Array<number> = [];
      const host = makeProcessHost({
        registerAndAwaitAck: async () => {
          await new Promise((resolve) => setTimeout(resolve, 120));
        },
        notifyExited: (info) => fastExits.push(info.pgid),
      });
      const fast = yield* host.spawnTracked({
        runId: "run-fast-exit",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        cwd: workDir,
        onExit: (info) => fastCallbacks.push(info.pgid),
      });
      yield* Effect.promise(() => waitFor(() => fastExits.length === 1, 2_000));
      assert.deepStrictEqual(fastExits, [fast.pgid]);
      assert.deepStrictEqual(fastCallbacks, [fast.pgid]);
      assert.isFalse(host.hasTrackedChildren("run-fast-exit"));
    }),
  );

  it("replies with matching epoch on early Shutdown before Initialize", async () => {
    const earlyShutdown = makeDirectRuntimeHarness({ adapters: [] });
    earlyShutdown.sendMain({ _tag: "Shutdown", reason: "early_exit", graceMillis: 200 }, 1, 7);
    await waitFor(() =>
      earlyShutdown.outbound.some((m) => m.epoch === 7 && m.payload["_tag"] === "ShutdownComplete"),
    );
    assert.isTrue(
      earlyShutdown.outbound.some((m) => m.epoch === 7 && m.payload["_tag"] === "ShutdownComplete"),
    );
    await earlyShutdown.runtime.stop();
  });

  it("coalesces text deltas up to maxBytes and flushes on boundary", () => {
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
    coalescer.flush("r1");
    assert.deepStrictEqual(flushed, [
      { runId: "r1", text: "1234567890" },
      { runId: "r1", text: "tail" },
    ]);
  });

  it("refuses unsafe PGIDs (including own PID and parent PID) and sanitizes child env", () => {
    assert.isFalse(isSafeTargetPgid(-1));
    assert.isFalse(isSafeTargetPgid(0));
    assert.isFalse(isSafeTargetPgid(1));
    assert.isFalse(isSafeTargetPgid(process.pid));
    assert.isFalse(isSafeTargetPgid(process.ppid));
    assert.isTrue(isSafeTargetPgid(Math.max(process.pid, process.ppid) + 10));

    const env = buildSanitizedChildEnv({
      baseEnv: {
        HOME: "/Users/test",
        PATH: "/usr/bin:/bin",
        ELECTRON_RUN_AS_NODE: "1",
        UNRELATED_SECRET: "nope",
        ANTHROPIC_API_KEY: "should-not-leak",
      },
      extraEnv: { ELECTRON_RUN_AS_NODE: "1", CUSTOM_FLAG: "ok" },
    });
    assert.isUndefined(env.ELECTRON_RUN_AS_NODE);
    assert.isUndefined(env.UNRELATED_SECRET);
    assert.isUndefined(env.ANTHROPIC_API_KEY);
    assert.strictEqual(env.CUSTOM_FLAG, "ok");
  });

  it("gates FakeAdapter fail-closed out of packaged, production, and ambiguous environments", () => {
    assert.isFalse(shouldEnableFakeAdapter({}));
    assert.isFalse(shouldEnableFakeAdapter({ ZEKE_STUDIO_ENABLE_FAKE_ADAPTER: "1" }));
    assert.isFalse(
      shouldEnableFakeAdapter({ ZEKE_STUDIO_ENABLE_FAKE_ADAPTER: "1", NODE_ENV: "development" }),
    );
    assert.isFalse(
      shouldEnableFakeAdapter({
        ZEKE_STUDIO_ENABLE_FAKE_ADAPTER: "1",
        NODE_ENV: "production",
        ZEKE_APP_IS_PACKAGED: "0",
      }),
    );
    assert.isFalse(
      shouldEnableFakeAdapter({
        ZEKE_STUDIO_ENABLE_FAKE_ADAPTER: "1",
        NODE_ENV: "development",
        ZEKE_APP_IS_PACKAGED: "1",
      }),
    );
    assert.isTrue(
      shouldEnableFakeAdapter({
        ZEKE_STUDIO_ENABLE_FAKE_ADAPTER: "1",
        ZEKE_APP_IS_PACKAGED: "0",
      }),
    );
    assert.isTrue(
      shouldEnableFakeAdapter({ ZEKE_STUDIO_ENABLE_FAKE_ADAPTER: "1", NODE_ENV: "test" }),
    );
  });

  it.effect(
    "handles synchronous spawnRunner throws with backoff, trips circuit_open, and recovers via resetCircuitBreaker",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-spawn-throw-");
        let spawnAttempts = 0;
        let allowSpawn = false;
        const paired = makePairedRunnerFactory();

        const storeLayer = StudioStore.layer({ storageRoot: root });
        const supervisorLayer = RunnerSupervisor.layer({
          spawnRunner: () => {
            spawnAttempts += 1;
            if (!allowSpawn) {
              throw new Error("simulated utilityProcess.fork failure");
            }
            return paired.factory();
          },
          circuitBreakerMaxCrashes: 3,
          circuitBreakerWindowMillis: 10_000,
          baseBackoffMillis: 10,
          maxBackoffMillis: 25,
        }).pipe(Layer.provide(storeLayer));

        yield* Effect.gen(function* () {
          const supervisor = yield* RunnerSupervisor;
          yield* supervisor.start;

          // Backoff retries until 3 sync spawn failures trip the circuit breaker (never wedging in "starting").
          yield* waitForEffect(
            () => Effect.sync(() => supervisor.state().phase === "circuit_open"),
            3_000,
          );
          assert.isAtLeast(spawnAttempts, 3);
          assert.isFalse(yield* supervisor.waitUntilReady(50));

          // Once spawn recovers, resetCircuitBreaker brings the runner cleanly to "ready".
          allowSpawn = true;
          yield* supervisor.resetCircuitBreaker;
          assert.isTrue(yield* supervisor.waitUntilReady(2_000));
          const recovered = supervisor.state();
          assert.strictEqual(recovered.phase, "ready");
          yield* supervisor.shutdown(200);
        }).pipe(Effect.provide(Layer.merge(storeLayer, supervisorLayer)));
      }),
  );

  it.effect(
    "forces hung adapters out of cancelling to cancelled within bounded time and blocks late emissions",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-hung-cancel-");
        const workDir = makeTempDir("zeke-studio-hung-cancel-work-");
        let leakedEmitter: Parameters<HarnessAdapter["startRun"]>[0]["emitter"] | undefined;
        const hungAdapter: HarnessAdapter = {
          ...makeFakeAdapter({ provider: "claude-code" }),
          startRun: async (input) => {
            leakedEmitter = input.emitter;
            input.emitter.emitStarted();
            input.emitter.emitTextDelta("Before hang");
            return {
              cancel: async () => {
                // Intentionally ignore cancel and never settle done or emit terminal.
              },
              done: new Promise<void>(() => {}),
            };
          },
        };
        const paired = makePairedRunnerFactory({
          adapters: () => [hungAdapter],
          cancelSettleTimeoutMillis: 40,
        });

        yield* withReadySupervisor(
          root,
          { spawnRunner: paired.factory, baseBackoffMillis: 20 },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const chat = yield* store.createChat(scope, { title: "Hung cancel", workDir });
              const { run, dispatched } = yield* startAndDispatchRun({
                scope,
                chatId: chat.chatId,
                clientRequestId: "req-hung-cancel-1",
                prompt: "Hello",
                workDir,
              });
              assert.isTrue(dispatched);
              yield* waitForEffect(() =>
                store.getRun(scope, run.runId).pipe(Effect.map((r) => r?.status === "running")),
              );

              yield* supervisor.cancelRun(run.runId, "user_cancelled");
              yield* waitForEffect(
                () =>
                  store.getRun(scope, run.runId).pipe(Effect.map((r) => r?.status === "cancelled")),
                3_000,
              );
              assert.strictEqual(supervisor.activeRunCount(), 0);

              // Stray emissions from the hung adapter after forced cancellation must be blocked.
              leakedEmitter?.emitTextDelta(" LATE_GARBAGE");
              leakedEmitter?.emitTerminal({ status: "completed" });
              yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 40)));
              assert.strictEqual((yield* store.getRun(scope, run.runId))?.status, "cancelled");
              assert.strictEqual(
                (yield* store.listMessages(scope, chat.chatId))[1]?.content,
                "Before hang",
              );
            }),
        );
      }),
  );

  it.effect(
    "fences isActive, drains in-flight document ops before runner_crashed, and skips queued stale-epoch doc ops",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-docop-crash-");
        const workDir = makeTempDir("zeke-studio-docop-crash-work-");

        let emitMessageToMain: ((msg: RunnerToMainEnvelope) => void) | undefined;
        let emitExitToMain: ((code: number | null) => void) | undefined;
        let currentEpoch = 0;

        const spawnControlledRunner: RunnerProcessFactory = () => {
          const spawnIdx = ++currentEpoch;
          const msgListeners = new Set<(msg: unknown) => void>();
          const exitListeners = new Set<(code: number | null) => void>();
          const deliver = (msg: RunnerToMainEnvelope) => {
            for (const fn of msgListeners) {
              fn(msg);
            }
          };
          const handle: RunnerProcessHandle = {
            send: (raw: unknown) => {
              if (
                typeof raw === "object" &&
                raw !== null &&
                "epoch" in raw &&
                typeof raw.epoch === "number" &&
                "payload" in raw &&
                typeof raw.payload === "object" &&
                raw.payload !== null &&
                "_tag" in raw.payload &&
                raw.payload["_tag"] === "Initialize"
              ) {
                const initEpoch = raw.epoch;
                queueMicrotask(() => {
                  deliver({
                    protocolVersion: studioRunnerProtocolVersion,
                    epoch: initEpoch,
                    seq: 1,
                    payload: { _tag: "Ready" },
                  });
                });
              }
            },
            onMessage: (listener) => {
              msgListeners.add(listener);
              if (spawnIdx === 1) {
                emitMessageToMain = deliver;
              }
              return () => {
                msgListeners.delete(listener);
              };
            },
            onExit: (listener) => {
              exitListeners.add(listener);
              if (spawnIdx === 1) {
                emitExitToMain = (code) => {
                  for (const fn of exitListeners) {
                    fn(code);
                  }
                };
              }
              return () => {
                exitListeners.delete(listener);
              };
            },
            kill: () => undefined,
          };
          queueMicrotask(() => {
            deliver({
              protocolVersion: studioRunnerProtocolVersion,
              epoch: 0,
              seq: 0,
              payload: { _tag: "Hello", runnerPid: 77_000 + spawnIdx },
            });
          });
          return handle;
        };

        yield* withReadySupervisor(
          root,
          { spawnRunner: spawnControlledRunner, baseBackoffMillis: 2_000 },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const eventsOrder: Array<string> = [];
              const crashedEvents: Array<
                Extract<SupervisedStudioEvent, { readonly kind: "runner_crashed" }>
              > = [];
              const seenOpKinds: Array<string> = [];
              let capturedIsActive: (() => boolean) | undefined;
              let resolveInFlightOp: (() => void) | undefined;
              let resolveOpStarted: (() => void) | undefined;
              const opStartedPromise = new Promise<void>((resolve) => {
                resolveOpStarted = resolve;
              });
              const inFlightGate = new Promise<void>((resolve) => {
                resolveInFlightOp = resolve;
              });

              const unsub = supervisor.subscribe((ev) => {
                if (ev.kind === "runner_crashed") {
                  eventsOrder.push("runner_crashed");
                  crashedEvents.push(ev);
                }
              });

              assert.isDefined(supervisor.setDocumentOpHandler);
              supervisor.setDocumentOpHandler?.((args) =>
                Effect.gen(function* () {
                  const tag =
                    typeof args.request === "object" &&
                    args.request !== null &&
                    "tag" in args.request &&
                    typeof args.request.tag === "string"
                      ? args.request.tag
                      : "unknown";
                  seenOpKinds.push(tag);
                  if (tag === "in_flight") {
                    capturedIsActive = args.isActive;
                    assert.isTrue(args.isActive?.() === true);
                    eventsOrder.push("in_flight_started");
                    resolveOpStarted?.();
                    yield* Effect.promise(() => inFlightGate);
                    assert.isFalse(args.isActive?.() === true);
                    eventsOrder.push("in_flight_drained");
                  }
                  return {
                    ok: false as const,
                    error: "storage_error" as const,
                    message: "cancelled on crash",
                  };
                }),
              );

              try {
                const chat = yield* store.createChat(scope, { title: "DocOp Crash", workDir });
                const { run, dispatched } = yield* startAndDispatchRun({
                  scope,
                  chatId: chat.chatId,
                  clientRequestId: "req-docop-crash-1",
                  prompt: "Run doc op",
                  workDir,
                });
                assert.isTrue(dispatched);
                const runEpoch = supervisor.state().epoch;
                assert.strictEqual(runEpoch, 1);

                const nowIso = new Date().toISOString();
                emitMessageToMain?.({
                  protocolVersion: studioRunnerProtocolVersion,
                  epoch: runEpoch,
                  seq: 2,
                  payload: { _tag: "RunStarted", runId: run.runId, startedAt: nowIso },
                });
                emitMessageToMain?.({
                  protocolVersion: studioRunnerProtocolVersion,
                  epoch: runEpoch,
                  seq: 3,
                  payload: {
                    _tag: "document_op_request",
                    requestId: "doc-op-in-flight",
                    runId: run.runId,
                    request: { tag: "in_flight" },
                  },
                });
                yield* Effect.promise(() => opStartedPromise);
                const checkInFlightActive = capturedIsActive;
                assert.isDefined(checkInFlightActive);
                if (checkInFlightActive === undefined) {
                  return;
                }
                assert.isTrue(checkInFlightActive());

                // Queue a TextDelta + second doc_op_request in commitChain and crash synchronously
                // before commitChain reaches the queued stale-epoch doc_op_request.
                emitMessageToMain?.({
                  protocolVersion: studioRunnerProtocolVersion,
                  epoch: runEpoch,
                  seq: 4,
                  payload: {
                    _tag: "TextDelta",
                    runId: run.runId,
                    delta: "Before crash",
                    createdAt: nowIso,
                  },
                });
                emitMessageToMain?.({
                  protocolVersion: studioRunnerProtocolVersion,
                  epoch: runEpoch,
                  seq: 5,
                  payload: {
                    _tag: "document_op_request",
                    requestId: "doc-op-queued-stale",
                    runId: run.runId,
                    request: { tag: "queued_stale" },
                  },
                });
                emitExitToMain?.(1);

                // 1. Epoch advanced synchronously on crash -> isActive() immediately flips to false.
                assert.isFalse(checkInFlightActive());

                // 2. While in-flight doc op is blocked, recoverDeadEpoch MUST NOT release runner_crashed.
                yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 60)));
                assert.lengthOf(crashedEvents, 0);
                assert.deepStrictEqual(seenOpKinds, ["in_flight"]);

                // 3. Releasing the in-flight doc op allows recoverDeadEpoch to finish and emit runner_crashed.
                resolveInFlightOp?.();
                yield* waitForEffect(() => Effect.sync(() => crashedEvents.length === 1), 3_000);

                assert.deepStrictEqual(eventsOrder, [
                  "in_flight_started",
                  "in_flight_drained",
                  "runner_crashed",
                ]);
                assert.deepStrictEqual(crashedEvents[0]?.interruptedRunIds, [run.runId]);
                assert.deepStrictEqual(seenOpKinds, ["in_flight"]);
              } finally {
                unsub();
              }
            }),
        );
      }),
  );
});
