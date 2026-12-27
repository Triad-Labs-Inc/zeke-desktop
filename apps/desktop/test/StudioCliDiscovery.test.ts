import { assert, describe, it } from "@effect/vitest";
import type { RunnerProviderCapability } from "@zeke/shared";
import { Effect } from "effect";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import {
  type CliExecResult,
  defaultExecProbe,
  findCliBinary,
  makeClaudeCliSpec,
  makeCodexCliSpec,
  parseClaudeAuthStatus,
  parseCliVersion,
  probeProviderCapability,
} from "../src/runner/adapters/cliDiscovery.ts";
import {
  type ClaudeQueryRunner,
  makeClaudeCodeAdapter,
} from "../src/runner/adapters/claudeCodeAdapter.ts";
import { parseCodexAccount, probeCodexAccount } from "../src/runner/adapters/codexAccount.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import {
  canonicalizeConfigDir,
  makeCredentialLock,
} from "../src/runner/adapters/credentialLock.ts";
import { createProbeTracker } from "../src/runner/adapters/modelDiscovery.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import {
  type AdapterRunInput,
  type HarnessAdapter,
  makeHarnessRegistry,
} from "../src/runner/HarnessAdapter.ts";
import { isProcessGroupAlive, makeProcessHost } from "../src/runner/ProcessHost.ts";
import {
  buildSanitizedChildEnv,
  extractDelimitedPath,
  mergePathEntries,
} from "../src/runner/pathResolver.ts";
import {
  chatgptAccount,
  codexAccountDeps,
  codexSignedOutAccount,
  makeCodexRunInput,
  makeMockCodexRpcServer,
  setUpFakeCodexCli,
  writeExecutableNodeScript,
} from "./studioCodexTestHelpers.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitFor,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

const claudeSpec = makeClaudeCliSpec();

const ok = (stdout: string): CliExecResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  timedOut: false,
});

afterEach(() => {
  cleanupTempDirs();
});

