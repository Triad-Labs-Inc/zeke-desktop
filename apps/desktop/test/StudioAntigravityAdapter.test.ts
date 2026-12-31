import type { RunnerProviderCapability } from "@zeke/shared";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import { studioDocumentToolSchemas } from "@zeke/shared";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import {
  antigravityDescriptor,
  makeAntigravityAdapter,
} from "../src/runner/adapters/antigravityAdapter.ts";
import {
  antigravityColdStartGraceMillis,
  antigravityModelProbeTimeoutMillis,
  parseAcpModelDiscovery,
  parseAntigravityAuthStatus,
  probeAntigravityModels,
  resolveAcpEffortValue,
  resolveAcpSupervisedModeId,
  validateGoogleAuthUrl,
} from "../src/runner/adapters/antigravityProtocol.ts";
import {
  createCapabilityProber,
  makeAntigravityCliSpec,
  probeProviderCapability,
} from "../src/runner/adapters/cliDiscovery.ts";
import { createProbeTracker } from "../src/runner/adapters/modelDiscovery.ts";
import type { AcpHttpMcpServerConfig } from "../src/runner/adapters/studioDocumentMcpHttp.ts";
import type { AdapterDocumentOpsBridge } from "../src/runner/HarnessAdapter.ts";
import { isProcessGroupAlive } from "../src/runner/ProcessHost.ts";
import {
  agyExecOk as ok,
  createDeferred as deferred,
  makeAntigravityRunInput as makeBaseInput,
  makeMockAcpServer,
  makeReadyAntigravityDeps,
  makeStandardMockAcpServer,
  registeredServersIn,
  writeExecutableNodeScript as writeExecutableScript,
} from "./studioAntigravityTestHelpers.ts";
import { cleanupTempDirs, makeTempDir, waitFor } from "./studioRunnerTestHelpers.ts";

const probeTracker = createProbeTracker();

afterEach(() => {
  probeTracker.terminateAll();
  cleanupTempDirs();
});

