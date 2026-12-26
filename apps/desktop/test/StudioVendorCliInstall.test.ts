import type { RunnerProviderCapability } from "@zeke/shared";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assert, describe, it } from "vitest";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import {
  type CliExecResult,
  defaultExecProbe,
  findCliBinaries,
  makeCodexCliSpec,
} from "../src/runner/adapters/cliDiscovery.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import { createProbeTracker } from "../src/runner/adapters/modelDiscovery.ts";
import { makeOpenCodeAdapter } from "../src/runner/adapters/opencodeAdapter.ts";
import {
  buildVendorInstallerEnv,
  installVendorCli,
} from "../src/runner/adapters/vendorCliInstall.ts";
import {
  type GuidedInstallProvider,
  hasGuidedInstall,
  hasGuidedSetupStep,
  hasGuidedSignIn,
  vendorInstallCommands,
} from "../src/studio/providerSetup.ts";

const noBrowser = { openPage: () => {}, onCode: () => {} };

const execOk = (stdout = "ok"): CliExecResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  timedOut: false,
});

const capFor = (
  provider: GuidedInstallProvider,
  status: RunnerProviderCapability["status"],
  version: string | null = "2.0.0",
): RunnerProviderCapability => ({
  provider,
  status,
  binaryPath: status === "not_installed" ? null : `/home/user/.local/bin/${provider}`,
  version,
  minimumVersion: "2.0.0",
  configDir: null,
  models: [],
  authCommand: null,
  installCommand: vendorInstallCommands[provider],
  detail: null,
});

const runAdapterInstallCheck = async (
  kind: "claude-code" | "codex" | "opencode",
  versionOut: string,
) => {
  let installed = false;
  const installerCalls: Array<ReadonlyArray<string>> = [];
  const discoveryDeps = {
    resolvedPath: () => "/usr/bin",
    findBinary: () => (installed ? `/home/user/.local/bin/${kind}` : null),
    probeAuth: async () => ({ signedIn: false, detail: "not signed in" }),
    execProbe: async (binary: string, args: ReadonlyArray<string>): Promise<CliExecResult> => {
      if (binary === "/bin/bash") {
        installerCalls.push([binary, ...args]);
        installed = true;
        return execOk("installed");
      }
      if (args[0] === "--version") {
        return execOk(versionOut);
      }
      return execOk("");
    },
  };
  const adapter =
    kind === "claude-code"
      ? makeClaudeCodeAdapter({ discoveryDeps })
      : kind === "codex"
        ? makeCodexAdapter({ discoveryDeps })
        : makeOpenCodeAdapter({
            discoveryDeps,
            probeV2Inventory: async () => null,
          });

  try {
    const setup = adapter.runSetupStep;
    if (!setup) {
      throw new Error(`Expected runSetupStep on ${kind} adapter`);
    }
    const installResult = await setup("install", new AbortController().signal, noBrowser);
    const signInResult = await setup("sign_in", new AbortController().signal, noBrowser);
    return { installResult, installerCalls, signInResult };
  } finally {
    adapter.dispose?.();
  }
};

describe("providerSetup capability matrix", () => {
  it("enables guided install for all curl-installable CLIs and guided sign-in for all but the bring-your-own-key ones", () => {
    for (const provider of ["claude-code", "codex", "antigravity", "opencode"] as const) {
      assert.isTrue(hasGuidedInstall(provider));
      assert.isTrue(hasGuidedSetupStep(provider, "install"));
    }
    assert.isFalse(hasGuidedInstall("pi"));
    assert.isFalse(hasGuidedSetupStep("pi", "install"));
    assert.isFalse(hasGuidedSetupStep("pi", "sign_in"));

    for (const provider of ["antigravity", "claude-code", "codex"] as const) {
      assert.isTrue(hasGuidedSignIn(provider));
      assert.isTrue(hasGuidedSetupStep(provider, "sign_in"));
    }
    assert.isTrue(hasGuidedSetupStep("codex", "sign_out"));
    assert.isFalse(hasGuidedSetupStep("antigravity", "sign_out"));
    assert.isTrue(hasGuidedSetupStep("claude-code", "sign_out"));
    assert.isFalse(hasGuidedSignIn("opencode"));
    assert.isFalse(hasGuidedSetupStep("opencode", "sign_in"));
  });
});