describe("Studio CLI 4-state discovery, CredentialLock & pathResolver", () => {
  it("reports not_installed with exact vendor install commands without auto-installing", async () => {
    const cap = await probeProviderCapability(claudeSpec, {
      deps: {
        resolvedPath: () => "/nonexistent",
        findBinary: () => null,
      },
    });
    assert.strictEqual(cap.status, "not_installed");
    assert.isNull(cap.binaryPath);
    assert.include(cap.installCommand ?? "", "claude.ai/install.sh");
    assert.strictEqual(cap.authCommand, "claude auth login");
  });

  it("skips directories on PATH that happen to share a CLI binary name", () => {
    const dirA = makeTempDir("zeke-path-dir-");
    const dirB = makeTempDir("zeke-path-bin-");
    mkdirSync(path.join(dirA, "claude"));
    const realBin = path.join(dirB, "claude");
    writeFileSync(realBin, "#!/bin/sh\necho 2.1.346\n", "utf8");
    chmodSync(realBin, 0o755);

    const found = findCliBinary(claudeSpec, `${dirA}${path.delimiter}${dirB}`, dirA);
    assert.strictEqual(found, realBin);
  });

  it("reports unsupported_version when Claude Code is below 2.1.323 and parses semver output", async () => {
    assert.strictEqual(parseCliVersion("2.1.346 (Claude Code)"), "2.1.346");
    assert.isNull(parseCliVersion("not a version"));

    const cap = await probeProviderCapability(claudeSpec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/claude",
        execProbe: async () => ok("1.9.4 (Claude Code)"),
      },
    });
    assert.strictEqual(cap.status, "unsupported_version");
    assert.strictEqual(cap.version, "1.9.4");
    assert.strictEqual(cap.minimumVersion, "2.1.323");
  });

  it("reports signed_out and ready using native claude auth status --json without exposing emails", async () => {
    const signedOut = await probeProviderCapability(claudeSpec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/claude",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? ok("2.1.346 (Claude Code)")
            : ok(JSON.stringify({ loggedIn: false })),
      },
    });
    assert.strictEqual(signedOut.status, "signed_out");

    const ready = await probeProviderCapability(claudeSpec, {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/claude",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? ok("2.1.346 (Claude Code)")
            : ok(JSON.stringify({ loggedIn: true, email: "private@example.com" })),
      },
    });
    assert.strictEqual(ready.status, "ready");
    assert.notInclude(ready.detail ?? "", "private@example.com");
  });

  it("treats an API key, Bedrock, Vertex, and Foundry as ready, with Claude's own env", async () => {
    const probeClaude = (
      status: CliExecResult,
      env: Readonly<Record<string, string>>,
      onEnv?: (env: NodeJS.ProcessEnv) => void,
    ) =>
      probeProviderCapability(claudeSpec, {
        deps: {
          baseEnv: { HOME: "/Users/test", ...env },
          resolvedPath: () => "/usr/local/bin",
          findBinary: () => "/usr/local/bin/claude",
          execProbe: async (_bin, args, options) => {
            onEnv?.(options.env);
            return args[0] === "--version" ? ok("2.1.346 (Claude Code)") : status;
          },
        },
      });

    const apiKey = await probeClaude(
      ok(JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" })),
      { ANTHROPIC_API_KEY: "test-key", OPENAI_API_KEY: "test-other" },
      (env) => {
        assert.strictEqual(env.ANTHROPIC_API_KEY, "test-key");
        assert.isUndefined(env.OPENAI_API_KEY);
        assert.strictEqual(env.CLAUDE_CODE_ENTRYPOINT, "zeke-desktop");
      },
    );
    assert.strictEqual(apiKey.status, "ready");
    assert.strictEqual(apiKey.detail, "Claude Code is using an API key.");
    assert.notInclude(JSON.stringify(apiKey), "test-key");

    for (const apiProvider of ["bedrock", "vertex", "foundry"]) {
      const cloud = await probeClaude(
        ok(JSON.stringify({ loggedIn: true, authMethod: "third_party", apiProvider })),
        { [`CLAUDE_CODE_USE_${apiProvider.toUpperCase()}`]: "1" },
      );
      assert.strictEqual(cloud.status, "ready", apiProvider);
      assert.isString(cloud.accountFingerprint);
    }

    // A Claude Code that cannot answer in JSON: the env itself says whether it is set up.
    const noAnswer: CliExecResult = { ...ok("unknown command"), exitCode: 1 };
    assert.strictEqual(
      (await probeClaude(noAnswer, { ANTHROPIC_API_KEY: "test-key" })).status,
      "ready",
    );
    assert.strictEqual(
      (await probeClaude(noAnswer, { CLAUDE_CODE_USE_BEDROCK: "1" })).status,
      "ready",
    );
    assert.strictEqual(
      (await probeClaude(noAnswer, { CLAUDE_CODE_USE_BEDROCK: "0" })).status,
      "signed_out",
    );
    assert.strictEqual((await probeClaude(noAnswer, {})).status, "signed_out");
    // A clear "not signed in" always wins over the env.
    assert.strictEqual(
      (
        await probeClaude(
          { ...ok(JSON.stringify({ loggedIn: false })), exitCode: 1 },
          { ANTHROPIC_API_KEY: "test-key" },
        )
      ).status,
      "signed_out",
    );
  });

  it("is signed out when `claude auth status` hung or crashed, whatever the env holds", () => {
    const credentials = [{ ANTHROPIC_API_KEY: "test-key" }, { CLAUDE_CODE_USE_BEDROCK: "1" }];
    const noAnswer: ReadonlyArray<CliExecResult> = [
      { ...ok(""), exitCode: null, timedOut: true },
      { ...ok(""), exitCode: null },
      // Said yes, then hung: the answer cannot be trusted either.
      { ...ok(JSON.stringify({ loggedIn: true })), exitCode: null, timedOut: true },
    ];
    for (const env of credentials) {
      for (const result of noAnswer) {
        assert.isFalse(parseClaudeAuthStatus(result, env).signedIn);
      }
      assert.isTrue(parseClaudeAuthStatus({ ...ok("unknown option"), exitCode: 1 }, env).signedIn);
    }
  });

  it("stamps driverKind, the default providerInstanceId, and effort option descriptors on every probed capability while keeping Claude's default Keychain profile", async () => {
    const claude = makeClaudeCodeAdapter({
      discoveryDeps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/claude",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? ok("2.1.346 (Claude Code)")
            : ok(JSON.stringify({ loggedIn: true })),
        discoverModels: async () => [
          {
            id: "claude-sonnet-4-6",
            label: "Sonnet 4.6",
            description: null,
            isDefault: true,
            supportsEffort: true,
            supportedEfforts: ["low", "medium", "high"],
          },
          {
            id: "claude-haiku-4-5",
            label: "Haiku 4.5",
            description: null,
            supportsEffort: false,
          },
        ],
      },
    });
    const fake = makeFakeAdapter({ provider: "codex" });
    const registry = makeHarnessRegistry([claude, fake]);
    const caps = await registry.probeAll();
    const claudeCap = caps.find((cap) => cap.provider === "claude-code");
    const codexCap = caps.find((cap) => cap.provider === "codex");

    assert.strictEqual(claudeCap?.driverKind, "claude-code");
    assert.strictEqual(claudeCap?.providerInstanceId, "claude-code:default");
    // The default macOS Keychain profile stays `configDir: null`.
    assert.strictEqual(claudeCap?.configDir, null);
    const sonnet = claudeCap?.modelInfos?.find((info) => info.id === "claude-sonnet-4-6");
    assert.deepStrictEqual(sonnet?.supportedEfforts, ["low", "medium", "high"]);
    assert.deepStrictEqual(sonnet?.options, [
      {
        id: "reasoningEffort",
        label: "Reasoning effort",
        values: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
        default: "medium",
      },
    ]);
    const haiku = claudeCap?.modelInfos?.find((info) => info.id === "claude-haiku-4-5");
    assert.strictEqual(haiku?.options, undefined);

    assert.strictEqual(codexCap?.driverKind, "fake");
    assert.strictEqual(codexCap?.providerInstanceId, "codex:default");
  });

  it("serializes CredentialLock writers against readers with monotonic generation and canonical configDir", async () => {
    const lock = makeCredentialLock();
    assert.strictEqual(canonicalizeConfigDir(null), "<default>");
    assert.strictEqual(canonicalizeConfigDir("   "), "<default>");
    assert.strictEqual(lock.generationOf({ provider: "claude-code", configDir: null }), 0);

    const events: Array<string> = [];
    let releaseReader1!: () => void;
    const reader1Entered = new Promise<void>((r) => {
      void lock.withReadLock({ provider: "claude-code", configDir: null }, async (gen) => {
        events.push(`r1:${gen}`);
        r();
        await new Promise<void>((res) => {
          releaseReader1 = res;
        });
      });
    });
    await reader1Entered;

    const writerPromise = lock.withWriteLock(
      { provider: "claude-code", configDir: null },
      async (nextGen) => {
        events.push(`w1:${nextGen}`);
      },
    );
    const reader2Promise = lock.withReadLock(
      { provider: "claude-code", configDir: null },
      async (gen) => {
        events.push(`r2:${gen}`);
      },
    );

    releaseReader1();
    await Promise.all([writerPromise, reader2Promise]);

    // Writer-preferring fairness: r2 waits behind w1 and observes generation 1.
    assert.deepStrictEqual(events, ["r1:0", "w1:1", "r2:1"]);
    assert.strictEqual(lock.generationOf({ provider: "claude-code", configDir: null }), 1);

    // Explicit `minGeneration` aligns monotonically without overshooting Main's generation.
    await lock.withWriteLock(
      { provider: "claude-code", configDir: null },
      async (gen) => {
        assert.strictEqual(gen, 1);
      },
      1,
    );
    assert.strictEqual(lock.generationOf({ provider: "claude-code", configDir: null }), 1);
    await lock.withWriteLock(
      { provider: "claude-code", configDir: null },
      async (gen) => {
        assert.strictEqual(gen, 3);
      },
      3,
    );
    assert.strictEqual(lock.generationOf({ provider: "claude-code", configDir: null }), 3);
  });

  it("merges Finder-safe PATH entries, respects custom baseEnv.HOME, and extracts sentinel-delimited shell PATH", () => {
    assert.strictEqual(
      mergePathEntries(["/usr/local/bin:/opt/homebrew/bin", ["/opt/homebrew/bin", "/usr/bin"]]),
      `/usr/local/bin${path.delimiter}/opt/homebrew/bin${path.delimiter}/usr/bin`,
    );
    assert.strictEqual(
      extractDelimitedPath("Welcome banner!\n__ZEKE_PATH_START__/a:/b__ZEKE_PATH_END__\nbye"),
      "/a:/b",
    );
    const env = buildSanitizedChildEnv({
      baseEnv: { HOME: "/Users/custom-home", ELECTRON_RUN_AS_NODE: "1", SECRET: "x" },
    });
    assert.isUndefined(env.ELECTRON_RUN_AS_NODE);
    assert.isUndefined(env.SECRET);
    assert.include(env.PATH ?? "", path.join("/Users/custom-home", ".local", "bin"));

    const proxied = buildSanitizedChildEnv({
      baseEnv: { HOME: "/Users/custom-home", ALL_PROXY: "socks5://a", all_proxy: "socks5://b" },
      extraEnv: { Electron_Run_As_Node: "1", electron_run_as_node: "1" },
    });
    assert.strictEqual(proxied.ALL_PROXY, "socks5://a");
    assert.strictEqual(proxied.all_proxy, "socks5://b");
    assert.isFalse(
      Object.keys(proxied).some((key) => key.toUpperCase() === "ELECTRON_RUN_AS_NODE"),
    );
  });
});

