import { it as effectIt } from "@effect/vitest";
import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { checkCliUpdate, recognizeCliInstall } from "../src/main/studio/studioCliUpdates.ts";
import type { CliExecResult } from "../src/runner/adapters/cliDiscovery.ts";
import { createProbeTracker } from "../src/runner/adapters/modelDiscovery.ts";
import { updateVendorCli } from "../src/runner/adapters/vendorCliInstall.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import { makeStudioHarness } from "./studioServiceTestHelpers.ts";

const dirs: Array<string> = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A CLI at `file` under a new folder, with a link to it as `PATH` would have. */
const installAt = (file: string): string => {
  const root = mkdtempSync(path.join(tmpdir(), "zeke-cli-updates-"));
  dirs.push(root);
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "#!/bin/sh\n");
  chmodSync(target, 0o755);
  const link = path.join(root, "linked");
  symlinkSync(target, link);
  return link;
};

const npm = "/opt/homebrew/lib/node_modules";

describe("recognizeCliInstall", () => {
  it.each<[StudioProvider, string, string, string | null]>([
    ["claude-code", "/Users/a/.local/share/claude/versions/2.1.0", "2.1.0", null],
    ["codex", "/Users/a/.codex/packages/standalone/releases/1/bin/codex", "0.120.0", null],
    ["antigravity", "/Users/a/.local/bin/agy", "1.6.0", null],
    ["opencode", "/Users/a/.opencode/bin/opencode", "2.6.0", null],
    [
      "claude-code",
      "/opt/homebrew/Caskroom/claude-code/2.1.0/claude",
      "2.1.0",
      "brew upgrade --cask claude-code",
    ],
    [
      "codex",
      "/opt/homebrew/Caskroom/codex/0.180.0/bin/codex",
      "0.180.0",
      "brew upgrade --cask codex",
    ],
    [
      "opencode",
      "/opt/homebrew/Cellar/opencode/2.5.1/bin/opencode",
      "2.5.1",
      "brew upgrade opencode",
    ],
    [
      "codex",
      `${npm}/@openai/codex/bin/codex.js`,
      "0.120.0",
      "npm install -g @openai/codex@latest",
    ],
    ["opencode", `${npm}/opencode-ai/bin/opencode`, "1.19.0", "npm install -g opencode-ai@latest"],
    [
      "pi",
      `${npm}/@earendil-works/pi-coding-agent/dist/cli.js`,
      "1.11.0",
      "npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
    ],
    [
      "pi",
      `${npm}/@mariozechner/pi-coding-agent/dist/cli.js`,
      "0.73.1",
      "npm uninstall -g @mariozechner/pi-coding-agent && npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
    ],
    [
      "claude-code",
      "/Users/a/.bun/install/global/node_modules/@anthropic-ai/claude-code/cli.js",
      "2.1.0",
      "bun add -g @anthropic-ai/claude-code@latest",
    ],
    [
      "codex",
      "/Users/a/Library/pnpm/global/5/.pnpm/x/node_modules/@openai/codex/bin/codex.js",
      "0.120.0",
      "pnpm add -g @openai/codex@latest",
    ],
    [
      "pi",
      "/Users/a/.bun/install/global/node_modules/@mariozechner/pi-coding-agent/dist/cli.js",
      "0.73.1",
      "bun remove -g @mariozechner/pi-coding-agent && bun add -g @earendil-works/pi-coding-agent@latest",
    ],
  ])("knows who updates %s at %s", (provider, file, version, command) => {
    const install = recognizeCliInstall(provider, file, version);
    assert.isNotNull(install);
    assert.strictEqual(install?.command, command);
  });

  it.each<[StudioProvider, string, string]>([
    ["codex", "/Users/a/bin/codex", "0.120.0"],
    ["codex", "/opt/homebrew/Caskroom/codex-fork/1/codex", "0.120.0"],
    ["claude-code", "/nix/store/abc-claude-code/bin/claude", "2.1.0"],
    [
      "codex",
      "/Users/a/.volta/tools/image/packages/@openai/codex/lib/node_modules/@openai/codex/x.js",
      "0.1.0",
    ],
    ["codex", "/Users/a/project/node_modules/@openai/codex/bin/codex.js", "0.120.0"],
    // Homebrew has only OpenCode 2, which changes OpenCode 1's saved chats.
    ["opencode", "/opt/homebrew/Cellar/opencode/1.19.0/bin/opencode", "1.19.0"],
  ])("offers nothing for %s at %s", (provider, file, version) => {
    assert.isNull(recognizeCliInstall(provider, file, version));
  });
});