describe("installVendorCli across Claude Code, Codex, and OpenCode", () => {
  it("never passes provider API keys, cloud secrets, or ELECTRON_RUN_AS_NODE to curl installers", async () => {
    const env = await buildVendorInstallerEnv({
      configDirEnvKey: "OPENCODE_CONFIG_DIR",
      configDir: "/tmp/oc-cfg",
      discoveryDeps: {
        resolvedPath: () => "/usr/bin",
        baseEnv: {
          HOME: "/Users/test",
          ELECTRON_RUN_AS_NODE: "1",
          ANTHROPIC_API_KEY: "sk-ant-secret",
          OPENAI_API_KEY: "sk-openai-secret",
          AWS_SECRET_ACCESS_KEY: "aws-secret",
          OPENROUTER_API_KEY: "or-secret",
        },
      },
    });
    assert.strictEqual(env.OPENCODE_CONFIG_DIR, "/tmp/oc-cfg");
    assert.isUndefined(env.ELECTRON_RUN_AS_NODE);
    assert.isUndefined(env.ANTHROPIC_API_KEY);
    assert.isUndefined(env.OPENAI_API_KEY);
    assert.isUndefined(env.AWS_SECRET_ACCESS_KEY);
    assert.isUndefined(env.OPENROUTER_API_KEY);
  });

  it("allows verbose installer output beyond 256 KiB without killing the process", async () => {
    const result = await defaultExecProbe(
      process.execPath,
      [
        "-e",
        "process.stdout.write('x'.repeat(400 * 1024)); process.stderr.write('final line\\n');",
      ],
      {
        env: process.env,
        timeoutMillis: 5_000,
        allowLargeOutput: true,
      },
    );
    assert.strictEqual(result.exitCode, 0);
    assert.isFalse(result.timedOut);
    assert.include(result.stderr, "final line");
  });

  it("runs each vendor's official curl installer for missing and outdated CLIs", async () => {
    const cases: ReadonlyArray<{
      readonly provider: GuidedInstallProvider;
      readonly cliLabel: string;
      readonly installerLabel: string;
      readonly configDirEnvKey: string;
    }> = [
      {
        provider: "claude-code",
        cliLabel: "Claude Code",
        installerLabel: "Anthropic's installer",
        configDirEnvKey: "CLAUDE_CONFIG_DIR",
      },
      {
        provider: "codex",
        cliLabel: "Codex CLI",
        installerLabel: "OpenAI's installer",
        configDirEnvKey: "CODEX_HOME",
      },
      {
        provider: "opencode",
        cliLabel: "OpenCode CLI",
        installerLabel: "OpenCode's installer",
        configDirEnvKey: "OPENCODE_CONFIG_DIR",
      },
    ];

    for (const entry of cases) {
      for (const initialStatus of ["not_installed", "unsupported_version"] as const) {
        let probes = 0;
        const calls: Array<ReadonlyArray<string>> = [];
        const result = await installVendorCli(
          {
            ...entry,
            configDir: null,
            tracker: createProbeTracker(),
            probe: async () =>
              probes++ === 0
                ? capFor(
                    entry.provider,
                    initialStatus,
                    initialStatus === "not_installed" ? null : "0.1.0",
                  )
                : capFor(entry.provider, "signed_out"),
            discoveryDeps: {
              resolvedPath: () => "/usr/bin",
              execProbe: async (binary, args) => {
                calls.push([binary, ...args]);
                return execOk("installed");
              },
            },
          },
          new AbortController().signal,
        );
        assert.deepStrictEqual(result, { outcome: "done", message: null });
        assert.deepStrictEqual(calls, [
          ["/bin/bash", "-c", `set -o pipefail; ${vendorInstallCommands[entry.provider]}`],
        ]);
      }
    }
  });

  it("reports timeouts, installer errors, and cancellation cleanly", async () => {
    const timedOut = await installVendorCli(
      {
        provider: "opencode",
        cliLabel: "OpenCode CLI",
        installerLabel: "OpenCode's installer",
        configDirEnvKey: "OPENCODE_CONFIG_DIR",
        configDir: null,
        tracker: createProbeTracker(),
        probe: async () => capFor("opencode", "not_installed", null),
        discoveryDeps: {
          resolvedPath: () => "/usr/bin",
          execProbe: async () => ({ exitCode: null, stdout: "", stderr: "", timedOut: true }),
        },
      },
      new AbortController().signal,
    );
    assert.strictEqual(timedOut.outcome, "failed");
    assert.include(timedOut.message ?? "", "took too long");

    const controller = new AbortController();
    const cancelled = await installVendorCli(
      {
        provider: "codex",
        cliLabel: "Codex CLI",
        installerLabel: "OpenAI's installer",
        configDirEnvKey: "CODEX_HOME",
        configDir: null,
        tracker: createProbeTracker(),
        probe: async () => capFor("codex", "not_installed", null),
        discoveryDeps: {
          resolvedPath: () => "/usr/bin",
          execProbe: async () => {
            controller.abort("cancelled");
            return { exitCode: null, stdout: "", stderr: "", timedOut: false };
          },
        },
      },
      controller.signal,
    );
    assert.deepStrictEqual(cancelled, { outcome: "cancelled", message: null });
  });

  it("forwards abort signal into OpenCode's setup probe", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const adapter = makeOpenCodeAdapter({
      discoveryDeps: {
        resolvedPath: () => "/usr/bin",
        findBinary: () => "/home/user/.opencode/bin/opencode",
        execProbe: async (_binary, _args, opts) => {
          seenSignal = opts.signal;
          controller.abort("cancelled");
          return { exitCode: null, stdout: "", stderr: "", timedOut: false };
        },
      },
    });
    try {
      const setup = adapter.runSetupStep;
      assert.isDefined(setup);
      const res = await setup("install", controller.signal, noBrowser);
      assert.strictEqual(seenSignal, controller.signal);
      assert.deepStrictEqual(res, { outcome: "cancelled", message: null });
    } finally {
      adapter.dispose?.();
    }
  });

  it.each([["opencode", "2.6.7\n"]] as const)(
    "wires runSetupStep('install') on %s and rejects 'sign_in'",
    async (kind, versionOut) => {
      const { installResult, installerCalls, signInResult } = await runAdapterInstallCheck(
        kind,
        versionOut,
      );
      assert.deepStrictEqual(installResult, { outcome: "done", message: null });
      assert.deepStrictEqual(installerCalls, [
        ["/bin/bash", "-c", `set -o pipefail; ${vendorInstallCommands[kind]}`],
      ]);
      assert.strictEqual(signInResult.outcome, "failed");
      assert.include(signInResult.message ?? "", "Terminal");
    },
  );

  it("falls through to the newly installed native Codex copy even when an outdated Homebrew copy stays ahead on PATH", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "zeke-shadowed-codex-"));
    try {
      const brewBin = path.join(root, "homebrew", "bin");
      const symlinkBin = path.join(root, "symlink", "bin");
      const fakeHome = path.join(root, "home");
      const localBin = path.join(fakeHome, ".local", "bin");
      mkdirSync(brewBin, { recursive: true });
      mkdirSync(symlinkBin, { recursive: true });
      const oldCodex = path.join(brewBin, "codex");
      const newCodex = path.join(localBin, "codex");
      writeFileSync(oldCodex, "#!/bin/sh\n");
      chmodSync(oldCodex, 0o755);
      symlinkSync(oldCodex, path.join(symlinkBin, "codex"));

      const searchPath = `${brewBin}${path.delimiter}${symlinkBin}`;
      const probedBinaries: Array<string> = [];
      const adapter = makeCodexAdapter({
        discoveryDeps: {
          baseEnv: { HOME: fakeHome, PATH: searchPath },
          resolvedPath: () => searchPath,
          probeAuth: async () => ({ signedIn: false, detail: "not signed in" }),
          execProbe: async (binary, args) => {
            if (binary === "/bin/bash") {
              mkdirSync(localBin, { recursive: true });
              writeFileSync(newCodex, "#!/bin/sh\n");
              chmodSync(newCodex, 0o755);
              return execOk("installed");
            }
            if (args[0] === "--version") {
              probedBinaries.push(binary);
              if (binary === oldCodex) {
                return execOk("codex-cli 0.99.0\n");
              }
              if (binary === newCodex) {
                return execOk("codex-cli 0.120.0\n");
              }
              return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
            }
            return execOk("");
          },
        },
      });
      try {
        // Before update: symlink to oldCodex is deduplicated and oldCodex reports unsupported_version.
        const before = await adapter.probeCapability();
        assert.strictEqual(before.status, "unsupported_version");
        assert.strictEqual(before.binaryPath, oldCodex);
        assert.strictEqual(before.version, "0.99.0");
        assert.strictEqual(probedBinaries[0], oldCodex);
        assert.notInclude(probedBinaries, path.join(symlinkBin, "codex"));

        // Run one-click update: installs ~/.local/bin/codex while oldCodex stays first on PATH.
        const setup = adapter.runSetupStep;
        assert.isDefined(setup);
        const result = await setup("install", new AbortController().signal, noBrowser);
        assert.deepStrictEqual(result, { outcome: "done", message: null });

        // Subsequent probes keep selecting the newly installed supported binary.
        const after = await adapter.probeCapability();
        assert.strictEqual(after.status, "signed_out");
        assert.strictEqual(after.binaryPath, newCodex);
        assert.strictEqual(after.version, "0.120.0");

        // `findCliBinaries` returns both distinct copies in priority order (deduping the symlink).
        assert.deepStrictEqual(
          findCliBinaries(
            {
              binaryName: "codex",
              extraCandidates: (home) => [path.join(home, ".local", "bin", "codex")],
            },
            searchPath,
            fakeHome,
          ),
          [oldCodex, newCodex],
        );
        // `makeCodexCliSpec()` places `~/.local/bin/codex` ahead of `/opt/homebrew/bin/codex`.
        const codexCandidates = findCliBinaries(makeCodexCliSpec(), searchPath, fakeHome);
        assert.deepStrictEqual(codexCandidates.slice(0, 2), [oldCodex, newCodex]);
      } finally {
        adapter.dispose?.();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls through to the newly installed native OpenCode copy even when an outdated copy stays ahead on PATH", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "zeke-shadowed-opencode-"));
    try {
      const brewBin = path.join(root, "homebrew", "bin");
      const fakeHome = path.join(root, "home");
      const opencodeBin = path.join(fakeHome, ".opencode", "bin");
      mkdirSync(brewBin, { recursive: true });
      const oldOpenCode = path.join(brewBin, "opencode");
      const newOpenCode = path.join(opencodeBin, "opencode");
      writeFileSync(oldOpenCode, "#!/bin/sh\n");
      chmodSync(oldOpenCode, 0o755);

      const adapter = makeOpenCodeAdapter({
        discoveryDeps: {
          baseEnv: { HOME: fakeHome, PATH: brewBin },
          resolvedPath: () => brewBin,
          execProbe: async (binary, args) => {
            if (binary === "/bin/bash") {
              mkdirSync(opencodeBin, { recursive: true });
              writeFileSync(newOpenCode, "#!/bin/sh\n");
              chmodSync(newOpenCode, 0o755);
              return execOk("installed");
            }
            if (args[0] === "--version") {
              if (binary === oldOpenCode) {
                return execOk("0.9.0\n");
              }
              if (binary === newOpenCode) {
                return execOk("2.6.7\n");
              }
              return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
            }
            return execOk("");
          },
        },
        probeV2Inventory: async () => null,
      });
      try {
        const before = await adapter.probeCapability();
        assert.strictEqual(before.status, "unsupported_version");
        assert.strictEqual(before.binaryPath, oldOpenCode);

        const setup = adapter.runSetupStep;
        assert.isDefined(setup);
        const result = await setup("install", new AbortController().signal, noBrowser);
        assert.deepStrictEqual(result, { outcome: "done", message: null });

        const after = await adapter.probeCapability();
        assert.strictEqual(after.status, "signed_out");
        assert.strictEqual(after.binaryPath, newOpenCode);
        assert.strictEqual(after.version, "2.6.7");
      } finally {
        adapter.dispose?.();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
