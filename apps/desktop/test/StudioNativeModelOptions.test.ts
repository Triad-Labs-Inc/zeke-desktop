import { it } from "@effect/vitest";
import type {
  RunnerModelInfo,
  RunnerProviderCapability,
  RunTarget,
  StudioActivityItem,
  StudioProvider,
  StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { isRunTarget } from "../src/main/studio/store/studioValidation.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { StudioIpcChannel } from "../src/studioIpc.ts";
import { makeFileStudioModelCache } from "../src/main/studio/studioCapabilityCache.ts";
import {
  sanitizeModelOptions,
  sanitizeRunTarget,
  sanitizeRunTargetExtra,
} from "../src/main/studio/studioCapabilitySanitize.ts";
import {
  fallbackAuthCommands,
  fallbackInstallCommands,
} from "../src/main/studio/studioProviderActions.ts";
import {
  buildRunTarget,
  classifyModelChoiceOptions,
  modelsForProvider,
  readStickyModelOptions,
  resolveEffectiveModelOptions,
  studioModelKey,
  updateStickyModelOption,
  writeStickyModelOptions,
} from "../src/renderer/lib/studioModels.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import {
  extractAcpConfigInfo,
  parseAcpModelDiscovery,
  resolveAcpThoughtLevelValue,
} from "../src/runner/adapters/antigravityProtocol.ts";
import {
  type ClaudeQueryRunner,
  makeClaudeCodeAdapter,
  resolveClaudeTurnOptions,
} from "../src/runner/adapters/claudeCodeAdapter.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import { resolveCodexTurnOptions } from "../src/runner/adapters/codexProtocol.ts";
import {
  parseClaudeInitModels,
  parseCodexModelCatalog,
} from "../src/runner/adapters/modelDiscovery.ts";
import {
  parseOpenCodeProvidersResponse,
  resolveOpenCodeTurnVariant,
} from "../src/runner/adapters/opencodeProtocol.ts";
import { parseOpenCode2Catalog } from "../src/runner/adapters/opencodeV2Protocol.ts";
import { makePiAdapter } from "../src/runner/adapters/piAdapter.ts";
import {
  parsePiDiscoveredInventory,
  resolvePiTurnThinkingLevel,
} from "../src/runner/adapters/piProtocol.ts";
import {
  cleanupTempDirs,
  makeReadyClaudeDiscoveryDeps,
  makeTempDir,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeOtherAccount } from "./studioServiceTestHelpers.ts";

const extraTempDirs: Array<string> = [];

const makeLocalTempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  extraTempDirs.push(dir);
  return dir;
};

afterEach(() => {
  cleanupTempDirs();
  for (const dir of extraTempDirs.splice(0, extraTempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const makeMockJsonRpcServer = (
  onMessage: (
    msg: Record<string, unknown>,
    send: (payload: Record<string, unknown>) => void,
  ) => void,
) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const send = (payload: Record<string, unknown>) => {
    stdout.write(`${JSON.stringify(payload)}\n`);
  };
  let buf = "";
  stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.length > 0) {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed)) {
          onMessage(parsed, send);
        }
      }
      nl = buf.indexOf("\n");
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
};