/** Writes its pid and its worker's, both deaf to SIGTERM; the worker holds the probe's pipes open. */
const writeWrapper = (dir: string, afterStart: string) => {
  const pidFile = path.join(dir, "group.pid");
  const binary = writeExecutableNodeScript(
    dir,
    "wrapper",
    `
    process.on("SIGTERM", () => {});
    const worker = require("node:child_process").spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)"],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    worker.stdout.once("data", () => {
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      ${afterStart}
    });
    `,
  );
  return { binary, pidFile, pgid: () => Number(readFileSync(pidFile, "utf8")) };
};

const startWrapper = (afterStart: string) => {
  const wrapper = writeWrapper(makeTempDir("zeke-exec-group-"), afterStart);
  const tracker = createProbeTracker();
  const abort = new AbortController();
  const result = defaultExecProbe(wrapper.binary, [], {
    env: process.env,
    timeoutMillis: 60_000,
    tracker,
    signal: abort.signal,
  });
  return { ...wrapper, tracker, abort, result };
};

describe("defaultExecProbe", () => {
  it("collects output and exit codes, closes stdin, and caps what it keeps", async () => {
    const dir = makeTempDir("zeke-exec-probe-");
    const run = (name: string, source: string) =>
      defaultExecProbe(writeExecutableNodeScript(dir, name, source), [], {
        env: process.env,
        timeoutMillis: 10_000,
      });
    const [answered, waitsForStdin, loud, missing] = await Promise.all([
      run("answers", `console.log("out"); console.error("err"); process.exitCode = 3;`),
      run("stdin", `process.stdin.resume().on("end", () => console.log("ended"));`),
      run("loud", `process.stdout.write("x".repeat(1024 * 1024)); setInterval(() => {}, 1000);`),
      defaultExecProbe(path.join(dir, "missing"), [], { env: process.env, timeoutMillis: 10_000 }),
    ]);
    assert.deepStrictEqual(answered, {
      exitCode: 3,
      stdout: "out\n",
      stderr: "err\n",
      timedOut: false,
    });
    assert.strictEqual(waitsForStdin.stdout, "ended\n");
    assert.strictEqual(loud.exitCode, 1);
    assert.strictEqual(loud.stdout.length, 256 * 1024);
    assert.strictEqual(missing.exitCode, 1);
  });

  it("reaps the whole process group when cancelled, disposed, or left with a worker", async () => {
    const cancelled = startWrapper("");
    const disposed = startWrapper("");
    // Exits by itself while its worker keeps stderr open: must not wait on the pipe.
    const orphaning = startWrapper("process.exit(0);");
    await waitFor(() =>
      [cancelled, disposed].every(
        ({ pidFile }) => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0,
      ),
    );

    cancelled.abort.abort("user_cancelled");
    disposed.tracker.terminateAll();
    assert.deepInclude(await cancelled.result, { exitCode: null, timedOut: false });
    assert.isNull((await disposed.result).exitCode);
    assert.strictEqual((await orphaning.result).exitCode, 0);
    await waitFor(() =>
      [cancelled, disposed, orphaning].every(({ pgid }) => !isProcessGroupAlive(pgid())),
    );
  });

  it("reports a timeout without waiting for the CLI to agree to stop", async () => {
    const dir = makeTempDir("zeke-exec-timeout-");
    const hanging = writeExecutableNodeScript(dir, "hang", `setInterval(() => {}, 1000);`);
    const result = await defaultExecProbe(hanging, [], { env: process.env, timeoutMillis: 50 });
    assert.deepInclude(result, { exitCode: null, timedOut: true });
  });
});

