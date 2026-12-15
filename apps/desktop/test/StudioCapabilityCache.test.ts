import type { RunnerModelInfo, RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "vitest";
import { makeFileStudioModelCache } from "../src/main/studio/studioCapabilityCache.ts";
import {
  createCapabilityProbeController,
  mergeProviderCapabilities,
} from "../src/main/studio/studioProviderActions.ts";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import {
  makeAntigravityAdapter,
  resolveAcpEffortValue,
  resolveAcpSupervisedModeId,
} from "../src/runner/adapters/antigravityAdapter.ts";
import { createCapabilityProber } from "../src/runner/adapters/cliDiscovery.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import {
  antigravityModelProbeTimeoutMillis,
  defaultModelProbeTimeoutForProvider,
  parseCodexModelList,
} from "../src/runner/adapters/modelDiscovery.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";

const makeCap = (
  provider: StudioProvider,
  overrides: Partial<RunnerProviderCapability> = {},
): RunnerProviderCapability => ({
  provider,
  status: "ready",
  binaryPath: `/usr/local/bin/${provider}`,
  version: "1.5.30",
  minimumVersion: "1.5.1",
  configDir: null,
  models: ["fallback-a", "fallback-b"],
  authCommand: `${provider} login`,
  installCommand: `install ${provider}`,
  detail: "Ready.",
  ...overrides,
});

const liveModel = (id: string, label: string): RunnerModelInfo => ({
  id,
  label,
  isDefault: true,
  supportsEffort: true,
  supportedEfforts: ["low", "medium", "high"],
});