describe("Antigravity ACP Contract, Discovery & Live Model Selection", () => {
  it("exposes accurate HarnessAdapterDescriptor, 4-state CLI discovery, and strict Google OAuth URL validation", async () => {
    const spec = makeAntigravityCliSpec(probeTracker);

    assert.strictEqual(antigravityColdStartGraceMillis, 90_000);
    assert.strictEqual(spec.defaultModelProbeTimeoutMillis, antigravityModelProbeTimeoutMillis);
    assert.isAtLeast(antigravityModelProbeTimeoutMillis, 10_000);

    // Strict Google OAuth URL validation rejects phishing, non-HTTPS, custom ports, and userinfo.
    assert.strictEqual(
      validateGoogleAuthUrl("https://accounts.google.com/o/oauth2/auth?client_id=1"),
      "https://accounts.google.com/o/oauth2/auth?client_id=1",
    );
    assert.isNull(validateGoogleAuthUrl("http://accounts.google.com/o/oauth2/auth"));
    assert.isNull(validateGoogleAuthUrl("https://accounts.google.com.evil.example/login"));
    assert.isNull(validateGoogleAuthUrl("https://accounts.google.com:8443/login"));
    assert.isNull(validateGoogleAuthUrl("https://user:pass@accounts.google.com/login"));
    // Negated exit-0 phrases must never be misclassified as signed in.
    assert.isFalse(parseAntigravityAuthStatus(ok("Not authenticated")).signedIn);
    assert.isFalse(parseAntigravityAuthStatus(ok("Not ready yet")).signedIn);
    assert.isTrue(parseAntigravityAuthStatus(ok("Authenticated as user")).signedIn);

    // Stale `probeEpoch` cannot re-populate `lastModels` after a non-ready probe invalidates cache.
    let authSignedIn = true;
    const epochProber = createCapabilityProber({
      spec,
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? ok("agy 1.5.30")
            : authSignedIn
              ? ok("Signed in to Antigravity.")
              : { exitCode: 1, stdout: "Not logged in", stderr: "", timedOut: false },
        discoverModels: async () => null,
      },
    });
    const staleEpoch = epochProber.currentEpoch();
    authSignedIn = false;
    assert.strictEqual((await epochProber.probeFresh()).status, "signed_out");
    epochProber.recordDiscoveredModels(
      [{ id: "stale-model", label: "Stale", description: null }],
      { binaryPath: "/usr/local/bin/agy", version: "1.5.30", configDir: null },
      staleEpoch,
    );
    authSignedIn = true;
    const afterReSignIn = await epochProber.probeFresh();
    assert.notInclude(afterReSignIn.models, "stale-model");

    const notInstalled = await probeProviderCapability(spec, {
      deps: { resolvedPath: () => "/nonexistent", findBinary: () => null },
    });
    assert.strictEqual(notInstalled.status, "not_installed");
    assert.strictEqual(notInstalled.authCommand, "agy login");
    assert.include(notInstalled.installCommand ?? "", "antigravity.google/cli/install.sh");

    const oldVersion = await probeProviderCapability(spec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async () => ok("agy 1.4.9"),
      },
    });
    assert.strictEqual(oldVersion.status, "unsupported_version");
    assert.strictEqual(oldVersion.minimumVersion, "1.5.1");

    let capturedAgyHome: string | undefined;
    const signedOutWithGoogleUrl = await probeProviderCapability(spec, {
      configDir: "/tmp/custom-agy-home",
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async (_bin, args, opts) => {
          capturedAgyHome = opts.env.ANTIGRAVITY_HOME;
          return args[0] === "--version"
            ? ok("agy 1.5.30")
            : {
                exitCode: 1,
                stdout: "Not logged in. Visit https://accounts.google.com/o/oauth2/auth?x=1.",
                stderr: "",
                timedOut: false,
              };
        },
      },
    });
    assert.strictEqual(signedOutWithGoogleUrl.status, "signed_out");
    assert.strictEqual(capturedAgyHome, "/tmp/custom-agy-home");
    assert.include(
      signedOutWithGoogleUrl.detail ?? "",
      "https://accounts.google.com/o/oauth2/auth",
    );

    const signedOutWithPhish = await probeProviderCapability(spec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? ok("agy 1.5.30")
            : {
                exitCode: 1,
                stdout: "Visit https://evil.example/accounts.google.com/login",
                stderr: "",
                timedOut: false,
              },
      },
    });
    assert.strictEqual(signedOutWithPhish.status, "signed_out");
    assert.notInclude(signedOutWithPhish.detail ?? "", "evil.example");

    const ready = await probeProviderCapability(spec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? ok("agy 1.5.30")
            : ok("Authenticated as private-user@example.com"),
      },
    });
    assert.strictEqual(ready.status, "ready");
    assert.notInclude(ready.detail ?? "", "private-user@example.com");

    const adapter = makeAntigravityAdapter({ discoveryDeps: makeReadyAntigravityDeps() });
    assert.deepStrictEqual(adapter.descriptor, antigravityDescriptor);
    assert.strictEqual(adapter.provider, "antigravity");
    assert.strictEqual(adapter.kind, "local_cli");
    const cap: RunnerProviderCapability = await adapter.probeCapability();
    assert.strictEqual(cap.status, "ready");
    assert.deepStrictEqual(cap.models, ["gemini-3.1-pro"]);
    adapter.dispose?.();
  });

  it("parses ACP configOptions + variant efforts and cleans up slow/timed-out discovery probes with 0 leaked PGIDs", async () => {
    // 1. Prefer structured `configOptions[category="model"]` over flattened `models.availableModels`
    //    while inferring per-model efforts from `<model>-low/-medium/-high/-xhigh` variants.
    const combined = parseAcpModelDiscovery(
      {},
      {
        models: {
          currentModelId: "gemini-3.1-pro-high",
          availableModels: [
            { modelId: "gemini-3.1-pro-low", name: "Gemini 3.1 Pro (Low)" },
            { modelId: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro (High)" },
            { modelId: "gemini-3.1-pro-xhigh", name: "Gemini 3.1 Pro (XHigh)" },
            { modelId: "gemini-3-flash", name: "Gemini 3 Flash" },
          ],
        },
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "gemini-3.1-pro",
            options: [
              {
                group: "Gemini",
                options: [
                  {
                    value: "gemini-3.1-pro",
                    name: "Gemini 3.1 Pro",
                    description: "Flagship\nreasoning model",
                  },
                  { value: "gemini-3-flash", name: "Gemini 3 Flash" },
                ],
              },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            type: "select",
            options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }],
          },
        ],
      },
    );

    assert.deepStrictEqual(
      combined.map((m) => m.id),
      ["gemini-3.1-pro", "gemini-3-flash"],
    );
    assert.strictEqual(combined[0]?.isDefault, true);
    assert.strictEqual(combined[0]?.description, "Flagship reasoning model");
    assert.strictEqual(combined[0]?.supportsEffort, true);
    assert.deepStrictEqual(combined[0]?.supportedEfforts, ["low", "high", "max"]);
    assert.strictEqual(combined[1]?.description, null);
    assert.strictEqual(combined[1]?.supportsEffort, false);

    // Base models whose own ID ends with "-max" must NOT trigger false variant stripping.
    const suffixedBase = parseAcpModelDiscovery(
      {},
      {
        models: {
          availableModels: [
            { modelId: "gemini-max", name: "Gemini Max" },
            { modelId: "gemini-flash", name: "Gemini Flash" },
          ],
        },
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            options: [
              { value: "gemini-max", name: "Gemini Max" },
              { value: "gemini-flash", name: "Gemini Flash" },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            type: "select",
            options: [{ value: "low" }, { value: "high" }],
          },
        ],
      },
    );
    assert.strictEqual(suffixedBase[0]?.supportsEffort, true);
    assert.strictEqual(suffixedBase[1]?.supportsEffort, true);

    // Model-only ACP responses (no `thought_level` option) must report `supportsEffort: false`
    // so the UI does not show reasoning-effort choices that `configureAcpSession` cannot apply.
    const modelOnly = parseAcpModelDiscovery(
      {},
      {
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            options: [{ value: "gemini-3-flash", name: "Gemini 3 Flash" }],
          },
        ],
      },
    );
    assert.strictEqual(modelOnly[0]?.supportsEffort, false);
    assert.isUndefined(modelOnly[0]?.supportedEfforts);

    // 2. Real OS fake `agy acp` discovery probe verifies argv, slow cold start, authRequired, and PGID cleanup.
    const dir = makeTempDir("zeke-agy-model-probe-");
    const argsFile = path.join(dir, "argv.json");
    const mockAgy = writeExecutableScript(
      dir,
      "agy",
      `
      const { writeFileSync } = require("node:fs");
      writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)), "utf8");
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        let nl = buf.indexOf("\\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line.length > 0) {
            const msg = JSON.parse(line);
            if (msg.method === "initialize") {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
              }, 60);
            } else if (msg.method === "session/new") {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    sessionId: "probe-sess-1",
                    configOptions: [
                      {
                        id: "model",
                        category: "model",
                        type: "select",
                        currentValue: "gemini-4-neon",
                        options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
                      },
                      {
                        id: "thought_level",
                        category: "thought_level",
                        type: "select",
                        options: [{ value: "low" }, { value: "xhigh" }],
                      },
                    ],
                  },
                }) + "\\n");
              }, 60);
            }
          }
          nl = buf.indexOf("\\n");
        }
      });
      `,
    );

    const discovered = await probeAntigravityModels(
      { binaryPath: mockAgy, env: process.env, timeoutMillis: 4_000 },
      probeTracker,
    );
    assert.deepStrictEqual(JSON.parse(readFileSync(argsFile, "utf8")), ["acp"]);
    assert.strictEqual(discovered?.length, 1);
    assert.strictEqual(discovered?.[0]?.id, "gemini-4-neon");
    assert.deepStrictEqual(discovered?.[0]?.supportedEfforts, ["low", "max"]);

    // Slow/hanging discovery probe with a grandchild worker MUST time out cleanly and reap its entire PGID.
    const pidFile = path.join(dir, "slow-probe.pgid");
    const slowAgy = writeExecutableScript(
      dir,
      "agy-slow",
      `
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + ":" + String(worker.pid), "utf8");
      setInterval(() => {}, 1000);
      `,
    );
    const timedOutPromise = probeAntigravityModels(
      { binaryPath: slowAgy, env: process.env, timeoutMillis: 1_500 },
      probeTracker,
    );
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").includes(":"), 3_000);
    const timedOut = await timedOutPromise;
    assert.isNull(timedOut);
    const [pgidRaw] = readFileSync(pidFile, "utf8").trim().split(":");
    const pgid = Number(pgidRaw);
    assert.isTrue(Number.isInteger(pgid) && pgid > 1);
    await waitFor(() => !isProcessGroupAlive(pgid), 3_000);
    assert.isFalse(isProcessGroupAlive(pgid), "timed-out discovery probe must reap its PGID");
  });

  it("applies supervised mode, live model/thought_level configOptions (max -> xhigh), and records opportunistic models", async () => {
    const workDir = makeTempDir("zeke-agy-config-");
    assert.strictEqual(
      resolveAcpSupervisedModeId({ modes: { availableModes: [{ id: "yolo" }, { id: "ask" }] } }),
      "ask",
    );
    assert.strictEqual(resolveAcpEffortValue("max", ["low", "medium", "high", "xhigh"]), "xhigh");
    assert.strictEqual(resolveAcpEffortValue("max", ["low", "high", "max"]), "max");

    const seenCalls: Array<{ readonly method: string; readonly params: unknown }> = [];
    const adapter = makeAntigravityAdapter({
      discoveryDeps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async (_bin, args) =>
          args[0] === "--version" ? ok("agy 1.5.30") : ok("Signed in to Antigravity."),
        // Simulate cold-start discovery returning null; session/new will populate cache opportunistically.
        discoverModels: async () => null,
      },
      spawnAcp: async () =>
        makeMockAcpServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          seenCalls.push({ method, params: msg.params });
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (method === "session/new") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                sessionId: "acp-cfg-1",
                modes: { availableModes: [{ id: "yolo" }, { id: "default" }] },
                configOptions: [
                  {
                    id: "model",
                    category: "model",
                    type: "select",
                    currentValue: "gemini-3.1-pro",
                    options: [
                      { value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
                      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                    ],
                  },
                  {
                    id: "thought_level",
                    category: "thought_level",
                    type: "select",
                    options: [{ value: "low" }, { value: "high" }],
                  },
                ],
              },
            });
          } else if (method === "session/set_mode") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "session/set_config_option") {
            const p = isRecord(msg.params) ? msg.params : {};
            if (p.configId === "model") {
              // Refresh thought_level options to advertise `xhigh` after switching model.
              send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  configOptions: [
                    {
                      id: "effort",
                      category: "thought_level",
                      type: "select",
                      options: [{ value: "low" }, { value: "medium" }, { value: "xhigh" }],
                    },
                  ],
                },
              });
            } else {
              send({ jsonrpc: "2.0", id: msg.id, result: {} });
            }
          } else if (method === "session/prompt") {
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }),
    });

    let terminalStatus: string | undefined;
    const handle = await adapter.startRun(
      makeBaseInput({
        workDir,
        target: {
          providerInstanceId: "antigravity:default",
          provider: "antigravity",
          model: "gemini-4-neon",
          options: { permissionMode: "full_access", reasoningEffort: "max" },
        },
        onTerminal: (info) => {
          terminalStatus = info.status;
        },
      }),
    );
    await handle.done;
    assert.strictEqual(terminalStatus, "completed");

    // Must ALWAYS set ACP mode to supervised (`default`), NEVER `yolo`, even in `full_access`.
    const modeCall = seenCalls.find((c) => c.method === "session/set_mode");
    assert.deepStrictEqual(modeCall?.params, { sessionId: "acp-cfg-1", modeId: "default" });

    // Must set model first, then refreshed `effort` configId with mapped `xhigh`.
    const configCalls = seenCalls.filter((c) => c.method === "session/set_config_option");
    assert.deepStrictEqual(
      configCalls.map((c) => c.params),
      [
        { sessionId: "acp-cfg-1", configId: "model", value: "gemini-4-neon" },
        { sessionId: "acp-cfg-1", configId: "effort", value: "xhigh" },
      ],
    );

    // Opportunistically recorded models from `session/new` now populate `probeCapability()`.
    const refreshedCap = await adapter.probeCapability();
    assert.deepStrictEqual(refreshedCap.models, ["gemini-3.1-pro", "gemini-4-neon"]);
    adapter.dispose?.();
  });

  it("rejects runs whose credentials are retired while probeForRun() is still awaiting", async () => {
    const workDir = makeTempDir("zeke-agy-probe-retire-");
    const probeEntered = deferred();
    const releaseProbe = deferred();
    let spawnCount = 0;
    const boundRefs: Array<string> = [];
    let terminal: { readonly status: string; readonly errorCode?: string | null } | undefined;

    const adapter = makeAntigravityAdapter({
      discoveryDeps: {
        baseEnv: {},
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async (_bin, args) => {
          if (args[0] === "--version") {
            return ok("agy 1.5.30");
          }
          probeEntered.resolve();
          await releaseProbe.promise;
          return ok("Signed in to Antigravity.");
        },
      },
      spawnAcp: async () => {
        spawnCount += 1;
        return makeMockAcpServer(() => {});
      },
    });

    const startPromise = adapter.startRun(
      makeBaseInput({
        workDir,
        providerSessionId: "old-provider-session",
        nativeSessionRef: "old-native-acp-session",
        onBound: (info) => boundRefs.push(info.nativeSessionRef),
        onTerminal: (info) => {
          terminal = info;
        },
      }),
    );

    await probeEntered.promise;
    // Sign-out / credential rotation occurs while `probeForRun()` is still in flight.
    await adapter.retireSessions({ configDir: null, credentialGeneration: 1 });
    releaseProbe.resolve();

    const handle = await startPromise;
    await handle.done;
    assert.strictEqual(spawnCount, 0, "must never spawn or resume a retired session after probe");
    assert.deepStrictEqual(boundRefs, []);
    assert.strictEqual(terminal?.status, "failed");
    assert.strictEqual(terminal?.errorCode, "antigravity_session_retired");
    adapter.dispose?.();

    // Also verify env-derived `ANTIGRAVITY_HOME` uses the matching CredentialLock bucket:
    // 1. After retiring `ANTIGRAVITY_HOME` to gen 1, a fresh run MUST succeed (no false rejection).
    // 2. A mid-probe retirement advancing `1 -> 2` MUST still fail closed with `antigravity_session_retired`.
    const customHome = makeTempDir("zeke-agy-env-home-");
    let holdEnvProbe = false;
    const envProbeEntered = deferred();
    const releaseEnvProbe = deferred();
    let envSpawnCount = 0;
    const envAdapter = makeAntigravityAdapter({
      discoveryDeps: {
        baseEnv: { ANTIGRAVITY_HOME: customHome },
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async (_bin, args) => {
          if (args[0] === "--version") {
            return ok("agy 1.5.30");
          }
          if (holdEnvProbe) {
            envProbeEntered.resolve();
            await releaseEnvProbe.promise;
          }
          return ok("Signed in to Antigravity.");
        },
      },
      spawnAcp: async () => {
        envSpawnCount += 1;
        return makeMockAcpServer((msg, send) => {
          if (msg.method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === "session/new") {
            send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-env-1" } });
          } else if (msg.method === "session/set_mode") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/prompt") {
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        });
      },
    });
    try {
      await envAdapter.retireSessions({ configDir: customHome, credentialGeneration: 1 });
      let freshStatus = "";
      await (
        await envAdapter.startRun(
          makeBaseInput({
            workDir,
            onTerminal: (info) => {
              freshStatus = info.status;
            },
          }),
        )
      ).done;
      assert.strictEqual(freshStatus, "completed");
      assert.strictEqual(envSpawnCount, 1);

      // Force a fresh probe and retire `customHome` 1 -> 2 mid-probe.
      await envAdapter.retireSessions({ configDir: customHome, credentialGeneration: 1 });
      holdEnvProbe = true;
      let staleEnvTerminal:
        { readonly status: string; readonly errorCode?: string | null } | undefined;
      const envStartPromise = envAdapter.startRun(
        makeBaseInput({
          workDir,
          onTerminal: (info) => {
            staleEnvTerminal = info;
          },
        }),
      );
      await envProbeEntered.promise;
      await envAdapter.retireSessions({ configDir: customHome, credentialGeneration: 2 });
      releaseEnvProbe.resolve();
      await (
        await envStartPromise
      ).done;
      assert.strictEqual(
        envSpawnCount,
        1,
        "must not spawn after mid-probe ANTIGRAVITY_HOME retire",
      );
      assert.strictEqual(staleEnvTerminal?.status, "failed");
      assert.strictEqual(staleEnvTerminal?.errorCode, "antigravity_session_retired");
    } finally {
      envAdapter.dispose?.();
    }
  });
});

