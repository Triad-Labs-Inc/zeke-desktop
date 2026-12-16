import { assert, describe, it } from "@effect/vitest";
import { afterEach } from "vitest";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import {
  makeAntigravityCliSpec,
  makeCodexCliSpec,
  probeProviderCapability,
} from "../src/runner/adapters/cliDiscovery.ts";
import {
  type ClaudeQueryRunner,
  makeClaudeCodeAdapter,
} from "../src/runner/adapters/claudeCodeAdapter.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import type { AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";
import {
  codexExecOk,
  createDeferred,
  makeCodexRunInput,
  makeMockCodexRpcServer,
  makeReadyCodexDeps,
} from "./studioCodexTestHelpers.ts";
import {
  cleanupTempDirs,
  makeDirectRuntimeHarness,
  makeReadyClaudeDiscoveryDeps,
  makeTempDir,
  waitFor,
} from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

describe("Stage B Final Hardening (P1-5, P1-7, Generic Identity, Claude Post-Success Retry)", () => {
  it("completes pooled-daemon retirement BEFORE RunnerRuntime publishes RunTerminal(cancelled) under production defaults", async () => {
    const workDir = makeTempDir("zeke-codex-prod-cancel-");
    const timeline: Array<string> = [];
    let daemonTerminatedAt: number | null = null;
    let runTerminalAt: number | null = null;
    let terminalStatus: string | null = null;
    let turnStarted = false;
    let interruptCount = 0;

    // Production defaults: no custom cancelConfirmTimeoutMillis / cancelTerminateGraceMillis / cancelSettleTimeoutMillis.
    const adapter = makeCodexAdapter({
      discoveryDeps: makeReadyCodexDeps(),
      spawnServer: async () => {
        const mock = makeMockCodexRpcServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-live" } } });
          } else if (method === "turn/start") {
            turnStarted = true;
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-live" } } });
          } else if (method === "turn/interrupt") {
            interruptCount += 1;
            // Accept interrupt RPC but intentionally never emit `turn/completed`.
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        });
        return {
          stdin: mock.stdin,
          stdout: mock.stdout,
          terminate: async () => {
            // Simulate realistic async SIGTERM -> exit reaping delay before stamping completion.
            await new Promise((resolve) => setTimeout(resolve, 80));
            await mock.terminate();
            daemonTerminatedAt = Date.now();
            timeline.push("daemon_terminated");
          },
        };
      },
    });

    const harness = makeDirectRuntimeHarness({
      adapters: [adapter],
      onOutbound: (env) => {
        if (env.payload["_tag"] === "RunTerminal" && env.payload.runId === "run-prod-cancel") {
          runTerminalAt = Date.now();
          terminalStatus = env.payload.status;
          timeline.push("run_terminal");
        }
      },
    });
    try {
      harness.sendMain(
        {
          _tag: "Initialize",
          limits: {
            maxInFlightBytesPerRun: 1024 * 1024,
            maxInFlightBytesGlobal: 4 * 1024 * 1024,
            controlReserveBytes: 64 * 1024,
          },
        },
        1,
      );
      await waitFor(() => harness.outbound.some((env) => env.payload["_tag"] === "Ready"));

      harness.sendMain(
        {
          _tag: "StartRun",
          runId: "run-prod-cancel",
          chatId: "chat-prod-cancel",
          prompt: "Long running Codex turn",
          fallbackPrompt: null,
          workDir,
          protectedRoots: [],
          inputsDir: null,
          attachments: [],
          target: {
            provider: "codex",
            providerInstanceId: "codex-default",
            model: "gpt-5.4",
            options: { permissionMode: "supervised", reasoningEffort: "medium" },
          },
          providerSessionId: null,
          nativeSessionRef: null,
          sessionCredentialGeneration: null,
          resumeGeneration: 0,
        },
        2,
      );

      await waitFor(() => turnStarted);

      harness.sendMain(
        {
          _tag: "CancelRun",
          runId: "run-prod-cancel",
          reason: "user_cancelled",
        },
        3,
      );

      await waitFor(() => terminalStatus !== null, 4_000);

      assert.strictEqual(terminalStatus, "cancelled");
      assert.strictEqual(interruptCount, 1);
      assert.deepStrictEqual(timeline, ["daemon_terminated", "run_terminal"]);
      assert.isNotNull(daemonTerminatedAt);
      assert.isNotNull(runTerminalAt);
      assert.isAtMost(
        daemonTerminatedAt ?? Number.POSITIVE_INFINITY,
        runTerminalAt ?? 0,
        "Pooled daemon must finish terminating BEFORE RunTerminal(cancelled) is emitted",
      );
    } finally {
      await harness.runtime.stop();
      adapter.dispose?.(50);
    }
  });

  it("interrupts and retires the pooled daemon when turn/start rejects with a JSON-RPC error after emitting turn/started", async () => {
    const workDir = makeTempDir("zeke-codex-preack-err-");
    const preAckNotified = createDeferred();
    let releaseStartError!: () => void;
    const interruptTurnIds: Array<string> = [];
    let terminateCount = 0;

    const adapter = makeCodexAdapter({
      discoveryDeps: makeReadyCodexDeps(),
      cancelConfirmTimeoutMillis: 120,
      spawnServer: async () => {
        const mock = makeMockCodexRpcServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-err" } } });
          } else if (method === "turn/start") {
            // Notify `turn/started` immediately, then hold the JSON-RPC error response.
            send({
              jsonrpc: "2.0",
              method: "turn/started",
              params: { threadId: "thread-err", turn: { id: "turn-remote-err" } },
            });
            preAckNotified.resolve();
            releaseStartError = () => {
              send({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: "remote start error" },
              });
            };
          } else if (method === "turn/interrupt") {
            const params = isRecord(msg.params) ? msg.params : undefined;
            if (typeof params?.turnId === "string") {
              interruptTurnIds.push(params.turnId);
            }
            // Acknowledge interrupt but withhold `turn/completed` to verify daemon retirement.
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        });
        return {
          stdin: mock.stdin,
          stdout: mock.stdout,
          terminate: async () => {
            terminateCount += 1;
            await mock.terminate();
          },
        };
      },
    });

    try {
      const terminals: Array<{ readonly status: string }> = [];
      const handle = await adapter.startRun(
        makeCodexRunInput({
          runId: "run-preack-remote-err",
          workDir,
          onTerminal: (t) => terminals.push(t),
        }),
      );

      await preAckNotified.promise;
      const cancelPromise = handle.cancel("user_cancelled");
      releaseStartError();
      await Promise.all([cancelPromise, handle.done]);

      assert.deepStrictEqual(interruptTurnIds, ["turn-remote-err"]);
      assert.strictEqual(terminateCount, 1);
      assert.strictEqual(terminals[0]?.status, "cancelled");
    } finally {
      adapter.dispose?.(50);
    }
  });

  it("persists account-switch retirement across subsequent stale resume retries and bypasses the 15s ready cache on resume", async () => {
    const workDir = makeTempDir("zeke-codex-persist-retire-");
    let activeAccount = "acct_alpha";
    let spawnCount = 0;
    let turnSeq = 0;
    const resumedRefsByServer = new Map<number, Array<string>>();

    const adapter = makeCodexAdapter({
      discoveryDeps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/codex",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? codexExecOk("codex-cli 0.177.4")
            : codexExecOk(`Logged in. Account: ${activeAccount}`),
      },
      spawnServer: async () => {
        spawnCount += 1;
        const serverId = spawnCount;
        resumedRefsByServer.set(serverId, []);
        return makeMockCodexRpcServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "thread/start") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { thread: { id: `thread-srv-${serverId}` } },
            });
          } else if (method === "thread/resume") {
            const params = isRecord(msg.params) ? msg.params : undefined;
            const threadId =
              typeof params?.threadId === "string" ? params.threadId : `thread-srv-${serverId}`;
            if (typeof params?.threadId === "string") {
              resumedRefsByServer.get(serverId)?.push(params.threadId);
            }
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { thread: { id: threadId } },
            });
          } else if (method === "turn/start") {
            const params = isRecord(msg.params) ? msg.params : undefined;
            turnSeq += 1;
            const turnId = `turn-${serverId}-${turnSeq}`;
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
            send({
              jsonrpc: "2.0",
              method: "turn/completed",
              params: {
                threadId: typeof params?.threadId === "string" ? params.threadId : undefined,
                turn: { id: turnId, status: "completed" },
              },
            });
          }
        });
      },
    });

    try {
      // 1. Account A starts and binds `thread-srv-1` at generation 0.
      const boundA: Array<{
        readonly providerSessionId: string;
        readonly nativeSessionRef: string;
        readonly credentialGeneration: number;
      }> = [];
      const h1 = await adapter.startRun(
        makeCodexRunInput({
          runId: "run-acct-a-1",
          workDir,
          onBound: (info) => boundA.push(info),
        }),
      );
      await h1.done;
      assert.strictEqual(boundA.length, 1);
      assert.strictEqual(boundA[0]?.nativeSessionRef, "thread-srv-1");
      assert.strictEqual(boundA[0]?.credentialGeneration, 0);

      // 2. Switch CLI account to B WITHOUT calling `retireSessions` (and within 15s ready cache TTL).
      activeAccount = "acct_beta";

      // First resume attempt must detect the switch via live identity probe and fail closed.
      const terminalsSwitch1: Array<{
        readonly status: string;
        readonly errorCode?: string | null;
      }> = [];
      const h2 = await adapter.startRun(
        makeCodexRunInput({
          runId: "run-acct-b-stale-1",
          workDir,
          providerSessionId: boundA[0]?.providerSessionId ?? null,
          nativeSessionRef: "thread-srv-1",
          onTerminal: (t) => terminalsSwitch1.push(t),
        }),
      );
      await h2.done;
      assert.strictEqual(terminalsSwitch1[0]?.status, "failed");
      assert.strictEqual(terminalsSwitch1[0]?.errorCode, "codex_session_retired");

      // 3. Subsequent retries of the SAME saved ref `thread-srv-1` MUST remain rejected —
      // Account B's daemon must NEVER receive `thread/resume(thread-srv-1)`.
      const terminalsSwitch2: Array<{
        readonly status: string;
        readonly errorCode?: string | null;
      }> = [];
      const boundStaleRetry: Array<{ readonly nativeSessionRef: string }> = [];
      const h3 = await adapter.startRun(
        makeCodexRunInput({
          runId: "run-acct-b-stale-2",
          workDir,
          providerSessionId: boundA[0]?.providerSessionId ?? null,
          nativeSessionRef: "thread-srv-1",
          onBound: (info) => boundStaleRetry.push(info),
          onTerminal: (t) => terminalsSwitch2.push(t),
        }),
      );
      await h3.done;
      assert.strictEqual(terminalsSwitch2[0]?.status, "failed");
      assert.strictEqual(terminalsSwitch2[0]?.errorCode, "codex_session_retired");
      assert.strictEqual(boundStaleRetry.length, 0);

      // 4. Fresh run under Account B succeeds and binds `thread-srv-2` at generation 1,
      // and resuming Account B's own thread succeeds while `thread-srv-1` stays rejected.
      const boundB: Array<{
        readonly providerSessionId: string;
        readonly nativeSessionRef: string;
        readonly credentialGeneration: number;
      }> = [];
      const h4 = await adapter.startRun(
        makeCodexRunInput({
          runId: "run-acct-b-fresh",
          workDir,
          onBound: (info) => boundB.push(info),
        }),
      );
      await h4.done;
      assert.strictEqual(boundB.length, 1);
      assert.strictEqual(boundB[0]?.nativeSessionRef, "thread-srv-2");
      assert.strictEqual(boundB[0]?.credentialGeneration, 1);

      const h5 = await adapter.startRun(
        makeCodexRunInput({
          runId: "run-acct-b-resume-own",
          workDir,
          providerSessionId: boundB[0]?.providerSessionId ?? null,
          nativeSessionRef: "thread-srv-2",
        }),
      );
      await h5.done;
      assert.deepStrictEqual(resumedRefsByServer.get(2), ["thread-srv-2"]);
    } finally {
      adapter.dispose?.(50);
    }
  });

  it("rejects generic identity placeholders as null fingerprints while preserving real account identifiers", async () => {
    const genericOutputs = [
      "Logged in using ChatGPT",
      "Logged in. Account: unknown",
      "Logged in. Login: successful",
      "Authenticated. User: default",
      "Logged in. Org: none",
    ];
    const codexSpec = makeCodexCliSpec();
    const agySpec = makeAntigravityCliSpec();

    for (const output of genericOutputs) {
      const codexCap = await probeProviderCapability(codexSpec, {
        deps: {
          resolvedPath: () => "/usr/local/bin",
          findBinary: () => "/usr/local/bin/codex",
          execProbe: async (_bin, args) =>
            args[0] === "--version" ? codexExecOk("codex-cli 0.177.4") : codexExecOk(output),
        },
      });
      assert.strictEqual(codexCap.status, "ready");
      assert.strictEqual(
        codexCap.accountFingerprint,
        null,
        `Expected null fingerprint for generic Codex status "${output}"`,
      );

      const agyCap = await probeProviderCapability(agySpec, {
        deps: {
          resolvedPath: () => "/usr/local/bin",
          findBinary: () => "/usr/local/bin/agy",
          execProbe: async (_bin, args) =>
            args[0] === "--version" ? codexExecOk("agy 1.5.1") : codexExecOk(output),
        },
      });
      assert.strictEqual(agyCap.status, "ready");
      assert.strictEqual(
        agyCap.accountFingerprint,
        null,
        `Expected null fingerprint for generic Antigravity status "${output}"`,
      );
    }

    const realAlpha = await probeProviderCapability(codexSpec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/codex",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? codexExecOk("codex-cli 0.177.4")
            : codexExecOk("Logged in. Account: acct_alpha"),
      },
    });
    const realBeta = await probeProviderCapability(codexSpec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/codex",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? codexExecOk("codex-cli 0.177.4")
            : codexExecOk("Logged in as beta@example.com"),
      },
    });
    assert.isString(realAlpha.accountFingerprint);
    assert.isString(realBeta.accountFingerprint);
    assert.notStrictEqual(realAlpha.accountFingerprint, realBeta.accountFingerprint);
  });

  it("permanently disables Claude fresh-session retry after an empty successful result", async () => {
    const workDir = makeTempDir("zeke-claude-post-success-");
    let queryCalls = 0;
    const boundRefs: Array<string> = [];
    const terminals: Array<{ readonly status: string; readonly errorCode?: string | null }> = [];

    const queryRunner: ClaudeQueryRunner = () => {
      queryCalls += 1;
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "system", subtype: "init", session_id: "old-session" };
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: "old-session",
          };
          throw new Error("No conversation found with session ID: old-session");
        },
        interrupt: async () => {},
        close: () => {},
      };
    };

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: makeReadyClaudeDiscoveryDeps(),
      queryRunner,
    });

    const input: AdapterRunInput = {
      runId: "run-claude-empty-success",
      chatId: "chat-claude-empty-success",
      prompt: "Delta follow-up prompt",
      fallbackPrompt: "Full conversation handoff prompt",
      workDir,
      protectedRoots: [],
      inputsDir: null,
      attachments: [],
      target: {
        provider: "claude-code",
        providerInstanceId: "claude-code-default",
        model: "claude-sonnet-4-6",
        options: { permissionMode: "supervised", reasoningEffort: "medium" },
      },
      providerSessionId: "ps-old",
      nativeSessionRef: "old-session",
      sessionCredentialGeneration: 0,
      resumeGeneration: 0,
      processHost: makeProcessHost({
        registerAndAwaitAck: async () => {},
        notifyExited: () => {},
      }),
      emitter: {
        emitStarted: () => {},
        emitTextDelta: () => {},
        emitActivity: () => {},
        emitPlan: () => {},
        requestApproval: async () => ({ decision: "denied", decisionNote: null }),
        emitApprovalSettled: () => {},
        emitProviderSessionBound: (info) => boundRefs.push(info.nativeSessionRef),
        emitTerminal: (info) => terminals.push(info),
      },
      abortSignal: new AbortController().signal,
    };

    const handle = await adapter.startRun(input);
    await handle.done;

    assert.strictEqual(queryCalls, 1, "Must never retry fresh after an empty success result");
    assert.deepStrictEqual(boundRefs, ["old-session"]);
    assert.strictEqual(terminals.length, 1);
    assert.strictEqual(terminals[0]?.status, "failed");
  });
});