const installMemoryLocalStorage = () => {
  const store = new Map<string, string>();
  const prev = Reflect.get(globalThis, "localStorage") as unknown;
  Reflect.set(globalThis, "localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  });
  return () => {
    if (prev === undefined) {
      Reflect.deleteProperty(globalThis, "localStorage");
    } else {
      Reflect.set(globalThis, "localStorage", prev);
    }
  };
};

const makeCap = (
  provider: StudioProvider,
  modelInfos: ReadonlyArray<RunnerModelInfo>,
  overrides: Partial<RunnerProviderCapability> = {},
): RunnerProviderCapability => ({
  provider,
  status: "ready",
  binaryPath: `/usr/local/bin/${provider}`,
  version: "2.2.0",
  minimumVersion: "1.0.0",
  configDir: null,
  models: modelInfos.map((m) => m.id),
  modelInfos,
  authCommand: fallbackAuthCommands[provider],
  installCommand: fallbackInstallCommands[provider],
  detail: "Ready.",
  ...overrides,
});

const makeBaseAdapterInput = (
  provider: StudioProvider,
  target: RunTarget,
  workDir: string,
  activities: Array<StudioActivityItem> = [],
): AdapterRunInput => ({
  runId: `run-${provider}-opts`,
  chatId: `chat-${provider}-opts`,
  prompt: "Hello",
  fallbackPrompt: null,
  workDir,
  protectedRoots: [],
  readOnlyRoots: [],
  inputsDir: null,
  attachments: [],
  target,
  providerSessionId: null,
  nativeSessionRef: null,
  resumeGeneration: 0,
  processHost: makeProcessHost({
    registerAndAwaitAck: async () => {},
    notifyExited: () => {},
  }),
  abortSignal: new AbortController().signal,
  emitter: {
    emitStarted: () => {},
    emitPromptHandedOver: () => {},
    emitTextDelta: () => {},
    emitActivity: (item) => activities.push(item),
    emitPlan: () => {},
    requestApproval: async () => ({ decision: "denied", decisionNote: null }),
    emitApprovalSettled: () => {},
    emitProviderSessionBound: () => {},
    emitTerminal: () => {},
  },
});

describe("5-harness native RunnerModelInfo.options discovery & execution", () => {
  it("Codex: discovers exact reasoning_effort + conditional service_tier and executes extra options safely", async () => {
    const catalog = parseCodexModelCatalog({
      data: [
        {
          id: "gpt-6.3-astra",
          displayName: "GPT-6.3-Astra",
          defaultReasoningEffort: "medium",
          isDefault: true,
          hidden: false,
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
            { reasoningEffort: "xhigh" },
            { reasoningEffort: "max" },
            { reasoningEffort: "ultra" },
            { reasoningEffort: "persistent" },
          ],
          serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed" }],
          additionalSpeedTiers: ["fast"],
          defaultServiceTier: null,
        },
        {
          id: "gpt-legacy-fast",
          displayName: "GPT Legacy Fast",
          defaultReasoningEffort: "high",
          hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          additionalSpeedTiers: ["fast"],
          defaultServiceTier: "fast",
        },
        {
          id: "gpt-standard-only",
          displayName: "GPT Standard Only",
          defaultReasoningEffort: "low",
          hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          serviceTiers: [],
          additionalSpeedTiers: [],
        },
      ],
    });

    assert.strictEqual(catalog.fastServiceTierWireByModel.get("gpt-6.3-astra"), "priority");
    assert.strictEqual(catalog.fastServiceTierWireByModel.get("gpt-legacy-fast"), "fast");
    assert.strictEqual(catalog.fastServiceTierWireByModel.has("gpt-standard-only"), false);

    const astra = catalog.models.find((m) => m.id === "gpt-6.3-astra");
    assert.deepStrictEqual(astra?.options, [
      {
        id: "reasoning_effort",
        label: "Reasoning",
        values: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High" },
          { id: "max", label: "Max" },
          { id: "ultra", label: "Ultra" },
        ],
        default: "medium",
      },
      {
        id: "service_tier",
        label: "Speed",
        values: [
          { id: "standard", label: "Standard" },
          { id: "fast", label: "Fast" },
        ],
        default: "standard",
      },
    ]);

    const legacyFast = catalog.models.find((m) => m.id === "gpt-legacy-fast");
    assert.strictEqual(legacyFast?.options?.find((o) => o.id === "service_tier")?.default, "fast");

    const standardOnly = catalog.models.find((m) => m.id === "gpt-standard-only");
    assert.strictEqual(
      standardOnly?.options?.some((o) => o.id === "service_tier"),
      false,
    );

    // Resolution unit assertions:
    const ultraFast = resolveCodexTurnOptions({
      modelId: "gpt-6.3-astra",
      requestedEffort: "high",
      requestedExtra: { reasoning_effort: "ultra", service_tier: "fast" },
      modelInfos: catalog.models,
      rawWireEffortsByModel: catalog.rawWireEffortsByModel,
      fastServiceTierWireByModel: catalog.fastServiceTierWireByModel,
    });
    assert.strictEqual(ultraFast.wireEffort, "ultra");
    assert.strictEqual(ultraFast.hasServiceTierOverride, true);
    assert.strictEqual(ultraFast.serviceTier, "priority");
    assert.deepStrictEqual(ultraFast.notes, []);

    // Codex advertises Persistent, but Studio neither offers nor sends it yet.
    assert.strictEqual(
      catalog.rawWireEffortsByModel.get("gpt-6.3-astra")?.includes("persistent"),
      false,
    );
    for (const modelInfos of [catalog.models, undefined]) {
      const persistent = resolveCodexTurnOptions({
        modelId: "gpt-6.3-astra",
        requestedEffort: undefined,
        requestedExtra: { reasoning_effort: "persistent" },
        modelInfos,
      });
      assert.notStrictEqual(persistent.wireEffort, "persistent");
    }

    const resetStandard = resolveCodexTurnOptions({
      modelId: "gpt-6.3-astra",
      requestedEffort: undefined,
      requestedExtra: { service_tier: "standard" },
      modelInfos: catalog.models,
      rawWireEffortsByModel: catalog.rawWireEffortsByModel,
      fastServiceTierWireByModel: catalog.fastServiceTierWireByModel,
    });
    assert.strictEqual(resetStandard.hasServiceTierOverride, true);
    assert.strictEqual(resetStandard.serviceTier, null);

    // Disk-cached fallback (no raw fastServiceTierWireByModel yet) uses `"fast"`, which both old & 0.180+ Codex accept.
    const cachedFast = resolveCodexTurnOptions({
      modelId: "gpt-6.3-astra",
      requestedEffort: undefined,
      requestedExtra: { reasoning_effort: "ultra", service_tier: "fast" },
      modelInfos: catalog.models,
    });
    assert.strictEqual(cachedFast.wireEffort, "ultra");
    assert.strictEqual(cachedFast.serviceTier, "fast");

    // Ineligible model ignores fast mode + clamps unsupported `ultra` -> `high` with visible notes.
    const ineligible = resolveCodexTurnOptions({
      modelId: "gpt-standard-only",
      requestedEffort: undefined,
      requestedExtra: { reasoning_effort: "ultra", service_tier: "fast" },
      modelInfos: catalog.models,
      rawWireEffortsByModel: catalog.rawWireEffortsByModel,
      fastServiceTierWireByModel: catalog.fastServiceTierWireByModel,
    });
    assert.strictEqual(ineligible.wireEffort, "high");
    assert.strictEqual(ineligible.hasServiceTierOverride, false);
    assert.strictEqual(ineligible.notes.length, 2);

    // Legacy `max` maps to `ultra` when the catalog advertises `["high", "ultra"]` (never unadvertised `"max"`).
    const ultraOnlyCatalog = parseCodexModelCatalog({
      data: [
        {
          id: "gpt-ultra-only",
          displayName: "GPT Ultra Only",
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }],
        },
      ],
    });
    const legacyMaxToUltra = resolveCodexTurnOptions({
      modelId: "gpt-ultra-only",
      requestedEffort: "max",
      modelInfos: ultraOnlyCatalog.models,
      rawWireEffortsByModel: ultraOnlyCatalog.rawWireEffortsByModel,
    });
    assert.strictEqual(legacyMaxToUltra.wireEffort, "ultra");
    assert.deepStrictEqual(legacyMaxToUltra.notes, []);

    // End-to-end turn/start RPC check via makeCodexAdapter (including cold-runner refresh for effort-only native requests).
    const customEffortCatalog = parseCodexModelCatalog({
      data: [
        {
          id: "gpt-6.3-astra",
          displayName: "GPT-6.3-Astra",
          defaultReasoningEffort: "medium",
          isDefault: true,
          hidden: false,
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
            { reasoningEffort: "ultra" },
            { reasoningEffort: "deep_think" },
          ],
          serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed" }],
        },
        {
          id: "gpt-standard-only",
          displayName: "GPT Standard Only",
          defaultReasoningEffort: "low",
          hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          serviceTiers: [],
          additionalSpeedTiers: [],
        },
      ],
    });
    const capturedTurnStarts: Array<Record<string, unknown>> = [];
    let turnSeq = 0;
    const workDir = makeTempDir("zeke-codex-opts-");
    const adapter = makeCodexAdapter({
      discoveryDeps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/codex",
        execProbe: async () => ({
          exitCode: 0,
          stdout: "codex-cli 0.180.0\n",
          stderr: "",
          timedOut: false,
        }),
        probeAuth: async () => ({ signedIn: true, detail: "Signed in to Codex." }),
        discoverModels: async () => customEffortCatalog.models,
      },
      spawnServer: async () =>
        makeMockJsonRpcServer((msg, send) => {
          if (msg.method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "thread/start") {
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-opt-1" } } });
          } else if (msg.method === "turn/start") {
            turnSeq += 1;
            const turnId = `turn-opt-${turnSeq}`;
            if (isRecord(msg.params)) {
              capturedTurnStarts.push(msg.params);
            }
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
            send({
              jsonrpc: "2.0",
              method: "turn/completed",
              params: { threadId: "thr-opt-1", turn: { id: turnId, status: "completed" } },
            });
          }
        }),
    });
    try {
      // Cold-runner effort-only request with a newly advertised wire ID (`deep_think`) refreshes the catalog.
      const activities0: Array<StudioActivityItem> = [];
      const handle0 = await adapter.startRun(
        makeBaseAdapterInput(
          "codex",
          {
            providerInstanceId: "codex:default",
            provider: "codex",
            model: "gpt-6.3-astra",
            options: {
              permissionMode: "supervised",
              extra: { reasoning_effort: "deep_think" },
            },
          },
          workDir,
          activities0,
        ),
      );
      await handle0.done;
      assert.strictEqual(capturedTurnStarts[0]?.effort, "deep_think");
      assert.strictEqual("serviceTier" in (capturedTurnStarts[0] ?? {}), false);
      assert.strictEqual(activities0.length, 0);

      const activities: Array<StudioActivityItem> = [];
      const handle1 = await adapter.startRun(
        makeBaseAdapterInput(
          "codex",
          {
            providerInstanceId: "codex:default",
            provider: "codex",
            model: "gpt-6.3-astra",
            options: {
              permissionMode: "supervised",
              extra: { reasoning_effort: "ultra", service_tier: "fast" },
            },
          },
          workDir,
          activities,
        ),
      );
      await handle1.done;
      assert.strictEqual(capturedTurnStarts[1]?.effort, "ultra");
      assert.strictEqual(capturedTurnStarts[1]?.serviceTier, "fast");
      assert.strictEqual(activities.length, 0);

      const activities2: Array<StudioActivityItem> = [];
      const handle2 = await adapter.startRun(
        makeBaseAdapterInput(
          "codex",
          {
            providerInstanceId: "codex:default",
            provider: "codex",
            model: "gpt-standard-only",
            options: {
              permissionMode: "supervised",
              extra: { reasoning_effort: "high", service_tier: "fast" },
            },
          },
          workDir,
          activities2,
        ),
      );
      await handle2.done;
      assert.strictEqual(capturedTurnStarts[2]?.effort, "high");
      assert.strictEqual("serviceTier" in (capturedTurnStarts[2] ?? {}), false);
      assert.ok(activities2.some((a) => a.title.includes("Fast mode not supported")));
    } finally {
      adapter.dispose?.();
    }
  });

  it("Claude Code: discovers effort + strict supportsFastMode and passes exact effort + settings.fastMode", async () => {
    const models = parseClaudeInitModels([
      {
        value: "opus",
        resolvedModel: "claude-opus-4-6",
        displayName: "Claude Opus 4.6",
        description: "Flagship",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultrathink"],
        supportsFastMode: true,
      },
      {
        value: "sonnet",
        resolvedModel: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
        description: "Balanced",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high"],
        supportsFastMode: false,
      },
      {
        value: "haiku",
        resolvedModel: "claude-haiku-4-5",
        displayName: "Claude Haiku 4.5",
        description: "Quick",
        supportsEffort: false,
      },
    ]);

    const opus = models.find((m) => m.id === "claude-opus-4-6");
    assert.deepStrictEqual(opus?.options, [
      {
        id: "effort",
        label: "Effort",
        values: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High" },
          { id: "max", label: "Max" },
          { id: "ultrathink", label: "Ultrathink" },
        ],
        default: "medium",
      },
      {
        id: "fast_mode",
        label: "Speed",
        values: [
          { id: "standard", label: "Standard" },
          { id: "fast", label: "Fast" },
        ],
        default: "standard",
      },
    ]);
    const sonnet = models.find((m) => m.id === "claude-sonnet-4-6");
    assert.strictEqual(
      sonnet?.options?.some((o) => o.id === "fast_mode"),
      false,
    );
    const haiku = models.find((m) => m.id === "claude-haiku-4-5");
    assert.strictEqual(haiku?.options, undefined);

    const resolvedOpus = resolveClaudeTurnOptions({
      modelId: "claude-opus-4-6",
      requestedEffort: "high",
      requestedExtra: { effort: "xhigh", fast_mode: "fast" },
      modelInfos: models,
    });
    assert.strictEqual(resolvedOpus.effort, "xhigh");
    assert.strictEqual(resolvedOpus.fastMode, true);
    assert.deepStrictEqual(resolvedOpus.notes, []);

    const resolvedUltrathink = resolveClaudeTurnOptions({
      modelId: "claude-opus-4-6",
      requestedEffort: undefined,
      requestedExtra: { effort: "ultrathink" },
      modelInfos: models,
    });
    assert.strictEqual(resolvedUltrathink.effort, "max");
    assert.strictEqual(resolvedUltrathink.notes.length, 1);
    assert.ok(resolvedUltrathink.notes[0]?.title.includes("max"));

    const resolvedSonnetIneligible = resolveClaudeTurnOptions({
      modelId: "claude-sonnet-4-6",
      requestedEffort: undefined,
      requestedExtra: { effort: "max", fast_mode: "fast" },
      modelInfos: models,
    });
    assert.strictEqual(resolvedSonnetIneligible.effort, "high");
    assert.strictEqual(resolvedSonnetIneligible.fastMode, false);
    assert.strictEqual(resolvedSonnetIneligible.notes.length, 2);

    // End-to-end Claude adapter passes `effort: "xhigh"` + `settings: { fastMode: true }` + `settingsDelivery`.
    const seenSdkOptions: Array<{
      readonly effort?: unknown;
      readonly settings?: unknown;
      readonly settingsDelivery?: unknown;
    }> = [];
    const queryRunner: ClaudeQueryRunner = ({ options }) => {
      seenSdkOptions.push({
        effort: options.effort,
        settings: options.settings,
        settingsDelivery: options.settingsDelivery,
      });
      return (async function* () {
        yield { type: "result", subtype: "success", session_id: "sess-1" };
      })();
    };
    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: {
        ...makeReadyClaudeDiscoveryDeps("claude-opus-4-6"),
        discoverModels: async () => models,
      },
      queryRunner,
    });
    const workDir = makeTempDir("zeke-claude-opts-");
    const h1 = await adapter.startRun(
      makeBaseAdapterInput(
        "claude-code",
        {
          providerInstanceId: "claude-code:default",
          provider: "claude-code",
          model: "claude-opus-4-6",
          options: {
            permissionMode: "full_access",
            extra: { effort: "xhigh", fast_mode: "fast" },
          },
        },
        workDir,
      ),
    );
    await h1.done;
    assert.strictEqual(seenSdkOptions[0]?.effort, "xhigh");
    assert.deepStrictEqual(seenSdkOptions[0]?.settings, { fastMode: true });
    assert.ok(seenSdkOptions[0]?.settingsDelivery !== undefined);

    const sonnetActivities: Array<StudioActivityItem> = [];
    const h2 = await adapter.startRun(
      makeBaseAdapterInput(
        "claude-code",
        {
          providerInstanceId: "claude-code:default",
          provider: "claude-code",
          model: "claude-sonnet-4-6",
          options: {
            permissionMode: "full_access",
            extra: { effort: "medium", fast_mode: "fast" },
          },
        },
        workDir,
        sonnetActivities,
      ),
    );
    await h2.done;
    assert.strictEqual(seenSdkOptions[1]?.effort, "medium");
    assert.strictEqual(seenSdkOptions[1]?.settings, undefined);
    assert.ok(sonnetActivities.some((a) => a.title.includes("Fast mode not supported")));
  });

  it("Antigravity: discovers exact ACP thought_level & secondary options without fast mode, and sends them on configure", async () => {
    const sessionMeta = {
      sessionId: "acp-sess-1",
      modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
      models: {
        availableModels: [
          { modelId: "gemini-3.1-pro-low" },
          { modelId: "gemini-3.1-pro-medium" },
          { modelId: "gemini-3.1-pro-high" },
          { modelId: "gemini-3.1-pro-extra" },
          { modelId: "gemini-3-flash" },
        ],
      },
      configOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: "gemini-3.1-pro",
          options: [
            { value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
            { value: "gemini-3-flash", name: "Gemini 3 Flash" },
          ],
        },
        {
          id: "mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Default" }],
        },
        {
          id: "thought_level",
          category: "thought_level",
          name: "Thinking Depth",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "extra", name: "Extra" },
          ],
        },
        {
          id: "response_style",
          name: "Response Style",
          type: "select",
          currentValue: "balanced",
          options: [
            { value: "concise", name: "Concise" },
            { value: "balanced", name: "Balanced" },
          ],
        },
        {
          id: "approval_policy",
          name: "Approval Policy",
          type: "select",
          currentValue: "ask",
          options: [
            { value: "ask", name: "Ask" },
            { value: "never", name: "Never" },
          ],
        },
      ],
    };

    const models = parseAcpModelDiscovery({}, sessionMeta);
    const pro = models.find((m) => m.id === "gemini-3.1-pro");
    const flash = models.find((m) => m.id === "gemini-3-flash");

    assert.deepStrictEqual(pro?.options, [
      {
        id: "thought_level",
        label: "Thinking Depth",
        values: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "extra", label: "Extra" },
        ],
        default: "medium",
      },
      {
        id: "response_style",
        label: "Response Style",
        values: [
          { id: "concise", label: "Concise" },
          { id: "balanced", label: "Balanced" },
        ],
        default: "balanced",
      },
    ]);
    assert.strictEqual(
      pro?.options?.some(
        (o) =>
          o.id === "fast_mode" ||
          o.id === "service_tier" ||
          o.id === "mode" ||
          o.id === "approval_policy",
      ),
      false,
    );
    // Flash does not get `thought_level` (no variants) and never gets fast mode.
    assert.strictEqual(
      flash?.options?.some((o) => o.id === "thought_level"),
      false,
    );

    const cfgInfo = extractAcpConfigInfo(sessionMeta);
    assert.deepStrictEqual(cfgInfo.thoughtLevelValues, ["low", "medium", "high", "extra"]);
    assert.deepStrictEqual(cfgInfo.otherConfigOptions, [
      { id: "response_style", values: ["concise", "balanced"] },
    ]);
    assert.strictEqual(
      resolveAcpThoughtLevelValue("extra", "low", cfgInfo.thoughtLevelValues),
      "extra",
    );
    assert.strictEqual(
      resolveAcpThoughtLevelValue(undefined, "high", cfgInfo.thoughtLevelValues),
      "high",
    );

    // End-to-end ACP session/set_config_option calls verify exact `extra` + secondary option, ignoring unadvertised `service_tier`.
    const setConfigCalls: Array<{ readonly configId: string; readonly value: string }> = [];
    const adapter = makeAntigravityAdapter({
      discoveryDeps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? { exitCode: 0, stdout: "1.6.3\n", stderr: "", timedOut: false }
            : { exitCode: 0, stdout: "Authenticated\n", stderr: "", timedOut: false },
        discoverModels: async () => models,
      },
      spawnAcp: async () =>
        makeMockJsonRpcServer((msg, send) => {
          if (msg.method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === "session/new") {
            send({ jsonrpc: "2.0", id: msg.id, result: sessionMeta });
          } else if (msg.method === "session/set_mode") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/set_config_option") {
            if (
              isRecord(msg.params) &&
              typeof msg.params.configId === "string" &&
              typeof msg.params.value === "string"
            ) {
              setConfigCalls.push({ configId: msg.params.configId, value: msg.params.value });
            }
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/prompt") {
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }),
    });
    try {
      const workDir = makeTempDir("zeke-agy-opts-");
      const handle = await adapter.startRun(
        makeBaseAdapterInput(
          "antigravity",
          {
            providerInstanceId: "antigravity:default",
            provider: "antigravity",
            model: "gemini-3.1-pro",
            options: {
              permissionMode: "supervised",
              extra: {
                thought_level: "extra",
                response_style: "concise",
                approval_policy: "never",
                service_tier: "fast",
              },
            },
          },
          workDir,
        ),
      );
      await handle.done;
      assert.deepStrictEqual(setConfigCalls, [
        { configId: "model", value: "gemini-3.1-pro" },
        { configId: "thought_level", value: "extra" },
        { configId: "response_style", value: "concise" },
      ]);
    } finally {
      adapter.dispose?.();
    }
  });

  it("OpenCode 1.x & 2.x: discovers raw variant options (including experimental.defaultVariant) and resolves extra.variant", () => {
    const v1 = parseOpenCodeProvidersResponse({
      connected: ["openai"],
      default: { openai: "gpt-5.4" },
      all: [
        {
          id: "openai",
          name: "OpenAI",
          models: {
            "gpt-5.4": {
              id: "gpt-5.4",
              name: "GPT-5.4",
              variants: { minimal: {}, low: {}, medium: {}, high: {}, xhigh: {} },
            },
          },
        },
      ],
    });
    assert.deepStrictEqual(v1.models[0]?.options, [
      {
        id: "variant",
        label: "Reasoning",
        values: [
          { id: "minimal", label: "Minimal" },
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High" },
        ],
        default: "medium",
      },
    ]);

    const v2 = parseOpenCode2Catalog(
      {
        data: [
          {
            providerID: "anthropic",
            id: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            variants: [{ id: "low" }, { id: "high" }, { id: "xhigh" }],
            experimental: { defaultVariant: "high" },
          },
          {
            providerID: "google",
            id: "gemini-3.1-pro",
            name: "Gemini 3.1 Pro",
            variants: [{ id: "low" }, { id: "high" }],
          },
        ],
      },
      { data: [{ id: "anthropic", name: "Anthropic" }] },
      { data: { providerID: "anthropic", id: "claude-opus-4-6" } },
    );
    assert.deepStrictEqual(
      v2.models[0]?.options?.map((o) => o.id),
      ["variant"],
    );
    assert.strictEqual(v2.models[0]?.options?.[0]?.default, "high");
    assert.deepStrictEqual(
      v2.models[1]?.options?.map((o) => o.id),
      ["variant"],
    );

    // Native-only variants (no legacy low/medium/high/max) keep `supportsEffort: false`
    // so the legacy picker does not synthesize 4 nonfunctional levels, while exposing `options`.
    const nativeOnlyV1 = parseOpenCodeProvidersResponse({
      connected: ["custom"],
      all: [
        {
          id: "custom",
          name: "Custom",
          models: {
            "mini-model": {
              id: "mini-model",
              name: "Mini",
              variants: { minimal: {}, concise: {} },
            },
          },
        },
      ],
    });
    assert.strictEqual(nativeOnlyV1.models[0]?.supportsEffort, false);
    assert.strictEqual(nativeOnlyV1.models[0]?.supportedEfforts, undefined);
    assert.deepStrictEqual(
      nativeOnlyV1.models[0]?.options?.[0]?.values.map((v) => v.id),
      ["minimal", "concise"],
    );
    const nativeOnlyV2 = parseOpenCode2Catalog({
      data: [{ providerID: "custom", id: "mini-model", name: "Mini", variants: ["minimal"] }],
    });
    assert.strictEqual(nativeOnlyV2.models[0]?.supportsEffort, false);
    assert.strictEqual(nativeOnlyV2.models[0]?.supportedEfforts, undefined);
    assert.strictEqual(
      modelsForProvider("opencode", [makeCap("opencode", nativeOnlyV2.models)])[0]?.supportsEffort,
      false,
    );

    const advertised = ["minimal", "low", "medium", "high", "xhigh"];
    assert.strictEqual(
      resolveOpenCodeTurnVariant({
        requestedExtra: { variant: "minimal" },
        requestedEffort: "high",
        advertisedVariants: advertised,
      }),
      "minimal",
    );
    assert.strictEqual(
      resolveOpenCodeTurnVariant({
        requestedExtra: { variant: "nonexistent" },
        requestedEffort: "high",
        advertisedVariants: advertised,
      }),
      undefined,
    );
    assert.strictEqual(
      resolveOpenCodeTurnVariant({
        requestedExtra: undefined,
        requestedEffort: "max",
        advertisedVariants: advertised,
      }),
      "xhigh",
    );
  });

  it("Pi: discovers exact thinking_level keys and executes extra.thinking_level (including off/minimal/xhigh)", async () => {
    const inventory = parsePiDiscoveredInventory(
      {
        models: [
          {
            provider: "openai",
            id: "gpt-5.4",
            name: "GPT-5.4",
            reasoning: true,
            thinkingLevelMap: { xhigh: "xhigh", low: null },
          },
          {
            provider: "cursor",
            id: "grok-fast",
            name: "Grok Fast",
            reasoning: false,
          },
        ],
      },
      { model: { provider: "openai", id: "gpt-5.4" }, thinkingLevel: "xhigh" },
    );

    const gpt = inventory.models.find((m) => m.id === "openai/gpt-5.4");
    assert.deepStrictEqual(gpt?.options, [
      {
        id: "thinking_level",
        label: "Thinking Level",
        values: [
          { id: "off", label: "Off" },
          { id: "minimal", label: "Minimal" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High" },
        ],
        default: "xhigh",
      },
    ]);
    assert.strictEqual(
      inventory.models.find((m) => m.id === "cursor/grok-fast")?.options,
      undefined,
    );

    const rawGpt = inventory.rawModels[0] ?? null;
    assert.strictEqual(
      resolvePiTurnThinkingLevel({
        requestedExtra: { thinking_level: "off" },
        requestedEffort: undefined,
        model: rawGpt,
      }),
      "off",
    );
    assert.strictEqual(
      resolvePiTurnThinkingLevel({
        requestedExtra: { thinking_level: "low" },
        requestedEffort: undefined,
        model: rawGpt,
      }),
      null,
    );
    assert.strictEqual(
      resolvePiTurnThinkingLevel({
        requestedExtra: undefined,
        requestedEffort: "max",
        model: rawGpt,
      }),
      "xhigh",
    );

    // End-to-end Pi RPC adapter sends `set_thinking_level` for `extra: { thinking_level: "minimal" }` even without `reasoningEffort`.
    const sentThinkingLevels: Array<string> = [];
    const adapter = makePiAdapter({
      discoveryDeps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/pi",
        execProbe: async () => ({ exitCode: 0, stdout: "0.87.1\n", stderr: "", timedOut: false }),
      },
      probeInventory: async () => inventory,
      spawnPi: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let buf = "";
        stdin.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.length > 0) {
              const parsedReq: unknown = JSON.parse(line);
              if (!isRecord(parsedReq)) {
                nl = buf.indexOf("\n");
                continue;
              }
              const req = parsedReq;
              if (req.type === "get_state") {
                stdout.write(
                  `${JSON.stringify({ id: req.id, type: "response", success: true, data: { sessionId: "pi-s1" } })}\n`,
                );
              } else if (req.type === "get_available_models") {
                stdout.write(
                  `${JSON.stringify({ id: req.id, type: "response", success: true, data: { models: inventory.rawModels } })}\n`,
                );
              } else if (req.type === "set_model") {
                stdout.write(
                  `${JSON.stringify({ id: req.id, type: "response", success: true, data: {} })}\n`,
                );
              } else if (req.type === "set_thinking_level") {
                if (typeof req.level === "string") {
                  sentThinkingLevels.push(req.level);
                }
                stdout.write(
                  `${JSON.stringify({ id: req.id, type: "response", success: true, data: {} })}\n`,
                );
              } else if (req.type === "prompt") {
                stdout.write(
                  `${JSON.stringify({ id: req.id, type: "response", success: true, data: {} })}\n`,
                );
                stdout.write(`${JSON.stringify({ type: "agent_end" })}\n`);
              }
            }
            nl = buf.indexOf("\n");
          }
        });
        return { stdin, stdout, terminate: async () => {} };
      },
    });
    try {
      const workDir = makeTempDir("zeke-pi-opts-");
      const handle = await adapter.startRun(
        makeBaseAdapterInput(
          "pi",
          {
            providerInstanceId: "pi:default",
            provider: "pi",
            model: "openai/gpt-5.4",
            options: {
              permissionMode: "supervised",
              extra: { thinking_level: "minimal" },
            },
          },
          workDir,
        ),
      );
      await handle.done;
      assert.deepStrictEqual(sentThinkingLevels, ["minimal"]);
    } finally {
      adapter.dispose?.();
    }
  });
});

