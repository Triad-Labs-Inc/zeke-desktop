import { assert, describe, it } from "@effect/vitest";
import { defaultRunnerLimits, type RunTarget, type StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { makeDurableAckTracker } from "../src/main/studio/runnerAckTracker.ts";
import { StudioNotFoundError, StudioStoreIOError } from "../src/main/studio/store/StudioStore.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import { type HarnessAdapter, makeHarnessRegistry } from "../src/runner/HarnessAdapter.ts";
import { isProcessGroupAlive, makeProcessHost } from "../src/runner/ProcessHost.ts";
import {
  cleanupTempDirs,
  makeApprovalRequestedPayload,
  makeApprovalSettledPayload,
  makeBaseTarget,
  makeDirectRuntimeHarness,
  makeFaultStoreLayer,
  makePairedRunnerFactory,
  makeScriptedRunnerFactory,
  makeStallingAdapter,
  makeStartPayload,
  makeStartRunCommand,
  makeStreamAdapter,
  makeTempDir,
  makeTextDeltaPayload,
  startAndDispatchRun,
  waitFor,
  waitForEffect,
  withReadySupervisor,
} from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

const scope: StudioScope = { accountId: "acct-rel", workspaceId: "ws-rel" };
const now = "2026-01-01T00:00:00.000Z";

const busyError = (dbPath: string, operation: string) =>
  Effect.fail(new StudioStoreIOError({ dbPath, operation, code: "SQLITE_BUSY" }));

const textDelta = (runId: string, delta: string) => makeTextDeltaPayload(runId, delta, now);
const approvalSettled = (runId: string, approvalId: string, settledAt = now) =>
  makeApprovalSettledPayload(runId, approvalId, settledAt);

const tightLimits = {
  maxInFlightBytesPerRun: 80,
  maxInFlightBytesGlobal: 160,
  controlReserveBytes: 64,
};

const dispatch = (chatId: string, clientRequestId: string, workDir: string, target?: RunTarget) =>
  startAndDispatchRun({
    scope,
    chatId,
    clientRequestId,
    prompt: clientRequestId,
    workDir,
    ...(target !== undefined ? { target } : {}),
  });

describe("Studio Runner Reliability, Durability & Registry Extensibility", () => {
  it.effect("reaps SIGTERM-ignoring grandchildren and bounds hung native interrupts", () =>
    Effect.gen(function* () {
      const workDir = makeTempDir("zeke-studio-proc-");
      const exitedPgids: Array<number> = [];
      const onExitPgids: Array<number> = [];
      const host = makeProcessHost({
        registerAndAwaitAck: async () => {},
        notifyExited: (info) => exitedPgids.push(info.pgid),
      });

      yield* Effect.gen(function* () {
        const workerCode = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
        const parentScript = [
          "const { spawn } = require('node:child_process');",
          `const worker = spawn(process.execPath, ['-e', ${JSON.stringify(workerCode)}], { detached: false, stdio: 'ignore' });`,
          "worker.unref(); process.exit(0);",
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
        assert.isFalse(isProcessGroupAlive(spawned.pgid));

        const hung = yield* host.spawnTracked({
          runId: "run-hung-interrupt",
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000);"],
          cwd: workDir,
        });
        host.registerNativeInterrupt("run-hung-interrupt", () => new Promise<void>(() => {}));
        const startedAt = Date.now();
        yield* host.terminateRun("run-hung-interrupt", 300, "user_stop");
        assert.isTrue(Date.now() - startedAt < 1_500);
        assert.isFalse(isProcessGroupAlive(hung.pgid));
      }).pipe(Effect.ensuring(host.terminateAll(500)));
    }),
  );

  it.effect("ends a shared server after the turns on it, and never waits for one that hangs", () =>
    Effect.gen(function* () {
      const log: Array<string> = [];
      const host = makeProcessHost({
        registerAndAwaitAck: async () => {},
        notifyExited: () => log.push("server ended"),
      });
      const startServer = host.spawnTracked({
        runId: "shared-agent-server",
        sharedDaemon: true,
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000);"],
        cwd: makeTempDir("zeke-studio-proc-"),
      });
      yield* startServer;
      host.registerNativeInterrupt("run", async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        log.push("turn ended");
      });
      yield* host.terminateAll(1_000);
      yield* Effect.promise(() => waitFor(() => log.length === 2));
      assert.deepStrictEqual(log, ["turn ended", "server ended"]);

      const { pgid } = yield* startServer;
      host.registerNativeInterrupt("run", () => new Promise<void>(() => {}));
      const startedAt = Date.now();
      yield* host.terminateAll(500);
      assert.isBelow(Date.now() - startedAt, 1_200);
      assert.isFalse(isProcessGroupAlive(pgid));
    }),
  );

  it.effect(
    "holds contiguous Ack on StudioStoreIOError, retries idempotently, and never wedges on permanent errors",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-ack-");
        const workDir = makeTempDir("zeke-studio-ack-work-");
        let failChunk1 = true;
        let failChunk2 = true;
        let failApprovalTransition = true;
        let failFinish = true;
        let failPermanentActivity = true;

        const faultStoreLayer = makeFaultStoreLayer(root, (real) => ({
          appendMessageChunk: (s, input) => {
            if (input.delta === "PART1-" && failChunk1) {
              failChunk1 = false;
              return busyError(root, "chunk1");
            }
            if (input.delta === "PART2" && failChunk2) {
              failChunk2 = false;
              return busyError(root, "chunk2");
            }
            return real.appendMessageChunk(s, input);
          },
          appendRunEvent: (s, input) => {
            if (failPermanentActivity) {
              failPermanentActivity = false;
              return Effect.fail(new StudioNotFoundError({ entity: "run", id: input.runId }));
            }
            return real.appendRunEvent(s, input);
          },
          transitionRun: (s, input) => {
            if (input.to === "waiting_approval" && failApprovalTransition) {
              failApprovalTransition = false;
              return busyError(root, "transitionRun");
            }
            return real.transitionRun(s, input);
          },
          finishRun: (s, input) => {
            if (input.status === "completed" && failFinish) {
              failFinish = false;
              return busyError(root, "finishRun");
            }
            return real.finishRun(s, input);
          },
        }));
        const scripted = makeScriptedRunnerFactory();

        yield* withReadySupervisor(
          root,
          { spawnRunner: scripted.factory, baseBackoffMillis: 20, forgetStopTimeoutMillis: 25 },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const chat = yield* store.createChat(scope, { title: "Fault injection", workDir });
              const { run, dispatched } = yield* dispatch(chat.chatId, "req-fault-1", workDir);
              assert.isTrue(dispatched);

              scripted.emit(2, { _tag: "RunStarted", runId: run.runId, startedAt: now });
              scripted.emit(3, textDelta(run.runId, "PART1-"));
              scripted.emit(4, textDelta(run.runId, "PART2"));
              scripted.emit(5, {
                _tag: "ActivityEvent",
                runId: run.runId,
                item: {
                  id: "act-perm",
                  kind: "note",
                  title: "Permanent failure test",
                  detail: null,
                  status: "completed",
                  startedAt: now,
                  finishedAt: now,
                },
              });
              scripted.emit(6, makeApprovalRequestedPayload(run.runId, "appr-idempotent-1", now));
              yield* Effect.promise(() => waitFor(() => scripted.ackedSeqs.includes(6), 4_000));
              assert.include(scripted.ackedSeqs, 3);
              assert.strictEqual(
                (yield* store.getRun(scope, run.runId))?.status,
                "waiting_approval",
              );

              yield* supervisor.decideApproval(scope, {
                runId: run.runId,
                approvalId: "appr-idempotent-1",
                decision: "approved",
              });
              scripted.emit(
                7,
                approvalSettled(run.runId, "appr-idempotent-1", "2026-01-01T00:00:01.000Z"),
              );
              scripted.emit(8, {
                _tag: "RunTerminal",
                runId: run.runId,
                status: "completed",
                errorCode: null,
                errorMessage: null,
                finishedAt: "2026-01-01T00:00:02.000Z",
              });
              yield* Effect.promise(() => waitFor(() => scripted.ackedSeqs.includes(8), 4_000));
              assert.strictEqual(scripted.ackedSeqs.at(-1), 8);
              assert.strictEqual(supervisor.activeRunCount(), 0);
              assert.strictEqual((yield* store.getRun(scope, run.runId))?.status, "completed");
              assert.strictEqual(
                (yield* store.listMessages(scope, chat.chatId))[1]?.content,
                "PART1-PART2",
              );
              assert.strictEqual(
                (yield* store.getApproval(scope, "appr-idempotent-1"))?.status,
                "settled",
              );
            }),
          faultStoreLayer,
        );
      }),
  );

  it.effect(
    "rejects invalid ApprovalSettled (pending or mismatched runId) and duplicate active dispatchRun",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-appr-mismatch-");
        const workDir = makeTempDir("zeke-studio-appr-mismatch-work-");
        const scripted = makeScriptedRunnerFactory();

        yield* withReadySupervisor(
          root,
          { spawnRunner: scripted.factory, baseBackoffMillis: 20, forgetStopTimeoutMillis: 25 },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const chat = yield* store.createChat(scope, { title: "Approval ownership", workDir });
              const r1 = yield* dispatch(chat.chatId, "req-own-1", workDir);
              const r2 = yield* dispatch(chat.chatId, "req-own-2", workDir);
              assert.isTrue(r1.dispatched && r2.dispatched);
              assert.isFalse(
                yield* supervisor.dispatchRun(scope, makeStartPayload(r1.run, "dup", workDir)),
              );

              scripted.emit(2, { _tag: "RunStarted", runId: r1.run.runId, startedAt: now });
              scripted.emit(3, { _tag: "RunStarted", runId: r2.run.runId, startedAt: now });
              scripted.emit(4, makeApprovalRequestedPayload(r1.run.runId, "appr-owner-1", now));
              // Pending approval cannot be settled or transition waiting_approval -> running.
              scripted.emit(5, approvalSettled(r1.run.runId, "appr-owner-1"));
              yield* Effect.promise(() => waitFor(() => scripted.ackedSeqs.includes(5), 3_000));
              assert.strictEqual(
                (yield* store.getRun(scope, r1.run.runId))?.status,
                "waiting_approval",
              );
              assert.strictEqual(
                (yield* store.getApproval(scope, "appr-owner-1"))?.status,
                "pending",
              );

              yield* supervisor.decideApproval(scope, {
                runId: r1.run.runId,
                approvalId: "appr-owner-1",
                decision: "approved",
              });

              scripted.emit(6, makeApprovalRequestedPayload(r2.run.runId, "appr-owner-1", now));
              scripted.emit(
                7,
                approvalSettled(r2.run.runId, "appr-owner-1", "2026-01-01T00:00:01.000Z"),
              );
              yield* Effect.promise(() => waitFor(() => scripted.ackedSeqs.includes(7), 3_000));
              assert.strictEqual((yield* store.getRun(scope, r2.run.runId))?.status, "running");
              assert.strictEqual(
                (yield* store.getApproval(scope, "appr-owner-1"))?.status,
                "decided",
              );
            }),
        );
      }),
  );

  it.effect(
    "forgetRun cancels queued retries without touching SQLite, unblocks Ack, and RunnerRuntime rejects duplicate runId",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-forget-");
        const workDir = makeTempDir("zeke-studio-forget-work-");
        let r1Id = "";
        let r1ChunkCalls = 0;
        let r2Committed = false;
        const faultStoreLayer = makeFaultStoreLayer(root, (real) => ({
          appendMessageChunk: (s, input) => {
            if (input.runId === r1Id) {
              r1ChunkCalls += 1;
              return busyError(root, "forget_busy");
            }
            return real.appendMessageChunk(s, input).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  r2Committed = true;
                }),
              ),
            );
          },
        }));
        const scripted = makeScriptedRunnerFactory();

        yield* withReadySupervisor(
          root,
          { spawnRunner: scripted.factory, baseBackoffMillis: 20, forgetStopTimeoutMillis: 25 },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const chat = yield* store.createChat(scope, { title: "Forget run", workDir });
              const r1 = yield* dispatch(chat.chatId, "req-f1", workDir);
              const r2 = yield* dispatch(chat.chatId, "req-f2", workDir);
              r1Id = r1.run.runId;
              scripted.emit(2, textDelta(r1Id, "a"));
              scripted.emit(3, textDelta(r1Id, "b"));
              scripted.emit(4, textDelta(r2.run.runId, "ok"));
              yield* Effect.promise(() => waitFor(() => r1ChunkCalls >= 1 && r2Committed, 2_000));
              assert.isFalse(scripted.ackedSeqs.includes(4));

              yield* supervisor.forgetRun(r1Id, "scope_deleted");
              const callsAfterForget = r1ChunkCalls;
              yield* Effect.promise(() => waitFor(() => scripted.ackedSeqs.includes(4), 2_000));
              yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 120)));
              assert.strictEqual(r1ChunkCalls, callsAfterForget);
              assert.strictEqual(supervisor.activeRunCount(), 1);
            }),
          faultStoreLayer,
        );

        let startCalls = 0;
        const direct = makeDirectRuntimeHarness({
          adapters: [
            makeStallingAdapter(() => {
              startCalls += 1;
            }),
          ],
        });
        direct.sendMain({ _tag: "Initialize", limits: defaultRunnerLimits }, 1);
        const dupCmd = makeStartRunCommand("run-dup-rt", "chat-dup", workDir);
        direct.sendMain(dupCmd, 2);
        yield* Effect.promise(() =>
          waitFor(() => direct.outbound.some((m) => m.payload["_tag"] === "RunStarted"), 2_000),
        );
        direct.sendMain(dupCmd, 3);
        yield* Effect.promise(() =>
          waitFor(
            () =>
              direct.outbound.some(
                (m) =>
                  m.payload["_tag"] === "RunnerError" &&
                  m.payload.code === "duplicate_active_run" &&
                  m.payload.runId === "run-dup-rt",
              ),
            2_000,
          ),
        );
        assert.strictEqual(startCalls, 1);
        yield* Effect.promise(() => direct.runtime.stop());
      }),
  );

  it("respects backoff in DurableAckTracker under repeated incoming frames during SQLITE_BUSY", async () => {
    let failRun1 = true;
    let run1CommitAttempts = 0;
    const acked: Array<number> = [];
    const track1 = { scope, runId: "run-busy-1", chatId: "chat-1" };
    const track2 = { scope, runId: "run-ok-2", chatId: "chat-2" };
    const tracker = makeDurableAckTracker({
      getCurrentEpoch: () => 1,
      isStopped: () => false,
      baseRetryDelayMillis: 120,
      maxRetryDelayMillis: 500,
      commit: async (track) => {
        if (track.runId === track1.runId) {
          run1CommitAttempts += 1;
          return { outcome: failRun1 ? "retryable_error" : "committed" };
        }
        return { outcome: "committed" };
      },
      onCommitted: () => {},
      sendAck: (_epoch, seq) => acked.push(seq),
      enqueueFlush: (fn) => {
        void fn();
      },
    });

    for (let seq = 1; seq <= 6; seq += 1) {
      await tracker.commitRunEvent(1, seq, track1, textDelta(track1.runId, `delta-${seq}`));
    }
    await tracker.commitRunEvent(1, 7, track2, textDelta(track2.runId, "unrelated-run"));
    assert.strictEqual(run1CommitAttempts, 1);
    assert.lengthOf(acked, 0);

    failRun1 = false;
    await waitFor(() => acked.includes(7), 2_000);
    assert.strictEqual(acked.at(-1), 7);
    tracker.clearAll();
  });

  it.effect("rejects stale-epoch events and revisits deferred dead runs after wake drain", () =>
    Effect.gen(function* () {
      const root = makeTempDir("zeke-studio-wake-");
      const workDir = makeTempDir("zeke-studio-wake-work-");
      let blockChunks = true;
      const faultStoreLayer = makeFaultStoreLayer(root, (real) => ({
        appendMessageChunk: (s, input) =>
          blockChunks ? busyError(root, "chunk") : real.appendMessageChunk(s, input),
      }));
      const scripted = makeScriptedRunnerFactory({
        onMainEnvelope: (env, helpers) => {
          if (env.payload["_tag"] === "ProbeLiveness") {
            helpers.emit(helpers.allocSeq(), {
              _tag: "LivenessReport",
              probeId: env.payload.probeId,
              aliveRunIds: [],
              deadRunIds: [...env.payload.runIds],
            });
          }
        },
      });

      yield* withReadySupervisor(
        root,
        { spawnRunner: scripted.factory, baseBackoffMillis: 20 },
        ({ store, supervisor }) =>
          Effect.gen(function* () {
            const epoch1 = supervisor.state().epoch;
            const chat = yield* store.createChat(scope, { title: "Deferred wake", workDir });
            const { run, dispatched } = yield* dispatch(
              chat.chatId,
              "req-deferred-wake-1",
              workDir,
            );
            assert.isTrue(dispatched);

            scripted.emit(scripted.allocSeq(), {
              _tag: "RunStarted",
              runId: run.runId,
              startedAt: now,
            });
            scripted.emit(
              999,
              {
                _tag: "RunTerminal",
                runId: run.runId,
                status: "failed",
                errorCode: "stale",
                errorMessage: "stale",
                finishedAt: now,
              },
              epoch1 + 99,
            );
            scripted.emit(scripted.allocSeq(), textDelta(run.runId, "Saved before wake"));
            yield* waitForEffect(() =>
              store.getRun(scope, run.runId).pipe(Effect.map((r) => r?.status === "running")),
            );

            yield* supervisor.onSuspend;
            yield* supervisor.onResume;
            assert.strictEqual(supervisor.activeRunCount(), 1);

            blockChunks = false;
            yield* waitForEffect(
              () =>
                store.getRun(scope, run.runId).pipe(Effect.map((r) => r?.status === "interrupted")),
              4_000,
            );
            assert.strictEqual((yield* store.getRun(scope, run.runId))?.errorCode, "sleep_stalled");
            assert.strictEqual(supervisor.activeRunCount(), 0);
            assert.strictEqual(
              (yield* store.listMessages(scope, chat.chatId))[1]?.content,
              "Saved before wake",
            );
          }),
        faultStoreLayer,
      );
    }),
  );

  it("drains queued TextDelta and RunTerminal frames before ShutdownComplete", async () => {
    const drain = makeDirectRuntimeHarness({
      adapters: [makeStreamAdapter(6, "chunk", 40)],
      coalesceMillis: 1,
      coalesceMaxBytes: 48,
      onOutbound: (env, sendMain) => {
        if (env.epoch === 1 && env.seq > 0) {
          setTimeout(() => sendMain({ _tag: "Ack", ackedSeq: env.seq }, env.seq), 15);
        }
      },
    });
    drain.sendMain({ _tag: "Initialize", limits: tightLimits }, 1);
    drain.sendMain(makeStartRunCommand("run-burst", "chat-burst", makeTempDir("zeke-drain-")), 2);
    await waitFor(() => drain.outbound.some((m) => m.payload["_tag"] === "TextDelta"), 2_000);
    drain.sendMain({ _tag: "Shutdown", reason: "app_shutdown", graceMillis: 2_000 }, 3);
    await waitFor(
      () => drain.outbound.some((m) => m.payload["_tag"] === "ShutdownComplete"),
      3_000,
    );
    const tags = drain.outbound.map((m) => m.payload["_tag"]);
    assert.isTrue(tags.lastIndexOf("ShutdownComplete") > tags.lastIndexOf("RunTerminal"));
    const combined = drain.outbound
      .flatMap((m) => (m.payload["_tag"] === "TextDelta" ? [m.payload.delta] : []))
      .join("");
    for (let i = 0; i < 6; i += 1) {
      assert.include(combined, `chunk-${i}-`);
    }
    await drain.runtime.stop();
  });

  it("sheds excess streaming frames under queue overflow while preserving RunTerminal", async () => {
    let ackOverflow = false;
    let nextMainSeq = 2;
    const overflow = makeDirectRuntimeHarness({
      adapters: [makeStreamAdapter(20, "flood", 60)],
      coalesceMillis: 1,
      coalesceMaxBytes: 64,
      maxQueuedBytesPerRun: 300,
      maxQueuedBytesGlobal: 600,
      onOutbound: (env, sendMain) => {
        if (ackOverflow && env.epoch === 1 && env.seq > 0) {
          queueMicrotask(() => {
            nextMainSeq += 1;
            sendMain({ _tag: "Ack", ackedSeq: env.seq }, nextMainSeq);
          });
        }
      },
    });
    overflow.sendMain({ _tag: "Initialize", limits: tightLimits }, 1);
    overflow.sendMain(
      makeStartRunCommand("run-flood", "chat-flood", makeTempDir("zeke-overflow-")),
      2,
    );
    await waitFor(
      () =>
        overflow.outbound.some(
          (m) => m.payload["_tag"] === "RunnerError" && m.payload.code === "runner_queue_overflow",
        ),
      2_000,
    );
    ackOverflow = true;
    nextMainSeq += 1;
    overflow.sendMain({ _tag: "Ack", ackedSeq: overflow.outbound.at(-1)?.seq ?? 0 }, nextMainSeq);
    await waitFor(() => overflow.outbound.some((m) => m.payload["_tag"] === "RunTerminal"), 2_000);
    const overflowErrors = overflow.outbound.filter(
      (m) => m.payload["_tag"] === "RunnerError" && m.payload.code === "runner_queue_overflow",
    );
    const deliveredDeltas = overflow.outbound.filter((m) => m.payload["_tag"] === "TextDelta");
    assert.strictEqual(overflowErrors.length, 1);
    assert.isTrue(deliveredDeltas.length < 20);
    await overflow.runtime.stop();
  });

  it.effect(
    "supports registering a second custom adapter in HarnessRegistry end-to-end with zero provider switches",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-ext-");
        const workDir = makeTempDir("zeke-studio-ext-work-");
        const primaryAdapter = makeFakeAdapter({
          provider: "claude-code",
          displayName: "Primary Fake",
          models: ["primary-v1"],
        });
        const customCodexAdapter = makeFakeAdapter({
          provider: "codex",
          displayName: "Custom Codex Slot",
          models: ["codex-custom-v2"],
          descriptorOverrides: {
            canEnforceNewFileOnly: false,
            supportsModelDiscovery: true,
            installHint: "npm i -g @openai/codex",
            authHint: "codex login",
          },
        });
        const registry = makeHarnessRegistry([primaryAdapter, customCodexAdapter]);
        assert.strictEqual(registry.descriptors().length, 2);
        assert.strictEqual(registry.get("codex")?.descriptor.displayName, "Custom Codex Slot");

        const paired = makePairedRunnerFactory({
          adapters: () => [primaryAdapter, customCodexAdapter],
        });
        yield* withReadySupervisor(
          root,
          { spawnRunner: paired.factory, baseBackoffMillis: 20 },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const caps = yield* supervisor.probeCapabilities();
              assert.strictEqual(caps.length, 2);
              const codexCap = caps.find((c) => c.provider === "codex");
              assert.isDefined(codexCap);
              assert.deepStrictEqual(codexCap.models, ["codex-custom-v2"]);

              const chat = yield* store.createChat(scope, { title: "Extensibility", workDir });
              const { run, dispatched } = yield* dispatch(
                chat.chatId,
                "req-ext-approval",
                workDir,
                makeBaseTarget(
                  { fakeScenario: "approval_allow_and_complete", fakeApprovalId: "appr-ext-1" },
                  "codex",
                  "codex-custom-v2",
                ),
              );
              assert.isTrue(dispatched);
              yield* waitForEffect(() =>
                store
                  .getApproval(scope, "appr-ext-1")
                  .pipe(Effect.map((a) => a?.status === "pending")),
              );
              yield* supervisor.decideApproval(scope, {
                runId: run.runId,
                approvalId: "appr-ext-1",
                decision: "approved",
              });
              yield* waitForEffect(() =>
                store.getRun(scope, run.runId).pipe(Effect.map((r) => r?.status === "completed")),
              );
              assert.strictEqual(
                (yield* store.listMessages(scope, chat.chatId))[1]?.content,
                "Before approval. After approval.",
              );
              assert.strictEqual(
                (yield* store.getApproval(scope, "appr-ext-1"))?.status,
                "settled",
              );

              const cancelTarget = yield* dispatch(
                chat.chatId,
                "req-ext-cancel",
                workDir,
                makeBaseTarget({ fakeScenario: "stall_for_cancel" }, "codex", "codex-custom-v2"),
              );
              assert.isTrue(cancelTarget.dispatched);
              yield* waitForEffect(() =>
                store
                  .getRun(scope, cancelTarget.run.runId)
                  .pipe(Effect.map((r) => r?.status === "running")),
              );
              yield* supervisor.cancelRun(cancelTarget.run.runId, "user_cancelled");
              yield* waitForEffect(() =>
                store
                  .getRun(scope, cancelTarget.run.runId)
                  .pipe(Effect.map((r) => r?.status === "cancelled")),
              );
            }),
        );
      }),
  );

  it.effect(
    "retains pending writes and retries interrupted finalization when SQLite stays busy across crash recovery",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-crash-busy-");
        const workDir = makeTempDir("zeke-studio-crash-busy-work-");
        const scripted = makeScriptedRunnerFactory();
        let blockChunks = true;
        let blockFinish = true;
        let finishBusyAttempts = 0;
        const faultStoreLayer = makeFaultStoreLayer(root, (real) => ({
          appendMessageChunk: (s, input) =>
            blockChunks
              ? busyError(real.scopeDbPath(s), "append_message_chunk")
              : real.appendMessageChunk(s, input),
          finishRun: (s, input) => {
            if (blockFinish) {
              finishBusyAttempts += 1;
              return busyError(real.scopeDbPath(s), "finish_run");
            }
            return real.finishRun(s, input);
          },
        }));

        yield* withReadySupervisor(
          root,
          {
            spawnRunner: scripted.factory,
            baseBackoffMillis: 20,
            ackRetryBaseMillis: 15,
            ackRetryMaxMillis: 40,
          },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const chat = yield* store.createChat(scope, { title: "Crash busy", workDir });
              const { run, dispatched } = yield* dispatch(chat.chatId, "req-crash-busy-1", workDir);
              assert.isTrue(dispatched);

              scripted.emit(scripted.allocSeq(), {
                _tag: "RunStarted",
                runId: run.runId,
                startedAt: now,
              });
              scripted.emit(
                scripted.allocSeq(),
                textDelta(run.runId, "Recovered text before crash"),
              );
              yield* waitForEffect(() =>
                store.getRun(scope, run.runId).pipe(Effect.map((r) => r?.status === "running")),
              );

              // Crash runner while BOTH appendMessageChunk and finishRun return SQLITE_BUSY.
              let crashed = false;
              const unsub = supervisor.subscribe((event) => {
                if (event.kind === "runner_crashed") {
                  crashed = true;
                }
              });
              scripted.triggerExit(137);
              yield* waitForEffect(() => Effect.sync(() => crashed), 3_000);
              unsub();

              // Unblock chunks first: received text must commit and finishRun must hit SQLITE_BUSY.
              blockChunks = false;
              yield* waitForEffect(
                () =>
                  store
                    .listMessages(scope, chat.chatId)
                    .pipe(Effect.map((msgs) => msgs.length >= 2 && finishBusyAttempts >= 1)),
                3_000,
              );
              // Unblock finishRun: interrupted finalization must retry and compact the recovered text.
              blockFinish = false;
              yield* waitForEffect(
                () =>
                  store
                    .getRun(scope, run.runId)
                    .pipe(Effect.map((r) => r?.status === "interrupted")),
                3_000,
              );
              assert.strictEqual(
                (yield* store.getRun(scope, run.runId))?.errorCode,
                "runner_crashed",
              );
              assert.strictEqual(
                (yield* store.listMessages(scope, chat.chatId))[1]?.content,
                "Recovered text before crash",
              );
            }),
          faultStoreLayer,
        );
      }),
  );

  it.effect(
    "persists runner_queue_overflow errors and fails runs instead of saving truncated output as completed",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-overflow-err-");
        const workDir = makeTempDir("zeke-studio-overflow-err-work-");
        const scripted = makeScriptedRunnerFactory();

        yield* withReadySupervisor(
          root,
          { spawnRunner: scripted.factory, baseBackoffMillis: 20, forgetStopTimeoutMillis: 25 },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const seenErrors: Array<{ readonly runId: string | null; readonly code: string }> =
                [];
              const unsub = supervisor.subscribe((event) => {
                if (event.kind === "runner_error") {
                  seenErrors.push({ runId: event.runId, code: event.code });
                }
              });

              const chat = yield* store.createChat(scope, { title: "Overflow error", workDir });
              const { run, dispatched } = yield* dispatch(
                chat.chatId,
                "req-overflow-err-1",
                workDir,
              );
              assert.isTrue(dispatched);

              scripted.emit(scripted.allocSeq(), {
                _tag: "RunStarted",
                runId: run.runId,
                startedAt: now,
              });
              scripted.emit(scripted.allocSeq(), textDelta(run.runId, "Partial answer..."));
              scripted.emit(scripted.allocSeq(), {
                _tag: "RunnerError",
                runId: run.runId,
                code: "runner_queue_overflow",
                message: "Outbound runner queue limit exceeded; streaming output was shed.",
              });
              scripted.emit(scripted.allocSeq(), {
                _tag: "RunTerminal",
                runId: run.runId,
                status: "completed",
                errorCode: null,
                errorMessage: null,
                finishedAt: now,
              });

              yield* waitForEffect(
                () =>
                  store.getRun(scope, run.runId).pipe(Effect.map((r) => r?.status === "failed")),
                3_000,
              );
              unsub();

              const finalRun = yield* store.getRun(scope, run.runId);
              assert.strictEqual(finalRun?.status, "failed");
              assert.strictEqual(finalRun?.errorCode, "runner_queue_overflow");
              const events = yield* store.listRunEvents(scope, run.runId);
              assert.isTrue(events.some((ev) => ev.kind === "runner_error"));
              assert.isTrue(
                seenErrors.some(
                  (err) => err.runId === run.runId && err.code === "runner_queue_overflow",
                ),
              );
              assert.strictEqual(
                (yield* store.listMessages(scope, chat.chatId))[1]?.content,
                "Partial answer...",
              );
            }),
        );
      }),
  );

  it("coalesces repeated PlanUpdated frames under stalled Main without unbounded queue growth", async () => {
    let ackPlans = false;
    let adapterFinished = false;
    let nextMainSeq = 2;
    const planSpamAdapter: HarnessAdapter = {
      ...makeFakeAdapter({ provider: "claude-code" }),
      startRun: async (input) => {
        input.emitter.emitStarted();
        for (let i = 0; i < 40; i += 1) {
          input.emitter.emitPlan({
            steps: [{ id: `step-${i}`, label: `Plan revision ${i}`, status: "in_progress" }],
            updatedAt: now,
          });
        }
        input.emitter.emitTerminal({ status: "completed" });
        adapterFinished = true;
        return { cancel: async () => {}, done: Promise.resolve() };
      },
    };
    const harness = makeDirectRuntimeHarness({
      adapters: [planSpamAdapter],
      maxQueuedBytesPerRun: 512,
      maxQueuedBytesGlobal: 1024,
      onOutbound: (env, sendMain) => {
        if (ackPlans && env.epoch === 1 && env.seq > 0) {
          queueMicrotask(() => {
            nextMainSeq += 1;
            sendMain({ _tag: "Ack", ackedSeq: env.seq }, nextMainSeq);
          });
        }
      },
    });
    harness.sendMain({ _tag: "Initialize", limits: tightLimits }, 1);
    harness.sendMain(
      makeStartRunCommand("run-plan-spam", "chat-plan-spam", makeTempDir("zeke-plans-")),
      2,
    );
    await waitFor(() => adapterFinished, 2_000);
    ackPlans = true;
    nextMainSeq += 1;
    harness.sendMain({ _tag: "Ack", ackedSeq: harness.outbound.at(-1)?.seq ?? 0 }, nextMainSeq);
    await waitFor(() => harness.outbound.some((m) => m.payload["_tag"] === "RunTerminal"), 2_000);
    const planFrames = harness.outbound.filter((m) => m.payload["_tag"] === "PlanUpdated");
    assert.strictEqual(planFrames.length, 1);
    const lastPlan = planFrames[0];
    assert.isDefined(lastPlan);
    if (lastPlan.payload["_tag"] === "PlanUpdated") {
      assert.strictEqual(lastPlan.payload.plan.steps[0]?.label, "Plan revision 39");
    }
    await harness.runtime.stop();
  });

  it.effect(
    "cleans up activeRuns and advances Ack when RunTerminal hits a permanent store error",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("zeke-studio-perm-term-");
        const workDir = makeTempDir("zeke-studio-perm-term-work-");
        const scripted = makeScriptedRunnerFactory();
        const faultStoreLayer = makeFaultStoreLayer(root, () => ({
          finishRun: (_s, input) =>
            Effect.fail(new StudioNotFoundError({ entity: "run", id: input.runId })),
        }));

        yield* withReadySupervisor(
          root,
          { spawnRunner: scripted.factory, baseBackoffMillis: 20, forgetStopTimeoutMillis: 25 },
          ({ store, supervisor }) =>
            Effect.gen(function* () {
              const chat = yield* store.createChat(scope, { title: "Perm terminal", workDir });
              const { run, dispatched } = yield* dispatch(chat.chatId, "req-perm-term-1", workDir);
              assert.isTrue(dispatched);

              const startedSeq = scripted.allocSeq();
              scripted.emit(startedSeq, {
                _tag: "RunStarted",
                runId: run.runId,
                startedAt: now,
              });
              const terminalSeq = scripted.allocSeq();
              scripted.emit(terminalSeq, {
                _tag: "RunTerminal",
                runId: run.runId,
                status: "completed",
                errorCode: null,
                errorMessage: null,
                finishedAt: now,
              });

              yield* waitForEffect(
                () => Effect.sync(() => (scripted.ackedSeqs.at(-1) ?? 0) >= terminalSeq),
                3_000,
              );
              assert.strictEqual(supervisor.activeRunCount(), 0);
            }),
          faultStoreLayer,
        );
      }),
  );

  it("rejects requestApproval and fails the run instead of hanging when ApprovalRequested hits the hard queue cap", async () => {
    let ackFrames = false;
    let nextMainSeq = 2;
    let approvalError: string | null = null;
    const hugeApprovalAdapter: HarnessAdapter = {
      ...makeFakeAdapter({ provider: "claude-code" }),
      startRun: async (input) => {
        input.emitter.emitStarted();
        try {
          await input.emitter.requestApproval({
            approvalId: "appr-oversized-1",
            kind: "command",
            title: "Run large command",
            plainSummary: "Summary",
            technicalDetails: { blob: "x".repeat(2_000) },
          });
        } catch (error) {
          approvalError = error instanceof Error ? error.message : String(error);
        }
        return { cancel: async () => {}, done: Promise.resolve() };
      },
    };
    const harness = makeDirectRuntimeHarness({
      adapters: [hugeApprovalAdapter],
      maxQueuedBytesPerRun: 256,
      maxQueuedBytesGlobal: 512,
      onOutbound: (env, sendMain) => {
        if (ackFrames && env.epoch === 1 && env.seq > 0) {
          queueMicrotask(() => {
            nextMainSeq += 1;
            sendMain({ _tag: "Ack", ackedSeq: env.seq }, nextMainSeq);
          });
        }
      },
    });
    harness.sendMain({ _tag: "Initialize", limits: tightLimits }, 1);
    harness.sendMain(
      makeStartRunCommand("run-appr-cap", "chat-appr-cap", makeTempDir("zeke-appr-cap-")),
      2,
    );
    await waitFor(() => approvalError !== null, 2_000);
    assert.strictEqual(approvalError, "runner_queue_overflow");
    ackFrames = true;
    nextMainSeq += 1;
    harness.sendMain({ _tag: "Ack", ackedSeq: harness.outbound.at(-1)?.seq ?? 0 }, nextMainSeq);
    await waitFor(() => harness.outbound.some((m) => m.payload["_tag"] === "RunTerminal"), 2_000);
    const terminal = harness.outbound.find((m) => m.payload["_tag"] === "RunTerminal");
    assert.isDefined(terminal);
    if (terminal.payload["_tag"] === "RunTerminal") {
      assert.strictEqual(terminal.payload.status, "failed");
      assert.strictEqual(terminal.payload.errorCode, "runner_queue_overflow");
    }
    await harness.runtime.stop();
  });
});
