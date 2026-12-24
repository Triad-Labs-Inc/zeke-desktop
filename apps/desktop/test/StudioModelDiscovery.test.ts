import { assert, describe, it } from "@effect/vitest";
import { type RunnerModelInfo, type RunnerProviderCapability } from "@zeke/shared";
import { Effect, Fiber, Schema } from "effect";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  type CliExecResult,
  createCapabilityProber,
  makeClaudeCliSpec,
  probeProviderCapability,
} from "../src/runner/adapters/cliDiscovery.ts";
import { buildClaudeChildEnv } from "../src/runner/adapters/claudePermissionMediator.ts";
import {
  createProbeTracker,
  parseClaudeInitModels,
  probeClaudeModels,
} from "../src/runner/adapters/modelDiscovery.ts";
import { modelsForProvider, providerInstanceIdFor } from "../src/renderer/lib/studioModels.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import { type HarnessAdapter, withEffortOptionDescriptor } from "../src/runner/HarnessAdapter.ts";
import { isProcessGroupAlive } from "../src/runner/ProcessHost.ts";
import { cleanupTempDirs, makeTempDir, waitFor } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness } from "./studioServiceTestHelpers.ts";

const probeTracker = createProbeTracker();
const claudeSpec = makeClaudeCliSpec(probeTracker);

const writeExecutableScript = (dir: string, name: string, source: string): string => {
  const filePath = path.join(dir, name);
  writeFileSync(filePath, `#!/usr/bin/env node\n${source}\n`, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
};

const decodeSeen = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      args: Schema.Array(Schema.String),
      entrypoint: Schema.String,
      messageTypes: Schema.Array(Schema.String),
    }),
  ),
);

