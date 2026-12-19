import { assert, describe, it } from "@effect/vitest";
import { type RunnerModelInfo, type RunnerProviderCapability } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  type CliExecResult,
  createCapabilityProber,
  makeClaudeCliSpec,
  probeProviderCapability,
} from "../src/runner/adapters/cliDiscovery.ts";
import {
  createProbeTracker,
  parseClaudeInitModels,
  probeClaudeModels,
} from "../src/runner/adapters/modelDiscovery.ts";
import { modelsForProvider, providerInstanceIdFor } from "../src/renderer/lib/studioModels.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import { type HarnessAdapter, withEffortOptionDescriptor } from "../src/runner/HarnessAdapter.ts";
import { isProcessGroupAlive } from "../src/runner/ProcessHost.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness } from "./studioServiceTestHelpers.ts";

const probeTracker = createProbeTracker();
const claudeSpec = makeClaudeCliSpec(probeTracker);

const writeExecutableScript = (dir: string, name: string, source: string): string => {
  const filePath = path.join(dir, name);
  writeFileSync(filePath, `#!/usr/bin/env node\n${source}\n`, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
};

const ok = (stdout: string): CliExecResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  timedOut: false,
});

afterEach(() => {
  probeTracker.terminateAll();
  cleanupTempDirs();
});

