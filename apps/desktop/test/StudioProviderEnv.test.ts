import type { StudioProvider } from "@zeke/shared";
import { studioProviders } from "@zeke/shared/studioState";
import { Schema } from "effect";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, assert, describe, it, vi } from "vitest";
import { buildProviderChildEnv } from "../src/runner/adapters/adapterUtils.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import { buildClaudeChildEnv } from "../src/runner/adapters/claudePermissionMediator.ts";
import type { CliDiscoveryDeps } from "../src/runner/adapters/cliDiscovery.ts";
import { parseCodexAccount } from "../src/runner/adapters/codexAccount.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import { probeClaudeModels } from "../src/runner/adapters/modelDiscovery.ts";
import { makeOpenCodeAdapter } from "../src/runner/adapters/opencodeAdapter.ts";
import { buildOpenCode2Env } from "../src/runner/adapters/opencodeV2Protocol.ts";
import { makePiAdapter } from "../src/runner/adapters/piAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { pickProviderEnv, resolveConfigDir } from "../src/runner/providerEnv.ts";
import { chatgptAccount, makeCodexRunInput } from "./studioCodexTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

/**
 * The credentials a real child of each harness sees, in discovery and in a run.
 * Listed in `isolatedNodeTests`: it stubs this process's environment, which is
 * what the runner spawns from.
 */

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

const anthropic = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"];
const aws = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_REGION",
  "AWS_BEARER_TOKEN_BEDROCK",
];
const claudeOnly = [
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_VERTEX",
  "CLOUD_ML_REGION",
];
const openai = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID"];
const google = ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT"];
const otherVendors = [
  "AZURE_OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "FIREWORKS_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "OLLAMA_HOST",
  "OPENROUTER_API_KEY",
  "TOGETHER_API_KEY",
  "XAI_API_KEY",
];
/** Nobody's to inherit: GitHub logins, Claude subscription tokens, unrelated secrets, Electron's own. */
const neverPassed = [
  "ANTHROPIC_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "COPILOT_GITHUB_TOKEN",
  "ELECTRON_RUN_AS_NODE",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "UNRELATED_SECRET",
];

const byok = [...anthropic, ...aws, ...openai, ...google, ...otherVendors];
const allowed: Readonly<Record<StudioProvider, ReadonlyArray<string>>> = {
  "claude-code": [...anthropic, ...aws, ...claudeOnly, ...google],
  codex: [...openai, "CODEX_API_KEY"],
  antigravity: [],
  opencode: [...byok, "OPENCODE_API_KEY"],
  pi: byok,
};
const everyKey = Array.from(
  new Set([...byok, ...claudeOnly, "CODEX_API_KEY", "OPENCODE_API_KEY", ...neverPassed]),
).toSorted();

const inherited = Object.fromEntries(everyKey.map((key) => [key, `test-${key}`]));

const decodeEnv = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

const seenKeys = (env: Readonly<Record<string, string | undefined>>): ReadonlyArray<string> =>
  everyKey.filter((key) => env[key] !== undefined);

const readyVersions: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "2.1.347 (Claude Code)",
  codex: "codex-cli 0.177.4",
  antigravity: "agy 1.5.30",
  opencode: "1.16.2",
  pi: "0.87.1",
};

const authOutput: Partial<Record<StudioProvider, string>> = {
  "claude-code": JSON.stringify({ loggedIn: true }),
  antigravity: "Signed in",
};

const adapterMakers: Readonly<Record<StudioProvider, (deps: CliDiscoveryDeps) => HarnessAdapter>> =
  {
    "claude-code": (discoveryDeps) => makeClaudeCodeAdapter({ discoveryDeps }),
    codex: (discoveryDeps) => makeCodexAdapter({ discoveryDeps }),
    antigravity: (discoveryDeps) => makeAntigravityAdapter({ discoveryDeps }),
    opencode: (discoveryDeps) =>
      makeOpenCodeAdapter({
        discoveryDeps,
        probeV1Inventory: async ({ env }) => {
          await discoveryDeps.execProbe?.("opencode", ["inventory"], { env, timeoutMillis: 1 });
          return {
            models: [],
            variantsByModel: new Map(),
            connectedProviders: ["anthropic"],
            authenticated: true,
          };
        },
      }),
    pi: (discoveryDeps) =>
      makePiAdapter({
        discoveryDeps,
        probeInventory: async ({ env }) => {
          await discoveryDeps.execProbe?.("pi", ["inventory"], { env, timeoutMillis: 1 });
          return { models: [], rawModels: [], activeModelSlug: null, authenticated: true };
        },
      }),
  };

