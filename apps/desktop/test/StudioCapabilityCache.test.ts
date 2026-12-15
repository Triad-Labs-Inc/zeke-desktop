import type { RunnerModelInfo, RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  createCapabilityProbeController,
  mergeProviderCapabilities,
} from "../src/main/studio/studioProviderActions.ts";
import {
  antigravityModelProbeTimeoutMillis,
  defaultModelProbeTimeoutForProvider,
} from "../src/runner/adapters/modelDiscovery.ts";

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
    const afterPartial = mergeProviderCapabilities([claudeLive, codexLive, agyFallback], [agyLive]);
    assert.deepEqual(
      afterPartial.map((c) => c.provider),
      ["claude-code", "codex", "antigravity"],
    );
    assert.deepEqual(afterPartial[0]?.models, ["claude-opus-5-5"]);
    assert.deepEqual(afterPartial[1]?.models, ["gpt-6.3-astra"]);
    assert.deepEqual(afterPartial[2]?.models, ["gemini-4-neon"]);
    assert.strictEqual(afterPartial[2]?.modelInfos?.[0]?.label, "Gemini 4 Neon");

    // Transient timeout on a later refresh (same CLI identity, still ready, no modelInfos)
    // preserves previous live modelInfos rather than regressing to static fallbacks.
    const afterTransientTimeout = mergeProviderCapabilities(afterPartial, [agyFallback]);
    assert.deepEqual(afterTransientTimeout[2]?.models, ["gemini-4-neon"]);
    assert.strictEqual(afterTransientTimeout[2]?.modelInfos?.[0]?.label, "Gemini 4 Neon");

    // Status change (signed_out) or version upgrade ALWAYS replaces preserved live models.
    const agySignedOut = makeCap("antigravity", {
      status: "signed_out",
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    const afterSignOut = mergeProviderCapabilities(afterPartial, [agySignedOut]);
    assert.strictEqual(afterSignOut[2]?.status, "signed_out");
    assert.strictEqual(afterSignOut[2]?.modelInfos, undefined);

    const agyUpgradedFallback = makeCap("antigravity", {
      version: "1.6.0",
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    const afterUpgrade = mergeProviderCapabilities(afterPartial, [agyUpgradedFallback]);
    assert.strictEqual(afterUpgrade[2]?.version, "1.6.0");
    assert.strictEqual(afterUpgrade[2]?.modelInfos, undefined);

    const agyNewPathFallback = makeCap("antigravity", {
      binaryPath: "/opt/homebrew/bin/agy",
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    assert.strictEqual(
      mergeProviderCapabilities(afterPartial, [agyNewPathFallback])[2]?.modelInfos,
      undefined,
    );

    const agyNewConfigFallback = makeCap("antigravity", {
      configDir: "/tmp/alt-agy-home",
      models: ["gemini-3.1-pro", "gemini-3-flash"],
    });
    assert.strictEqual(
      mergeProviderCapabilities(afterPartial, [agyNewConfigFallback])[2]?.modelInfos,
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