/** A stand-in `codex` whose `account/read` answers with the JSON in `accountFile`. */
const writeFakeCodex = (dir: string, accountFile: string, methodsFile: string): string =>
  writeExecutableNodeScript(
    dir,
    "codex",
    `
    const { appendFileSync, readFileSync } = require("node:fs");
    if (process.argv[2] === "--version") {
      console.log("codex-cli 0.177.4");
      process.exit(0);
    }
    if (process.argv.slice(2).join(" ") !== "app-server --stdio") {
      appendFileSync(${JSON.stringify(methodsFile)}, "argv:" + process.argv.slice(2).join(" ") + "\\n");
      process.exit(2);
    }
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      const lines = buf.split("\\n");
      buf = lines.pop();
      for (const line of lines) {
        const msg = JSON.parse(line);
        appendFileSync(${JSON.stringify(methodsFile)}, msg.method + "\\n");
        const reply = (body) =>
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body }) + "\\n");
        if (msg.method === "initialize") reply({ result: {} });
        if (msg.method === "account/read") reply(JSON.parse(readFileSync(${JSON.stringify(accountFile)}, "utf8")));
      }
    });
    `,
  );

const setUpFakeCodex = () => {
  const dir = makeTempDir("zeke-codex-account-");
  const codexHome = path.join(dir, "codex-home");
  mkdirSync(codexHome);
  const accountFile = path.join(dir, "account.json");
  const methodsFile = path.join(dir, "methods.log");
  const binary = writeFakeCodex(dir, accountFile, methodsFile);
  const tracker = createProbeTracker();
  return {
    dir,
    codexHome,
    methodsFile,
    tracker,
    probe: (reply: unknown) => {
      writeFileSync(accountFile, JSON.stringify(reply), "utf8");
      return probeProviderCapability(makeCodexCliSpec(tracker), {
        configDir: codexHome,
        includeModels: false,
        deps: { findBinary: () => binary, resolvedPath: () => process.env.PATH ?? "" },
      });
    },
  };
};

const fingerprint = (result: unknown) => parseCodexAccount(result).accountFingerprint;

const chatgptWith = (fields: Readonly<Record<string, unknown>>, userId: string | null = null) => ({
  account: { type: "chatgpt", email: null, planType: "plus", ...fields },
  userId,
  requiresOpenaiAuth: true,
});

