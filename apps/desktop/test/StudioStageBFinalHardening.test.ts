import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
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
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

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
      "Logged in. Account: not available",
      "Logged in. Account: not set",
      "Logged in. Account: not provided",
      "Logged in. User: no account",
      "Logged in. Account: unknown user",
      "Logged in. Account: not-set",
      "Logged in. Account: not-provided",
      "Logged in. Account: not-known",
      "Logged in. Account: not-disclosed",
      "Logged in. Account: not-yet-set",
      "Logged in. Account: unknown-user",
      "Logged in. Account: unknown-user-id",
      "Logged in. Account: unknown-username",
      "Logged in. Account: no-user-id",
      "Logged in. Account: no-account-id",
      "Logged in. Account: missing-user-id",
      "Logged in. Account: api.key",
      "Logged in. Account: api/key",
      "Logged in. Org: org_shared",
      "Logged in. Org: org_shared User: unknown",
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

    // Multiple whitespace-separated identity fields on one line must ALL contribute.
    const sharedOrgAlpha = await probeProviderCapability(codexSpec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/codex",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? codexExecOk("codex-cli 0.177.4")
            : codexExecOk("Logged in. Org: org_shared Account: acct_alpha"),
      },
    });
    const sharedOrgBeta = await probeProviderCapability(codexSpec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/codex",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? codexExecOk("codex-cli 0.177.4")
            : codexExecOk("Logged in. Org: org_shared Account: acct_beta"),
      },
    });
    assert.isString(sharedOrgAlpha.accountFingerprint);
    assert.isString(sharedOrgBeta.accountFingerprint);
    assert.notStrictEqual(sharedOrgAlpha.accountFingerprint, sharedOrgBeta.accountFingerprint);

    // Distinct real identifiers starting with words like `guest-` must NOT collide.
    const guest123 = await probeProviderCapability(codexSpec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/codex",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? codexExecOk("codex-cli 0.177.4")
            : codexExecOk("Logged in. Org: org_shared User: guest-123"),
      },
    });
    const guest456 = await probeProviderCapability(codexSpec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/codex",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? codexExecOk("codex-cli 0.177.4")
            : codexExecOk("Logged in. Org: org_shared User: guest-456"),
      },
    });
    assert.isString(guest123.accountFingerprint);
    assert.isString(guest456.accountFingerprint);
    assert.notStrictEqual(guest123.accountFingerprint, guest456.accountFingerprint);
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

  it("awaits in-flight daemon retirement before publishing cancellation when an ID-less turn/start result arrives at stdout EOF", async () => {
    const workDir = makeTempDir("zeke-codex-idless-eof-");
    const timeline: Array<string> = [];
    const startReceived = createDeferred();
    let releaseIdlessEof!: () => void;
    let terminalStatus: string | null = null;

    const adapter = makeCodexAdapter({
      discoveryDeps: makeReadyCodexDeps(),
      spawnServer: async () => {
        const mock = makeMockCodexRpcServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-eof" } } });
          } else if (method === "turn/start") {
            startReceived.resolve();
            releaseIdlessEof = () => {
              // Emit an ID-less result AND close stdout in the same tick so transport
              // closes before `lateResp` finishes handling the missing turnId.
              send({ jsonrpc: "2.0", id: msg.id, result: {} });
              mock.stdout.end();
            };
          }
        });
        return {
          stdin: mock.stdin,
          stdout: mock.stdout,
          terminate: async () => {
            timeline.push("retiring");
            await new Promise((resolve) => setTimeout(resolve, 80));
            await mock.terminate();
            timeline.push("daemon_terminated");
          },
        };
      },
    });

    const harness = makeDirectRuntimeHarness({
      adapters: [adapter],
      onOutbound: (env) => {
        if (env.payload["_tag"] === "RunTerminal" && env.payload.runId === "run-idless-eof") {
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
          runId: "run-idless-eof",
          chatId: "chat-idless-eof",
          prompt: "Start then EOF",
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

      await startReceived.promise;
      harness.sendMain(
        {
          _tag: "CancelRun",
          runId: "run-idless-eof",
          reason: "user_cancelled",
        },
        3,
      );
      process.nextTick(() => releaseIdlessEof());

      await waitFor(() => terminalStatus !== null, 4_000);
      assert.strictEqual(terminalStatus, "cancelled");
      assert.deepStrictEqual(timeline, ["retiring", "daemon_terminated", "run_terminal"]);
    } finally {
      await harness.runtime.stop();
      adapter.dispose?.(50);
    }
  });

  it.effect(
    "persists session retirement in SQLite, resyncs recreated runners on crash, and binds fresh sessions even with custom configDir",
    () =>
      Effect.gen(function* () {
        const customCodexHome = makeTempDir("zeke-codex-custom-home-");
        let activeAccount = "acct_alpha";
        let adapterEpoch = 0;
        const resumedRefs: Array<string> = [];
        const retiredCallsByEpoch: Array<{
          readonly epoch: number;
          readonly configDir: string | null;
          readonly credentialGeneration: number;
        }> = [];

        const makeFreshCodexAdapter = () => {
          adapterEpoch += 1;
          const currentEpoch = adapterEpoch;
          let turnSeq = 0;
          const inner = makeCodexAdapter({
            configDir: customCodexHome,
            discoveryDeps: {
              resolvedPath: () => "/usr/local/bin",
              findBinary: () => "/usr/local/bin/codex",
              execProbe: async (_bin, args) =>
                args[0] === "--version"
                  ? codexExecOk("codex-cli 0.177.4")
                  : codexExecOk(`Logged in. Account: ${activeAccount}`),
            },
            spawnServer: async () =>
              makeMockCodexRpcServer((msg, send) => {
                const method = typeof msg.method === "string" ? msg.method : "";
                if (method === "initialize") {
                  send({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (method === "thread/start") {
                  send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { thread: { id: `thread-epoch-${currentEpoch}` } },
                  });
                } else if (method === "thread/resume") {
                  const params = isRecord(msg.params) ? msg.params : undefined;
                  const threadId =
                    typeof params?.threadId === "string"
                      ? params.threadId
                      : `thread-epoch-${currentEpoch}`;
                  resumedRefs.push(threadId);
                  send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
                } else if (method === "turn/start") {
                  const params = isRecord(msg.params) ? msg.params : undefined;
                  turnSeq += 1;
                  const turnId = `turn-${currentEpoch}-${turnSeq}`;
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
              }),
          });
          return {
            ...inner,
            retireSessions: async (filter: {
              readonly configDir: string | null;
              readonly credentialGeneration: number;
            }) => {
              retiredCallsByEpoch.push({
                epoch: currentEpoch,
                configDir: filter.configDir,
                credentialGeneration: filter.credentialGeneration,
              });
              return inner.retireSessions(filter);
            },
          };
        };

        const { layer, crashRunner } = makeStudioHarness({
          adapters: () => [makeFreshCodexAdapter()],
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const created = yield* studio.createChat({ title: "Account Switch Persistence" });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const chatId = created.data.chatId;

          const target = {
            provider: "codex" as const,
            providerInstanceId: "codex-default",
            model: "gpt-5.4",
            options: { permissionMode: "supervised" as const, reasoningEffort: "medium" as const },
          };

          // 1. Account A binds `thread-epoch-1` in SQLite at generation 0 under `customCodexHome`.
          const run1 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-acct-a-1",
            prompt: "Hello from Account A",
            target,
          });
          assert.isTrue(run1.ok);
          if (!run1.ok) return;

          yield* waitForEffect(() =>
            store
              .listRuns(scopeA, chatId)
              .pipe(
                Effect.map((runs) =>
                  runs.some((r) => r.runId === run1.data.run.runId && r.status === "completed"),
                ),
              ),
          );
          const sessionsAfterA = yield* store.listProviderSessionsForChat(scopeA, chatId);
          assert.strictEqual(sessionsAfterA.length, 1);
          assert.strictEqual(sessionsAfterA[0]?.nativeSessionRef, "thread-epoch-1");
          assert.strictEqual(sessionsAfterA[0]?.configDir, customCodexHome);
          assert.notStrictEqual(sessionsAfterA[0]?.status, "retired");

          // 2. Switch CLI to Account B without probing capabilities and send a follow-up turn.
          activeAccount = "acct_beta";
          const run2 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-acct-b-stale",
            prompt: "Follow-up after silent account switch",
            target,
          });
          assert.isTrue(run2.ok);
          if (!run2.ok) return;

          // Adapter detects switch -> emits `codex_session_retired` -> Main persists SQLite retirement.
          yield* waitForEffect(() =>
            Effect.all([
              store.listRuns(scopeA, chatId),
              store.listProviderSessionsForChat(scopeA, chatId),
            ]).pipe(
              Effect.map(
                ([runs, sessions]) =>
                  runs.some(
                    (r) =>
                      r.runId === run2.data.run.runId &&
                      r.status === "failed" &&
                      r.errorCode === "codex_session_retired",
                  ) && sessions.every((s) => s.status === "retired"),
              ),
            ),
          );

          // 3. Crash and recreate the runner through Main. Main must resync retirement
          // (`credentialGeneration: 1`) to epoch 2 and start a fresh session on `thread-epoch-2`
          // preserving custom `configDir` without ever resuming `thread-epoch-1`.
          crashRunner();

          const run3 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-acct-b-fresh-after-crash",
            prompt: "Fresh turn after runner recreation",
            target,
          });
          assert.isTrue(run3.ok);
          if (!run3.ok) return;

          yield* waitForEffect(() =>
            store
              .listRuns(scopeA, chatId)
              .pipe(
                Effect.map((runs) =>
                  runs.some((r) => r.runId === run3.data.run.runId && r.status === "completed"),
                ),
              ),
          );

          assert.isAtLeast(adapterEpoch, 2);
          assert.isTrue(
            retiredCallsByEpoch.some(
              (c) => c.epoch >= 2 && c.configDir === customCodexHome && c.credentialGeneration >= 1,
            ),
            "Recreated runner must receive resynced retirement boundary for customCodexHome",
          );
          assert.deepStrictEqual(resumedRefs, []);
          const sessionsAfterB = yield* store.listProviderSessionsForChat(scopeA, chatId);
          const freshB = sessionsAfterB.find((s) => s.nativeSessionRef === "thread-epoch-2");
          assert.isDefined(
            freshB,
            "Fresh session on customCodexHome must persist after retirement",
          );
          assert.strictEqual(freshB?.configDir, customCodexHome);
          assert.isAtLeast(freshB?.credentialGeneration ?? 0, 1);
          assert.isString(
            freshB?.accountFingerprint,
            "Fresh session must persist Account B's verified accountFingerprint in SQLite",
          );

          // 4. Crash the runner AGAIN and switch to Account C (cold epoch 3).
          // Because `thread-epoch-2` persisted Account B's fingerprint in SQLite, Main
          // sends `expectedAccountFingerprint` on cold resume and Epoch 3 rejects
          // `thread-epoch-2` with `codex_session_retired` instead of resuming B's session.
          crashRunner();
          activeAccount = "acct_gamma";

          const run4 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-acct-c-cold-stale",
            prompt: "Attempt resume after second crash + switch to Account C",
            target,
          });
          assert.isTrue(run4.ok);
          if (!run4.ok) return;

          yield* waitForEffect(() =>
            Effect.all([
              store.listRuns(scopeA, chatId),
              store.listProviderSessionsForChat(scopeA, chatId),
            ]).pipe(
              Effect.map(
                ([runs, sessions]) =>
                  runs.some(
                    (r) =>
                      r.runId === run4.data.run.runId &&
                      r.status === "failed" &&
                      r.errorCode === "codex_session_retired",
                  ) && sessions.every((s) => s.status === "retired"),
              ),
            ),
          );
          assert.deepStrictEqual(resumedRefs, []);

          // 5. Next turn on Account C binds a brand-new session with Account C's fingerprint,
          // and a subsequent follow-up on Account C resumes it cleanly without re-probing Main.
          const run5 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-acct-c-fresh",
            prompt: "Fresh turn on Account C",
            target,
          });
          assert.isTrue(run5.ok);
          if (!run5.ok) return;

          yield* waitForEffect(() =>
            store
              .listRuns(scopeA, chatId)
              .pipe(
                Effect.map((runs) =>
                  runs.some((r) => r.runId === run5.data.run.runId && r.status === "completed"),
                ),
              ),
          );
          assert.deepStrictEqual(resumedRefs, []);
          const sessionsAfterC = yield* store.listProviderSessionsForChat(scopeA, chatId);
          const freshC = sessionsAfterC.find((s) => s.status !== "retired");
          assert.isDefined(freshC);
          assert.notStrictEqual(freshC?.nativeSessionRef, "thread-epoch-2");
          assert.isString(freshC?.accountFingerprint);
          assert.notStrictEqual(freshC?.accountFingerprint, freshB?.accountFingerprint);

          const run6 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-acct-c-followup",
            prompt: "Valid follow-up on Account C",
            target,
          });
          assert.isTrue(run6.ok);
          if (!run6.ok) return;

          yield* waitForEffect(() =>
            store
              .listRuns(scopeA, chatId)
              .pipe(
                Effect.map((runs) =>
                  runs.some((r) => r.runId === run6.data.run.runId && r.status === "completed"),
                ),
              ),
          );
          assert.deepStrictEqual(resumedRefs, [freshC?.nativeSessionRef]);
        }).pipe(Effect.provide(layer));
      }),
  );
});