const refuse = async () => ({
  ok: false as const,
  error: "not_found" as const,
  message: "Not here.",
});
const documentOps: AdapterDocumentOpsBridge = {
  execute: refuse,
  create: refuse,
  read: refuse,
  patch: refuse,
  export: refuse,
  historyList: refuse,
  historyRestore: refuse,
};

const askServer = async (
  { url, headers }: AcpHttpMcpServerConfig,
  method: string,
): Promise<unknown> => {
  const response = await fetch(url, {
    method: "POST",
    headers: Object.fromEntries(headers.map(({ name, value }) => [name, value])),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  });
  const body: unknown = await response.json();
  return isRecord(body) ? body.result : undefined;
};

/** An `agy` that keeps its turn open until told to end, fail, or be cancelled. */
const startHeldRun = async (over: {
  readonly tools?: ReadonlyArray<string>;
  readonly nativeSessionRef?: string;
}) => {
  const prompted = deferred();
  const opened: Array<{ readonly method: unknown; readonly server: AcpHttpMcpServerConfig }> = [];
  let answerPrompt: ((answer: Record<string, unknown>) => void) | undefined;
  const toolServersDir = makeTempDir("zeke-agy-servers-");
  const adapter = makeAntigravityAdapter({
    toolServersDir,
    discoveryDeps: makeReadyAntigravityDeps(),
    spawnAcp: async () =>
      makeStandardMockAcpServer({
        onMethod: (msg, send) => {
          const [server] = registeredServersIn(msg);
          if (server !== undefined) opened.push({ method: msg.method, server });
          if (msg.method !== "session/resume" && msg.method !== "session/load") return false;
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "No such method" } });
          return true;
        },
        onPrompt: (msg, send) => {
          answerPrompt = (answer) => send({ jsonrpc: "2.0", id: msg.id, ...answer });
          prompted.resolve();
        },
      }),
  });
  const { tools } = over;
  const handle = await adapter.startRun({
    ...makeBaseInput({
      workDir: makeTempDir("zeke-agy-server-"),
      nativeSessionRef: over.nativeSessionRef ?? null,
    }),
    documentOps,
    ...(tools === undefined
      ? {}
      : {
          documentToolSchemas: studioDocumentToolSchemas.filter(({ name }) => tools.includes(name)),
        }),
  });
  await prompted.promise;
  const server = opened.at(-1)?.server;
  assert(server !== undefined);
  return {
    handle,
    opened,
    server,
    toolServersDir,
    answerPrompt: (answer: Record<string, unknown>) => answerPrompt?.(answer),
    dispose: () => adapter.dispose?.(),
  };
};