describe("Codex sign-in status from account/read", () => {
  it("reports ChatGPT, API key, custom provider, and signed-out accounts", async () => {
    const { methodsFile, probe } = setUpFakeCodex();

    const chatgpt = await probe({ result: chatgptAccount("Alice@example.com") });
    assert.strictEqual(chatgpt.status, "ready");
    assert.isString(chatgpt.accountFingerprint);
    assert.notInclude(JSON.stringify(chatgpt).toLowerCase(), "alice");

    const sameAccount = await probe({ result: chatgptAccount("alice@example.com") });
    assert.strictEqual(sameAccount.accountFingerprint, chatgpt.accountFingerprint);
    const otherAccount = await probe({ result: chatgptAccount("bob@example.com") });
    assert.notStrictEqual(otherAccount.accountFingerprint, chatgpt.accountFingerprint);

    const apiKey = await probe({
      result: { account: { type: "apiKey" }, requiresOpenaiAuth: true },
    });
    assert.strictEqual(apiKey.status, "ready");
    assert.strictEqual(apiKey.detail, "Codex is using an API key.");
    assert.isString(apiKey.accountFingerprint);

    const custom = await probe({ result: { account: null, requiresOpenaiAuth: false } });
    assert.strictEqual(custom.status, "ready");

    const signedOut = await probe({ result: codexSignedOutAccount });
    assert.strictEqual(signedOut.status, "signed_out");
    assert.strictEqual(signedOut.detail, "Sign in with `codex login`.");

    // Only the official handshake ran: no `codex login status`, no other method.
    assert.deepStrictEqual(
      Array.from(new Set(readFileSync(methodsFile, "utf8").trim().split("\n"))),
      ["initialize", "initialized", "account/read"],
    );
  });

  it("tells accounts apart by every identity Codex may give, and plan by plan", () => {
    const byUser = fingerprint(chatgptWith({ userId: "user-1", accountId: "acct-1" }, "top-1"));
    assert.isString(byUser);
    assert.strictEqual(fingerprint(chatgptWith({ userId: "user-1", accountId: "acct-2" })), byUser);
    assert.notStrictEqual(fingerprint(chatgptWith({ userId: "user-2" })), byUser);

    const byAccount = fingerprint(chatgptWith({ accountId: "acct-1" }, "top-1"));
    assert.isString(byAccount);
    assert.strictEqual(fingerprint(chatgptWith({ accountId: "acct-1" }, "top-2")), byAccount);
    assert.notStrictEqual(byAccount, byUser);
    assert.isString(fingerprint(chatgptWith({}, "top-1")));
    assert.isNull(fingerprint(chatgptWith({})));

    // An email outranks the ids, and one email can hold a personal and a team plan.
    const personal = fingerprint(chatgptWith({ email: "a@example.com", userId: "user-1" }));
    assert.strictEqual(
      fingerprint(chatgptWith({ email: "a@example.com", userId: "user-2" })),
      personal,
    );
    assert.notStrictEqual(
      fingerprint(chatgptWith({ email: "a@example.com", planType: "team" })),
      personal,
    );

    for (const malformed of [null, undefined, "ok", 7, [], {}, { account: [] }, { account: {} }]) {
      assert.isFalse(parseCodexAccount(malformed).signedIn, JSON.stringify(malformed));
    }
  });

  it("reads the account and the models from one Codex process", async () => {
    const fake = setUpFakeCodexCli(makeTempDir("zeke-codex-one-"), chatgptAccount("a@example.com"));
    const probe = () =>
      probeProviderCapability(makeCodexCliSpec(createProbeTracker()), { deps: fake.deps });
    const ready = await probe();
    assert.strictEqual(ready.status, "ready");
    assert.deepStrictEqual(ready.models, ["gpt-live"]);
    assert.deepStrictEqual(ready.modelInfos?.[0]?.supportedEfforts, ["low", "max"]);
    const [server] = fake.serverPids();
    assert.lengthOf(fake.serverPids(), 1);
    assert.deepStrictEqual(
      fake.calls().flatMap(({ pid, call }) => (pid === server ? [call] : [])),
      ["start app-server --stdio", "initialize", "initialized", "account/read", "model/list"],
    );

    // Signed out: nothing more to ask.
    fake.setAccount(codexSignedOutAccount);
    assert.strictEqual((await probe()).status, "signed_out");
    assert.lengthOf(
      fake.calls().filter(({ call }) => call === "model/list"),
      1,
    );
  });

  it("ignores whatever Codex's own auth.json says", async () => {
    const { codexHome, probe } = setUpFakeCodex();
    const authFile = path.join(codexHome, "auth.json");
    writeFileSync(authFile, JSON.stringify({ OPENAI_API_KEY: "test-key" }), "utf8");
    assert.strictEqual((await probe({ result: codexSignedOutAccount })).status, "signed_out");

    const before = await probe({ result: chatgptAccount("alice@example.com") });
    writeFileSync(authFile, JSON.stringify({ tokens: { account_id: "someone-else" } }), "utf8");
    const after = await probe({ result: chatgptAccount("alice@example.com") });
    assert.strictEqual(after.accountFingerprint, before.accountFingerprint);
  });

  it("is signed out, with no process left, when Codex errors or never answers", async () => {
    const { dir, probe, tracker } = setUpFakeCodex();
    const failed = await probe({ error: { code: -32601, message: "Method not found" } });
    assert.strictEqual(failed.status, "signed_out");
    assert.include(failed.detail ?? "", "Codex did not answer");

    const pidFile = path.join(dir, "hang.pid");
    const hanging = writeExecutableNodeScript(
      dir,
      "codex-hang",
      `process.on("SIGTERM", () => {});
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);`,
    );
    const abort = new AbortController();
    const pending = probeCodexAccount(
      { binaryPath: hanging, env: process.env, timeoutMillis: 60_000, signal: abort.signal },
      tracker,
    );
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0);
    // Cancelling answers at once; the process that ignores SIGTERM then gets SIGKILL.
    abort.abort("user_cancelled");
    assert.isFalse((await pending).signedIn);
    const pgid = Number(readFileSync(pidFile, "utf8"));
    assert.isTrue(Number.isInteger(pgid) && pgid > 1);
    await waitFor(() => !isProcessGroupAlive(pgid));
  });
});