describe("each harness's inherited credentials", () => {
  for (const provider of studioProviders) {
    it(`${provider} sees its own auth variables and nobody else's, in discovery and in runs`, async () => {
      for (const [key, value] of Object.entries(inherited)) {
        vi.stubEnv(key, value);
      }
      vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "cli");
      const dir = makeTempDir(`zeke-env-${provider}-`);
      const envFile = path.join(dir, "run-env.json");
      const binary = path.join(dir, "fake-cli");
      writeFileSync(
        binary,
        `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));\nprocess.exit(1);\n`,
        "utf8",
      );
      chmodSync(binary, 0o755);

      const probeEnvs: Array<Readonly<Record<string, string | undefined>>> = [];
      const adapter = adapterMakers[provider]({
        findBinary: () => binary,
        resolvedPath: () => process.env.PATH ?? "",
        execProbe: async (_binary, args, { env }) => {
          probeEnvs.push(env);
          return {
            exitCode: 0,
            stdout:
              args[0] === "--version" ? readyVersions[provider] : (authOutput[provider] ?? ""),
            stderr: "",
            timedOut: false,
          };
        },
        ...(provider === "codex"
          ? {
              probeAuth: async ({ env }) => {
                probeEnvs.push(env);
                return parseCodexAccount(chatgptAccount("a@example.com"));
              },
            }
          : {}),
      });

      const handle = await adapter.startRun({
        ...makeCodexRunInput({ workDir: dir }),
        target: {
          provider,
          providerInstanceId: `${provider}:default`,
          model: "test-model",
          options: { permissionMode: "supervised" },
        },
      });
      await handle.done;
      adapter.dispose?.(50);

      assert.isTrue(existsSync(envFile), "the run must reach the harness's CLI");
      const runEnv = decodeEnv(readFileSync(envFile, "utf8"));
      assert.isAtLeast(probeEnvs.length, 2);
      const expected = allowed[provider].toSorted();
      for (const env of [...probeEnvs, runEnv]) {
        assert.deepStrictEqual(seenKeys(env), expected);
        assert.strictEqual(
          env.CLAUDE_CODE_ENTRYPOINT,
          provider === "claude-code" ? "zeke-desktop" : undefined,
        );
      }
    });
  }

  it("gives the Claude process that lists models only Claude's env, and Zeke's entrypoint", async () => {
    for (const [key, value] of Object.entries(inherited)) {
      vi.stubEnv(key, value);
    }
    const dir = makeTempDir("zeke-env-models-");
    const envFile = path.join(dir, "env.json");
    const binary = path.join(dir, "claude");
    writeFileSync(
      binary,
      `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));\nprocess.exit(1);\n`,
      "utf8",
    );
    chmodSync(binary, 0o755);
    // Even a caller that got the entrypoint wrong cannot make the probe misreport itself.
    await probeClaudeModels({
      binaryPath: binary,
      env: { ...buildClaudeChildEnv(null), CLAUDE_CODE_ENTRYPOINT: "cli" },
      timeoutMillis: 10_000,
    });
    const env = decodeEnv(readFileSync(envFile, "utf8"));
    assert.deepStrictEqual(seenKeys(env), allowed["claude-code"].toSorted());
    assert.strictEqual(env.CLAUDE_CODE_ENTRYPOINT, "zeke-desktop");
  });

  it("treats a blank config directory as unset", () => {
    assert.strictEqual(resolveConfigDir(" ", " /custom "), "/custom");
    assert.isNull(resolveConfigDir(null, "  "));
    for (const blank of ["", "  "]) {
      vi.stubEnv("CLAUDE_CONFIG_DIR", blank);
      assert.notProperty(buildClaudeChildEnv(null), "CLAUDE_CONFIG_DIR");
      assert.notProperty(
        buildProviderChildEnv({
          provider: "codex",
          configDirEnvKey: "CODEX_HOME",
          configDir: null,
          baseEnv: { HOME: "/Users/test", CODEX_HOME: blank },
          resolvedPath: "/usr/bin",
        }),
        "CODEX_HOME",
      );
      assert.notProperty(
        buildOpenCode2Env({
          baseEnv: { OPENCODE_CONFIG_DIR: blank },
          password: "test-password",
          configContent: "{}",
          configDirEnvKey: "OPENCODE_CONFIG_DIR",
          configDir: null,
        }),
        "OPENCODE_CONFIG_DIR",
      );
    }
  });

  it("skips blank values, so an unset-by-emptying key never looks configured", () => {
    assert.deepStrictEqual(
      pickProviderEnv("codex", { OPENAI_API_KEY: "  ", CODEX_API_KEY: "test-key" }),
      { CODEX_API_KEY: "test-key" },
    );
  });
});