describe("checkCliUpdate", () => {
  const native = ".codex/packages/standalone/releases/1/codex";
  const check = (
    answer: string | Error,
    options?: { readonly version?: string | null; readonly file?: string },
  ) => {
    const asked: Array<string> = [];
    return Effect.runPromise(
      checkCliUpdate(
        "codex",
        {
          binaryPath: installAt(options?.file ?? native),
          version: options?.version === undefined ? "0.180.0" : options.version,
        },
        async (url) => {
          asked.push(url);
          if (answer instanceof Error) throw answer;
          return answer;
        },
      ),
    ).then((checked) => ({ ...checked, asked }));
  };

  it("offers only a newer version, from where this very install gets its updates", async () => {
    const newer = await check('{"tag_name":"rust-v0.181.0"}');
    assert.deepStrictEqual(newer.update, {
      checkedVersion: "0.180.0",
      latestVersion: "0.181.0",
      action: "update",
    });
    assert.deepStrictEqual(newer.asked, ["https://releases.openai.com/codex/channels/latest"]);
    assert.isNull((await check('{"tag_name":"rust-v0.180.0"}')).update.action);
    // Ahead of what is announced, such as a preview build.
    assert.isNull(
      (await check('{"tag_name":"rust-v0.180.0"}', { version: "0.182.0" })).update.action,
    );

    const brewed = await check('{"version":"0.181.0"}', { file: "Caskroom/codex/0.180.0/codex" });
    assert.strictEqual(brewed.update.action, "copy");
    assert.strictEqual(brewed.command, "brew upgrade --cask codex");
    assert.deepStrictEqual(brewed.asked, ["https://formulae.brew.sh/api/cask/codex.json"]);
  });

  it("says it doesn't know rather than guess", async () => {
    for (const answer of [
      new Error("offline"),
      "<html>",
      '{"tag_name":7}',
      '{"tag_name":"x; rm"}',
    ]) {
      assert.deepStrictEqual((await check(answer)).update, {
        checkedVersion: "0.180.0",
        latestVersion: null,
        action: null,
      });
    }
    const unread = await check('{"tag_name":"rust-v9.9.9"}', { version: null });
    assert.isNull(unread.update.latestVersion);
    assert.deepStrictEqual(unread.asked, []);
  });
});

const codexAt = (version: string | null): RunnerProviderCapability => ({
  provider: "codex",
  status: "ready",
  binaryPath: version === null ? null : "/Users/a/.local/bin/codex",
  version,
  minimumVersion: "0.100.0",
  configDir: null,
  models: [],
  authCommand: null,
  installCommand: null,
  detail: null,
});

const runUpdate = async (
  versions: ReadonlyArray<string | null>,
  result: Partial<CliExecResult>,
  options?: { readonly provider?: "codex" | "opencode"; readonly offeredFor?: string },
) => {
  let index = 0;
  const calls: Array<ReadonlyArray<string>> = [];
  const binaryPath = installAt("bin/codex");
  const answer = await updateVendorCli(
    {
      provider: options?.provider ?? "codex",
      cliLabel: "Codex CLI",
      installerLabel: "OpenAI's installer",
      configDirEnvKey: "CODEX_HOME",
      configDir: null,
      tracker: createProbeTracker(),
      probe: async () => {
        const version = versions[Math.min(index++, versions.length - 1)] ?? null;
        return { ...codexAt(version), binaryPath: version === null ? null : binaryPath };
      },
      discoveryDeps: {
        baseEnv: { HOME: "/Users/a", OPENAI_API_KEY: "secret" },
        resolvedPath: () => "/usr/bin",
        execProbe: async (_binary, args, execOptions) => {
          calls.push(args);
          assert.notProperty(execOptions.env, "OPENAI_API_KEY");
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...result };
        },
      },
    },
    {
      realBinaryPath: options?.offeredFor ?? realpathSync(binaryPath),
      fromVersion: "0.180.0",
      toVersion: "0.181.0",
    },
    new AbortController().signal,
  );
  return { answer, calls };
};