/** A stand-in `claude` that answers the Agent SDK's `initialize` and records what reached it. */
const fakeClaudeSource = (options: {
  readonly models: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly seenFile?: string;
}): string => `
  const seen = {
    args: process.argv.slice(2),
    entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
    messageTypes: [],
  };
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split("\\n");
    buf = lines.pop();
    for (const line of lines) {
      const msg = JSON.parse(line);
      seen.messageTypes.push(msg.type);
      ${
        options.seenFile !== undefined
          ? `require("node:fs").writeFileSync(${JSON.stringify(options.seenFile)}, JSON.stringify(seen));`
          : ""
      }
      if (msg.type === "control_request" && msg.request.subtype === "initialize") {
        process.stdout.write(JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: msg.request_id,
            response: {
              commands: [],
              agents: [],
              output_style: "default",
              available_output_styles: [],
              models: ${JSON.stringify(options.models)},
              account: {},
            },
          },
        }) + "\\n");
      }
    }
  });
`;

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

  it("reads Claude models through the Agent SDK's initialize, without ever sending a prompt", async () => {
    const dir = makeTempDir("zeke-model-probe-");
    const seenFile = path.join(dir, "seen.json");
    const claudeScript = writeExecutableScript(
      dir,
      "claude",
      fakeClaudeSource({
        models: [
          {
            value: "claude-sonnet-4-6",
            displayName: "Sonnet 4.6 ✨",
            description: "Fast & capable",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high"],
          },
        ],
        seenFile,
      }),
    );

    const discovered = await probeClaudeModels(
      {
        binaryPath: claudeScript,
        env: buildClaudeChildEnv(null),
        timeoutMillis: 4_000,
      },
      probeTracker,
    );
    assert.deepStrictEqual(discovered, [
      {
        id: "claude-sonnet-4-6",
        label: "Sonnet 4.6 ✨",
        description: "Fast & capable",
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high"],
        options: [
          {
            id: "effort",
            label: "Effort",
            values: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
            default: "medium",
          },
        ],
      },
    ]);
    const seen = decodeSeen(readFileSync(seenFile, "utf8"));
    assert.isTrue(
      seen.args.includes("--setting-sources=") ||
        seen.args[seen.args.indexOf("--setting-sources") + 1] === "",
      "the user's settings files must stay out of the probe",
    );
    assert.include(seen.args, "--strict-mcp-config");
    assert.strictEqual(seen.entrypoint, "zeke-desktop");
    assert.notInclude(seen.messageTypes, "user");
  });

  it("answers null and leaves no process behind when Claude hangs, exits early, or cannot start", async () => {
    const dir = makeTempDir("zeke-model-fail-");
    const pidFile = path.join(dir, "hang.pid");
    const hanging = writeExecutableScript(
      dir,
      "claude-hang",
      `process.on("SIGTERM", () => {});
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);`,
    );
    const env = buildClaudeChildEnv(null);
    const abort = new AbortController();
    const pending = probeClaudeModels(
      { binaryPath: hanging, env, timeoutMillis: 60_000, signal: abort.signal },
      probeTracker,
    );
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0);
    abort.abort("user_cancelled");
    assert.isNull(await pending);
    const pgid = Number(readFileSync(pidFile, "utf8"));
    assert.isTrue(Number.isInteger(pgid) && pgid > 1);
    // Ignoring SIGTERM does not help it: the tracker follows with SIGKILL.
    await waitFor(() => !isProcessGroupAlive(pgid));

    const exiting = writeExecutableScript(dir, "claude-exit", `process.exit(3);`);
    assert.isNull(
      await probeClaudeModels({ binaryPath: exiting, env, timeoutMillis: 4_000 }, probeTracker),
    );
    assert.isNull(
      await probeClaudeModels(
        { binaryPath: path.join(dir, "missing"), env, timeoutMillis: 4_000 },
        probeTracker,
      ),
    );
  });

  it("closes the SDK query on every path and stops its prompt from waiting forever", async () => {
    for (const outcome of ["resolves", "rejects", "hangs"] as const) {
      let closed = 0;
      let promptDone: Promise<IteratorResult<unknown>> | undefined;
      const models = await probeClaudeModels(
        { binaryPath: "/usr/local/bin/claude", env: {}, timeoutMillis: 50 },
        probeTracker,
        ({ prompt }) => {
          promptDone = prompt[Symbol.asyncIterator]().next();
          return {
            initializationResult: () =>
              outcome === "hangs"
                ? new Promise(() => {})
                : outcome === "rejects"
                  ? Promise.reject(new Error("initialize failed"))
                  : Promise.resolve({
                      commands: [],
                      agents: [],
                      output_style: "default",
                      available_output_styles: [],
                      models: [
                        { value: "claude-haiku-4-5", displayName: "Haiku 4.5", description: "" },
                      ],
                      account: {},
                    }),
            close: () => {
              closed += 1;
            },
          };
        },
      );
      assert.deepStrictEqual(
        models?.map((model) => model.id) ?? null,
        outcome === "resolves" ? ["claude-haiku-4-5"] : null,
      );
      assert.strictEqual(closed, 1, outcome);
      assert.isTrue((await promptDone)?.done, outcome);
    }
  });

  it("kills workers a Claude wrapper leaves behind", async () => {
    const dir = makeTempDir("zeke-model-pgid-");
    const readyFile = path.join(dir, "worker.pid");
    const wrapperScript = writeExecutableScript(
      dir,
      "claude-wrapper",
      `
      const { spawn } = require("node:child_process");
      const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      require("node:fs").writeFileSync(${JSON.stringify(readyFile)}, process.pid + ":" + worker.pid);
      ${fakeClaudeSource({
        models: [{ value: "claude-pgid", displayName: "PGID Test", description: "" }],
      })}
      `,
    );

    const discovered = await probeClaudeModels(
      {
        binaryPath: wrapperScript,
        env: buildClaudeChildEnv(null),
        timeoutMillis: 4_000,
      },
      probeTracker,
    );
    assert.strictEqual(discovered?.[0]?.id, "claude-pgid");

    const pgid = Number(readFileSync(readyFile, "utf8").split(":")[0]);
    assert.isTrue(Number.isInteger(pgid) && pgid > 1);
    probeTracker.terminateAll();
    await waitFor(() => !isProcessGroupAlive(pgid));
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
