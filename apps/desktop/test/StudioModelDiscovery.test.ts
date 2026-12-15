import type { RunnerProviderCapability } from "@zeke/shared";
import { Effect } from "effect";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, assert, describe, it } from "vitest";
import type { RunnerSupervisorService } from "../src/main/studio/RunnerSupervisor.ts";
import { createCapabilityProbeController } from "../src/main/studio/studioProviderActions.ts";
import { isProcessGroupAlive, makeProcessHost } from "../src/runner/ProcessHost.ts";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import {
  type CliExecResult,
  createCapabilityProber,
  probeProviderCapability,
} from "../src/runner/adapters/cliDiscovery.ts";
import {
  antigravityModelProbeTimeoutMillis,
  defaultDiscoverProviderModels,
  defaultModelProbeTimeoutForProvider,
  parseAcpModelDiscovery,
  parseClaudeInitModels,
  parseCodexModelList,
  terminateActiveModelProbes,
} from "../src/runner/adapters/modelDiscovery.ts";

const tempDirs: Array<string> = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-model-discovery-"));
  tempDirs.push(dir);
  return dir;
};

const writeExecutableScript = (dir: string, name: string, jsBody: string): string => {
  const scriptPath = path.join(dir, name);
  writeFileSync(scriptPath, `#!${process.execPath}\n${jsBody}\n`, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
};

const ok = (stdout: string): CliExecResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  timedOut: false,
});