describe("updateVendorCli", () => {
  it("lets the CLI update itself and is done only on a newer version it can read", async () => {
    const updated = await runUpdate(["0.180.0", "0.181.0"], {});
    assert.deepStrictEqual(updated.answer, { outcome: "done", message: null });
    assert.deepStrictEqual(updated.calls, [["update"]]);
    for (const [after, why] of [
      ["0.180.0", "is on 0.180.0"],
      ["0.179.0", "is on 0.179.0"],
      ["garbled", "can't read"],
      [null, "can't read"],
    ] as const) {
      const { answer } = await runUpdate(["0.180.0", after], {});
      assert.strictEqual(answer.outcome, "failed");
      assert.include(answer.message ?? "", why);
    }
    const broken = await runUpdate(["0.180.0"], { exitCode: 1, stderr: "no space left\n" });
    assert.include(broken.answer.message ?? "", "no space left");
  });

  it("runs nothing when the install is no longer the one that was checked", async () => {
    for (const changed of [
      await runUpdate(["0.179.0"], {}),
      await runUpdate([null], {}),
      await runUpdate(
        ["0.180.0"],
        {},
        { offeredFor: "/opt/homebrew/Caskroom/codex/0.180.0/codex" },
      ),
    ]) {
      assert.include(changed.answer.message ?? "", "changed since");
      assert.deepStrictEqual(changed.calls, []);
    }
  });

  it("tells OpenCode which version, so OpenCode 1 can't pick a 2.x release", async () => {
    const { calls } = await runUpdate(["0.180.0", "0.181.0"], {}, { provider: "opencode" });
    assert.deepStrictEqual(calls, [["upgrade", "0.181.0", "--method", "curl"]]);
  });
});

describe("Updating a CLI from Studio", () => {
  effectIt.effect("does only what the last check offered", () =>
    Effect.gen(function* () {
      let version = "0.180.0";
      let binaryPath = installAt(".codex/packages/standalone/releases/1/codex");
      const steps: Array<string> = [];
      const harness = makeStudioHarness({
        fetchText: async (url) =>
          url.includes("brew") ? '{"version":"0.182.0"}' : '{"tag_name":"rust-v0.181.0"}',
        adapters: () => [
          {
            ...makeFakeAdapter({ provider: "codex" }),
            probeCapability: async () => ({ ...codexAt(version), binaryPath }),
            runSetupStep: async (step) => {
              steps.push(step);
              version = "0.181.0";
              return { outcome: "done", message: null };
            },
          },
        ],
      });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        yield* studio.getCapabilities(true);
        const act = (action: "check_update" | "update" | "copy_update") =>
          studio.triggerProviderAction({ provider: "codex", action });
        assert.isFalse((yield* act("update")).ok);

        const checked = yield* act("check_update");
        assert.strictEqual(checked.ok && checked.data.update?.action, "update");
        assert.isFalse((yield* act("copy_update")).ok);
        // Replaced by Homebrew's copy of the same version since: the offer no longer stands.
        const native = binaryPath;
        binaryPath = installAt("Caskroom/codex/0.180.0/codex");
        yield* studio.getCapabilities(true);
        assert.isFalse((yield* act("update")).ok);
        assert.deepStrictEqual(steps, []);
        binaryPath = native;
        yield* studio.getCapabilities(true);

        const updated = yield* act("update");
        assert.strictEqual(updated.ok && updated.data.capabilities?.[0]?.version, "0.181.0");
        assert.deepStrictEqual(steps, ["update"]);
        // That offer is used up.
        assert.isFalse((yield* act("update")).ok);

        // Homebrew's copy never updates itself; its command is copied, not run.
        binaryPath = installAt("Caskroom/codex/0.181.0/codex");
        yield* studio.getCapabilities(true);
        const brewed = yield* act("check_update");
        assert.strictEqual(brewed.ok && brewed.data.update?.action, "copy");
        assert.notInclude(JSON.stringify(brewed), "brew upgrade");
        assert.isFalse((yield* act("update")).ok);
        assert.isTrue((yield* act("copy_update")).ok);
        assert.deepStrictEqual(harness.copiedTexts, ["brew upgrade --cask codex"]);
        assert.deepStrictEqual(steps, ["update"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
