import { assert, describe, it } from "@effect/vitest";
import type { RunnerModelInfo, RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { commitRunPayload } from "../src/main/studio/runnerEventCommitter.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeFileStudioModelCache } from "../src/main/studio/studioCapabilityCache.ts";
import {
  fallbackAuthCommands,
  fallbackInstallCommands,
} from "../src/main/studio/studioProviderActions.ts";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { parseCodexAuthStatus } from "../src/runner/adapters/cliDiscovery.ts";
import {
  type ClaudeQueryRunner,
  makeClaudeCodeAdapter,
} from "../src/runner/adapters/claudeCodeAdapter.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import {
  mapCodexPermissionPolicy,
  validateCodexFileSystemPermissions,
} from "../src/runner/adapters/codexProtocol.ts";
import { createCodexTurnRouter } from "../src/runner/adapters/codexRouting.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type {
  AdapterApprovalOutcome,
  AdapterApprovalRequest,
  AdapterRunInput,
} from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";
import {
  makeAntigravityRunInput,
  makeMockAcpServer,
  makeReadyAntigravityDeps,
} from "./studioAntigravityTestHelpers.ts";
import {
  codexExecOk,
  createDeferred,
  makeCodexRunInput,
  makeMockCodexRpcServer,
  makeReadyCodexDeps,
  type MockCodexRpcServer,
} from "./studioCodexTestHelpers.ts";
import {
  cleanupTempDirs,
  makeReadyClaudeDiscoveryDeps,
  makeTempDir,
  waitFor,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const makeClaudeInput = (overrides: {
  readonly workDir: string;
  readonly providerSessionId?: string | null;
  readonly nativeSessionRef?: string | null;
  readonly prompt?: string;
  readonly fallbackPrompt?: string | null;
  readonly onApproval?: (req: AdapterApprovalRequest) => Promise<AdapterApprovalOutcome>;
  readonly onBound?: (info: {
    readonly providerSessionId: string;
    readonly nativeSessionRef: string;
  }) => void;
  readonly onTerminal?: (info: {
    readonly status: string;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
  }) => void;
}): AdapterRunInput => ({
  runId: "run-claude-hardening",
  chatId: "chat-1",
  prompt: overrides.prompt ?? "Hello Claude",
  fallbackPrompt: overrides.fallbackPrompt ?? null,
  workDir: overrides.workDir,
  protectedRoots: [],
  inputsDir: null,
  attachments: [],
  target: {
    providerInstanceId: "claude-code:default",
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    options: { permissionMode: "supervised", reasoningEffort: "medium" },
  },
  providerSessionId: overrides.providerSessionId ?? null,
  nativeSessionRef: overrides.nativeSessionRef ?? null,
  resumeGeneration: 0,
  processHost: makeProcessHost({
    registerAndAwaitAck: async () => {},
    notifyExited: () => {},
  }),
  abortSignal: new AbortController().signal,
  emitter: {
    emitStarted: () => {},
    emitTextDelta: () => {},
    emitActivity: () => {},
    emitPlan: () => {},
    requestApproval: (req) =>
      overrides.onApproval?.(req) ?? Promise.resolve({ decision: "denied", decisionNote: null }),
    emitApprovalSettled: () => {},
    emitProviderSessionBound: (info) => {
      overrides.onBound?.({
        providerSessionId: info.providerSessionId,
        nativeSessionRef: info.nativeSessionRef,
      });
    },
    emitTerminal: (info) => {
      overrides.onTerminal?.(info);
    },
  },
});

const makeCap = (
  provider: StudioProvider,
  overrides: Partial<RunnerProviderCapability> = {},
): RunnerProviderCapability => ({
  provider,
  status: "ready",
  binaryPath: `/usr/local/bin/${provider}`,
  version: "2.1.0",
  minimumVersion: "1.5.1",
  configDir: null,
  models: [`${provider}-model`],
  authCommand: fallbackAuthCommands[provider],
  installCommand: fallbackInstallCommands[provider],
  detail: "Ready.",
  ...overrides,
});

describe("Stage B Adapter & Credential Security Hardening", () => {
  it("P1-1: Codex allow_edits prompts on commands, auto-approves verified workDir file changes, and blocks protected cwd/read grants", async () => {
    const scopeDir = makeTempDir("zeke-codex-allow-edits-");
    const workDir = path.join(scopeDir, "chats", "chat-1", "work");
    const libraryDir = path.join(scopeDir, "library");
    const outsideDir = realpathSync.native(makeTempDir("zeke-codex-outside-"));
    mkdirSync(workDir, { recursive: true });
    mkdirSync(libraryDir, { recursive: true });
    writeFileSync(path.join(workDir, "draft.txt"), "hello", "utf8");

    const policy = mapCodexPermissionPolicy("allow_edits", workDir, [scopeDir, libraryDir]);
    assert.strictEqual(policy.approvalPolicy, "untrusted");
    assert.strictEqual(policy.approvalsReviewer, "user");
    assert.strictEqual(policy.sandbox, "workspace-write");
    assert.deepStrictEqual(policy.sandboxPolicy.writableRoots, [realpathSync.native(workDir)]);

    // `permissions.fileSystem.read` must also reject protected roots (e.g. other accounts / library).
    const protectedRead = validateCodexFileSystemPermissions(
      { read: [libraryDir] },
      { workDir, mode: "allow_edits", protectedRoots: [scopeDir, libraryDir] },
    );
    assert.isFalse(protectedRead.ok);

    const serverRef: { current: MockCodexRpcServer | null } = { current: null };
    const responses = new Map<number, Record<string, unknown>>();
    const promptedKinds: Array<string> = [];
    let threadStartReviewer: unknown;
    let turnStartApprovalPolicy: unknown;
    let turnStartReviewer: unknown;

    const adapter = makeCodexAdapter({
      discoveryDeps: makeReadyCodexDeps(),
      spawnServer: async () => {
        const srv = makeMockCodexRpcServer((msg, send) => {
          if (typeof msg.id === "number" && msg.method === undefined) {
            responses.set(msg.id, msg);
            return;
          }
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.177.4" } });
          } else if (method === "thread/start") {
            const params = isRecord(msg.params) ? msg.params : {};
            threadStartReviewer = params.approvalsReviewer;
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-ae-1" } } });
          } else if (method === "turn/start") {
            const params = isRecord(msg.params) ? msg.params : {};
            turnStartApprovalPolicy = params.approvalPolicy;
            turnStartReviewer = params.approvalsReviewer;
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-ae-1" } } });
          }
        });
        serverRef.current = srv;
        return srv;
      },
    });

    const handle = await adapter.startRun(
      makeCodexRunInput({
        workDir,
        protectedRoots: [scopeDir, libraryDir],
        target: {
          providerInstanceId: "codex:default",
          provider: "codex",
          model: "gpt-5.3-codex",
          options: { permissionMode: "allow_edits", reasoningEffort: "medium" },
        },
        onApproval: async (req) => {
          promptedKinds.push(req.kind);
          return { decision: "denied", decisionNote: null };
        },
      }),
    );

    await waitFor(() => turnStartApprovalPolicy !== undefined);
    assert.strictEqual(threadStartReviewer, "user");
    assert.strictEqual(turnStartApprovalPolicy, "untrusted");
    assert.strictEqual(turnStartReviewer, "user");

    // 1. Command inside workDir MUST prompt in allow_edits.
    serverRef.current?.send({
      jsonrpc: "2.0",
      id: 101,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr-ae-1", turnId: "turn-ae-1", command: "ls", cwd: workDir },
    });
    // 2. Command with cwd inside protected libraryDir MUST be declined without prompting.
    serverRef.current?.send({
      jsonrpc: "2.0",
      id: 102,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr-ae-1", turnId: "turn-ae-1", command: "ls", cwd: libraryDir },
    });
    // 3. Verified fileChange inside workDir MUST auto-approve without prompting.
    serverRef.current?.send({
      jsonrpc: "2.0",
      id: 103,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thr-ae-1",
        turnId: "turn-ae-1",
        changes: [{ path: path.join(workDir, "draft.txt") }],
      },
    });
    // 4. FileChange with escaping grantRoot outside workDir MUST be declined outright without prompting.
    serverRef.current?.send({
      jsonrpc: "2.0",
      id: 104,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thr-ae-1",
        turnId: "turn-ae-1",
        grantRoot: outsideDir,
        changes: [{ path: path.join(workDir, "draft.txt") }],
      },
    });
    // 5. Pathless fileChange MUST prompt instead of auto-approving in allow_edits.
    serverRef.current?.send({
      jsonrpc: "2.0",
      id: 105,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thr-ae-1",
        turnId: "turn-ae-1",
      },
    });

    await waitFor(() => [101, 102, 103, 104, 105].every((id) => responses.has(id)));
    assert.deepStrictEqual(responses.get(101)?.result, { decision: "decline" });
    assert.deepStrictEqual(responses.get(102)?.result, { decision: "decline" });
    assert.deepStrictEqual(responses.get(103)?.result, { decision: "accept" });
    assert.deepStrictEqual(responses.get(104)?.result, { decision: "decline" });
    assert.deepStrictEqual(responses.get(105)?.result, { decision: "decline" });
    assert.deepStrictEqual(promptedKinds, ["command", "file_write"]);

    serverRef.current?.send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "thr-ae-1", turn: { id: "turn-ae-1", status: "completed" } },
    });
    await handle.done;
    adapter.dispose?.();
  });

  it("P1-2: Antigravity fails closed when ACP omits modes metadata and rejects session/set_mode", async () => {
    const workDir = makeTempDir("zeke-agy-no-modes-");
    let promptReached = false;
    let terminal: { readonly status: string; readonly errorCode?: string | null } | undefined;

    const adapter = makeAntigravityAdapter({
      discoveryDeps: makeReadyAntigravityDeps(),
      spawnAcp: async () =>
        makeMockAcpServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (method === "session/new") {
            // Omit `modes` metadata completely.
            send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-no-modes-1" } });
          } else if (method === "session/set_mode") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: "session/set_mode unsupported" },
            });
          } else if (method === "session/prompt") {
            promptReached = true;
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }),
    });

    const handle = await adapter.startRun(
      makeAntigravityRunInput({
        workDir,
        onTerminal: (info) => {
          terminal = info;
        },
      }),
    );
    await handle.done;

    assert.isFalse(promptReached, "session/prompt must never execute without verified supervision");
    assert.strictEqual(terminal?.status, "failed");
    assert.strictEqual(terminal?.errorCode, "antigravity_supervised_mode_unavailable");
    adapter.dispose?.();
  });

  it("P1-4: Claude Code & Codex reject runs retired during discovery, and Main rejects stale ProviderSessionBound", async () => {
    // 1. Claude Code mid-discovery retirement.
    const claudeDir = makeTempDir("zeke-claude-probe-retire-");
    const claudeEntered = createDeferred();
    const claudeRelease = createDeferred();
    let claudeSdkCalled = false;
    let claudeTerminal: { readonly status: string; readonly errorCode?: string | null } | undefined;

    const claudeAdapter = makeClaudeCodeAdapter({
      discoveryDeps: {
        ...makeReadyClaudeDiscoveryDeps("claude-sonnet-4-6"),
        execProbe: async (_bin, args) => {
          if (args[0] === "--version") {
            return { stdout: "2.1.50 (Claude Code)", stderr: "", exitCode: 0, timedOut: false };
          }
          claudeEntered.resolve();
          await claudeRelease.promise;
          return {
            stdout: JSON.stringify({ loggedIn: true, email: "a@example.com" }),
            stderr: "",
            exitCode: 0,
            timedOut: false,
          };
        },
      },
      queryRunner: () => {
        claudeSdkCalled = true;
        throw new Error("should not run");
      },
    });

    const claudeStart = claudeAdapter.startRun(
      makeClaudeInput({
        workDir: claudeDir,
        providerSessionId: "ps-old",
        nativeSessionRef: "claude-old",
        onTerminal: (info) => {
          claudeTerminal = info;
        },
      }),
    );
    await claudeEntered.promise;
    await claudeAdapter.retireSessions({ configDir: null, credentialGeneration: 1 });
    claudeRelease.resolve();
    const claudeHandle = await claudeStart;
    await claudeHandle.done;
    assert.isFalse(claudeSdkCalled);
    assert.strictEqual(claudeTerminal?.status, "failed");
    assert.strictEqual(claudeTerminal?.errorCode, "claude_session_retired");

    // 2. Codex mid-discovery retirement.
    const codexDir = makeTempDir("zeke-codex-probe-retire-");
    const codexEntered = createDeferred();
    const codexRelease = createDeferred();
    let codexSpawned = false;
    let codexTerminal: { readonly status: string; readonly errorCode?: string | null } | undefined;

    const codexAdapter = makeCodexAdapter({
      discoveryDeps: {
        ...makeReadyCodexDeps(),
        execProbe: async (_bin, args) => {
          if (args[0] === "--version") {
            return codexExecOk("codex-cli 0.177.4");
          }
          codexEntered.resolve();
          await codexRelease.promise;
          return codexExecOk("Logged in using ChatGPT");
        },
      },
      spawnServer: async () => {
        codexSpawned = true;
        throw new Error("should not spawn");
      },
    });

    const codexStart = codexAdapter.startRun(
      makeCodexRunInput({
        workDir: codexDir,
        providerSessionId: "ps-codex-old",
        nativeSessionRef: "thr-old",
        onTerminal: (info) => {
          codexTerminal = info;
        },
      }),
    );
    await codexEntered.promise;
    await codexAdapter.retireSessions({ configDir: null, credentialGeneration: 1 });
    codexRelease.resolve();
    const codexHandle = await codexStart;
    await codexHandle.done;
    assert.isFalse(codexSpawned);
    assert.strictEqual(codexTerminal?.status, "failed");
    assert.strictEqual(codexTerminal?.errorCode, "codex_session_retired");
    codexAdapter.dispose?.();

    // 3. Main defense-in-depth rejects stale ProviderSessionBound.
    const harness = makeStudioHarness({
      adapters: () => [makeFakeAdapter({ provider: "codex", models: ["gpt-5.3-codex"] })],
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const studio = yield* Studio;
        const created = yield* studio.createChat({ title: "Policy check" });
        assert.isTrue(created.ok);
        if (!created.ok) return;
        const chatId = created.data.chatId;
        const started = yield* store.startRun(scopeA, {
          chatId,
          prompt: "hi",
          attachments: [],
          clientRequestId: "req-stale-bind",
          target: {
            providerInstanceId: "codex:default",
            provider: "codex",
            model: "gpt-5.3-codex",
            options: { permissionMode: "supervised", reasoningEffort: "medium" },
          },
        });
        yield* commitRunPayload(
          store,
          {
            runId: started.run.runId,
            scope: scopeA,
            chatId,
          },
          {
            _tag: "ProviderSessionBound",
            runId: started.run.runId,
            providerSessionId: "ps-stale-1",
            provider: "codex",
            providerInstanceId: "codex:default",
            nativeSessionRef: "thr-stale",
            configDir: null,
            credentialGeneration: 0,
          },
          () => ({ minCredentialGeneration: 2, expectedConfigDir: null }),
        );
        const saved = yield* store.getProviderSession(scopeA, "ps-stale-1");
        assert.isUndefined(saved, "stale credentialGeneration bind must not be persisted");
      }).pipe(Effect.provide(harness.layer), Effect.scoped),
    );
  });

  it("P1-5: Codex cancel() retires and reaps pooled daemon when turn/interrupt fails or turn/completed never arrives", async () => {
    for (const mode of ["interrupt_rejected", "interrupt_unconfirmed"] as const) {
      const workDir = makeTempDir(`zeke-codex-cancel-${mode}-`);
      let terminateCalls = 0;
      const turnActive = createDeferred();
      let terminalStatus: string | undefined;

      const adapter = makeCodexAdapter({
        discoveryDeps: makeReadyCodexDeps(),
        cancelConfirmTimeoutMillis: 80,
        spawnServer: async () => {
          const srv = makeMockCodexRpcServer((msg, send) => {
            const method = typeof msg.method === "string" ? msg.method : "";
            if (method === "initialize") {
              send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.177.4" } });
            } else if (method === "thread/start") {
              send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-c1" } } });
            } else if (method === "turn/start") {
              send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-c1" } } });
              // Emit a delta after the start ack so the test waits until `confirmTurnId` has run.
              setTimeout(() => {
                send({
                  jsonrpc: "2.0",
                  method: "item/agentMessage/delta",
                  params: { threadId: "thr-c1", turnId: "turn-c1", delta: "working" },
                });
              }, 10);
            } else if (method === "turn/interrupt") {
              if (mode === "interrupt_rejected") {
                send({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32000, message: "interrupt failed" },
                });
              } else {
                // Acknowledge interrupt, but deliberately never emit `turn/completed`.
                send({ jsonrpc: "2.0", id: msg.id, result: {} });
              }
            }
          });
          const origTerminate = srv.terminate;
          return {
            ...srv,
            terminate: async (grace) => {
              terminateCalls += 1;
              return origTerminate(grace);
            },
          };
        },
      });

      const handle = await adapter.startRun(
        makeCodexRunInput({
          workDir,
          onDelta: () => {
            turnActive.resolve();
          },
          onTerminal: (info) => {
            terminalStatus = info.status;
          },
        }),
      );
      await turnActive.promise;
      await handle.cancel("user_cancelled");
      await handle.done;

      assert.strictEqual(terminalStatus, "cancelled");
      assert.isAtLeast(
        terminateCalls,
        1,
        `pooled daemon must be retired and terminated on ${mode}`,
      );
      adapter.dispose?.();
    }
  });

  it("P1-6: Codex turn router drops notifications and declines approvals carrying contradictory (threadId, turnId)", async () => {
    const router = createCodexTurnRouter();
    const deltasA: Array<string> = [];
    let approvalsA = 0;

    const workDir = makeTempDir("zeke-codex-routing-");
    const inputA = makeCodexRunInput({
      workDir,
      onDelta: (d) => deltasA.push(d),
      onApproval: async () => {
        approvalsA += 1;
        return { decision: "approved", decisionNote: null };
      },
    });
    const controllerA = {
      input: inputA,
      threadId: "thread-A",
      turnId: "turn-A",
      cancelController: new AbortController(),
      fileChangePathsByItemId: new Map<string, ReadonlyArray<string>>(),
      streamedAgentMessageIds: new Set<string>(),
      hasUnkeyedAgentDelta: false,
      settled: false,
      isUserCancelled: () => false,
      settle: () => {},
    };
    router.confirmTurnId("thread-A", controllerA, "turn-A");

    // Contradictory threadId B with turnId A MUST be ignored on notifications...
    router.handleNotification({
      method: "item/agentMessage/delta",
      params: { threadId: "thread-B", turnId: "turn-A", delta: "CROSS-THREAD LEAK" },
    });
    assert.deepStrictEqual(deltasA, []);

    // ...and MUST be declined without prompting on approval requests.
    const approvalResult = await router.handleServerRequest({
      id: 99,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-B", turnId: "turn-A", command: "whoami" },
    });
    assert.deepStrictEqual(approvalResult, { decision: "decline" });
    assert.strictEqual(approvalsA, 0);

    // Matching (thread-A, turn-A) still delivers normally.
    router.handleNotification({
      method: "item/agentMessage/delta",
      params: { threadId: "thread-A", turnId: "turn-A", delta: "valid" },
    });
    assert.deepStrictEqual(deltasA, ["valid"]);
  });

  it("P1-7, P2-3 & P2-4: accountFingerprint switches retire sessions, never leak to renderer, and modelInfos redacts secrets on cache save", async () => {
    // 1. P2-4: Model cache redacts secrets/emails from `modelInfos` `label` & `description`.
    const cacheDir = makeTempDir("zeke-cache-redact-");
    const cachePath = path.join(cacheDir, "cache.json");
    const cache = makeFileStudioModelCache(cachePath);
    const leakyModel: RunnerModelInfo = {
      id: "claude-sonnet-4-6",
      label: "Sonnet for alice@example.com",
      description: "Token sk-ant-secret1234567890abcdef and Bearer tok_1234567890abcdef",
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["medium"],
    };
    await Effect.runPromise(
      cache.save(() => ({
        capabilities: [
          makeCap("claude-code", {
            models: ["claude-sonnet-4-6"],
            modelInfos: [leakyModel],
            accountFingerprint: "claude-code:0123456789abcdef",
          }),
        ],
        disconnectedByScope: {},
      })),
    );
    const rawDisk = readFileSync(cachePath, "utf8");
    assert.notInclude(rawDisk, "alice@example.com");
    assert.notInclude(rawDisk, "sk-ant-secret1234567890abcdef");
    assert.notInclude(rawDisk, "tok_1234567890abcdef");

    // 2. P1-7: Same binary/version/configDir with a new accountFingerprint retires persisted sessions
    //    AND `accountFingerprint` is stripped before reaching renderer snapshot capabilities.
    let currentFingerprint = "claude-code:aaaaaaaaaaaaaaaa";
    const retiredGenerations: Array<number> = [];
    const baseFake = makeFakeAdapter({
      provider: "claude-code",
      models: ["claude-sonnet-4-6"],
    });
    const fingerprintedAdapter = {
      ...baseFake,
      probeCapability: async (): Promise<RunnerProviderCapability> => ({
        ...(await baseFake.probeCapability()),
        accountFingerprint: currentFingerprint,
      }),
      retireSessions: async (filter: {
        readonly configDir: string | null;
        readonly credentialGeneration: number;
      }) => {
        retiredGenerations.push(filter.credentialGeneration);
        await baseFake.retireSessions(filter);
      },
    };

    const harness = makeStudioHarness({ adapters: () => [fingerprintedAdapter] });
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const studio = yield* Studio;
        const caps1 = yield* studio.getCapabilities(true);
        const cap1 = caps1.find((c) => c.provider === "claude-code");
        assert.isDefined(cap1);
        assert.isFalse(
          "accountFingerprint" in (cap1 as Record<string, unknown>),
          "private accountFingerprint must never be projected to renderer",
        );

        const created = yield* studio.createChat({ title: "Account switch" });
        assert.isTrue(created.ok);
        if (!created.ok) return;
        yield* store.upsertProviderSession(scopeA, {
          providerSessionId: "ps-fp-1",
          chatId: created.data.chatId,
          providerInstanceId: "claude-code:default",
          provider: "claude-code",
          nativeSessionRef: "native-fp-1",
          configDir: null,
          credentialGeneration: 0,
          status: "idle",
        });

        // Re-probing with the SAME accountFingerprint must NOT retire the session.
        yield* studio.getCapabilities(true);
        const beforeSwitch = yield* store.getProviderSession(scopeA, "ps-fp-1");
        assert.strictEqual(beforeSwitch?.status, "idle");
        assert.strictEqual(retiredGenerations.length, 0);

        // Switch CLI account inside the same profile (only accountFingerprint changes).
        currentFingerprint = "claude-code:bbbbbbbbbbbbbbbb";
        yield* studio.getCapabilities(true);

        const afterSwitch = yield* store.getProviderSession(scopeA, "ps-fp-1");
        assert.strictEqual(
          afterSwitch?.status,
          "retired",
          "accountFingerprint change must retire session",
        );
        assert.isAbove(retiredGenerations.length, 0);
      }).pipe(Effect.provide(harness.layer), Effect.scoped),
    );
  });

  it("P2-5: Claude Code does not retry fresh after tool/approval interaction even on resume-like error text", async () => {
    const workDir = makeTempDir("zeke-claude-no-retry-");
    let queryCalls = 0;
    let approvalCalls = 0;
    let terminal: { readonly status: string; readonly errorCode?: string | null } | undefined;

    const runner: ClaudeQueryRunner = ({ options }) => {
      queryCalls += 1;
      const gen = (async function* (): AsyncGenerator {
        // Trigger a tool/approval callback during the first attempt, then fail with
        // generic "failed to resume" text.
        if (options?.canUseTool !== undefined) {
          await options.canUseTool(
            "Bash",
            { command: "echo hi" },
            {
              signal: new AbortController().signal,
              toolUseID: "tool-1",
              requestId: "req-1",
            },
          );
        }
        if (queryCalls > 0) {
          throw new Error("failed to resume tool pipeline after execution");
        }
        yield { type: "system" };
      })();
      return Object.assign(gen, {
        interrupt: async () => {},
        close: () => {},
      });
    };

    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: makeReadyClaudeDiscoveryDeps("claude-sonnet-4-6"),
      queryRunner: runner,
    });

    const handle = await adapter.startRun(
      makeClaudeInput({
        workDir,
        providerSessionId: "ps-existing",
        nativeSessionRef: "claude-sess-1",
        fallbackPrompt: "Fallback prompt",
        onApproval: async () => {
          approvalCalls += 1;
          return { decision: "approved", decisionNote: null };
        },
        onTerminal: (info) => {
          terminal = info;
        },
      }),
    );
    await handle.done;

    assert.strictEqual(queryCalls, 1, "must never retry fresh after a tool/approval interaction");
    assert.strictEqual(approvalCalls, 1, "must never prompt the user a second time");
    assert.strictEqual(terminal?.status, "failed");
  });

  it("P1-5 pre-ack, P1-7 direct account switch, P1-8c Claude mid-init single bind & P2-4 sensitive model IDs", async () => {
    // 1. P1-5 pre-ack cancel: cancel while `turn/start` is pending -> late turn/start ack +
    //    turn/interrupt ack with NO `turn/completed` MUST retire & terminate the pooled daemon.
    const preAckDir = makeTempDir("zeke-codex-preack-");
    let preAckTerminates = 0;
    const startReceived = createDeferred();
    let resolveTurnStart!: () => void;
    let preAckStatus: string | undefined;

    const preAckAdapter = makeCodexAdapter({
      discoveryDeps: makeReadyCodexDeps(),
      cancelConfirmTimeoutMillis: 80,
      spawnServer: async () => {
        const srv = makeMockCodexRpcServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.177.4" } });
          } else if (method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-pre-1" } } });
          } else if (method === "turn/start") {
            startReceived.resolve();
            resolveTurnStart = () =>
              send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-pre-1" } } });
          } else if (method === "turn/interrupt") {
            // Acknowledge interrupt, but deliberately never send `turn/completed`.
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        });
        const origTerminate = srv.terminate;
        return {
          ...srv,
          terminate: async (grace) => {
            preAckTerminates += 1;
            return origTerminate(grace);
          },
        };
      },
    });
    const preAckHandle = await preAckAdapter.startRun(
      makeCodexRunInput({
        workDir: preAckDir,
        onTerminal: (info) => {
          preAckStatus = info.status;
        },
      }),
    );
    await startReceived.promise;
    const cancelWork = preAckHandle.cancel("user_cancelled");
    resolveTurnStart();
    await Promise.all([cancelWork, preAckHandle.done]);
    assert.strictEqual(preAckStatus, "cancelled");
    assert.isAtLeast(
      preAckTerminates,
      1,
      "pre-ack cancel with unconfirmed interrupt must retire & terminate daemon",
    );
    preAckAdapter.dispose?.();

    // 2. P1-7: generic auth text yields `accountFingerprint: null`, while email/ID yields hash;
    //    direct in-adapter account switch retires old daemon and refuses to resume old thread.
    assert.isNull(parseCodexAuthStatus(codexExecOk("Logged in using ChatGPT")).accountFingerprint);
    assert.isNotNull(
      parseCodexAuthStatus(codexExecOk("Logged in as alice@example.com")).accountFingerprint,
    );

    const switchDir = makeTempDir("zeke-codex-acct-switch-");
    let currentAccountStatus = "Logged in as alice@example.com";
    let spawnCount = 0;
    let terminateCount = 0;
    let resumedAttempted = false;
    const switchAdapter = makeCodexAdapter({
      discoveryDeps: {
        ...makeReadyCodexDeps(),
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? codexExecOk("codex-cli 0.177.4")
            : codexExecOk(currentAccountStatus),
      },
      spawnServer: async () => {
        spawnCount += 1;
        const idx = spawnCount;
        const srv = makeMockCodexRpcServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.177.4" } });
          } else if (method === "thread/resume") {
            resumedAttempted = true;
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-old" } } });
          } else if (method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: `thr-acct-${idx}` } } });
          } else if (method === "turn/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: `turn-acct-${idx}` } } });
            send({
              jsonrpc: "2.0",
              method: "turn/completed",
              params: {
                threadId: `thr-acct-${idx}`,
                turn: { id: `turn-acct-${idx}`, status: "completed" },
              },
            });
          }
        });
        const origTerminate = srv.terminate;
        return {
          ...srv,
          terminate: async (grace) => {
            terminateCount += 1;
            return origTerminate(grace);
          },
        };
      },
    });
    const run1 = await switchAdapter.startRun(makeCodexRunInput({ workDir: switchDir }));
    await run1.done;
    assert.strictEqual(spawnCount, 1);

    // Switch CLI account directly between runs (probe discovers Account B, no Main recheck):
    // resuming Account A's old thread MUST fail closed and retire Account A's daemon!
    currentAccountStatus = "Logged in as bob@example.com";
    await switchAdapter.probeCapability();
    let run2Terminal: { readonly status: string; readonly errorCode?: string | null } | undefined;
    const run2 = await switchAdapter.startRun(
      makeCodexRunInput({
        workDir: switchDir,
        providerSessionId: "ps-acct-1",
        nativeSessionRef: "thr-acct-1",
        onTerminal: (info) => {
          run2Terminal = info;
        },
      }),
    );
    await run2.done;
    assert.strictEqual(run2Terminal?.status, "failed");
    assert.strictEqual(run2Terminal?.errorCode, "codex_session_retired");
    assert.isFalse(resumedAttempted);
    assert.isAtLeast(terminateCount, 1, "account switch must retire previous account daemon");

    // Fresh turn under Account B spawns a brand-new daemon.
    const run3 = await switchAdapter.startRun(makeCodexRunInput({ workDir: switchDir }));
    await run3.done;
    assert.strictEqual(spawnCount, 2);
    switchAdapter.dispose?.();

    // 3. P1-8c: Claude SDK mid-init retry emits ONLY the final fresh bind (never dual binds).
    const claudeInitDir = makeTempDir("zeke-claude-mid-init-");
    let attemptNum = 0;
    const boundRefs: Array<string> = [];
    const midInitAdapter = makeClaudeCodeAdapter({
      discoveryDeps: makeReadyClaudeDiscoveryDeps("claude-sonnet-4-6"),
      queryRunner: () => {
        attemptNum += 1;
        const currentAttempt = attemptNum;
        const gen = (async function* (): AsyncGenerator {
          if (currentAttempt === 1) {
            yield { type: "system", subtype: "init", session_id: "claude-old-init" };
            yield {
              type: "result",
              subtype: "error",
              is_error: true,
              errors: ["No conversation found with session ID: claude-old-init"],
            };
            return;
          }
          yield { type: "system", subtype: "init", session_id: "claude-fresh-2" };
          yield { type: "result", subtype: "success", result: "Recovered cleanly" };
        })();
        return Object.assign(gen, { interrupt: async () => {}, close: () => {} });
      },
    });
    const midInitHandle = await midInitAdapter.startRun(
      makeClaudeInput({
        workDir: claudeInitDir,
        providerSessionId: "ps-old-init",
        nativeSessionRef: "claude-old-init",
        fallbackPrompt: "Full fallback prompt",
        onBound: (info) => boundRefs.push(info.nativeSessionRef),
      }),
    );
    await midInitHandle.done;
    assert.deepStrictEqual(
      boundRefs,
      ["claude-fresh-2"],
      "mid-init resume failure must never emit a premature bind before fresh fallback",
    );

    // 4. P2-4: Sensitive model IDs (emails / secret tokens) are dropped from persisted cache.
    const cacheDir = makeTempDir("zeke-cache-id-redact-");
    const cachePath = path.join(cacheDir, "cache.json");
    const cache = makeFileStudioModelCache(cachePath);
    await Effect.runPromise(
      cache.save(() => ({
        capabilities: [
          makeCap("claude-code", {
            models: ["sk-ant-secret1234567890abcdef", "alice@example.com", "claude-sonnet-4-6"],
            modelInfos: [
              {
                id: "sk-ant-secret1234567890abcdef",
                label: "",
                description: null,
                isDefault: false,
                supportsEffort: false,
                supportedEfforts: [],
              },
              {
                id: "alice@example.com",
                label: "",
                description: null,
                isDefault: false,
                supportsEffort: false,
                supportedEfforts: [],
              },
              {
                id: "claude-sonnet-4-6",
                label: "Sonnet 4.6",
                description: null,
                isDefault: true,
                supportsEffort: true,
                supportedEfforts: ["medium"],
              },
            ],
          }),
        ],
        disconnectedByScope: {},
      })),
    );
    const diskText = readFileSync(cachePath, "utf8");
    assert.notInclude(diskText, "sk-ant-secret1234567890abcdef");
    assert.notInclude(diskText, "alice@example.com");
    const reloaded = cache.load();
    assert.deepStrictEqual(reloaded.capabilities[0]?.models, ["claude-sonnet-4-6"]);
  });
});