describe("Studio session continuity, credential mismatch retirement, and interrupted fallbackPrompt", () => {
  it.effect(
    "passes fallbackPrompt on native resume and retires saved sessions when configDir changes",
    () =>
      Effect.gen(function* () {
        let currentConfigDir: string | null = "/tmp/claude-profile-a";
        const dispatchedInputs: Array<AdapterRunInput> = [];
        const retiredCalls: Array<{
          readonly configDir: string | null;
          readonly credentialGeneration: number;
        }> = [];

        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const trackingAdapter: HarnessAdapter = {
          ...baseFake,
          probeCapability: async (): Promise<RunnerProviderCapability> => ({
            provider: "claude-code",
            status: "ready",
            binaryPath: "/usr/local/bin/claude",
            version: "2.1.346",
            minimumVersion: "2.0.0",
            configDir: currentConfigDir,
            models: ["claude-sonnet-4-6"],
            authCommand: "claude auth login",
            installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
            detail: "Signed in to Claude Code.",
          }),
          retireSessions: async (filter) => {
            retiredCalls.push(filter);
          },
          startRun: async (input) => {
            dispatchedInputs.push(input);
            return {
              cancel: async () => {},
              done: (async () => {
                input.emitter.emitStarted();
                input.emitter.emitProviderSessionBound({
                  providerSessionId: input.providerSessionId ?? `ps-${dispatchedInputs.length}`,
                  nativeSessionRef: input.nativeSessionRef ?? `native-${dispatchedInputs.length}`,
                  configDir: currentConfigDir,
                  credentialGeneration: currentConfigDir === "/tmp/claude-profile-a" ? 0 : 1,
                });
                input.emitter.emitTextDelta(`Reply ${dispatchedInputs.length}`);
                input.emitter.emitTerminal({ status: "completed" });
              })(),
            };
          },
        };

        const harness = makeStudioHarness({ adapters: () => [trackingAdapter] });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          // 1. Probe initial capabilities with profile A.
          const capsA = yield* studio.getCapabilities(true);
          assert.strictEqual(capsA[0]?.configDir, "/tmp/claude-profile-a");

          const chatAns = yield* studio.createChat({ title: "Continuity Chat" });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          const chatId = chatAns.data.chatId;

          // 2. Turn 1 establishes native-1 on profile A.
          const r1 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-cont-1",
            prompt: "Draft a roadmap",
            target: makeBaseTarget(),
          });
          assert.isTrue(r1.ok);
          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));
          assert.strictEqual(dispatchedInputs[0]?.nativeSessionRef, null);
          assert.isNull(dispatchedInputs[0]?.fallbackPrompt);

          // 3. Turn 2 on SAME profile A reuses native-1 AND provides fallbackPrompt with Turn 1 history!
          const r2 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-cont-2",
            prompt: "Expand phase 2",
            target: makeBaseTarget(),
          });
          assert.isTrue(r2.ok);
          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));
          assert.strictEqual(dispatchedInputs[1]?.nativeSessionRef, "native-1");
          assert.include(dispatchedInputs[1]?.fallbackPrompt ?? "", "Draft a roadmap");
          assert.include(dispatchedInputs[1]?.fallbackPrompt ?? "", "Reply 1");
          assert.include(dispatchedInputs[1]?.fallbackPrompt ?? "", "Expand phase 2");

          // 4. Switch configDir to profile B and refresh capabilities -> retires profile A sessions!
          currentConfigDir = "/tmp/claude-profile-b";
          const capsB = yield* studio.getCapabilities(true);
          assert.strictEqual(capsB[0]?.configDir, "/tmp/claude-profile-b");
          assert.isTrue(retiredCalls.some((c) => c.configDir === "/tmp/claude-profile-a"));

          const sessionsAfterSwitch = yield* store.listProviderSessionsForChat(scopeA, chatId);
          assert.isTrue(
            sessionsAfterSwitch.every((s) =>
              s.configDir === "/tmp/claude-profile-a" ? s.status === "retired" : true,
            ),
          );

          // 5. Turn 3 must NOT reuse profile A's native-1!
          const r3 = yield* studio.startRun({
            chatId,
            clientRequestId: "req-cont-3",
            prompt: "Continue on new profile",
            target: makeBaseTarget(),
          });
          assert.isTrue(r3.ok);
          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));
          assert.isNull(dispatchedInputs[2]?.nativeSessionRef);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "carries prior conversation context into recoverRun(mode: 'continue') when no native session exists",
    () =>
      Effect.gen(function* () {
        const receivedPrompts: Array<string> = [];
        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const trackingAdapter: HarnessAdapter = {
          ...baseFake,
          startRun: async (input) => {
            receivedPrompts.push(input.prompt);
            return baseFake.startRun(input);
          },
        };
        const harness = makeStudioHarness({ adapters: () => [trackingAdapter] });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const chatAns = yield* studio.createChat({ title: "Interrupted Chat" });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          const chatId = chatAns.data.chatId;

          const started = yield* store.startRun(scopeA, {
            chatId,
            clientRequestId: "req-int-1",
            prompt: "Analyze Q3 metrics",
            target: makeBaseTarget(),
          });
          yield* store.transitionRun(scopeA, {
            runId: started.run.runId,
            to: "running",
            at: "2026-01-01T00:00:01.000Z",
          });
          yield* store.appendMessageChunk(scopeA, {
            runId: started.run.runId,
            delta: "Partial Q3 finding: revenue rose 14%.",
            createdAt: "2026-01-01T00:00:02.000Z",
          });
          yield* store.finishRun(scopeA, {
            runId: started.run.runId,
            status: "interrupted",
            errorCode: "runner_crashed",
            errorMessage: "Interrupted",
            at: "2026-01-01T00:00:03.000Z",
          });

          const recovered = yield* studio.recoverRun({
            chatId,
            runId: started.run.runId,
            mode: "continue",
            clientRequestId: "req-int-recover",
          });
          assert.isTrue(recovered.ok);
          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));

          assert.strictEqual(receivedPrompts.length, 1);
          assert.include(receivedPrompts[0] ?? "", "Analyze Q3 metrics");
          assert.include(receivedPrompts[0] ?? "", "Partial Q3 finding: revenue rose 14%.");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "unconditionally retires persisted high-generation sessions after sign-out and re-login",
    () =>
      Effect.gen(function* () {
        let currentStatus: RunnerProviderCapability["status"] = "ready";
        const dispatchedInputs: Array<AdapterRunInput> = [];

        const baseFake = makeFakeAdapter({ provider: "claude-code" });
        const trackingAdapter: HarnessAdapter = {
          ...baseFake,
          probeCapability: async (): Promise<RunnerProviderCapability> => ({
            provider: "claude-code",
            status: currentStatus,
            binaryPath: "/usr/local/bin/claude",
            version: "2.1.346",
            minimumVersion: "2.0.0",
            configDir: null,
            models: ["claude-sonnet-4-6"],
            authCommand: "claude auth login",
            installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
            detail: currentStatus === "ready" ? "Signed in to Claude Code." : "Signed out.",
          }),
          startRun: async (input) => {
            dispatchedInputs.push(input);
            return baseFake.startRun(input);
          },
        };

        const harness = makeStudioHarness({ adapters: () => [trackingAdapter] });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;

          const chatAns = yield* studio.createChat({ title: "Restart Auth Chat" });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          const chatId = chatAns.data.chatId;

          // Seed a persisted session with high `credentialGeneration = 5` from a prior app run.
          const target = makeBaseTarget();
          yield* store.upsertProviderSession(scopeA, {
            providerSessionId: "ps-old-app-launch",
            chatId,
            provider: "claude-code",
            providerInstanceId: target.providerInstanceId,
            nativeSessionRef: "old-account-native-ref",
            configDir: null,
            credentialGeneration: 5,
            status: "idle",
            at: "2026-01-01T00:00:00.000Z",
          });

          // Initial probe observes ready (in-memory generation = 0), then sign-out (1) -> re-login (2).
          yield* studio.getCapabilities(true);
          currentStatus = "signed_out";
          yield* studio.getCapabilities(true);
          currentStatus = "ready";
          yield* studio.getCapabilities(true);

          const sessions = yield* store.listProviderSessionsForChat(scopeA, chatId);
          assert.strictEqual(sessions[0]?.status, "retired");

          const started = yield* studio.startRun({
            chatId,
            clientRequestId: "req-after-relogin",
            prompt: "Run on new account",
            target: makeBaseTarget(),
          });
          assert.isTrue(started.ok);
          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));
          assert.isNull(dispatchedInputs[0]?.nativeSessionRef);

          // Lazy timestamp retirement in a sibling chat must retire ONLY the stale row
          // without clobbering a valid post-relogin session in another chat on the same configDir.
          const chat2Ans = yield* studio.createChat({ title: "Fresh Post-Relogin Chat" });
          assert.isTrue(chat2Ans.ok);
          if (!chat2Ans.ok) return;
          const chat2Id = chat2Ans.data.chatId;
          const futureAt = new Date(Date.now() + 60_000).toISOString();
          yield* store.upsertProviderSession(scopeA, {
            providerSessionId: "ps-valid-post-relogin",
            chatId: chat2Id,
            provider: "claude-code",
            providerInstanceId: target.providerInstanceId,
            nativeSessionRef: "valid-new-account-ref",
            configDir: null,
            credentialGeneration: 2,
            status: "idle",
            at: futureAt,
          });
          yield* store.upsertProviderSession(scopeA, {
            providerSessionId: "ps-lazy-stale",
            chatId,
            provider: "claude-code",
            providerInstanceId: target.providerInstanceId,
            nativeSessionRef: "stale-pre-relogin-ref",
            configDir: null,
            credentialGeneration: 9,
            status: "idle",
            at: "2026-01-01T00:00:00.000Z",
          });

          const rLazy = yield* studio.startRun({
            chatId,
            clientRequestId: "req-lazy-retire",
            prompt: "Trigger lazy retirement",
            target: makeBaseTarget(),
          });
          assert.isTrue(rLazy.ok);
          yield* waitForEffect(() => Effect.sync(() => studio.activeRunCount() === 0));

          const chat1Sessions = yield* store.listProviderSessionsForChat(scopeA, chatId);
          const lazyStale = chat1Sessions.find((s) => s.providerSessionId === "ps-lazy-stale");
          assert.strictEqual(lazyStale?.status, "retired");
          const chat2Sessions = yield* store.listProviderSessionsForChat(scopeA, chat2Id);
          const validPost = chat2Sessions.find(
            (s) => s.providerSessionId === "ps-valid-post-relogin",
          );
          assert.strictEqual(validPost?.status, "idle");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it("verifies live identity on fresh sessions within the 15s ready-cache window so new sessions never persist a stale fingerprint", async () => {
    const workDir = makeTempDir("zeke-claude-fresh-fp-");
    let activeEmail = "alpha@example.com";
    const sdkCalls: Array<string | undefined> = [];

    const queryRunner: ClaudeQueryRunner = ({ options }) => {
      sdkCalls.push(options.resume);
      return {
        async *[Symbol.asyncIterator]() {
          yield {
            type: "system",
            subtype: "init",
            session_id: `sess-${activeEmail.split("@")[0]}`,
          };
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: `sess-${activeEmail.split("@")[0]}`,
          };
        },
        interrupt: async () => {},
        close: () => {},
      };
    };

    const makeAdapter = () =>
      makeClaudeCodeAdapter({
        queryRunner,
        discoveryDeps: {
          resolvedPath: () => "/Users/test/.local/bin",
          findBinary: () => "/Users/test/.local/bin/claude",
          execProbe: async (_bin, args) =>
            args[0] === "--version"
              ? { exitCode: 0, stdout: "2.1.346 (Claude Code)", stderr: "", timedOut: false }
              : {
                  exitCode: 0,
                  stdout: JSON.stringify({ loggedIn: true, email: activeEmail }),
                  stderr: "",
                  timedOut: false,
                },
        },
      });

    const makeInput = (overrides: {
      readonly runId: string;
      readonly nativeSessionRef: string | null;
      readonly expectedAccountFingerprint?: string | null;
      readonly onBound?: (info: {
        readonly nativeSessionRef: string;
        readonly accountFingerprint?: string | null;
      }) => void;
      readonly onTerminal?: (info: {
        readonly status: string;
        readonly errorCode?: string | null;
      }) => void;
    }): AdapterRunInput => ({
      runId: overrides.runId,
      chatId: "chat-fresh-fp",
      prompt: "hi",
      fallbackPrompt: null,
      workDir,
      protectedRoots: [],
      inputsDir: null,
      attachments: [],
      target: {
        provider: "claude-code",
        providerInstanceId: "claude-default",
        model: "claude-sonnet-4-6",
        options: { permissionMode: "supervised", reasoningEffort: "medium" },
      },
      providerSessionId: null,
      nativeSessionRef: overrides.nativeSessionRef,
      ...(overrides.expectedAccountFingerprint !== undefined
        ? { expectedAccountFingerprint: overrides.expectedAccountFingerprint }
        : {}),
      resumeGeneration: 0,
      processHost: makeProcessHost({
        registerAndAwaitAck: async () => {},
        notifyExited: () => {},
      }),
      emitter: {
        emitStarted: () => {},
        emitPromptHandedOver: () => {},
        emitTextDelta: () => {},
        emitActivity: () => {},
        emitPlan: () => {},
        requestApproval: async () => ({ decision: "denied", decisionNote: null }),
        emitApprovalSettled: () => {},
        emitProviderSessionBound: (info) => overrides.onBound?.(info),
        emitTerminal: (info) => overrides.onTerminal?.(info),
      },
      abortSignal: new AbortController().signal,
    });

    const adapter1 = makeAdapter();
    const boundA: Array<{
      readonly nativeSessionRef: string;
      readonly accountFingerprint?: string | null;
    }> = [];
    const hA = await adapter1.startRun(
      makeInput({ runId: "run-a", nativeSessionRef: null, onBound: (b) => boundA.push(b) }),
    );
    await hA.done;

    // Immediately switch CLI account to B within the 15s cache window and run a FRESH session.
    activeEmail = "beta@example.com";
    const boundB: Array<{
      readonly nativeSessionRef: string;
      readonly accountFingerprint?: string | null;
    }> = [];
    const hB = await adapter1.startRun(
      makeInput({ runId: "run-b", nativeSessionRef: null, onBound: (b) => boundB.push(b) }),
    );
    await hB.done;

    assert.isString(boundA[0]?.accountFingerprint);
    assert.isString(boundB[0]?.accountFingerprint);
    assert.notStrictEqual(
      boundA[0]?.accountFingerprint,
      boundB[0]?.accountFingerprint,
      "Fresh session on Account B must bind B's live fingerprint, never A's cached fingerprint",
    );

    // Restart adapter on Account A and attempt to resume B's saved session -> MUST fail closed.
    activeEmail = "alpha@example.com";
    const adapter2 = makeAdapter();
    const terminals: Array<{ readonly status: string; readonly errorCode?: string | null }> = [];
    const hResume = await adapter2.startRun(
      makeInput({
        runId: "run-a-resume-b",
        nativeSessionRef: boundB[0]?.nativeSessionRef ?? "sess-beta",
        expectedAccountFingerprint: boundB[0]?.accountFingerprint ?? null,
        onTerminal: (t) => terminals.push(t),
      }),
    );
    await hResume.done;
    assert.strictEqual(terminals[0]?.status, "failed");
    assert.strictEqual(terminals[0]?.errorCode, "claude_session_retired");
    assert.deepStrictEqual(sdkCalls, [undefined, undefined]);
  });

  it("refuses unverified cold Codex resumes when a migrated session has a null accountFingerprint", async () => {
    const workDir = makeTempDir("zeke-codex-legacy-null-");
    let resumeCalled = false;
    const adapter = makeCodexAdapter({
      discoveryDeps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/codex",
        ...codexAccountDeps(() => chatgptAccount("beta@example.com")),
      },
      spawnServer: async () =>
        makeMockCodexRpcServer((msg, send) => {
          const method = typeof msg.method === "string" ? msg.method : "";
          if (method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (method === "thread/resume") {
            resumeCalled = true;
            send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "legacy-v2-thread" } } });
          }
        }),
    });

    try {
      const terminalsNull: Array<{ readonly status: string; readonly errorCode?: string | null }> =
        [];
      const h1 = await adapter.startRun({
        ...makeCodexRunInput({
          runId: "run-legacy-null",
          workDir,
          providerSessionId: "ps-legacy",
          nativeSessionRef: "legacy-v2-thread",
          onTerminal: (t) => terminalsNull.push(t),
        }),
        expectedAccountFingerprint: null,
      });
      await h1.done;
      assert.strictEqual(terminalsNull[0]?.status, "failed");
      assert.strictEqual(terminalsNull[0]?.errorCode, "codex_session_retired");
      assert.isFalse(resumeCalled, "Cold adapter must NEVER call thread/resume for null-fp row");
    } finally {
      adapter.dispose?.(50);
    }
  });
});