afterEach(() => {
  terminateActiveModelProbes();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Live CLI model parsers", () => {
  it("parses Claude stream-json initialize models, deduplicating default alias and keeping overflow", () => {
    const models = parseClaudeInitModels({
      models: [
        {
          value: "default",
          resolvedModel: "claude-opus-5-5",
          displayName: "Default (recommended)",
          description: "Opus 5.5 · everyday work",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        },
        {
          value: "opus",
          resolvedModel: "claude-opus-5-5",
          displayName: "Opus 5.5",
          description: "For complex work",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        },
        {
          value: "fable",
          resolvedModel: "claude-fable-5-2",
          displayName: "Fable 5.2\n\u0000",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high", "max"],
        },
        {
          value: "claude-haiku-4-5-20251001",
          resolvedModel: "claude-haiku-4-5-20251001",
          displayName: "Haiku 4.5",
          overflow: true,
        },
      ],
    });

    assert.deepEqual(
      models.map((m) => ({
        id: m.id,
        label: m.label,
        isDefault: m.isDefault ?? false,
        overflow: m.overflow ?? false,
        supportsEffort: m.supportsEffort,
        supportedEfforts: m.supportedEfforts,
      })),
      [
        {
          id: "claude-opus-5-5",
          label: "Opus 5.5",
          isDefault: true,
          overflow: false,
          supportsEffort: true,
          supportedEfforts: ["low", "medium", "high", "max"],
        },
        {
          id: "claude-fable-5-2",
          label: "Fable 5.2",
          isDefault: false,
          overflow: false,
          supportsEffort: true,
          supportedEfforts: ["low", "medium", "high", "max"],
        },
        {
          id: "claude-haiku-4-5-20251001",
          label: "Haiku 4.5",
          isDefault: false,
          overflow: true,
          supportsEffort: false,
          supportedEfforts: undefined,
        },
      ],
    );
  });

  it("parses Codex app-server model/list results, filtering hidden entries and unsupported efforts", () => {
    const models = parseCodexModelList({
      data: [
        {
          id: "gpt-6.3-astra",
          displayName: "GPT-6.3-Astra",
          isDefault: true,
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
            { reasoningEffort: "xhigh" },
            { reasoningEffort: "max" },
            { reasoningEffort: "ultra" },
          ],
        },
        {
          id: "gpt-hidden-internal",
          displayName: "Hidden",
          hidden: true,
        },
        {
          id: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
        },
      ],
    });

    assert.deepEqual(
      models.map((m) => ({
        id: m.id,
        label: m.label,
        isDefault: m.isDefault ?? false,
        supportedEfforts: m.supportedEfforts,
      })),
      [
        {
          id: "gpt-6.3-astra",
          label: "GPT-6.3-Astra",
          isDefault: true,
          supportedEfforts: ["low", "medium", "high", "max"],
        },
        {
          id: "gpt-6.2-sol",
          label: "GPT-6.2-Sol",
          isDefault: false,
          supportedEfforts: ["low", "high"],
        },
      ],
    );
  });

  it("parses Antigravity ACP models from both session models state and configOptions", () => {
    const fromSessionModels = parseAcpModelDiscovery(
      {},
      {
        sessionId: "sess-1",
        models: {
          currentModelId: "gemini-4-neon",
          availableModels: [
            { modelId: "gemini-4-neon", name: "Gemini 4 Neon", description: "Flagship" },
            { modelId: "gemini-4-flash", name: "Gemini 4 Flash" },
          ],
        },
      },
    );
    assert.deepEqual(
      fromSessionModels.map((m) => ({ id: m.id, label: m.label, isDefault: m.isDefault ?? false })),
      [
        { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true },
        { id: "gemini-4-flash", label: "Gemini 4 Flash", isDefault: false },
      ],
    );

    const fromConfigOptions = parseAcpModelDiscovery(
      {},
      {
        sessionId: "sess-2",
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "gemini-4-pro",
            options: [
              {
                group: "Gemini",
                options: [
                  { value: "gemini-4-pro", name: "Gemini 4 Pro" },
                  { value: "gemini-4-lite", name: "Gemini 4 Lite" },
                ],
              },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            options: [{ value: "low" }, { value: "high" }],
          },
        ],
      },
    );
    assert.deepEqual(
      fromConfigOptions.map((m) => ({
        id: m.id,
        label: m.label,
        isDefault: m.isDefault ?? false,
        supportedEfforts: m.supportedEfforts,
      })),
      [
        {
          id: "gemini-4-pro",
          label: "Gemini 4 Pro",
          isDefault: true,
          supportedEfforts: ["low", "high"],
        },
        {
          id: "gemini-4-lite",
          label: "Gemini 4 Lite",
          isDefault: false,
          supportedEfforts: ["low", "high"],
        },
      ],
    );

    // Real `agy 1.5.30` session/new payload returns BOTH flattened `models.availableModels`
    // and structured `configOptions[model + thought_level]`: prefer the clean base models
    // from `configOptions` while inferring per-model effort support from variant IDs.
    const fromAgyCombined = parseAcpModelDiscovery(
      {},
      {
        sessionId: "sess-3",
        models: {
          currentModelId: "gemini-4-neon-high",
          availableModels: [
            { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
            { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
            { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
            { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
            { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
            { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
          ],
        },
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "gemini-4-neon",
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
              { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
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
    );
    assert.deepEqual(
      fromAgyCombined.map((m) => ({
        id: m.id,
        label: m.label,
        isDefault: m.isDefault ?? false,
        supportsEffort: m.supportsEffort,
        supportedEfforts: m.supportedEfforts,
      })),
      [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          isDefault: true,
          supportsEffort: true,
          supportedEfforts: ["low", "medium", "high", "max"],
        },
        {
          id: "gemini-pro-orchestrator-neon",
          label: "Orchestrator (Neon)",
          isDefault: false,
          supportsEffort: false,
          supportedEfforts: undefined,
        },
        {
          id: "claude-opus-5-5",
          label: "Claude Opus 5.5",
          isDefault: false,
          supportsEffort: true,
          supportedEfforts: ["low", "high"],
        },
      ],
    );
    assert.strictEqual(
      defaultModelProbeTimeoutForProvider("antigravity"),
      antigravityModelProbeTimeoutMillis,
    );
    assert.isAtLeast(antigravityModelProbeTimeoutMillis, 10_000);

    // Non-flattened ACP models whose own base ID ends with "-max" must NOT trigger
    // false variant-suffix detection that wipes `supportsEffort` across all models.
    const withSuffixedBaseModel = parseAcpModelDiscovery(
      {},
      {
        sessionId: "sess-4",
        models: {
          currentModelId: "qwen-3-max",
          availableModels: [
            { modelId: "qwen-3-max", name: "Qwen 3 Max" },
            { modelId: "gemini-4-pro", name: "Gemini 4 Pro" },
          ],
        },
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "qwen-3-max",
            options: [
              { value: "qwen-3-max", name: "Qwen 3 Max" },
              { value: "gemini-4-pro", name: "Gemini 4 Pro" },
            ],
          },
          {
            id: "effort",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    );
    assert.deepEqual(
      withSuffixedBaseModel.map((m) => ({
        id: m.id,
        supportsEffort: m.supportsEffort,
        supportedEfforts: m.supportedEfforts,
      })),
      [
        { id: "qwen-3-max", supportsEffort: true, supportedEfforts: ["low", "high"] },
        { id: "gemini-4-pro", supportsEffort: true, supportedEfforts: ["low", "high"] },
      ],
    );
  });
});

describe("Antigravity ACP session/set_config_option integration", () => {
  it("applies advertised model and refreshed thought_level config options and tolerates rejections", async () => {
    const dir = makeTempDir();
    const workDir = path.join(dir, "work");
    mkdirSync(workDir, { recursive: true });
    const processHost = makeProcessHost({
      registerAndAwaitAck: async () => undefined,
      notifyExited: () => undefined,
    });

    const recordedCalls: Array<{ readonly method: string; readonly params: unknown }> = [];
    const runWithScenario = async (
      scenario: "refresh_adds_effort" | "effort_rejected" | "no_config",
    ) => {
      recordedCalls.length = 0;
      const terminalStatuses: Array<string> = [];
      const adapter = makeAntigravityAdapter({
        discoveryDeps: {
          resolvedPath: () => "/usr/local/bin",
          findBinary: () => "/usr/local/bin/agy",
          execProbe: async (_bin, args) =>
            args[0] === "--version" ? ok("1.5.30") : ok("Signed in."),
        },
        spawnAcp: async () => {
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          let buf = "";
          stdin.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const lines = buf.split("\n");
            buf = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.trim()) continue;
              const raw: unknown = JSON.parse(line);
              if (!isRecord(raw)) continue;
              const reqId = typeof raw.id === "number" ? raw.id : undefined;
              const reqMethod = typeof raw.method === "string" ? raw.method : undefined;
              const reqParams = raw.params;
              if (reqMethod !== undefined) {
                recordedCalls.push({ method: reqMethod, params: reqParams });
              }
              if (reqMethod === "initialize") {
                stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: reqId, result: {} })}\n`);
              } else if (reqMethod === "session/new") {
                const configOptions =
                  scenario === "no_config"
                    ? undefined
                    : scenario === "refresh_adds_effort"
                      ? [{ id: "model", category: "model", type: "select", options: [] }]
                      : [
                          { id: "model", category: "model", type: "select", options: [] },
                          { id: "effort", type: "select", options: [] },
                        ];
                stdout.write(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: reqId,
                    result: {
                      sessionId: "acp-cfg-1",
                      ...(configOptions !== undefined ? { configOptions } : {}),
                    },
                  })}\n`,
                );
              } else if (reqMethod === "session/set_mode") {
                stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: reqId, result: {} })}\n`);
              } else if (reqMethod === "session/set_config_option") {
                const configId =
                  typeof reqParams === "object" &&
                  reqParams !== null &&
                  "configId" in reqParams &&
                  typeof reqParams.configId === "string"
                    ? reqParams.configId
                    : undefined;
                if (scenario === "effort_rejected" && configId === "effort") {
                  stdout.write(
                    `${JSON.stringify({
                      jsonrpc: "2.0",
                      id: reqId,
                      error: { code: -32602, message: "unsupported" },
                    })}\n`,
                  );
                } else if (scenario === "refresh_adds_effort" && configId === "model") {
                  stdout.write(
                    `${JSON.stringify({
                      jsonrpc: "2.0",
                      id: reqId,
                      result: {
                        configOptions: [
                          { id: "model", category: "model", type: "select", options: [] },
                          {
                            id: "thought_level",
                            category: "thought_level",
                            type: "select",
                            options: [],
                          },
                        ],
                      },
                    })}\n`,
                  );
                } else {
                  stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: reqId, result: {} })}\n`);
                }
              } else if (reqMethod === "session/prompt") {
                stdout.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } })}\n`,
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

      const handle = await adapter.startRun({
        runId: `run-${scenario}`,
        chatId: "chat-1",
        prompt: "Hello",
        workDir,
        inputsDir: null,
        attachments: [],
        target: {
          providerInstanceId: "antigravity:default",
          provider: "antigravity",
          model: "gemini-4-neon",
          options: { permissionMode: "supervised", reasoningEffort: "high" },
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
          emitTerminal: (info) => terminalStatuses.push(info.status),
        },
      });
      await handle.done;
      return terminalStatuses;
    };

    // 1. Model switch refreshes configOptions to advertise thought_level -> both sent before prompt.
    assert.deepEqual(await runWithScenario("refresh_adds_effort"), ["completed"]);
    const configCalls1 = recordedCalls.filter((c) => c.method === "session/set_config_option");
    assert.deepEqual(
      configCalls1.map((c) => c.params),
      [
        { sessionId: "acp-cfg-1", configId: "model", value: "gemini-4-neon" },
        { sessionId: "acp-cfg-1", configId: "thought_level", value: "high" },
      ],
    );

    // 2. Rejected effort config option (id === "effort") falls back cleanly without failing run.
    assert.deepEqual(await runWithScenario("effort_rejected"), ["completed"]);
    const configCalls2 = recordedCalls.filter((c) => c.method === "session/set_config_option");
    assert.deepEqual(
      configCalls2.map((c) => c.params),
      [
        { sessionId: "acp-cfg-1", configId: "model", value: "gemini-4-neon" },
        { sessionId: "acp-cfg-1", configId: "effort", value: "high" },
      ],
    );

    // 3. When session/new omits configOptions, zero session/set_config_option calls are sent.
    assert.deepEqual(await runWithScenario("no_config"), ["completed"]);
    assert.strictEqual(
      recordedCalls.filter((c) => c.method === "session/set_config_option").length,
      0,
    );
  });
});

describe("Live NDJSON subprocess model probes", () => {
  it("probes Claude, Codex, and Antigravity fake CLIs over stdio and cleans up on timeout", async () => {
    const dir = makeTempDir();

    const fakeClaude = writeExecutableScript(
      dir,
      "fake-claude",
      `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
          process.stdout.write(JSON.stringify({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: msg.request_id,
              response: {
                models: [
                  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default" },
                  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "max"] },
                  { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
                ],
              },
            },
          }) + "\\n");
        }
      });
      `,
    );

    const fakeCodex = writeExecutableScript(
      dir,
      "fake-codex",
      `
      if (!process.argv.includes("--stdio")) {
        process.exit(2);
      }
      let initializedNotified = false;
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true }, error: null }) + "\\n");
        } else if (msg.method === "initialized") {
          initializedNotified = true;
        } else if (msg.method === "model/list") {
          if (!initializedNotified) {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "not initialized" } }) + "\\n");
            return;
          }
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              data: [
                { id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "max" }] },
              ],
            },
          }) + "\\n");
        }
      });
      `,
    );

    const fakeAgy = writeExecutableScript(
      dir,
      "fake-agy",
      `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              sessionId: "acp-1",
              models: {
                currentModelId: "gemini-4-neon",
                availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
              },
            },
          }) + "\\n");
        }
      });
      `,
    );

    const fakeHung = writeExecutableScript(dir, "fake-hung", `setInterval(() => {}, 60_000);`);

    const [claudeModels, codexModels, agyModels, hungModels] = await Promise.all([
      defaultDiscoverProviderModels("claude-code", {
        binaryPath: fakeClaude,
        env: process.env,
        timeoutMillis: 3_000,
      }),
      defaultDiscoverProviderModels("codex", {
        binaryPath: fakeCodex,
        env: process.env,
        timeoutMillis: 3_000,
      }),
      defaultDiscoverProviderModels("antigravity", {
        binaryPath: fakeAgy,
        env: process.env,
        timeoutMillis: 3_000,
      }),
      defaultDiscoverProviderModels("codex", {
        binaryPath: fakeHung,
        env: process.env,
        timeoutMillis: 150,
      }),
    ]);

    assert.deepEqual(
      claudeModels?.map((m) => m.id),
      ["claude-opus-5-5", "claude-sonnet-5-5"],
    );
    assert.strictEqual(claudeModels?.[0]?.isDefault, true);
    assert.deepEqual(
      codexModels?.map((m) => m.id),
      ["gpt-6.3-astra"],
    );
    assert.deepEqual(
      agyModels?.map((m) => m.id),
      ["gemini-4-neon"],
    );
    assert.isNull(hungModels);
  });

  it("handles split multi-byte UTF-8 chunks, fast-exit without trailing newline, and stdout byte caps", async () => {
    const dir = makeTempDir();

    // Emits U+00B7 ('·' = 0xc2 0xb7) split across two pipe chunks with NO trailing newline and exits immediately.
    const fakeSplitUtf8Claude = writeExecutableScript(
      dir,
      "fake-split-utf8",
      `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.once("line", (line) => {
        const msg = JSON.parse(line);
        const payload = Buffer.from(JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: msg.request_id,
            response: {
              models: [
                { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "Fast \\u00b7 reliable", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
              ],
            },
          },
        }), "utf8");
        const splitAt = payload.indexOf(0xc2) + 1;
        process.stdout.write(payload.subarray(0, splitAt), () => {
          setTimeout(() => {
            process.stdout.write(payload.subarray(splitAt), () => process.exit(0));
          }, 15);
        });
      });
      `,
    );

    const fakeFloodClaude = writeExecutableScript(
      dir,
      "fake-flood",
      `
      const chunk = "x".repeat(256 * 1024) + "\\n";
      for (let i = 0; i < 12; i += 1) {
        process.stdout.write(chunk);
      }
      `,
    );

    const splitModels = await defaultDiscoverProviderModels("claude-code", {
      binaryPath: fakeSplitUtf8Claude,
      env: process.env,
      timeoutMillis: 3_000,
    });
    assert.strictEqual(splitModels?.length, 1);
    assert.strictEqual(splitModels?.[0]?.description, "Fast · reliable");

    const floodModels = await defaultDiscoverProviderModels("claude-code", {
      binaryPath: fakeFloodClaude,
      env: process.env,
      timeoutMillis: 3_000,
    });
    assert.isNull(floodModels);
  });

  it("keeps detached process groups tracked and kills surviving descendant workers after wrapper exit", async () => {
    if (process.platform === "win32") {
      return;
    }
    const dir = makeTempDir();
    const readyFile = path.join(dir, "worker-ready.json");

    // Wrapper spawns a descendant worker in the same detached process group,
    // waits until the worker has installed its SIGTERM handler and written
    // `{ pgid, workerPid }`, then exits while the worker remains alive.
    const fakeWrapper = writeExecutableScript(
      dir,
      "fake-wrapper",
      `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const readyPath = ${JSON.stringify(readyFile)};
      const workerCode = [
        "const fs = require('node:fs');",
        "process.on('SIGTERM', () => {});",
        "fs.writeFileSync(" + JSON.stringify(readyPath) + ", process.ppid + ':' + process.pid, 'utf8');",
        "setInterval(() => {}, 60000);",
      ].join("\\n");
      const worker = spawn(process.execPath, ["-e", workerCode], { stdio: "ignore" });
      worker.unref();
      const poll = setInterval(() => {
        if (fs.existsSync(readyPath)) {
          clearInterval(poll);
          process.exit(0);
        }
      }, 10);
      `,
    );

    const models = await defaultDiscoverProviderModels("claude-code", {
      binaryPath: fakeWrapper,
      env: process.env,
      timeoutMillis: 3_000,
    });
    assert.isNull(models);

    const [pgidRaw, workerPidRaw] = readFileSync(readyFile, "utf8").trim().split(":");
    const pgid = Number(pgidRaw);
    const workerPid = Number(workerPidRaw);
    assert.isAbove(pgid, 1);
    assert.isAbove(workerPid, 1);

    // Worker ignores SIGTERM and MUST still be alive in the wrapper's PGID
    // before Runner shutdown calls `terminateActiveModelProbes()`.
    assert.isTrue(isProcessGroupAlive(pgid));
    assert.doesNotThrow(() => process.kill(workerPid, 0));

    terminateActiveModelProbes();
    const deadline = Date.now() + 1_000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(workerPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 25));
      } catch {
        alive = false;
        break;
      }
    }
    assert.isFalse(alive);
    assert.isFalse(isProcessGroupAlive(pgid));
  });
});

describe("createCapabilityProbeController generation fencing", () => {
  it("prevents an older background probe from overwriting a newer forced recheck", async () => {
    const staleCap: RunnerProviderCapability = {
      provider: "claude-code",
      status: "signed_out",
      binaryPath: "/usr/local/bin/claude",
      version: "2.1.346",
      minimumVersion: "2.0.0",
      configDir: null,
      models: ["claude-sonnet-4-6"],
      authCommand: "claude auth login",
      installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
      detail: "Sign in.",
    };
    const freshCap: RunnerProviderCapability = {
      ...staleCap,
      status: "ready",
      models: ["claude-opus-5-5"],
      modelInfos: [{ id: "claude-opus-5-5", label: "Opus 5.5", isDefault: true }],
      detail: "Signed in.",
    };

    let releaseFirst!: (caps: ReadonlyArray<RunnerProviderCapability>) => void;
    let markFirstStarted!: () => void;
    const firstProbeStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let probeCall = 0;
    const published: Array<ReadonlyArray<RunnerProviderCapability>> = [];
    const fakeSupervisor: Pick<
      RunnerSupervisorService,
      "start" | "waitUntilReady" | "probeCapabilities"
    > = {
      start: Effect.void,
      waitUntilReady: () => Effect.succeed(true),
      probeCapabilities: () => {
        probeCall += 1;
        if (probeCall === 1) {
          markFirstStarted();
          return Effect.promise(
            () =>
              new Promise<ReadonlyArray<RunnerProviderCapability>>((resolve) => {
                releaseFirst = resolve;
              }),
          );
        }
        return Effect.succeed([freshCap]);
      },
    };

    const controller = createCapabilityProbeController({
      enabled: true,
      supervisor: fakeSupervisor,
      publishCapabilities: (caps) =>
        Effect.sync(() => {
          published.push(caps);
        }),
    });

    const bgPromise = Effect.runPromise(controller.runBackgroundProbe);
    await firstProbeStarted;

    // Trigger a newer forced recheck (probeCall === 2) that finishes immediately with `ready`.
    const forced = await Effect.runPromise(controller.refresh(true));
    assert.strictEqual(forced[0]?.status, "ready");
    assert.strictEqual(controller.getCached()[0]?.status, "ready");

    // Now release the older background probe with stale `signed_out` data.
    releaseFirst([staleCap]);
    await bgPromise;

    assert.strictEqual(controller.getCached()[0]?.status, "ready");
    assert.strictEqual(published.length, 0);
  });
});

describe("probeProviderCapability and createCapabilityProber model discovery integration", () => {
  it("populates modelInfos when ready, skips discovery when signed_out, and preserves cached models in probeForRun", async () => {
    let discoverCalls = 0;
    const liveModels = [
      {
        id: "claude-opus-5-5",
        label: "Opus 5.5",
        isDefault: true,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high", "max"] as const,
      },
    ];

    const signedOut = await probeProviderCapability("claude-code", {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/claude",
        execProbe: async (_bin, args) =>
          args[0] === "--version" ? ok("2.1.346") : ok(JSON.stringify({ loggedIn: false })),
        discoverModels: async () => {
          discoverCalls += 1;
          return liveModels;
        },
      },
    });
    assert.strictEqual(signedOut.status, "signed_out");
    assert.strictEqual(discoverCalls, 0);

    const prober = createCapabilityProber({
      provider: "claude-code",
      readyTtlMillis: 1,
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/claude",
        execProbe: async (_bin, args) =>
          args[0] === "--version" ? ok("2.1.346") : ok(JSON.stringify({ loggedIn: true })),
        discoverModels: async () => {
          discoverCalls += 1;
          return liveModels;
        },
      },
    });

    const fresh = await prober.probeFresh();
    assert.strictEqual(fresh.status, "ready");
    assert.strictEqual(discoverCalls, 1);
    assert.deepEqual(fresh.models, ["claude-opus-5-5"]);
    assert.strictEqual(fresh.modelInfos?.[0]?.label, "Opus 5.5");

    // Wait past the 1ms ready TTL so `probeForRun` re-checks auth without re-running model discovery.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const forRun = await prober.probeForRun();
    assert.strictEqual(forRun.status, "ready");
    assert.strictEqual(discoverCalls, 1);
    assert.deepEqual(forRun.models, ["claude-opus-5-5"]);
    assert.strictEqual(forRun.modelInfos?.[0]?.label, "Opus 5.5");

    // Invalidating clears cached models so the next `probeFresh` queries again.
    prober.invalidate();
    await prober.probeFresh();
    assert.strictEqual(discoverCalls, 2);
  });
});