describe("Main sanitization, cache persistence, dispatch filtering & Store validation for options/extra", () => {
  it("sanitizes RunnerModelInfo.options & RunTarget.options.extra and enforces StudioStore validation bounds", () => {
    // Prototype-polluting option IDs are dropped.
    const opts = sanitizeModelOptions([
      { id: "constructor", label: "Bad", values: [{ id: "a", label: "A" }], default: null },
      { id: "prototype", label: "Bad", values: [{ id: "a", label: "A" }], default: null },
      {
        id: "service_tier",
        label: "Speed",
        values: [
          { id: "standard", label: "Standard" },
          { id: "fast", label: "Fast" },
        ],
        default: "standard",
      },
    ]);
    assert.deepStrictEqual(
      opts?.map((o) => o.id),
      ["service_tier"],
    );

    const modelInfo: RunnerModelInfo = {
      id: "gpt-6.3-astra",
      label: "GPT-6.3-Astra",
      description: null,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high", "max"],
      options: [
        {
          id: "reasoning_effort",
          label: "Reasoning",
          values: [
            { id: "low", label: "Low" },
            { id: "ultra", label: "Ultra" },
          ],
          default: "low",
        },
      ],
    };
    const filtered = sanitizeRunTargetExtra(
      {
        reasoning_effort: "ultra",
        service_tier: "fast",
        constructor: "evil",
        badObj: { nested: 1 },
      },
      { modelInfo },
    );
    assert.deepStrictEqual(filtered, { reasoning_effort: "ultra" });

    const sanitizedTarget = sanitizeRunTarget(
      {
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-6.3-astra",
        options: {
          permissionMode: "supervised",
          extra: { service_tier: "fast", "bad key": "val" },
        },
      },
      { modelInfo },
    );
    assert.strictEqual("extra" in sanitizedTarget.options, false);

    // Store validation accepts bounded token extra and rejects prototype keys, non-strings, and >8 keys.
    assert.strictEqual(
      isRunTarget({
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-6.3-astra",
        options: {
          permissionMode: "supervised",
          extra: { reasoning_effort: "ultra", service_tier: "fast" },
        },
      }),
      true,
    );
    assert.strictEqual(
      isRunTarget({
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-6.3-astra",
        options: {
          permissionMode: "supervised",
          extra: { constructor: "bad" },
        },
      }),
      false,
    );
    assert.strictEqual(
      isRunTarget({
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-6.3-astra",
        options: {
          permissionMode: "supervised",
          extra: { reasoning_effort: { nested: true } },
        },
      }),
      false,
    );
    const tooMany: Record<string, string> = {};
    for (let i = 0; i < 9; i += 1) {
      tooMany[`k${i}`] = `v${i}`;
    }
    assert.strictEqual(
      isRunTarget({
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-6.3-astra",
        options: { permissionMode: "supervised", extra: tooMany },
      }),
      false,
    );
  });

  it("round-trips native options across all 5 harnesses through studioCapabilityCache", async () => {
    const dir = makeLocalTempDir("zeke-native-opt-cache-");
    const cache = makeFileStudioModelCache(path.join(dir, "cache.json"));

    const codexCatalog = parseCodexModelCatalog({
      data: [
        {
          id: "gpt-6.3-astra",
          displayName: "GPT-6.3-Astra",
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }],
          serviceTiers: [{ id: "priority", name: "Fast" }],
        },
      ],
    });
    const claudeModels = parseClaudeInitModels([
      {
        value: "opus",
        resolvedModel: "claude-opus-4-6",
        displayName: "Opus",
        supportedEffortLevels: ["high", "xhigh", "max"],
        supportsFastMode: true,
      },
    ]);
    const agyModels = parseAcpModelDiscovery(
      {},
      {
        configOptions: [
          {
            id: "model",
            category: "model",
            options: [{ value: "gemini-3.1-pro", name: "Gemini" }],
          },
          {
            id: "thought_level",
            category: "thought_level",
            options: [{ value: "low" }, { value: "extra" }],
          },
        ],
      },
    );
    const ocModels = parseOpenCode2Catalog({
      data: [
        { providerID: "openai", id: "gpt-5.4", name: "GPT-5.4", variants: ["minimal", "xhigh"] },
      ],
    }).models;
    const piModels = parsePiDiscoveredInventory({
      models: [
        {
          provider: "openai",
          id: "gpt-5.4",
          name: "GPT-5.4",
          reasoning: true,
          thinkingLevelMap: { xhigh: "xhigh" },
        },
      ],
    }).models;

    await Effect.runPromise(
      cache.save(() => ({
        capabilities: [
          makeCap("codex", codexCatalog.models),
          makeCap("claude-code", claudeModels),
          makeCap("antigravity", agyModels),
          makeCap("opencode", ocModels),
          makeCap("pi", piModels),
        ],
        disconnectedByScope: {},
      })),
    );

    const loaded = cache.load().capabilities;
    assert.deepStrictEqual(
      loaded.find((c) => c.provider === "codex")?.modelInfos?.[0]?.options?.map((o) => o.id),
      ["reasoning_effort", "service_tier"],
    );
    assert.deepStrictEqual(
      loaded.find((c) => c.provider === "claude-code")?.modelInfos?.[0]?.options?.map((o) => o.id),
      ["effort", "fast_mode"],
    );
    assert.deepStrictEqual(
      loaded.find((c) => c.provider === "antigravity")?.modelInfos?.[0]?.options?.map((o) => o.id),
      ["thought_level"],
    );
    assert.deepStrictEqual(
      loaded.find((c) => c.provider === "opencode")?.modelInfos?.[0]?.options?.map((o) => o.id),
      ["variant"],
    );
    assert.deepStrictEqual(
      loaded.find((c) => c.provider === "pi")?.modelInfos?.[0]?.options?.map((o) => o.id),
      ["thinking_level"],
    );
  });

  it.effect(
    "studioDispatch strips unsupported extra options on live-probed models while preserving valid ones",
    () =>
      Effect.gen(function* () {
        const seenTargets: Array<RunTarget> = [];
        const geminiModel: RunnerModelInfo = {
          id: "gemini-3.1-pro",
          label: "Gemini 3.1 Pro",
          description: null,
          supportsEffort: true,
          supportedEfforts: ["low", "high", "max"],
          options: [
            {
              id: "thought_level",
              label: "Thinking Level",
              values: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
                { id: "extra", label: "Extra" },
              ],
              default: "high",
            },
          ],
        };
        const fake = makeFakeAdapter({
          provider: "antigravity",
          descriptorOverrides: { driverKind: "antigravity" },
        });
        const harness = makeStudioHarness({
          adapters: () => [
            {
              ...fake,
              probeCapability: async () => makeCap("antigravity", [geminiModel]),
              startRun: async (input) => {
                seenTargets.push(input.target);
                return fake.startRun(input);
              },
            },
          ],
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          yield* studio.getCapabilities(true);
          const chat = yield* studio.createChat({ title: "Dispatch extra filter" });
          assert.strictEqual(chat.ok, true);
          const started = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-extra-filter-1",
            prompt: "Check options",
            target: {
              providerInstanceId: "antigravity:default",
              provider: "antigravity",
              model: "gemini-3.1-pro",
              options: {
                permissionMode: "supervised",
                extra: {
                  thought_level: "extra",
                  service_tier: "fast",
                  "bad key": "bad val",
                },
              },
            },
            expectedScope: scopeA,
          });
          assert.strictEqual(started.ok, true);
          if (!started.ok) {
            return;
          }
          const savedRun = yield* store.getRun(scopeA, started.data.run.runId);
          assert.deepStrictEqual(savedRun?.target.options.extra, { thought_level: "extra" });
          for (let i = 0; i < 50 && seenTargets.length === 0; i += 1) {
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
          }
          assert.deepStrictEqual(seenTargets[0]?.options.extra, { thought_level: "extra" });

          // Validly shaped unsupported effort on a declared thinking option is preserved for runner clamping,
          // while undeclared options (like `service_tier`) are still stripped.
          const clampedRun = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-extra-filter-2",
            prompt: "Check effort pass-through for clamping",
            target: {
              providerInstanceId: "antigravity:default",
              provider: "antigravity",
              model: "gemini-3.1-pro",
              options: {
                permissionMode: "supervised",
                extra: {
                  thought_level: "ultra",
                  service_tier: "fast",
                },
              },
            },
            expectedScope: scopeA,
          });
          assert.strictEqual(clampedRun.ok, true);
          if (!clampedRun.ok) {
            return;
          }
          const savedClampedRun = yield* store.getRun(scopeA, clampedRun.data.run.runId);
          assert.deepStrictEqual(savedClampedRun?.target.options.extra, { thought_level: "ultra" });
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "does not treat a disk-seeded catalog merged into a model-less ready probe as live for Main stripping",
    () =>
      Effect.gen(function* () {
        const dir = makeLocalTempDir("zeke-disk-seed-stale-");
        const cache = makeFileStudioModelCache(path.join(dir, "cache.json"));
        // Seed disk cache with an older model descriptor that lacks `service_tier`.
        const seededModel: RunnerModelInfo = {
          id: "gpt-6.3-astra",
          label: "GPT-6.3-Astra",
          description: null,
          supportsEffort: true,
          supportedEfforts: ["low", "high"],
          options: [
            {
              id: "reasoningEffort",
              label: "Reasoning effort",
              values: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
              default: "low",
            },
          ],
        };
        yield* cache.save(() => ({
          capabilities: [makeCap("codex", [seededModel])],
          disconnectedByScope: {},
        }));

        const seenTargets: Array<RunTarget> = [];
        const fake = makeFakeAdapter({
          provider: "codex",
          descriptorOverrides: { driverKind: "codex" },
        });
        const harness = makeStudioHarness({
          modelCache: cache,
          adapters: () => [
            {
              ...fake,
              // Ready probe succeeded on auth (`detail: "Ready."`), but model discovery returned no `modelInfos`.
              probeCapability: async () => ({
                provider: "codex",
                status: "ready",
                binaryPath: "/usr/local/bin/codex",
                version: "2.2.0",
                minimumVersion: "1.0.0",
                configDir: null,
                models: ["gpt-6.3-astra"],
                authCommand: fallbackAuthCommands.codex,
                installCommand: fallbackInstallCommands.codex,
                detail: "Ready.",
              }),
              startRun: async (input) => {
                seenTargets.push(input.target);
                return fake.startRun(input);
              },
            },
          ],
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          yield* studio.getCapabilities(true);
          const chat = yield* studio.createChat({ title: "Stale disk cache check" });
          assert.strictEqual(chat.ok, true);
          const started = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: "req-stale-disk-1",
            prompt: "Run with native options",
            target: {
              providerInstanceId: "codex:default",
              provider: "codex",
              model: "gpt-6.3-astra",
              options: {
                permissionMode: "supervised",
                extra: { reasoning_effort: "ultra", service_tier: "fast" },
              },
            },
            expectedScope: scopeA,
          });
          assert.strictEqual(started.ok, true);
          for (let i = 0; i < 50 && seenTargets.length === 0; i += 1) {
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
          }
          // Because the live probe did NOT return fresh `modelInfos`, Main must not strip
          // valid native options using the stale disk-seeded descriptor.
          assert.deepStrictEqual(seenTargets[0]?.options.extra, {
            reasoning_effort: "ultra",
            service_tier: "fast",
          });
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "studioIpcHandlers strictly validates RunTarget.options.extra at the IPC boundary",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const handlers = yield* makeStudioIpcHandlers;
          const startRunHandler = handlers[StudioIpcChannel.startStudioRun];
          const createChatHandler = handlers[StudioIpcChannel.createStudioChat];
          assert.ok(startRunHandler !== undefined && createChatHandler !== undefined);

          const chatRes = yield* createChatHandler({
            title: "IPC extra check",
            lastTarget: {
              providerInstanceId: "codex:default",
              provider: "codex",
              model: "gpt-6.3-astra",
              options: {
                permissionMode: "supervised",
                extra: { reasoning_effort: "ultra", service_tier: "fast" },
              },
            },
          });
          assert.strictEqual(chatRes.ok, true);
          if (!chatRes.ok) {
            return;
          }
          const chatId = chatRes.data.chatId;

          // Rejects FakeAdapter test keys, non-string values, prototype keys, bad tokens, and >8 keys over IPC.
          const rejectedPayloads = [
            { fakeScenario: "stall_for_cancel" },
            { fakeApprovalId: "approval-1" },
            { documentOpsSteps: [{ operation: "read" }] },
            { constructor: "bad" },
            { "bad key": "low" },
            { reasoning_effort: "a".repeat(65) },
            Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, `v${i}`])),
          ];
          for (let i = 0; i < rejectedPayloads.length; i += 1) {
            const res = yield* startRunHandler({
              chatId,
              clientRequestId: `req-ipc-bad-${i}`,
              prompt: "Hello",
              target: {
                providerInstanceId: "codex:default",
                provider: "codex",
                model: "gpt-6.3-astra",
                options: {
                  permissionMode: "supervised",
                  extra: rejectedPayloads[i],
                },
              },
            });
            assert.strictEqual(res.ok, false);
            if (!res.ok) {
              assert.strictEqual(res.error, "invalid_request");
            }
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});