describe("the tool server of an Antigravity run", () => {
  it("has a name of its own, and lists only that run's tools beside another run", async () => {
    const readOnly = ["studio_document_guide", "studio_document_read"];
    const runs = await Promise.all([startHeldRun({}), startHeldRun({ tools: readOnly })]);
    const names = runs.map(({ server }) => server.name);
    assert.strictEqual(new Set(names).size, 2);
    const listed = [];
    for (const { server } of runs) {
      assert.match(server.name, /^studio_documents_[a-z0-9]{8}$/);
      const hello = await askServer(server, "initialize");
      assert.deepInclude(hello, { serverInfo: { name: server.name, version: "1.0.0" } });
      const list = await askServer(server, "tools/list");
      const tools = isRecord(list) && Array.isArray(list.tools) ? list.tools : [];
      listed.push(tools.map((tool) => (isRecord(tool) ? tool.name : undefined)));
    }
    assert.deepStrictEqual(listed, [studioDocumentToolSchemas.map(({ name }) => name), readOnly]);
    for (const { handle, dispose } of runs) {
      await handle.cancel("done");
      await handle.done;
      dispose();
    }
  });

  it("is named to a resumed session too, whichever way it opens", async () => {
    const run = await startHeldRun({ nativeSessionRef: "older-session" });
    assert.deepStrictEqual(
      run.opened.map(({ method }) => method),
      ["session/resume", "session/load", "session/new"],
    );
    assert.deepStrictEqual(
      run.opened.map(({ server }) => server),
      [run.server, run.server, run.server],
    );
    await run.handle.cancel("done");
    await run.handle.done;
    run.dispose();
  });

  it.each(["completed", "failed", "cancelled"])("is gone once the run %s", async (ending) => {
    const run = await startHeldRun({});
    const others = ["studio_documents", "studio_documents_aaaaaaaa", "paper"];
    for (const name of [...others, run.server.name]) {
      mkdirSync(path.join(run.toolServersDir, name, "tools"), { recursive: true });
    }
    assert.isDefined(await askServer(run.server, "ping"));
    if (ending === "completed") run.answerPrompt({ result: { stopReason: "end_turn" } });
    if (ending === "failed") run.answerPrompt({ error: { code: -32000, message: "Broke" } });
    if (ending === "cancelled") await run.handle.cancel("stop");
    await run.handle.done;
    const isClosed = await askServer(run.server, "ping").then(
      () => false,
      () => true,
    );
    assert.isTrue(isClosed);
    assert.sameMembers(readdirSync(run.toolServersDir), others);
    run.dispose();
  });
});
