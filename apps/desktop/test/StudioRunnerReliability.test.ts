import { assert, describe, it } from "@effect/vitest";
import {
  MainToRunnerEnvelope,
  RunnerToMainEnvelope,
  type RunTarget,
  type StudioScope,
} from "@zeke/shared";
import { Effect, Layer, Schema } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import {
  type RunnerProcessFactory,
  type RunnerProcessHandle,
  RunnerSupervisor,
} from "../src/main/studio/RunnerSupervisor.ts";
import {
  StudioStore,
  StudioStoreIOError,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import {
  type HarnessAdapter,
  makeHarnessRegistry,
  makeProviderSessions,
} from "../src/runner/HarnessAdapter.ts";
import { isProcessGroupAlive, makeProcessHost } from "../src/runner/ProcessHost.ts";
import { type RunnerPort, startRunnerRuntime } from "../src/runner/RunnerRuntime.ts";

const tempFolders: Array<string> = [];

const makeTempDir = () => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-studio-rel-"));
  tempFolders.push(folder);
  return folder;
};

afterEach(() => {
  while (tempFolders.length > 0) {
    rmSync(tempFolders.pop()!, { recursive: true, force: true });
  }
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

const scope: StudioScope = { accountId: "acct-rel", workspaceId: "ws-rel" };

const baseTarget: RunTarget = {
  providerInstanceId: "claude-code:rel",
  provider: "claude-code",
  model: "rel-model-v1",
  options: { permissionMode: "supervised" },
};

describe("Studio Runner Reliability & Durability Invariants", () => {
  it.effect(
    "reaps SIGTERM-ignoring surviving grandchild workers in the same process group before emitting ChildExited",
    () =>
      Effect.gen(function* () {
        const workDir = makeTempDir();
        const exitedPgids: Array<number> = [];
        const onExitPgids: Array<number> = [];

        const host = makeProcessHost({
          registerAndAwaitAck: async () => {},
          notifyExited: (info) => exitedPgids.push(info.pgid),
        });

        yield* Effect.gen(function* () {
          // Parent spawns a SIGTERM-ignoring sleeping grandchild in the SAME process group and exits immediately.
          const workerCode = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
          const parentScript = [
            "const { spawn } = require('node:child_process');",
            `const worker = spawn(process.execPath, ['-e', ${JSON.stringify(workerCode)}], { detached: false, stdio: 'ignore' });`,
            "worker.unref();",
            "process.exit(0);",
          ].join(" ");

          const spawned = yield* host.spawnTracked({
            runId: "run-grandchild",
            command: process.execPath,
            args: ["-e", parentScript],
            cwd: workDir,
            onExit: (info) => onExitPgids.push(info.pgid),
          });

          yield* Effect.promise(() => waitFor(() => exitedPgids.length === 1, 4_000));
          assert.deepStrictEqual(exitedPgids, [spawned.pgid]);
          assert.deepStrictEqual(onExitPgids, [spawned.pgid]);
          // SIGTERM-ignoring grandchild worker MUST be SIGKILLed and settled before ChildExited fires.
          assert.isFalse(isProcessGroupAlive(spawned.pgid));
          assert.isFalse(host.hasTrackedChildren("run-grandchild"));
        }).pipe(Effect.ensuring(host.terminateAll(500)));
      }),
  );

  it.effect(
    "bounds unresponsive native interrupt hooks within graceMillis and still escalates to OS kill",
    () =>
      Effect.gen(function* () {
        const workDir = makeTempDir();
        const host = makeProcessHost({
          registerAndAwaitAck: async () => {},
          notifyExited: () => {},
        });

        yield* Effect.gen(function* () {
          const spawned = yield* host.spawnTracked({
            runId: "run-hung-interrupt",
            command: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000);"],
            cwd: workDir,
          });
          assert.isTrue(isProcessGroupAlive(spawned.pgid));

          // Register a native interrupt hook that hangs forever.
          host.registerNativeInterrupt("run-hung-interrupt", () => new Promise<void>(() => {}));

          const startedAt = Date.now();
          yield* host.terminateRun("run-hung-interrupt", 300, "user_stop");
          const elapsedMs = Date.now() - startedAt;

          assert.isTrue(elapsedMs < 1_500);
          assert.isFalse(isProcessGroupAlive(spawned.pgid));
        }).pipe(Effect.ensuring(host.terminateAll(500)));
      }),
  );

  it.effect(
    "never emits premature Ack on transient TextDelta/ApprovalRequested/RunTerminal failures and retries end-to-end",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir();
        const workDir = makeTempDir();

        let failChunk1Once = true;
        let failChunk2Once = true;
        let failApprovalTransitionOnce = true;
        let failTerminalOnce = true;

        const ackedSeqs: Array<number> = [];
        const decodeMainEnvelope = Schema.decodeUnknownSync(MainToRunnerEnvelope);

        // Fault-injected StudioStore wrapping a real SQLite StudioStore layer.
        const faultStoreLayer = Layer.effect(
          StudioStore,
          Effect.gen(function* () {
            const real = yield* StudioStore;
            const wrapped: StudioStoreService = {
              ...real,
              appendMessageChunk: (s, input) => {
                if (input.delta === "PART1-" && failChunk1Once) {
                  failChunk1Once = false;
                  return Effect.fail(
                    new StudioStoreIOError({
                      dbPath: root,
                      operation: "appendMessageChunk",
                      code: "SQLITE_BUSY",
                    }),
                  );
                }
                if (input.delta === "PART2" && failChunk2Once) {
                  failChunk2Once = false;
                  return Effect.fail(
                    new StudioStoreIOError({
                      dbPath: root,
                      operation: "appendMessageChunk",
                      code: "SQLITE_BUSY",
                    }),
                  );
                }
                return real.appendMessageChunk(s, input);
              },
              transitionRun: (s, input) => {
                if (input.to === "waiting_approval" && failApprovalTransitionOnce) {
                  failApprovalTransitionOnce = false;
                  return Effect.fail(
                    new StudioStoreIOError({
                      dbPath: root,
                      operation: "transitionRun",
                      code: "SQLITE_BUSY",
                    }),
                  );
                }
                if (input.to === "completed" && failTerminalOnce) {
                  failTerminalOnce = false;
                  return Effect.fail(
                    new StudioStoreIOError({
                      dbPath: root,
                      operation: "transitionRun",
                      code: "SQLITE_BUSY",
                    }),
                  );
                }
                return real.transitionRun(s, input);
              },
            };
            return wrapped;
          }),
        ).pipe(Layer.provide(StudioStore.layer({ storageRoot: root })));

        // Direct scripted runner process handle so we control exact seq numbers & observe every Ack.
        const mainListeners = new Set<(raw: unknown) => void>();
        let sendToMain: ((msg: RunnerToMainEnvelope) => void) | undefined;
        let currentEpoch = 0;
        const emitFromRunner = (seq: number, payload: RunnerToMainEnvelope["payload"]) => {
          sendToMain?.({ protocolVersion: 1, epoch: currentEpoch, seq, payload });
        };

        const scriptedFactory: RunnerProcessFactory = (): RunnerProcessHandle => {
          sendToMain = (msg) => {
            for (const listener of mainListeners) {
              listener(msg);
            }
          };
          queueMicrotask(() => {
            sendToMain?.({
              protocolVersion: 1,
              epoch: 0,
              seq: 0,
              payload: { _tag: "Hello", runnerPid: process.pid },
            });
          });
          return {
            send: (raw) => {
              const env = decodeMainEnvelope(raw);
              if (env.payload["_tag"] === "Initialize") {
                currentEpoch = env.epoch;
                sendToMain?.({
                  protocolVersion: 1,
                  epoch: currentEpoch,
                  seq: 1,
                  payload: { _tag: "Ready" },
                });
              } else if (env.payload["_tag"] === "Ack") {
                ackedSeqs.push(env.payload.ackedSeq);
              }
            },
            onMessage: (handler) => {
              mainListeners.add(handler);
              return () => mainListeners.delete(handler);
            },
            onExit: () => () => {},
            kill: () => {},
          };
        };

        yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          const supervisor = yield* RunnerSupervisor;
          yield* supervisor.start;
          assert.isTrue(yield* supervisor.waitUntilReady(3_000));

          const chat = yield* store.createChat(scope, { title: "Fault injection", workDir });
          const { run } = yield* store.startRun(scope, {
            chatId: chat.chatId,
            clientRequestId: "req-fault-1",
            prompt: "Verify durable acks",
            target: baseTarget,
          });
          assert.isTrue(
            yield* supervisor.dispatchRun(scope, {
              runId: run.runId,
              chatId: chat.chatId,
              prompt: "Verify durable acks",
              workDir,
              inputsDir: null,
              attachments: [],
              target: run.target,
              providerSessionId: null,
              nativeSessionRef: null,
              resumeGeneration: 0,
            }),
          );

          const now = "2026-01-01T00:00:00.000Z";
          emitFromRunner(2, { _tag: "RunStarted", runId: run.runId, startedAt: now });
          // seq 3 fails once on PART1-.
          emitFromRunner(3, {
            _tag: "TextDelta",
            runId: run.runId,
            delta: "PART1-",
            createdAt: now,
          });
          // seq 4 arrives: flushes seq 3 (now succeeds!) while seq 4 itself fails once on PART2.
          // Ack MUST advance to 3 (NOT 4!) until seq 4 actually commits on timer retry.
          emitFromRunner(4, {
            _tag: "TextDelta",
            runId: run.runId,
            delta: "PART2",
            createdAt: now,
          });
          // seq 5: ApprovalRequested fails once on transitionRun AFTER createApproval commits ->
          // retry MUST succeed idempotently without SQLITE_CONSTRAINT_PRIMARYKEY!
          emitFromRunner(5, {
            _tag: "ApprovalRequested",
            runId: run.runId,
            approvalId: "appr-idempotent-1",
            kind: "file_write",
            title: "Run check",
            plainSummary: "Check status",
            technicalDetails: null,
            targetPath: null,
            requestedAt: now,
          });

          // Wait until seq 5 commits via timer-driven retries (proving idempotent ApprovalRequested
          // retry AND proving Ack stepped through 3 before 5, never prematurely emitting 4 before 4 committed).
          yield* Effect.promise(() => waitFor(() => ackedSeqs.includes(5), 4_000));
          assert.include(ackedSeqs, 3);
          assert.strictEqual((yield* store.getRun(scope, run.runId))?.status, "waiting_approval");

          // Settle approval and move run back to running, then send RunTerminal("completed") which fails once.
          yield* supervisor.decideApproval(scope, {
            runId: run.runId,
            approvalId: "appr-idempotent-1",
            decision: "approved",
          });
          emitFromRunner(6, {
            _tag: "ApprovalSettled",
            runId: run.runId,
            approvalId: "appr-idempotent-1",
            settledAt: "2026-01-01T00:00:01.000Z",
          });
          // seq 7: RunTerminal fails once on transitionRun -> run MUST stay in activeRuns until retry commits!
          emitFromRunner(7, {
            _tag: "RunTerminal",
            runId: run.runId,
            status: "completed",
            errorCode: null,
            errorMessage: null,
            finishedAt: "2026-01-01T00:00:02.000Z",
          });

          yield* Effect.promise(() => waitFor(() => ackedSeqs.includes(7), 4_000));

          assert.strictEqual(ackedSeqs.at(-1), 7);
          assert.strictEqual(supervisor.activeRunCount(), 0);

          const storedRun = yield* store.getRun(scope, run.runId);
          assert.strictEqual(storedRun?.status, "completed");

          const messages = yield* store.listMessages(scope, chat.chatId);
          assert.strictEqual(messages[1]?.content, "PART1-PART2");

          const approval = yield* store.getApproval(scope, "appr-idempotent-1");
          assert.strictEqual(approval?.status, "settled");
        }).pipe(
          Effect.provide(
            RunnerSupervisor.layer({
              spawnRunner: scriptedFactory,
              baseBackoffMillis: 20,
            }).pipe(Layer.provideMerge(faultStoreLayer)),
          ),
        );
      }),
  );

  it.effect(
    "revisits a dead run deferred during wake once its pending TextDelta retries succeed",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir();
        const workDir = makeTempDir();
        let blockChunks = true;
        const mainListeners = new Set<(raw: unknown) => void>();
        let sendToMain: ((msg: RunnerToMainEnvelope) => void) | undefined;
        let currentEpoch = 0;
        let nextSeq = 0;
        const allocSeq = () => {
          nextSeq += 1;
          return nextSeq;
        };
        const decodeMainEnvelope = Schema.decodeUnknownSync(MainToRunnerEnvelope);

        const faultStoreLayer = Layer.effect(
          StudioStore,
          Effect.gen(function* () {
            const real = yield* StudioStore;
            const wrapped: StudioStoreService = {
              ...real,
              appendMessageChunk: (s, input) => {
                if (blockChunks) {
                  return Effect.fail(
                    new StudioStoreIOError({
                      dbPath: root,
                      operation: "appendMessageChunk",
                      code: "SQLITE_BUSY",
                    }),
                  );
                }
                return real.appendMessageChunk(s, input);
              },
            };
            return wrapped;
          }),
        ).pipe(Layer.provide(StudioStore.layer({ storageRoot: root })));

        const scriptedFactory: RunnerProcessFactory = (): RunnerProcessHandle => {
          sendToMain = (msg) => {
            for (const listener of mainListeners) {
              listener(msg);
            }
          };
          queueMicrotask(() => {
            sendToMain?.({
              protocolVersion: 1,
              epoch: 0,
              seq: 0,
              payload: { _tag: "Hello", runnerPid: process.pid },
            });
          });
          return {
            send: (raw) => {
              const env = decodeMainEnvelope(raw);
              if (env.payload["_tag"] === "Initialize") {
                currentEpoch = env.epoch;
                sendToMain?.({
                  protocolVersion: 1,
                  epoch: currentEpoch,
                  seq: allocSeq(),
                  payload: { _tag: "Ready" },
                });
              } else if (env.payload["_tag"] === "ProbeLiveness") {
                // Report all runs dead on wake.
                sendToMain?.({
                  protocolVersion: 1,
                  epoch: currentEpoch,
                  seq: allocSeq(),
                  payload: {
                    _tag: "LivenessReport",
                    probeId: env.payload.probeId,
                    aliveRunIds: [],
                    deadRunIds: [...env.payload.runIds],
                  },
                });
              }
            },
            onMessage: (handler) => {
              mainListeners.add(handler);
              return () => mainListeners.delete(handler);
            },
            onExit: () => () => {},
            kill: () => {},
          };
        };

        yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          const supervisor = yield* RunnerSupervisor;
          yield* supervisor.start;
          assert.isTrue(yield* supervisor.waitUntilReady(3_000));

          const chat = yield* store.createChat(scope, { title: "Deferred wake", workDir });
          const { run } = yield* store.startRun(scope, {
            chatId: chat.chatId,
            clientRequestId: "req-deferred-wake-1",
            prompt: "Sleep with failed text",
            target: baseTarget,
          });
          assert.isTrue(
            yield* supervisor.dispatchRun(scope, {
              runId: run.runId,
              chatId: chat.chatId,
              prompt: "Sleep with failed text",
              workDir,
              inputsDir: null,
              attachments: [],
              target: run.target,
              providerSessionId: null,
              nativeSessionRef: null,
              resumeGeneration: 0,
            }),
          );

          const now = "2026-01-01T00:00:00.000Z";
          sendToMain?.({
            protocolVersion: 1,
            epoch: currentEpoch,
            seq: allocSeq(),
            payload: { _tag: "RunStarted", runId: run.runId, startedAt: now },
          });
          // TextDelta fails while SQLite is busy, keeping a pending retry entry for run.runId.
          sendToMain?.({
            protocolVersion: 1,
            epoch: currentEpoch,
            seq: allocSeq(),
            payload: {
              _tag: "TextDelta",
              runId: run.runId,
              delta: "Saved before wake",
              createdAt: now,
            },
          });

          const runPromise = Effect.runPromiseWith(yield* Effect.context());
          yield* Effect.promise(() =>
            waitFor(
              async () => (await runPromise(store.getRun(scope, run.runId)))?.status === "running",
            ),
          );

          // Sleep and wake while TextDelta is still failing -> onResume defers sleep_stalled.
          yield* supervisor.onSuspend;
          yield* supervisor.onResume;
          assert.strictEqual(supervisor.activeRunCount(), 1);

          // Unblock SQLite writes -> timer retry saves TextDelta AND revisits deferred dead run!
          blockChunks = false;
          yield* Effect.promise(() =>
            waitFor(
              async () =>
                (await runPromise(store.getRun(scope, run.runId)))?.status === "interrupted",
              4_000,
            ),
          );

          const finalRun = yield* store.getRun(scope, run.runId);
          assert.strictEqual(finalRun?.errorCode, "sleep_stalled");
          assert.strictEqual(supervisor.activeRunCount(), 0);
          const messages = yield* store.listMessages(scope, chat.chatId);
          assert.strictEqual(messages[1]?.content, "Saved before wake");
        }).pipe(
          Effect.provide(
            RunnerSupervisor.layer({
              spawnRunner: scriptedFactory,
              baseBackoffMillis: 20,
            }).pipe(Layer.provideMerge(faultStoreLayer)),
          ),
        );
      }),
  );

  it("drains queued TextDelta and completed RunTerminal before emitting ShutdownComplete", async () => {
    const outbound: Array<RunnerToMainEnvelope> = [];
    const mainToRunner = new Set<(message: unknown) => void>();

    const decodeEnvelope = Schema.decodeUnknownSync(RunnerToMainEnvelope);
    const port: RunnerPort = {
      send: (message) => {
        const env = decodeEnvelope(message);
        outbound.push(env);
        // Simulate Main slowly Acking each run-scoped frame so runQueues fill up.
        if (env.epoch === 1 && env.seq > 0) {
          setTimeout(() => {
            for (const listener of mainToRunner) {
              listener({
                protocolVersion: 1,
                epoch: 1,
                seq: env.seq,
                payload: { _tag: "Ack", ackedSeq: env.seq },
              });
            }
          }, 15);
        }
      },
      onMessage: (handler) => {
        mainToRunner.add(handler);
        return () => mainToRunner.delete(handler);
      },
      onClose: () => () => {},
    };

    const burstAdapter: HarnessAdapter = {
      kind: "fake",
      provider: "claude-code",
      probeCapability: async () => ({
        provider: "claude-code",
        status: "ready",
        binaryPath: process.execPath,
        version: "1.0.0",
        minimumVersion: "1.0.0",
        configDir: null,
        models: ["test-model"],
        authCommand: null,
        installCommand: null,
        detail: "test",
      }),
      retireSessions: async () => {},
      startRun: async (input) => {
        input.emitter.emitStarted();
        for (let i = 0; i < 6; i += 1) {
          input.emitter.emitTextDelta(`chunk-${i}-${"x".repeat(40)}|`);
        }
        input.emitter.emitTerminal({ status: "completed" });
        return { cancel: async () => {}, done: Promise.resolve() };
      },
    };

    const runtime = startRunnerRuntime({
      port,
      registry: makeHarnessRegistry([burstAdapter]),
      sessions: makeProviderSessions(),
      coalesceMillis: 1,
      coalesceMaxBytes: 48,
    });

    const sendToRunner = (payload: unknown, seq: number) => {
      for (const listener of mainToRunner) {
        listener({ protocolVersion: 1, epoch: 1, seq, payload });
      }
    };

    sendToRunner(
      {
        _tag: "Initialize",
        limits: {
          maxInFlightBytesPerRun: 80,
          maxInFlightBytesGlobal: 160,
          controlReserveBytes: 64,
        },
      },
      1,
    );

    sendToRunner(
      {
        _tag: "StartRun",
        runId: "run-burst",
        chatId: "chat-burst",
        prompt: "go",
        workDir: makeTempDir(),
        inputsDir: null,
        attachments: [],
        target: {
          providerInstanceId: "claude-code:test",
          provider: "claude-code",
          model: "test-model",
          options: { permissionMode: "supervised" },
        },
        providerSessionId: null,
        nativeSessionRef: null,
        resumeGeneration: 0,
      },
      2,
    );

    await waitFor(() => outbound.some((m) => m.payload["_tag"] === "TextDelta"), 2_000);
    sendToRunner({ _tag: "Shutdown", reason: "app_shutdown", graceMillis: 2_000 }, 3);

    await waitFor(() => outbound.some((m) => m.payload["_tag"] === "ShutdownComplete"), 3_000);

    const tags = outbound.map((m) => m.payload["_tag"]);
    const terminalIndex = tags.lastIndexOf("RunTerminal");
    const shutdownIndex = tags.lastIndexOf("ShutdownComplete");
    assert.isTrue(terminalIndex >= 0);
    assert.isTrue(shutdownIndex > terminalIndex);

    const combinedText = outbound
      .flatMap((m) => (m.payload["_tag"] === "TextDelta" ? [m.payload.delta] : []))
      .join("");
    for (let i = 0; i < 6; i += 1) {
      assert.include(combinedText, `chunk-${i}-`);
    }

    await runtime.stop();
  });
});