describe("Studio Model Discovery", () => {
  it("parses Claude stream-json initialize models, deduplicating default alias and keeping overflow", () => {
    const models = parseClaudeInitModels({
      models: [
        {
          value: "default",
          resolvedModel: "claude-opus-4-6",
          displayName: "Default (recommended)",
          description: "Best overall",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high", "xhigh"],
        },
        {
          value: "claude-opus-4-6",
          displayName: "Opus 4.6",
          description: "Most capable\nmodel",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high", "max"],
        },
        {
          value: "claude-haiku-4-5",
          displayName: "Haiku 4.5",
          supportsEffort: false,
          overflow: true,
        },
      ],
    });

    assert.strictEqual(models.length, 2);
    assert.strictEqual(models[0]?.id, "claude-opus-4-6");
    assert.strictEqual(models[0]?.isDefault, true);
    assert.strictEqual(models[0]?.description, "Most capable model");
    assert.deepStrictEqual(models[0]?.supportedEfforts, ["low", "medium", "high", "max"]);
    assert.strictEqual(models[1]?.id, "claude-haiku-4-5");
    assert.strictEqual(models[1]?.description, null);
    assert.strictEqual(models[1]?.overflow, true);
    assert.strictEqual(models[1]?.supportsEffort, false);
  });

  it("probes a fake Claude CLI over stdio with isolation flags and cleans up on timeout", async () => {
    const dir = makeTempDir("zeke-model-probe-");
    const argsFile = path.join(dir, "argv.json");
    const claudeScript = writeExecutableScript(
      dir,
      "claude",
      `
      const { writeFileSync } = require("node:fs");
      writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)), "utf8");
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        if (buf.includes("\\n")) {
          const msg = JSON.parse(buf.split("\\n")[0]);
          const reply = {
            type: "control_response",
            response: {
              request_id: msg.request_id,
              response: {
                models: [
                  {
                    value: "claude-sonnet-4-6",
                    displayName: "Sonnet 4.6",
                    description: "Fast & capable",
                    supportsEffort: true,
                    supportedEffortLevels: ["low", "medium", "high"],
                  },
                ],
              },
            },
          };
          process.stdout.write("non-json startup banner\\n");
          process.stdout.write(JSON.stringify(reply) + "\\n");
        }
      });
      `,
    );

    const discovered = await probeClaudeModels(
      {
        binaryPath: claudeScript,
        env: process.env,
        timeoutMillis: 4_000,
      },
      probeTracker,
    );
    assert.isNotNull(discovered);
    assert.strictEqual(discovered?.length, 1);
    assert.strictEqual(discovered?.[0]?.id, "claude-sonnet-4-6");
    assert.strictEqual(discovered?.[0]?.description, "Fast & capable");
    const rawArgs: unknown = JSON.parse(readFileSync(argsFile, "utf8"));
    const passedArgs = Array.isArray(rawArgs) ? rawArgs : [];
    assert.include(passedArgs, "--setting-sources");
    assert.strictEqual(passedArgs[passedArgs.indexOf("--setting-sources") + 1], "");
    assert.include(passedArgs, "--strict-mcp-config");

    const hangingScript = writeExecutableScript(dir, "claude-hang", `setInterval(() => {}, 1000);`);
    const timedOut = await probeClaudeModels(
      {
        binaryPath: hangingScript,
        env: process.env,
        timeoutMillis: 150,
      },
      probeTracker,
    );
    assert.isNull(timedOut);
  });

  it("handles split multi-byte UTF-8 chunks, fast-exit without trailing newline, and stdout byte caps", async () => {
    const dir = makeTempDir("zeke-model-utf8-");
    const utf8Script = writeExecutableScript(
      dir,
      "claude-utf8",
      `
      const payload = Buffer.from(JSON.stringify({
        type: "control_response",
        response: {
          request_id: "zeke-models-1",
          response: {
            models: [{ value: "claude-utf8", displayName: "Claude ✨ 日本語", description: "Emoji 🚀" }]
          }
        }
      }), "utf8");
      const splitAt = Math.floor(payload.length / 2);
      process.stdout.write(payload.subarray(0, splitAt), () => {
        process.stdout.write(payload.subarray(splitAt), () => process.exit(0));
      });
      `,
    );

    const discovered = await probeClaudeModels({
      binaryPath: utf8Script,
      env: process.env,
      timeoutMillis: 4_000,
    });
    assert.isNotNull(discovered);
    assert.strictEqual(discovered?.[0]?.id, "claude-utf8");
    assert.strictEqual(discovered?.[0]?.label, "Claude ✨ 日本語");
    assert.strictEqual(discovered?.[0]?.description, "Emoji 🚀");

    const floodScript = writeExecutableScript(
      dir,
      "claude-flood",
      `
      const chunk = "a".repeat(256 * 1024);
      for (let i = 0; i < 12; i += 1) {
        process.stdout.write(chunk);
      }
      `,
    );
    const capped = await probeClaudeModels({
      binaryPath: floodScript,
      env: process.env,
      timeoutMillis: 4_000,
    });
    assert.isNull(capped);
  });

  it("keeps detached process groups tracked and kills surviving descendant workers after wrapper exit", async () => {
    const dir = makeTempDir("zeke-model-pgid-");
    const readyFile = path.join(dir, "worker.pid");
    const wrapperScript = writeExecutableScript(
      dir,
      "claude-wrapper",
      `
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      writeFileSync(${JSON.stringify(readyFile)}, process.pid + ":" + worker.pid, "utf8");
      process.stdout.write(JSON.stringify({
        type: "control_response",
        response: {
          request_id: "zeke-models-1",
          response: { models: [{ value: "claude-pgid", displayName: "PGID Test" }] }
        }
      }) + "\\n", () => process.exit(0));
      `,
    );

    const discovered = await probeClaudeModels(
      {
        binaryPath: wrapperScript,
        env: process.env,
        timeoutMillis: 4_000,
      },
      probeTracker,
    );
    assert.strictEqual(discovered?.[0]?.id, "claude-pgid");

    const [pgidRaw] = readFileSync(readyFile, "utf8").trim().split(":");
    const pgid = Number(pgidRaw);
    assert.isTrue(Number.isInteger(pgid) && pgid > 1);

    probeTracker.terminateAll();
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && isProcessGroupAlive(pgid)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.isFalse(isProcessGroupAlive(pgid));
  });

  it("describes effort as a bounded option while keeping legacy effort fields, and carries instance identity to model choices", () => {
    const withEffort = withEffortOptionDescriptor({
      id: "gpt-6",
      label: "GPT-6",
      description: null,
      supportsEffort: true,
      supportedEfforts: ["low", "high"],
    });
    assert.deepStrictEqual(withEffort.supportedEfforts, ["low", "high"]);
    assert.deepStrictEqual(
      withEffort.options?.[0]?.values.map((v) => v.id),
      ["low", "high"],
    );
    assert.strictEqual(withEffort.options?.[0]?.default, "low");
    // Declared options win; models without effort get none.
    const declared = withEffortOptionDescriptor({
      ...withEffort,
      options: [
        { id: "speed", label: "Speed", values: [{ id: "fast", label: "Fast" }], default: null },
      ],
    });
    assert.strictEqual(declared.options?.[0]?.id, "speed");
    assert.strictEqual(
      withEffortOptionDescriptor({ id: "m", label: "M", description: null, supportsEffort: false })
        .options,
      undefined,
    );

    const cap: RunnerProviderCapability = {
      provider: "codex",
      driverKind: "codex",
      providerInstanceId: "codex:team",
      status: "ready",
      binaryPath: "/usr/local/bin/codex",
      version: "0.120.0",
      minimumVersion: null,
      configDir: null,
      models: ["gpt-6"],
      modelInfos: [withEffort],
      authCommand: null,
      installCommand: null,
      detail: null,
    };
    const [choice] = modelsForProvider("codex", [cap]);
    assert.strictEqual(choice?.driverKind, "codex");
    assert.strictEqual(choice?.providerInstanceId, "codex:team");
    assert.deepStrictEqual(choice?.supportedEfforts, ["low", "high"]);
    assert.strictEqual(providerInstanceIdFor("codex", [cap]), "codex:team");
    // A legacy capability without the field falls back to the default instance.
    const { providerInstanceId: _omitted, driverKind: _alsoOmitted, ...legacy } = cap;
    assert.strictEqual(providerInstanceIdFor("codex", [legacy]), "codex:default");
    assert.strictEqual(
      modelsForProvider("codex", [legacy])[0]?.providerInstanceId,
      "codex:default",
    );
  });

  it("populates modelInfos when ready, skips discovery when signed_out, and preserves cached models in probeForRun", async () => {
    let discoverCalls = 0;
    const liveModels: ReadonlyArray<RunnerModelInfo> = [
      {
        id: "claude-opus-4-6",
        label: "Opus 4.6",
        description: null,
        isDefault: true,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high", "max"],
      },
    ];

    const signedOut = await probeProviderCapability(claudeSpec, {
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
      spec: claudeSpec,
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
    assert.deepStrictEqual(fresh.models, ["claude-opus-4-6"]);

    await new Promise((resolve) => setTimeout(resolve, 10));
    const forRun = await prober.probeForRun();
    assert.strictEqual(forRun.status, "ready");
    assert.strictEqual(discoverCalls, 1);
    assert.deepStrictEqual(forRun.models, ["claude-opus-4-6"]);

    prober.invalidate();
    await prober.probeFresh();
    assert.strictEqual(discoverCalls, 2);
  });

  it.effect(
    "prevents an older slow background capability probe from overwriting a newer forced refresh in Studio",
    () =>
      Effect.gen(function* () {
        let releaseFirst!: (cap: RunnerProviderCapability) => void;
        let markFirstStarted!: () => void;
        const firstStarted = new Promise<void>((resolve) => {
          markFirstStarted = resolve;
        });
        let probeCalls = 0;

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
          detail: "Sign in with `claude auth login`.",
        };
        const freshCap: RunnerProviderCapability = {
          ...staleCap,
          status: "ready",
          models: ["claude-opus-4-6"],
          modelInfos: [
            {
              id: "claude-opus-4-6",
              label: "Opus 4.6",
              description: "Latest",
              isDefault: true,
              supportsEffort: true,
              supportedEfforts: ["low", "medium", "high", "max"],
            },
          ],
          detail: "Signed in to Claude Code.",
        };

        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const racingAdapter: HarnessAdapter = {
          ...baseFake,
          probeCapability: async () => {
            probeCalls += 1;
            if (probeCalls === 1) {
              markFirstStarted();
              return await new Promise<RunnerProviderCapability>((resolve) => {
                releaseFirst = resolve;
              });
            }
            return freshCap;
          },
        };

        const harness = makeStudioHarness({ adapters: () => [racingAdapter] });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          // Start initial non-forced probe in background.
          const bgFiber = yield* Effect.forkChild(studio.getCapabilities(false));
          yield* Effect.promise(() => firstStarted);

          // Force a newer refresh that completes immediately with `ready` + live models.
          const forced = yield* studio.getCapabilities(true);
          assert.strictEqual(forced[0]?.status, "ready");
          assert.deepStrictEqual(forced[0]?.models, ["claude-opus-4-6"]);

          // Now release the slow stale probe with `signed_out` — must NOT overwrite forced result!
          releaseFirst(staleCap);
          const bgResult = yield* Fiber.join(bgFiber);
          assert.strictEqual(bgResult[0]?.status, "ready");

          const snapshot = yield* studio.getSnapshot;
          assert.strictEqual(snapshot.capabilities[0]?.status, "ready");
          assert.deepStrictEqual(snapshot.capabilities[0]?.models, ["claude-opus-4-6"]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