describe("Renderer option classification & sticky per-(provider, model) persistence", () => {
  it("preserves GPT (High + Fast) and Gemini (High, no fast mode) independently across model switches", () => {
    const restore = installMemoryLocalStorage();
    try {
      const caps: ReadonlyArray<RunnerProviderCapability> = [
        makeCap("codex", [
          {
            id: "gpt-6.3-astra",
            label: "GPT-6.3-Astra",
            description: null,
            isDefault: true,
            supportsEffort: true,
            supportedEfforts: ["low", "medium", "high", "max"],
            options: [
              {
                id: "reasoning_effort",
                label: "Reasoning",
                values: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                  { id: "ultra", label: "Ultra" },
                ],
                default: "medium",
              },
              {
                id: "service_tier",
                label: "Speed",
                values: [
                  { id: "standard", label: "Standard" },
                  { id: "fast", label: "Fast" },
                ],
                default: "standard",
              },
            ],
          },
        ]),
        makeCap("antigravity", [
          {
            id: "gemini-3.1-pro",
            label: "Gemini 3.1 Pro",
            description: null,
            isDefault: true,
            supportsEffort: true,
            supportedEfforts: ["low", "medium", "high"],
            options: [
              {
                id: "thought_level",
                label: "Thinking Level",
                values: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                ],
                default: "medium",
              },
            ],
          },
        ]),
      ];

      const gpt = modelsForProvider("codex", caps)[0];
      const gemini = modelsForProvider("antigravity", caps)[0];
      assert.strictEqual(classifyModelChoiceOptions(gpt).thinking?.id, "reasoning_effort");
      assert.strictEqual(classifyModelChoiceOptions(gpt).fastMode?.id, "service_tier");
      assert.strictEqual(classifyModelChoiceOptions(gemini).thinking?.id, "thought_level");
      assert.strictEqual(classifyModelChoiceOptions(gemini).fastMode, null);

      const scope1: StudioScope = scopeA;
      const scope2: StudioScope = scopeOtherAccount;

      let sticky = readStickyModelOptions(scope1);
      sticky = updateStickyModelOption(
        sticky,
        "codex",
        "gpt-6.3-astra",
        "reasoning_effort",
        "high",
      );
      sticky = updateStickyModelOption(sticky, "codex", "gpt-6.3-astra", "service_tier", "fast");
      sticky = updateStickyModelOption(
        sticky,
        "antigravity",
        "gemini-3.1-pro",
        "thought_level",
        "high",
      );
      writeStickyModelOptions(sticky, scope1);

      // Reload from localStorage (scoped to scope1 only, never bleeding into scope2).
      const reloaded = readStickyModelOptions(scope1);
      assert.deepStrictEqual(readStickyModelOptions(scope2), {});

      // Switch to Gemini: gets High thinking, NO service_tier / fast mode.
      const geminiResolved = resolveEffectiveModelOptions({
        choice: gemini,
        stickyOptions: reloaded,
        explicitExtra: { service_tier: "fast" },
      });
      assert.deepStrictEqual(geminiResolved.extra, { thought_level: "high" });
      assert.strictEqual(geminiResolved.reasoningEffort, "high");

      // Switch back to GPT: restores High + Fast intact!
      const gptResolved = resolveEffectiveModelOptions({
        choice: gpt,
        stickyOptions: reloaded,
      });
      assert.deepStrictEqual(gptResolved.extra, {
        reasoning_effort: "high",
        service_tier: "fast",
      });
      assert.strictEqual(gptResolved.reasoningEffort, "high");

      // Legacy stickyEfforts fallback works when no stickyModelOptions exist yet.
      const legacyResolved = resolveEffectiveModelOptions({
        choice: gpt,
        stickyEfforts: { [studioModelKey("codex", "gpt-6.3-astra")]: "max" },
      });
      assert.deepStrictEqual(legacyResolved.extra, {
        reasoning_effort: "ultra",
        service_tier: "standard",
      });
      assert.strictEqual(legacyResolved.reasoningEffort, "max");

      // Pre-probe `reasoningEffort` sticky selection maps cleanly onto native option after discovery.
      const preProbeSticky = updateStickyModelOption(
        {},
        "codex",
        "gpt-6.3-astra",
        "reasoningEffort",
        "high",
      );
      const migratedResolved = resolveEffectiveModelOptions({
        choice: gpt,
        stickyOptions: preProbeSticky,
      });
      assert.deepStrictEqual(migratedResolved.extra, {
        reasoning_effort: "high",
        service_tier: "standard",
      });
      assert.strictEqual(migratedResolved.reasoningEffort, "high");

      // `buildRunTarget` carries sanitized `extra` cleanly.
      const target = buildRunTarget(
        {
          provider: "codex",
          model: "gpt-6.3-astra",
          reasoningEffort: gptResolved.reasoningEffort,
          extra: gptResolved.extra,
        },
        "supervised",
        caps,
      );
      assert.deepStrictEqual(target.options.extra, {
        reasoning_effort: "high",
        service_tier: "fast",
      });
    } finally {
      restore();
    }
  });
});