describe("Studio capability cache, targeted missing-model retries, and Antigravity timeout", () => {
  it("budgets 20s for Antigravity cold-start model discovery", () => {
    assert.strictEqual(antigravityModelProbeTimeoutMillis, 20_000);
    assert.strictEqual(defaultModelProbeTimeoutForProvider("antigravity"), 20_000);
  });

  it("merges partial retries without clobbering other providers and never downgrades live models on transient timeout", () => {
    const claudeLive = makeCap("claude-code", {
      version: "2.1.346",
      models: ["claude-opus-5-5"],
      modelInfos: [liveModel("claude-opus-5-5", "Opus 5.5")],
    });
    const codexLive = makeCap("codex", {
      version: "0.177.4",
      models: ["gpt-6.3-astra"],
      modelInfos: [liveModel("gpt-6.3-astra", "GPT-6.3-Astra")],
    });
    const agyFallback = makeCap("antigravity", {
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    const agyLive = makeCap("antigravity", {
      models: ["gemini-4-neon"],
      modelInfos: [liveModel("gemini-4-neon", "Gemini 4 Neon")],
    });

    // Partial merge replaces only Antigravity and keeps Claude/Codex intact in order.
    const afterPartial = mergeProviderCapabilities(
      [claudeLive, codexLive, agyFallback],
      [agyLive],
      {
        partial: true,
      },
    );
    assert.deepEqual(
      afterPartial.map((c) => c.provider),
      ["claude-code", "codex", "antigravity"],
    );
    assert.deepEqual(afterPartial[0]?.models, ["claude-opus-5-5"]);
    assert.deepEqual(afterPartial[1]?.models, ["gpt-6.3-astra"]);
    assert.deepEqual(afterPartial[2]?.models, ["gemini-4-neon"]);
    assert.strictEqual(afterPartial[2]?.modelInfos?.[0]?.label, "Gemini 4 Neon");

    // Full probe evicts disk-seeded providers absent from `incoming` and preserves canonical order!
    const afterFullProbe = mergeProviderCapabilities([agyLive], [claudeLive, codexLive], {
      partial: false,
    });
    assert.deepEqual(
      afterFullProbe.map((c) => c.provider),
      ["claude-code", "codex"],
    );

    // Transient timeout on a later refresh (same CLI identity, still ready, no modelInfos)
    // preserves previous live modelInfos rather than regressing to static fallbacks.
    const afterTransientTimeout = mergeProviderCapabilities(afterPartial, [agyFallback], {
      partial: true,
    });
    assert.deepEqual(afterTransientTimeout[2]?.models, ["gemini-4-neon"]);
    assert.strictEqual(afterTransientTimeout[2]?.modelInfos?.[0]?.label, "Gemini 4 Neon");

    // Status change (signed_out) or version upgrade ALWAYS replaces preserved live models.
    const agySignedOut = makeCap("antigravity", {
      status: "signed_out",
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    const afterSignOut = mergeProviderCapabilities(afterPartial, [agySignedOut], {
      partial: true,
    });
    assert.strictEqual(afterSignOut[2]?.status, "signed_out");
    assert.strictEqual(afterSignOut[2]?.modelInfos, undefined);

    const agyUpgradedFallback = makeCap("antigravity", {
      version: "1.6.0",
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    const afterUpgrade = mergeProviderCapabilities(afterPartial, [agyUpgradedFallback], {
      partial: true,
    });
    assert.strictEqual(afterUpgrade[2]?.version, "1.6.0");
    assert.strictEqual(afterUpgrade[2]?.modelInfos, undefined);

    const agyNewPathFallback = makeCap("antigravity", {
      binaryPath: "/opt/homebrew/bin/agy",
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    assert.strictEqual(
      mergeProviderCapabilities(afterPartial, [agyNewPathFallback], { partial: true })[2]
        ?.modelInfos,
      undefined,
    );

    const agyNewConfigFallback = makeCap("antigravity", {
      configDir: "/tmp/alt-agy-home",
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    assert.strictEqual(
      mergeProviderCapabilities(afterPartial, [agyNewConfigFallback], { partial: true })[2]
        ?.modelInfos,
      undefined,
    );
  });

  it("targets only ready providers missing live modelInfos, respects cooldown, and allows forced manual refresh", async () => {
    let clock = 10_000;
    const probeRequests: Array<ReadonlyArray<StudioProvider> | undefined> = [];
    const published: Array<ReadonlyArray<RunnerProviderCapability>> = [];

    const claudeLive = makeCap("claude-code", {
      version: "2.1.346",
      models: ["claude-opus-5-5"],
      modelInfos: [liveModel("claude-opus-5-5", "Opus 5.5")],
    });
    const codexLive = makeCap("codex", {
      version: "0.177.4",
      models: ["gpt-6.3-astra"],
      modelInfos: [liveModel("gpt-6.3-astra", "GPT-6.3-Astra")],
    });
    const agyFallback = makeCap("antigravity", {
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    const agyLive = makeCap("antigravity", {
      models: ["gemini-4-neon"],
      modelInfos: [liveModel("gemini-4-neon", "Gemini 4 Neon")],
    });

    let call = 0;
    const controller = createCapabilityProbeController({
      enabled: true,
      now: () => clock,
      missingModelRetryCooldownMillis: 15_000,
      supervisor: {
        start: Effect.void,
        waitUntilReady: () => Effect.succeed(true),
        probeCapabilities: (providers) => {
          probeRequests.push(providers);
          call += 1;
          if (call === 1) {
            return Effect.succeed([claudeLive, codexLive, agyFallback]);
          }
          if (call === 2) {
            // First targeted retry still misses modelInfos -> triggers cooldown.
            return Effect.succeed([agyFallback]);
          }
          if (call === 3) {
            // Second targeted retry (after cooldown) succeeds with live Antigravity models.
            return Effect.succeed([agyLive]);
          }
          return Effect.succeed([claudeLive, codexLive, agyLive]);
        },
      },
      publishCapabilities: (caps) =>
        Effect.sync(() => {
          published.push(caps);
        }),
    });

    // 1. Startup background probe probes all providers; Antigravity lands on fallback.
    await Effect.runPromise(controller.runBackgroundProbe);
    assert.strictEqual(probeRequests.length, 1);
    assert.strictEqual(probeRequests[0], undefined);
    assert.strictEqual(published.length, 1);
    assert.strictEqual(controller.getCached()[2]?.modelInfos, undefined);

    // 2. First picker-open refresh immediately retries ONLY ["antigravity"].
    await Effect.runPromise(controller.refresh(false, { publish: true }));
    assert.strictEqual(probeRequests.length, 2);
    assert.deepEqual(probeRequests[1], ["antigravity"]);

    // 3. Reopening within cooldown does NOT spawn another probe.
    clock += 5_000;
    await Effect.runPromise(controller.refresh(false, { publish: true }));
    assert.strictEqual(probeRequests.length, 2);

    // 4. Advancing past cooldown retries ONLY ["antigravity"] and merges live models.
    clock += 15_000;
    const updated = await Effect.runPromise(controller.refresh(false, { publish: true }));
    assert.strictEqual(probeRequests.length, 3);
    assert.deepEqual(probeRequests[2], ["antigravity"]);
    assert.deepEqual(updated[0]?.models, ["claude-opus-5-5"]);
    assert.deepEqual(updated[2]?.models, ["gemini-4-neon"]);
    assert.strictEqual(updated[2]?.modelInfos?.[0]?.label, "Gemini 4 Neon");

    // 5. Once all ready providers have live modelInfos, non-forced refresh is a cache hit.
    clock += 30_000;
    await Effect.runPromise(controller.refresh(false, { publish: true }));
    assert.strictEqual(probeRequests.length, 3);

    // 6. Forced refresh always probes all providers.
    await Effect.runPromise(controller.refresh(true, { publish: true }));
    assert.strictEqual(probeRequests.length, 4);
    assert.strictEqual(probeRequests[3], undefined);
  });

  it("does not cancel an in-flight startup probe when a concurrent non-forced refresh arrives", async () => {
    let releaseStartup!: (caps: ReadonlyArray<RunnerProviderCapability>) => void;
    let markStarted!: () => void;
    const startupStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let probeCalls = 0;
    const published: Array<ReadonlyArray<RunnerProviderCapability>> = [];

    const agyLive = makeCap("antigravity", {
      models: ["gemini-4-neon"],
      modelInfos: [liveModel("gemini-4-neon", "Gemini 4 Neon")],
    });

    const controller = createCapabilityProbeController({
      enabled: true,
      supervisor: {
        start: Effect.void,
        waitUntilReady: () => Effect.succeed(true),
        probeCapabilities: () => {
          probeCalls += 1;
          markStarted();
          return Effect.promise(
            () =>
              new Promise<ReadonlyArray<RunnerProviderCapability>>((resolve) => {
                releaseStartup = resolve;
              }),
          );
        },
      },
      publishCapabilities: (caps) =>
        Effect.sync(() => {
          published.push(caps);
        }),
    });

    const bgPromise = Effect.runPromise(controller.runBackgroundProbe);
    await startupStarted;

    // Opening the model picker while startup probe is still running must coalesce
    // instead of bumping probeGeneration and discarding the startup result.
    const duringStartup = await Effect.runPromise(controller.refresh(false, { publish: true }));
    assert.deepEqual(duringStartup, []);
    assert.strictEqual(probeCalls, 1);

    releaseStartup([agyLive]);
    await bgPromise;

    assert.strictEqual(probeCalls, 1);
    assert.strictEqual(published.length, 1);
    assert.strictEqual(controller.getCached()[0]?.modelInfos?.[0]?.id, "gemini-4-neon");
  });

  it("does not let a non-forced refresh cancel an in-flight forced recheck and stamps cooldown after a slow 20s timeout completes", async () => {
    let clock = 0;
    const probeRequests: Array<ReadonlyArray<StudioProvider> | undefined> = [];
    const published: Array<ReadonlyArray<RunnerProviderCapability>> = [];

    const claudeSignedOut = makeCap("claude-code", {
      status: "signed_out",
      models: ["claude-sonnet-4-6"],
    });
    const claudeLive = makeCap("claude-code", {
      status: "ready",
      models: ["claude-opus-5-5"],
      modelInfos: [liveModel("claude-opus-5-5", "Opus 5.5")],
    });
    const agyFallback = makeCap("antigravity", {
      status: "ready",
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    const agyLive = makeCap("antigravity", {
      status: "ready",
      models: ["gemini-4-neon"],
      modelInfos: [liveModel("gemini-4-neon", "Gemini 4 Neon")],
    });

    let call = 0;
    let releaseRecheck!: (caps: ReadonlyArray<RunnerProviderCapability>) => void;
    let markRecheckStarted!: () => void;
    const recheckStarted = new Promise<void>((resolve) => {
      markRecheckStarted = resolve;
    });
    let runnerReady = true;

    const controller = createCapabilityProbeController({
      enabled: true,
      now: () => clock,
      missingModelRetryCooldownMillis: 15_000,
      supervisor: {
        start: Effect.void,
        waitUntilReady: () => Effect.succeed(runnerReady),
        probeCapabilities: (providers) => {
          probeRequests.push(providers);
          call += 1;
          if (call === 1) {
            return Effect.succeed([claudeSignedOut, agyFallback]);
          }
          if (call === 2) {
            // Forced recheck in flight while user opens picker or switches scope.
            markRecheckStarted();
            return Effect.promise(
              () =>
                new Promise<ReadonlyArray<RunnerProviderCapability>>((resolve) => {
                  releaseRecheck = resolve;
                }),
            );
          }
          if (call === 3) {
            // Slow 20s Antigravity targeted retry (> 15s cooldown) returning fallback.
            clock += 20_000;
            return Effect.succeed([agyFallback]);
          }
          if (call === 4) {
            // Supervisor-level timeout returns [] -> still engages post-completion cooldown.
            clock += 35_000;
            return Effect.succeed([]);
          }
          return Effect.succeed([agyLive]);
        },
      },
      publishCapabilities: (caps) =>
        Effect.sync(() => {
          published.push(caps);
        }),
    });

    // 1. Startup probe completes with claude signed_out + agy fallback.
    await Effect.runPromise(controller.runBackgroundProbe);
    assert.strictEqual(probeRequests.length, 1);

    // 2. Start forced recheck (call 2), then fire concurrent non-forced refresh(false).
    const recheckPromise = Effect.runPromise(controller.refresh(true, { publish: true }));
    await recheckStarted;
    await Effect.runPromise(controller.refresh(false, { publish: true }));
    await Effect.runPromise(controller.runBackgroundProbe);
    assert.strictEqual(probeRequests.length, 2);

    // Releasing forced recheck commits Claude ready + agy still fallback (NOT cancelled by refresh(false)).
    releaseRecheck([claudeLive, agyFallback]);
    const afterRecheck = await recheckPromise;
    assert.strictEqual(afterRecheck[0]?.status, "ready");
    assert.strictEqual(afterRecheck[0]?.modelInfos?.[0]?.id, "claude-opus-5-5");

    // Advance past recheck's cooldown, test waitUntilReady=false does NOT engage cooldown.
    clock += 16_000;
    runnerReady = false;
    await Effect.runPromise(controller.refresh(false, { publish: true }));
    assert.strictEqual(probeRequests.length, 2);
    runnerReady = true;

    // 3. Immediately after runner is ready, slow 20s targeted retry runs (call 3) and returns fallback.
    await Effect.runPromise(controller.refresh(false, { publish: true }));
    assert.strictEqual(probeRequests.length, 3);
    assert.deepEqual(probeRequests[2], ["antigravity"]);

    // 1ms after the 20s timeout finishes, cooldown MUST still block an immediate retry!
    clock += 1;
    await Effect.runPromise(controller.refresh(false, { publish: true }));
    assert.strictEqual(probeRequests.length, 3);

    // 4. Past 15s post-completion cooldown, supervisor returns [] (call 4) -> engages cooldown too.
    clock += 15_000;
    await Effect.runPromise(controller.refresh(false, { publish: true }));
    assert.strictEqual(probeRequests.length, 4);
    clock += 5_000;
    await Effect.runPromise(controller.refresh(false, { publish: true }));
    assert.strictEqual(probeRequests.length, 4);

    // 5. Past cooldown again, call 5 succeeds and populates live Antigravity models.
    clock += 15_000;
    const recovered = await Effect.runPromise(controller.refresh(false, { publish: true }));
    assert.strictEqual(probeRequests.length, 5);
    assert.strictEqual(recovered[1]?.modelInfos?.[0]?.id, "gemini-4-neon");
  });
});

describe("ACP supervised mode enforcement, xhigh-to-max translation, and prober identity/epoch safety", () => {
  it("always keeps ACP in supervised/default mode so Zeke's permission callback enforces containment across all tiers", () => {
    const agy1530Meta = {
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "accept-edits", name: "Accept Edits" },
          { id: "auto", name: "Auto" },
          { id: "plan", name: "Plan" },
        ],
      },
    };
    assert.strictEqual(resolveAcpSupervisedModeId(agy1530Meta), "default");
    assert.strictEqual(
      resolveAcpSupervisedModeId({ modes: { availableModes: [{ id: "ask" }, { id: "auto" }] } }),
      "ask",
    );
    assert.strictEqual(resolveAcpSupervisedModeId({}), "default");
  });

  it("evicts createCapabilityProber cached models on CLI version/path change and fences recordDiscoveredModels by epoch", async () => {
    let currentVersion = "1.5.30";
    let discoverReturn: ReadonlyArray<RunnerModelInfo> | null = [
      liveModel("gemini-4-neon", "Gemini 4 Neon"),
    ];
    const prober = createCapabilityProber({
      provider: "antigravity",
      readyTtlMillis: 1,
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async (_bin, args) => ({
          exitCode: 0,
          stdout: args[0] === "--version" ? currentVersion : "Signed in",
          stderr: "",
          timedOut: false,
        }),
        discoverModels: async () => discoverReturn,
      },
    });

    const v1 = await prober.probeFresh();
    assert.strictEqual(v1.version, "1.5.30");
    assert.strictEqual(v1.modelInfos?.[0]?.id, "gemini-4-neon");

    // Upgrade CLI to 1.6.0 while model discovery times out -> MUST NOT attach 1.5.30's models!
    currentVersion = "1.6.0";
    discoverReturn = null;
    const v2 = await prober.probeFresh();
    assert.strictEqual(v2.version, "1.6.0");
    assert.strictEqual(v2.modelInfos, undefined);

    // Stale invalidationEpoch write via recordDiscoveredModels is ignored.
    const epochBeforeInvalidate = prober.currentEpoch();
    prober.invalidate();
    prober.recordDiscoveredModels(
      [liveModel("stale-model", "Stale")],
      { binaryPath: "/usr/local/bin/agy", version: "1.6.0", configDir: null },
      epochBeforeInvalidate,
    );
    const afterStaleRecord = await prober.probeFresh();
    assert.strictEqual(afterStaleRecord.modelInfos, undefined);
  });

  it("maps xhigh to max, enforces Zeke containment in full_access, and translates max back to xhigh on ACP and Codex", async () => {
    const codexModels = parseCodexModelList({
      data: [
        {
          id: "gpt-6.3-astra",
          displayName: "GPT-6.3-Astra",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
            { reasoningEffort: "xhigh" },
          ],
        },
      ],
    });
    assert.deepEqual(codexModels[0]?.supportedEfforts, ["low", "medium", "high", "max"]);
    assert.strictEqual(resolveAcpEffortValue("max", ["low", "medium", "high", "xhigh"]), "xhigh");
    assert.strictEqual(resolveAcpEffortValue("max", ["low", "medium", "high", "max"]), "max");
    assert.strictEqual(resolveAcpEffortValue("high", ["low", "medium", "high", "xhigh"]), "high");

    // End-to-end Antigravity adapter run in `full_access`:
    // - Keeps ACP in supervised `default` mode (never delegates `auto` to agy).
    // - Denies writes to protected `.zeke-versions/` even in `full_access` while auto-allowing `execute`.
    // - Translates `max` -> `xhigh` and learns live models from `session/new`.
    const acpSetModes: Array<unknown> = [];
    const acpSetConfigs: Array<unknown> = [];
    const permissionOutcomes: Array<unknown> = [];
    let approvalPrompts = 0;
    const acpWorkDir = mkdtempSync(path.join(tmpdir(), "zeke-acp-work-"));
    const acpInputsDir = path.join(acpWorkDir, "inputs");
    const processHost = makeProcessHost({
      registerAndAwaitAck: async () => undefined,
      notifyExited: () => undefined,
    });
    const acpAdapter = makeAntigravityAdapter({
      discoveryDeps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async (_bin, args) => ({
          exitCode: 0,
          stdout: args[0] === "--version" ? "1.5.30" : "Signed in",
          stderr: "",
          timedOut: false,
        }),
        discoverModels: async () => null,
      },
      spawnAcp: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let buf = "";
        let promptId: number | undefined;
        stdin.setEncoding("utf8");
        stdin.on("data", (chunk: string) => {
          buf += chunk;
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (line.length === 0) continue;
            const parsed: unknown = JSON.parse(line);
            if (!isRecord(parsed)) continue;
            const msgId = typeof parsed.id === "number" ? parsed.id : undefined;
            const msgMethod = typeof parsed.method === "string" ? parsed.method : undefined;
            if (msgMethod === "initialize") {
              stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msgId, result: {} })}\n`);
            } else if (msgMethod === "session/new") {
              stdout.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: msgId,
                  result: {
                    sessionId: "acp-live-1",
                    modes: {
                      availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }],
                    },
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
                        currentValue: "high",
                        options: [
                          { value: "low", name: "Low" },
                          { value: "medium", name: "Medium" },
                          { value: "high", name: "High" },
                          { value: "xhigh", name: "Extra" },
                        ],
                      },
                    ],
                  },
                })}\n`,
              );
            } else if (msgMethod === "session/set_mode") {
              acpSetModes.push(parsed.params);
              stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msgId, result: {} })}\n`);
            } else if (msgMethod === "session/set_config_option") {
              acpSetConfigs.push(parsed.params);
              stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msgId, result: {} })}\n`);
            } else if (msgMethod === "session/prompt") {
              promptId = msgId;
              // 1. Attempt to edit protected `.zeke-versions/` in `full_access` -> must be denied!
              stdout.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: 9001,
                  method: "session/request_permission",
                  params: {
                    toolCall: {
                      kind: "edit",
                      title: "Overwrite version history",
                      locations: [{ path: path.join(acpWorkDir, ".zeke-versions", "v1.md") }],
                    },
                    options: [
                      { kind: "allow_once", optionId: "allow" },
                      { kind: "reject_once", optionId: "deny" },
                    ],
                  },
                })}\n`,
              );
              // 2. Non-file-write `execute` in `full_access` -> auto-approved without user prompt!
              stdout.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: 9002,
                  method: "session/request_permission",
                  params: {
                    toolCall: { kind: "execute", title: "Run build" },
                    options: [
                      { kind: "allow_once", optionId: "allow" },
                      { kind: "reject_once", optionId: "deny" },
                    ],
                  },
                })}\n`,
              );
            } else if (msgId === 9001 || msgId === 9002) {
              permissionOutcomes.push({ id: msgId, result: parsed.result });
              if (permissionOutcomes.length === 2 && promptId !== undefined) {
                stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: promptId, result: {} })}\n`);
              }
            }
          }
        });
        return {
          stdin,
          stdout,
          terminate: async () => {
            stdin.end();
            stdout.end();
          },
        };
      },
    });

    const acpTerminals: Array<string> = [];
    try {
      const acpHandle = await acpAdapter.startRun({
        runId: "run-agy-parity",
        chatId: "chat-agy-parity",
        prompt: "hello",
        workDir: acpWorkDir,
        inputsDir: acpInputsDir,
        attachments: [],
        target: {
          providerInstanceId: "antigravity:default",
          provider: "antigravity",
          model: "gemini-4-neon",
          options: { permissionMode: "full_access", reasoningEffort: "max" },
        },
        providerSessionId: null,
        nativeSessionRef: null,
        resumeGeneration: 0,
        abortSignal: new AbortController().signal,
        processHost,
        emitter: {
          emitStarted: () => undefined,
          emitTextDelta: () => undefined,
          emitActivity: () => undefined,
          emitPlan: () => undefined,
          emitProviderSessionBound: () => undefined,
          requestApproval: async () => {
            approvalPrompts += 1;
            return { decision: "denied", decisionNote: null };
          },
          emitApprovalSettled: () => undefined,
          emitTerminal: (t) => {
            acpTerminals.push(t.status);
          },
        },
      });
      await acpHandle.done;
    } finally {
      rmSync(acpWorkDir, { recursive: true, force: true });
    }
    assert.deepEqual(acpTerminals, ["completed"]);
    assert.strictEqual(approvalPrompts, 0);
    // ACP always stays in supervised `default` mode even under Studio `full_access`!
    assert.deepEqual(acpSetModes, [{ sessionId: "acp-live-1", modeId: "default" }]);
    assert.deepEqual(permissionOutcomes, [
      { id: 9001, result: { outcome: { outcome: "selected", optionId: "deny" } } },
      { id: 9002, result: { outcome: { outcome: "selected", optionId: "allow" } } },
    ]);
    assert.deepEqual(acpSetConfigs, [
      { sessionId: "acp-live-1", configId: "model", value: "gemini-4-neon" },
      { sessionId: "acp-live-1", configId: "thought_level", value: "xhigh" },
    ]);

    // Subsequent probeCapability inherits the live models learned during session/new even if
    // the standalone model discovery probe returns null!
    const learnedCap = await acpAdapter.probeCapability();
    assert.strictEqual(learnedCap.modelInfos?.[0]?.id, "gemini-4-neon");
    assert.deepEqual(learnedCap.modelInfos?.[0]?.supportedEfforts, [
      "low",
      "medium",
      "high",
      "max",
    ]);

    // End-to-end Codex adapter run: translates Studio `max` -> Codex wire `xhigh` in `turn/start`.
    const codexTurnStarts: Array<unknown> = [];
    const codexAdapter = makeCodexAdapter({
      discoveryDeps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/codex",
        execProbe: async (_bin, args) => ({
          exitCode: 0,
          stdout: args[0] === "--version" ? "0.177.4" : "Logged in",
          stderr: "",
          timedOut: false,
        }),
        discoverModels: async () => null,
      },
      spawnServer: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let buf = "";
        stdin.setEncoding("utf8");
        stdin.on("data", (chunk: string) => {
          buf += chunk;
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (line.length === 0) continue;
            const parsed: unknown = JSON.parse(line);
            if (!isRecord(parsed)) continue;
            const msgId = typeof parsed.id === "number" ? parsed.id : undefined;
            const msgMethod = typeof parsed.method === "string" ? parsed.method : undefined;
            if (msgMethod === "initialize") {
              stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msgId, result: {} })}\n`);
            } else if (msgMethod === "thread/start") {
              stdout.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: msgId, result: { thread: { id: "thr-1" } } })}\n`,
              );
            } else if (msgMethod === "turn/start") {
              codexTurnStarts.push(parsed.params);
              stdout.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: msgId, result: { turn: { id: "turn-1" } } })}\n`,
              );
              stdout.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  method: "turn/completed",
                  params: {
                    threadId: "thr-1",
                    turnId: "turn-1",
                    turn: { id: "turn-1", status: "completed" },
                  },
                })}\n`,
              );
            }
          }
        });
        return {
          stdin,
          stdout,
          terminate: async () => {
            stdin.end();
            stdout.end();
          },
        };
      },
    });

    try {
      const codexHandle = await codexAdapter.startRun({
        runId: "run-codex-xhigh",
        chatId: "chat-codex-xhigh",
        prompt: "hello",
        workDir: tmpdir(),
        inputsDir: null,
        attachments: [],
        target: {
          providerInstanceId: "codex:default",
          provider: "codex",
          model: "gpt-6.3-astra",
          options: { permissionMode: "supervised", reasoningEffort: "max" },
        },
        providerSessionId: null,
        nativeSessionRef: null,
        resumeGeneration: 0,
        abortSignal: new AbortController().signal,
        processHost,
        emitter: {
          emitStarted: () => undefined,
          emitTextDelta: () => undefined,
          emitActivity: () => undefined,
          emitPlan: () => undefined,
          emitProviderSessionBound: () => undefined,
          requestApproval: async () => ({ decision: "denied", decisionNote: null }),
          emitApprovalSettled: () => undefined,
          emitTerminal: () => undefined,
        },
      });
      await codexHandle.done;
      const firstTurnStart = codexTurnStarts[0];
      assert.strictEqual(isRecord(firstTurnStart) ? firstTurnStart.effort : undefined, "xhigh");
    } finally {
      await codexAdapter.retireSessions({ configDir: null, credentialGeneration: 1 });
    }
  });
});

describe("Studio disk cache for last-known-good discovered models", () => {
  const tempDirs: Array<string> = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("seeds cold startup immediately from disk, preserves live models on cold timeout, and evicts signed-out providers", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "zeke-model-cache-"));
    tempDirs.push(dir);
    const cachePath = path.join(dir, "studio-model-cache.json");

    const agyLive = makeCap("antigravity", {
      version: "1.5.30",
      models: ["gemini-4-neon"],
      modelInfos: [liveModel("gemini-4-neon", "Gemini 4 Neon")],
      detail: "Signed in as sensitive-should-not-be-persisted",
    });
    const agyFallback = makeCap("antigravity", {
      version: "1.5.30",
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    const agySignedOut = makeCap("antigravity", {
      status: "signed_out",
      version: "1.5.30",
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });

    const store1 = makeFileStudioModelCache(cachePath);
    assert.deepEqual(store1.load(), []);

    // Session 1 discovers live models and persists them (stripping `detail`).
    const controller1 = createCapabilityProbeController({
      enabled: true,
      modelCache: store1,
      supervisor: {
        start: Effect.void,
        waitUntilReady: () => Effect.succeed(true),
        probeCapabilities: () => Effect.succeed([agyLive]),
      },
      publishCapabilities: () => Effect.void,
    });
    await Effect.runPromise(controller1.runBackgroundProbe);
    const rawOnDisk = readFileSync(cachePath, "utf8");
    assert.strictEqual(rawOnDisk.includes("sensitive-should-not-be-persisted"), false);
    // authCommand and installCommand are never persisted or trusted from disk!
    assert.strictEqual(rawOnDisk.includes("authCommand"), false);
    assert.strictEqual(rawOnDisk.includes("installCommand"), false);
    if (process.platform !== "win32") {
      assert.strictEqual(statSync(cachePath).mode & 0o777, 0o600);
    }
    // No leftover temp files beside the cache file.
    assert.deepEqual(readdirSync(dir), ["studio-model-cache.json"]);

    // Session 2 boots cold: immediately seeded BEFORE any probe runs!
    const store2 = makeFileStudioModelCache(cachePath);
    let session2Probes = 0;
    const controller2 = createCapabilityProbeController({
      enabled: true,
      modelCache: store2,
      supervisor: {
        start: Effect.void,
        waitUntilReady: () => Effect.succeed(true),
        probeCapabilities: () => {
          session2Probes += 1;
          // Cold agy probe times out and returns fallback with matching CLI identity ->
          // disk-seeded live models stay intact!
          return Effect.succeed([session2Probes === 1 ? agyFallback : agySignedOut]);
        },
      },
      publishCapabilities: () => Effect.void,
    });
    assert.strictEqual(controller2.getCached()[0]?.modelInfos?.[0]?.id, "gemini-4-neon");
    assert.strictEqual(controller2.getCached()[0]?.detail, null);
    assert.strictEqual(controller2.getCached()[0]?.authCommand, "agy login");

    // Startup background probe STILL runs because `probedOnce` starts false.
    await Effect.runPromise(controller2.runBackgroundProbe);
    assert.strictEqual(session2Probes, 1);
    assert.strictEqual(controller2.getCached()[0]?.modelInfos?.[0]?.id, "gemini-4-neon");

    // Forced refresh detects sign-out -> evicts provider from memory AND disk!
    await Effect.runPromise(controller2.refresh(true));
    assert.strictEqual(controller2.getCached()[0]?.status, "signed_out");
    assert.strictEqual(controller2.getCached()[0]?.modelInfos, undefined);
    assert.deepEqual(makeFileStudioModelCache(cachePath).load(), []);

    // Rejects invalid schema, oversized files (> 512 KiB), and symlinks cleanly.
    writeFileSync(cachePath, "{not valid json", "utf8");
    assert.deepEqual(makeFileStudioModelCache(cachePath).load(), []);

    writeFileSync(cachePath, JSON.stringify({ schemaVersion: 2, entries: [] }), "utf8");
    assert.deepEqual(makeFileStudioModelCache(cachePath).load(), []);

    writeFileSync(cachePath, "x".repeat(600 * 1024), "utf8");
    assert.deepEqual(makeFileStudioModelCache(cachePath).load(), []);

    // Concurrent serialized saves leave zero temp files and persist latest monotonic state.
    const concurrentStore = makeFileStudioModelCache(cachePath);
    let latestState: ReadonlyArray<RunnerProviderCapability> = [agyLive];
    const save1 = Effect.runPromise(concurrentStore.save(() => latestState));
    latestState = [agySignedOut];
    const save2 = Effect.runPromise(concurrentStore.save(() => latestState));
    await Promise.all([save1, save2]);
    assert.deepEqual(makeFileStudioModelCache(cachePath).load(), []);
    assert.deepEqual(readdirSync(dir), ["studio-model-cache.json"]);

    // Symlink at cachePath is rejected by `lstatSync`.
    const realTarget = path.join(dir, "real-target.json");
    await Effect.runPromise(makeFileStudioModelCache(realTarget).save(() => [agyLive]));
    rmSync(cachePath, { force: true });
    symlinkSync(realTarget, cachePath);
    assert.deepEqual(makeFileStudioModelCache(cachePath).load(), []);
  });
});
