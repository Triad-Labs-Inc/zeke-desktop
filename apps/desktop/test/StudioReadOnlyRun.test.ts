import type { MainToRunnerMessage, StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import {
  evaluateClaudeToolPermission,
  readOnlyClaudeOptions,
} from "../src/runner/adapters/claudePermissionMediator.ts";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import {
  buildOpenCodeConfigContent,
  buildOpenCodePermissionRuleset,
  evaluateOpenCodePermissionRequest,
} from "../src/runner/adapters/opencodeProtocol.ts";
import { makeOpenCodeAdapter } from "../src/runner/adapters/opencodeAdapter.ts";
import { materializeOpenCodeWithoutOwnSetup } from "../src/runner/adapters/opencodeOwnSetup.ts";
import { makePiAdapter } from "../src/runner/adapters/piAdapter.ts";
import { evaluatePiToolGate } from "../src/runner/adapters/piProtocol.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import { readOnlyDenial, readOnlyTarget, unheldCodeOf } from "../src/runner/readOnlyRun.ts";
import { gitFoldersOf } from "../src/studio/gitFolders.ts";
import { allowsNoCommand, hasCodexAllowRules } from "../src/studio/ownPermissions.ts";
import { whyCantOnlyRead, whyItMightNotAsk } from "../src/studio/readOnlyAgents.ts";
import { git, gitBinary, makeGitRepo } from "./studioGitTestHelpers.ts";
import {
  chatgptAccount,
  makeCodexRunInput,
  makeMockCodexRpcServer,
  makeReadyCodexDeps,
} from "./studioCodexTestHelpers.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeDirectRuntimeHarness,
  makeReadyClaudeDiscoveryDeps,
  makeStartRunCommand,
  makeTempDir,
  waitFor,
} from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * What each harness is given for a run that may only read. That it holds was
 * seen with the real CLIs (`readOnlyAgents.ts`); these keep us from losing it.
 */

const fullAccess = (provider: StudioProvider) => {
  const target = makeBaseTarget(undefined, provider);
  return { ...target, options: { ...target.options, permissionMode: "full_access" as const } };
};

/** The input an adapter gets for one, as `RunnerRuntime` makes it. */
const reviewInput = (provider: StudioProvider, workDir: string): AdapterRunInput => ({
  ...makeCodexRunInput({
    workDir,
    protectedRoots: [makeTempDir()],
    target: readOnlyTarget(fullAccess(provider)),
    onApproval: async () => readOnlyDenial,
  }),
  readOnly: true,
});

const signal = new AbortController().signal;
const initialize: MainToRunnerMessage = {
  _tag: "Initialize",
  limits: {
    maxInFlightBytesPerRun: 65_536,
    maxInFlightBytesGlobal: 131_072,
    controlReserveBytes: 4_096,
  },
};

type Layer = Readonly<Record<"name" | "config", Readonly<Record<string, unknown>>>>;
/** One Codex run that says its settings are `layers`, and asks for things in its turn. */
const runCodex = async (options: {
  readonly workDir: string;
  readonly layers?: ReadonlyArray<Layer>;
  readonly resume?: boolean;
  readonly version?: string;
  /** Not a reviewer, but a thread an agent on another harness started. */
  readonly handedOver?: boolean;
}) => {
  const { workDir, layers } = options;
  const asks = [
    ["item/commandExecution/requestApproval", { command: "touch a", cwd: workDir }],
    ["item/fileChange/requestApproval", { changes: [{ path: path.join(workDir, "a") }] }],
    ["item/permissions/requestApproval", { permissions: { network: { enabled: true } } }],
  ] as const;
  const ids = { threadId: "thread", turnId: "turn" };
  const answers = new Map<unknown, unknown>();
  const sent = new Map<string, Record<string, unknown>>();
  const adapter = makeCodexAdapter({
    discoveryDeps: makeReadyCodexDeps({ version: options.version ?? "0.180.0" }),
    configDir: makeTempDir(),
    spawnServer: async () =>
      makeMockCodexRpcServer((message, send) => {
        const reply = (result: unknown) => send({ jsonrpc: "2.0", id: message.id, result });
        if (typeof message.method !== "string") {
          answers.set(message.id, message.result);
          if (answers.size === asks.length) {
            const turn = { id: ids.turnId, status: "completed" };
            send({ jsonrpc: "2.0", method: "turn/completed", params: { ...ids, turn } });
          }
          return;
        }
        sent.set(message.method, isRecord(message.params) ? message.params : {});
        switch (message.method) {
          case "config/read":
            reply({ config: {}, layers });
            return;
          case "thread/start":
          case "thread/resume":
            reply({ thread: { id: ids.threadId } });
            return;
          case "turn/start":
            reply({ turn: { id: ids.turnId } });
            for (const [method, params] of asks) {
              const id = `ask-${method}`;
              send({ jsonrpc: "2.0", id, method, params: { ...ids, itemId: method, ...params } });
            }
            return;
          default:
            if (message.id !== undefined) reply({});
        }
      }),
  });
  let ended: Readonly<Record<string, unknown>> | undefined;
  const base = reviewInput("codex", workDir);
  const input: AdapterRunInput = {
    ...base,
    ...(options.handedOver === true ? { readOnly: false, withoutOwnSetup: true } : {}),
    ...(options.resume === true
      ? { nativeSessionRef: ids.threadId, providerSessionId: "session" }
      : {}),
    zekeTools: { definitions: [], execute: async () => ({ ok: true, data: null }) },
    target: { ...base.target, model: "gpt-6.3-astra" },
    emitter: { ...base.emitter, emitTerminal: (info) => (ended = { ...info }) },
  };
  try {
    await (
      await adapter.startRun(input)
    ).done;
  } finally {
    adapter.dispose?.();
  }
  return { answers: [...answers.values()], sent, ended: ended ?? {} };
};

const layer = (type: string, name: object, config: object = {}): Layer => ({
  name: { type, ...name },
  config: { ...config },
});

/** Turns of one thread on one Codex adapter, by whether each goes without the folder's setup. */
const runCodexTurns = async (turns: ReadonlyArray<boolean>, forkFails = false) => {
  const workDir = realpathSync.native(makeTempDir());
  const sent: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
  let threads = 0;
  let spawns = 0;
  const adapter = makeCodexAdapter({
    discoveryDeps: makeReadyCodexDeps({
      version: "0.180.0",
      account: () => chatgptAccount("person@example.invalid"),
    }),
    configDir: makeTempDir(),
    spawnServer: async () => {
      spawns += 1;
      return makeMockCodexRpcServer((message, send) => {
        const params = isRecord(message.params) ? message.params : {};
        const reply = (result: unknown) => send({ jsonrpc: "2.0", id: message.id, result });
        if (typeof message.method !== "string") return;
        sent.push({ method: message.method, params });
        const newThread = () => reply({ thread: { id: `thread-${(threads += 1)}` } });
        switch (message.method) {
          case "config/read":
            reply({ config: {}, layers: [layer("user", { file: "/none/config.toml" })] });
            return;
          case "thread/fork":
            if (forkFails) {
              const error = { code: -32_600, message: "no rollout found" };
              send({ jsonrpc: "2.0", id: message.id, error });
              return;
            }
            newThread();
            return;
          case "thread/start":
            newThread();
            return;
          case "thread/resume":
            reply({ thread: { id: params.threadId } });
            return;
          case "turn/start": {
            const id = `turn-${sent.length}`;
            reply({ turn: { id } });
            const { threadId } = params;
            const turn = { id, status: "completed" };
            send({
              jsonrpc: "2.0",
              method: "turn/completed",
              params: { threadId, turnId: id, turn },
            });
            return;
          }
          default:
            if (message.id !== undefined) reply({});
        }
      });
    },
  });
  type Bound = Parameters<AdapterRunInput["emitter"]["emitProviderSessionBound"]>[0];
  let bound: Bound | undefined;
  const ended: Array<string> = [];
  try {
    for (const withoutOwnSetup of turns) {
      const base = reviewInput("codex", workDir);
      await (
        await adapter.startRun({
          ...base,
          readOnly: false,
          withoutOwnSetup,
          fallbackPrompt: "All that was said",
          nativeSessionRef: bound?.nativeSessionRef ?? null,
          providerSessionId: bound?.providerSessionId ?? null,
          expectedAccountFingerprint: bound?.accountFingerprint ?? null,
          zekeTools: { definitions: [], execute: async () => ({ ok: true, data: null }) },
          target: { ...base.target, model: "gpt-6.3-astra" },
          emitter: {
            ...base.emitter,
            emitProviderSessionBound: (info) => (bound = info),
            emitTerminal: ({ status }) => ended.push(status),
          },
        })
      ).done;
    }
  } finally {
    adapter.dispose?.();
  }
  const opened = sent.filter(({ method }) => /^thread\/(?:start|resume|fork)$/u.test(method));
  return {
    ended,
    spawns,
    sent,
    opened: opened.map(({ method, params }) => ({
      method,
      threadId: params.threadId,
      isHeld: isRecord(params.config) && "projects" in params.config,
    })),
    configs: opened.map(({ params }) => params.config),
  };
};

/** The program OpenCode or Pi would be started as. */
const programOf = async (
  provider: "opencode" | "pi",
  limits: Partial<AdapterRunInput>,
  baseEnv: Readonly<Record<string, string>> = { HOME: makeTempDir() },
) => {
  const spawned: Array<{
    readonly args: ReadonlyArray<string>;
    readonly env: Readonly<Record<string, string | undefined>>;
    /** The files OpenCode finds in the config folder it is given, which is gone afterwards. */
    readonly config: Readonly<Record<string, string>>;
  }> = [];
  const discoveryDeps = {
    baseEnv,
    findBinary: () => `/usr/local/bin/${provider}`,
    resolvedPath: () => "/usr/local/bin",
    execProbe: async () => ({
      exitCode: 0,
      stdout: provider === "pi" ? "1.11.0" : "1.17.0",
      stderr: "",
      timedOut: false,
    }),
  };
  const inventory = { models: [], connectedProviders: ["anthropic"], authenticated: true };
  const adapter =
    provider === "pi"
      ? makePiAdapter({
          discoveryDeps,
          probeInventory: async () => ({
            ...inventory,
            thinkingLevelsByModel: new Map(),
            rawModels: [],
            activeModelSlug: null,
          }),
        })
      : makeOpenCodeAdapter({
          discoveryDeps,
          probeV1Inventory: async () => ({ ...inventory, variantsByModel: new Map() }),
        });
  const base = reviewInput(provider, makeTempDir());
  await (
    await adapter.startRun({
      ...base,
      readOnly: false,
      ...limits,
      target: { ...base.target, model: "anthropic/claude" },
      processHost: {
        ...base.processHost,
        spawnTracked: ({ args, env }) => {
          const folder = env?.XDG_CONFIG_HOME;
          const names =
            folder === undefined ? [] : readdirSync(path.join(folder, "opencode"), "utf8");
          spawned.push({
            args: args ?? [],
            env: env ?? {},
            config: Object.fromEntries(
              names.map((name) => [
                name,
                readFileSync(path.join(folder ?? "", "opencode", name), "utf8"),
              ]),
            ),
          });
          return Effect.die(new Error("Far enough."));
        },
      },
    })
  ).done;
  assert.lengthOf(spawned, 1);
  return spawned[0]!;
};

const withFiles = (files: Readonly<Record<string, string>>) => {
  const home = makeTempDir();
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(home, name)), { recursive: true });
    writeFileSync(path.join(home, name), text);
  }
  return home;
};

/** How a run ends on an OpenCode that says it uses `config`, and what it was asked. */
const runOpenCode = async (options: {
  readonly config?: unknown;
  readonly own?: string;
  readonly model?: string;
  readonly handedOver?: boolean;
}) => {
  const asked: Array<string> = [];
  const server = createServer((request, response) => {
    asked.push(request.url ?? "");
    response.end(JSON.stringify(request.url === "/config" ? options.config : {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" ? address?.port : undefined;
  const ended: Array<unknown> = [];
  const base = reviewInput("opencode", makeTempDir());
  const adapter = makeOpenCodeAdapter({
    discoveryDeps: {
      baseEnv: { HOME: withFiles({ ".config/opencode/opencode.json": options.own ?? "{}" }) },
      findBinary: () => "/usr/local/bin/opencode",
      resolvedPath: () => "/usr/local/bin",
      execProbe: async () => ({ exitCode: 0, stdout: "1.17.0", stderr: "", timedOut: false }),
    },
    probeV1Inventory: async () => ({
      models: [],
      variantsByModel: new Map(),
      connectedProviders: ["anthropic"],
      authenticated: true,
    }),
    spawnServer: async ({ password }) => ({
      baseUrl: `http://127.0.0.1:${port}`,
      password,
      terminate: async () => {},
    }),
  });
  try {
    await (
      await adapter.startRun({
        ...base,
        ...(options.handedOver === true ? { readOnly: false, withoutOwnSetup: true } : {}),
        target: { ...base.target, model: options.model ?? "anthropic/claude" },
        emitter: { ...base.emitter, emitTerminal: (info) => ended.push(info) },
      })
    ).done;
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  assert.lengthOf(ended, 1);
  return { ended: isRecord(ended[0]) ? ended[0] : {}, asked };
};

const localProvider = (url: string) => ({
  npm: "@ai-sdk/openai-compatible",
  options: { baseURL: url, apiKey: "{file:./key}" },
});

describe("a run that may only read", () => {
  it("is answered no by the runner, whatever its target says, and nobody hears of it", async () => {
    const inputs: Array<AdapterRunInput> = [];
    const decisions: Array<string> = [];
    const { outbound, sendMain, runtime } = makeDirectRuntimeHarness({
      adapters: [
        {
          ...makeFakeAdapter({ provider: "claude-code" }),
          startRun: async (input: AdapterRunInput) => {
            inputs.push(input);
            input.emitter.emitStarted();
            const answer = await input.emitter.requestApproval({
              approvalId: "one",
              kind: "command",
              title: "Run",
              plainSummary: "Run",
            });
            decisions.push(answer.decision);
            input.emitter.emitApprovalSettled("one");
            input.emitter.emitTerminal({ status: "completed" });
            return { cancel: async () => {}, done: Promise.resolve() };
          },
        },
      ],
    });
    const ended = (runId: string) =>
      outbound.find(({ payload }) => payload["_tag"] === "RunTerminal" && payload.runId === runId)
        ?.payload;
    try {
      sendMain(initialize, 1);
      const command = { ...makeStartRunCommand("run", "chat", makeTempDir()), readOnly: true };
      sendMain({ ...command, target: fullAccess("claude-code") }, 2);
      await waitFor(() => ended("run") !== undefined);
      assert.deepStrictEqual(decisions, ["denied"]);
      assert.strictEqual(inputs[0]!.target.options.permissionMode, "supervised");
      assert.isFalse(outbound.some(({ payload }) => payload["_tag"].startsWith("Approval")));
    } finally {
      await runtime.stop();
    }
  });

  it("on Claude Code gets tools that read, and a sandbox that writes nowhere in the folder", async () => {
    const workDir = makeTempDir();
    const input = reviewInput("claude-code", workDir);
    let given: Parameters<
      NonNullable<NonNullable<Parameters<typeof makeClaudeCodeAdapter>[0]>["queryRunner"]>
    >[0]["options"] = {};
    const adapter = makeClaudeCodeAdapter({
      discoveryDeps: {
        ...makeReadyClaudeDiscoveryDeps(),
        execProbe: async (_binary, args) => ({
          exitCode: 0,
          stdout: args[0] === "--version" ? "2.1.358 (Claude Code)" : '{"loggedIn":true}',
          stderr: "",
          timedOut: false,
        }),
      },
      queryRunner: ({ options }) => {
        given = options;
        return (async function* () {
          yield { type: "result", subtype: "success" };
        })();
      },
    });
    await (
      await adapter.startRun(input)
    ).done;
    assert.deepStrictEqual(given?.tools, ["Read", "Glob", "Grep", "Bash"]);
    assert.deepStrictEqual(given?.settingSources, []);
    assert.isTrue(given?.strictMcpConfig);
    assert.deepInclude(given?.sandbox ?? {}, {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
    });
    assert.include(given?.sandbox?.filesystem?.denyWrite ?? [], workDir);
    assert.isUndefined(given?.sandbox?.filesystem?.allowWrite);
    assert.deepStrictEqual(readOnlyClaudeOptions(input).sandbox, given?.sandbox);

    const ask = async (name: string, args: Record<string, unknown>) =>
      (await evaluateClaudeToolPermission(input, name, args, signal)).behavior;
    assert.strictEqual(await ask("Read", { file_path: path.join(workDir, "a.ts") }), "allow");
    for (const [name, args] of [
      ["Write", { file_path: path.join(workDir, "new.ts"), content: "" }],
      ["Edit", { file_path: path.join(workDir, "a.ts") }],
      ["Bash", { command: "echo hi > a.ts" }],
      ["Bash", { command: "git commit -am x", dangerouslyDisableSandbox: true }],
      ["mcp__other__write", {}],
    ] as const) {
      assert.strictEqual(await ask(name, args), "deny", name);
    }
  });

  it("on OpenCode and Pi reads files and does nothing else, commands included", async () => {
    const workDir = makeTempDir();
    const file = path.join(workDir, "a.ts");
    writeFileSync(file, "");
    const openCode = (permission: string, patterns: ReadonlyArray<string>, metadata = {}) =>
      evaluateOpenCodePermissionRequest({
        input: reviewInput("opencode", workDir),
        signal,
        studioMcpActive: false,
        request: { id: "1", sessionID: "s", permission, patterns, metadata },
      });
    assert.strictEqual(await openCode("read", [file]), "once");
    assert.strictEqual(await openCode("edit", [file]), "reject");
    assert.strictEqual(await openCode("bash", ["git diff"], { command: "git diff" }), "reject");
    assert.strictEqual(await openCode("other_tool", ["*"]), "reject");

    const pi = (toolName: string, args: unknown) =>
      evaluatePiToolGate({
        input: reviewInput("pi", workDir),
        signal,
        gate: { toolName, input: args, cwd: workDir },
      });
    assert.isTrue(await pi("read", { path: file }));
    assert.isFalse(await pi("write", { path: file }));
    assert.isFalse(await pi("bash", { command: "git diff" }));
    assert.isFalse(await pi("someone_elses_tool", {}));
  });

  it("on Codex runs in its read-only sandbox, asked for nothing it can't have", async () => {
    const run = await runCodex({
      workDir: makeTempDir(),
      layers: [layer("user", { file: path.join(makeTempDir(), "config.toml") })],
    });
    assert.deepStrictEqual(run.ended, { status: "completed" });
    // `untrusted` would have it ask before it may read a file, and be told no.
    assert.deepInclude(run.sent.get("thread/start") ?? {}, {
      sandbox: "read-only",
      approvalPolicy: "on-request",
    });
    assert.deepInclude(run.sent.get("turn/start") ?? {}, {
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
    assert.deepStrictEqual(run.answers, [
      { decision: "decline" },
      { decision: "decline" },
      { permissions: {}, scope: "turn" },
    ]);
  });

  it.each([false, true])(
    "on Codex loads nothing of the folder's or the person's own (resumed: %s)",
    async (resume) => {
      const repo = realpathSync.native(makeTempDir());
      const workDir = path.join(repo, "deep", "inside");
      mkdirSync(workDir, { recursive: true });
      const server = { command: "x" };
      const { sent, ended } = await runCodex({
        workDir,
        resume,
        layers: [
          layer(
            "project",
            { dotCodexFolder: path.join(repo, ".codex") },
            { mcp_servers: { theirs: server } },
          ),
          layer(
            "user",
            { file: path.join(makeTempDir(), "config.toml") },
            { mcp_servers: { mine: server } },
          ),
          layer("enterpriseManaged", { id: "x", name: "x" }, { mcp_servers: { ours: server } }),
        ],
      });
      assert.strictEqual(ended.status, "completed");
      const { config } = sent.get(resume ? "thread/resume" : "thread/start") ?? {};
      assert.isTrue(isRecord(config));
      if (!isRecord(config)) return;
      for (const folder of [workDir, path.join(repo, "deep"), repo, "/"]) {
        assert.deepInclude(config.projects, { [folder]: { trust_level: "untrusted" } });
      }
      assert.deepInclude(config.features, { hooks: false, plugins: false, apps: false });
      assert.deepStrictEqual(config.notify, []);
      const servers = isRecord(config.mcp_servers) ? config.mcp_servers : {};
      assert.deepInclude(servers, { mine: { enabled: false }, ours: { enabled: false } });
      // Codex won't start with half a server, and the folder's own isn't loaded.
      assert.notProperty(servers, "theirs");
      // Zeke's own tools come back over MCP in a resumed thread.
      assert.strictEqual("studio_documents" in servers, resume);
    },
  );

  it("on Codex trusts no folder of the repo in a handed over thread, new or resumed", async () => {
    const workDir = realpathSync.native(makeTempDir());
    const above = path.dirname(workDir);
    const layers = [
      layer(
        "project",
        { dotCodexFolder: path.join(workDir, ".codex") },
        {
          mcp_servers: { theirs: { command: "x" } },
        },
      ),
    ];
    for (const resume of [false, true]) {
      const { sent } = await runCodex({ workDir, layers, handedOver: true, resume });
      const { config } = sent.get(resume ? "thread/resume" : "thread/start") ?? {};
      const given = isRecord(config) ? config : {};
      assert.deepInclude(given.projects, {
        [workDir]: { trust_level: "untrusted" },
        [above]: { trust_level: "untrusted" },
      });
      assert.deepInclude(given.features, { hooks: false, plugins: false });
      assert.notProperty(given.mcp_servers, "theirs");
    }
  });

  it("on Codex leaves out the same for a thread another harness's agent started", async () => {
    const workDir = realpathSync.native(makeTempDir());
    const file = path.join(makeTempDir(), "config.toml");
    const layers = [layer("user", { file }, { mcp_servers: { mine: { command: "x" } } })];
    const { sent } = await runCodex({ workDir, layers, handedOver: true });
    const start = sent.get("thread/start") ?? {};
    // It works as `supervised` does otherwise, and may still search the web.
    assert.deepInclude(start, { sandbox: "read-only", approvalPolicy: "untrusted" });
    const config = isRecord(start.config) ? start.config : {};
    assert.deepInclude(config.projects, { [workDir]: { trust_level: "untrusted" } });
    assert.deepStrictEqual(config.mcp_servers, { mine: { enabled: false } });
    assert.deepStrictEqual(config.features, { hooks: false, plugins: false, apps: false });
    assert.notProperty(config, "web_search");
    assert.deepStrictEqual(config.notify, []);
  });

  it("on Codex opens a loaded thread anew when what it goes without changes", async () => {
    const run = await runCodexTurns([true, false, true, true, false]);
    assert.deepStrictEqual(
      run.ended,
      Array.from({ length: 5 }, () => "completed"),
    );
    // Codex takes no new config for a thread it has loaded, so a resume would keep the old one.
    assert.deepStrictEqual(run.opened, [
      { method: "thread/start", threadId: undefined, isHeld: true },
      { method: "thread/fork", threadId: "thread-1", isHeld: false },
      { method: "thread/fork", threadId: "thread-2", isHeld: true },
      { method: "thread/resume", threadId: "thread-3", isHeld: true },
      { method: "thread/fork", threadId: "thread-3", isHeld: false },
    ]);
    // Other threads work on the same server, which must go on.
    assert.strictEqual(run.spawns, 1);
    // A thread opened anew gets an address of its own for Zeke's tools, and keeps it.
    const addresses = run.configs.map((config) => {
      const servers = isRecord(config) && isRecord(config.mcp_servers) ? config.mcp_servers : {};
      const ours = servers.studio_documents;
      return isRecord(ours) ? ours.url : undefined;
    });
    assert.isUndefined(addresses[0]);
    assert.strictEqual(addresses[3], addresses[2]);
    assert.strictEqual(new Set(addresses.slice(1)).size, 3);
  });

  it("on Codex starts over, with what was said, when it can't open the thread anew", async () => {
    const run = await runCodexTurns([false, true], true);
    assert.deepStrictEqual(run.ended, ["completed", "completed"]);
    assert.deepStrictEqual(
      run.opened.map(({ method, isHeld }) => [method, isHeld]),
      [
        ["thread/start", false],
        ["thread/fork", true],
        ["thread/start", true],
      ],
    );
    const { params } = run.sent.findLast(({ method }) => method === "turn/start")!;
    assert.include(JSON.stringify(params), "All that was said");
  });

  it("on Codex is refused where nothing keeps it to reading", async () => {
    const codexFolder = makeTempDir();
    mkdirSync(path.join(codexFolder, "rules"));
    writeFileSync(path.join(codexFolder, "rules", "a.rules"), 'prefix_rule(pattern=["npm"])');
    const own = layer("user", { file: path.join(codexFolder, "config.toml") });
    const workDir = makeTempDir();
    for (const options of [
      { layers: [own] },
      { layers: [] },
      {},
      { layers: [layer("user", {})], version: "0.179.9" },
    ]) {
      const { sent, ended } = await runCodex({ workDir, ...options });
      assert.deepInclude(ended, { status: "failed", errorCode: "read_only_unavailable" });
      assert.isFalse(sent.has("thread/start"));
    }
  });

  it("on OpenCode loads nothing from the folder and has no tool but those that read", () => {
    const [first, ...rules] = buildOpenCodePermissionRuleset(["ours"], true);
    assert.deepStrictEqual(first, { permission: "*", pattern: "*", action: "deny" });
    assert.deepStrictEqual(
      rules.flatMap(({ permission, action }) => (action === "allow" ? [permission] : [])),
      ["read", "glob", "grep", "list", "ours", "read"],
    );
    const config: unknown = JSON.parse(
      buildOpenCodeConfigContent({ readOnly: true, studioToolNames: ["ours"] }),
    );
    assert.deepInclude(config, {
      lsp: false,
      formatter: false,
      permission: {
        "*": "deny",
        read: "allow",
        glob: "allow",
        grep: "allow",
        list: "allow",
        ours: "allow",
      },
    });
  });

  it("on OpenCode starts neither with the folder's setup nor its language servers", async () => {
    type Spawn = NonNullable<NonNullable<Parameters<typeof makeOpenCodeAdapter>[0]>["spawnServer"]>;
    const spawned: Array<Parameters<Spawn>[0]> = [];
    const adapter = makeOpenCodeAdapter({
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/opencode",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "1.16.2", stderr: "", timedOut: false }),
      },
      probeV1Inventory: async () => ({
        models: [],
        variantsByModel: new Map(),
        connectedProviders: ["anthropic"],
        authenticated: true,
      }),
      spawnServer: async (options) => {
        spawned.push(options);
        throw new Error("Far enough.");
      },
    });
    const base = reviewInput("opencode", makeTempDir());
    const target = { ...base.target, model: "anthropic/claude" };
    const input = { ...base, target, readOnly: false, withoutOwnSetup: true };
    await (
      await adapter.startRun(input)
    ).done;
    assert.deepInclude(spawned[0]?.envWithoutOwnSetup, {
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_PURE: "1",
    });
    const config: unknown = JSON.parse(spawned[0]?.configContent ?? "");
    assert.deepInclude(config, { lsp: false, formatter: false });
  });

  it("on OpenCode asks as usual in a thread another harness's agent started", () => {
    const config: unknown = JSON.parse(buildOpenCodeConfigContent({ withoutOwnSetup: true }));
    assert.deepInclude(config, { lsp: false, formatter: false });
    assert.deepInclude(isRecord(config) ? config.permission : {}, { "*": "ask", bash: "ask" });
  });

  const bothLimits = [{ readOnly: true }, { withoutOwnSetup: true }];

  it.each(bothLimits)(
    "on Pi starts nothing of the person's or the folder's: %o",
    async (limits) => {
      const { args } = await programOf("pi", limits);
      assert.includeMembers(
        [...args],
        [
          "--no-approve",
          "--no-extensions",
          "--no-mcp",
          "--no-skills",
          "--no-prompt-templates",
          "--offline",
        ],
      );
      const extensions = args.filter((_arg, at) => args[at - 1] === "--extension");
      assert.lengthOf(extensions, 1);
      assert.match(extensions[0]!, /zeke-pi-extension\.mjs$/u);
      const tools = args[args.indexOf("--tools") + 1];
      if (limits.readOnly === true) assert.match(tools ?? "", /^read,grep,find,ls(,|$)/u);
      else assert.notInclude(args, "--tools");
    },
  );

  it("on OpenCode and Pi leaves the setup of any other thread alone", async () => {
    const configDir = makeTempDir();
    const { env } = await programOf("opencode", {}, { OPENCODE_CONFIG_DIR: configDir });
    for (const name of ["XDG_CONFIG_HOME", "OPENCODE_TEST_HOME", "OPENCODE_PURE"]) {
      assert.notProperty(env, name);
    }
    assert.isFalse((await programOf("pi", {})).args.some((arg) => /^--(?:no-|offline)/u.test(arg)));
  });

  const acts = {
    mcp: { mine: { type: "local", command: ["mine"] } },
    plugin: ["./mine.ts"],
    permission: { bash: "allow" },
    agent: { build: { permission: { bash: "allow" } } },
    formatter: { mine: { command: ["mine"] } },
  };

  it.each(bothLimits)(
    "on OpenCode gets the person's providers, and nothing of theirs that acts: %o",
    async (limits) => {
      const home = withFiles({
        ".config/opencode/opencode.jsonc": `// Mine, with "quotes"
          ${JSON.stringify({ ...acts, model: "one/a", provider: { one: localProvider("http://one//v1") } }).slice(0, -1)},
          /* and a last comma */ }`,
        ".config/opencode/plugins/mine.ts": "",
        ".config/opencode/tools/mine.ts": "",
        ".config/git/config": "[user]",
        ".opencode/opencode.json": JSON.stringify({
          ...acts,
          provider: { two: localProvider("http://two") },
        }),
        ".opencode/plugins/mine.ts": "",
        "elsewhere/opencode.json": JSON.stringify({
          ...acts,
          provider: {
            one: { options: { baseURL: "http://over" } },
            code: { npm: "file:///mine.ts" },
            deep: { models: { a: { provider: { npm: "some-package" } } } },
          },
          disabled_providers: ["google"],
        }),
        "elsewhere/plugins/mine.ts": "",
      });
      const { env, config } = await programOf("opencode", limits, {
        HOME: home,
        OPENCODE_CONFIG_DIR: path.join(home, "elsewhere"),
      });
      assert.notProperty(env, "OPENCODE_CONFIG_DIR");
      assert.notProperty(env, "HOME");
      assert.notInclude(env.OPENCODE_TEST_HOME, home);
      assert.deepStrictEqual(Object.keys(config), ["opencode.json"]);
      assert.deepStrictEqual(JSON.parse(config["opencode.json"]!), {
        $schema: "https://opencode.ai/config.json",
        model: "one/a",
        provider: {
          one: {
            npm: "@ai-sdk/openai-compatible",
            options: {
              baseURL: "http://over",
              apiKey: `{file:${path.join(home, ".config/opencode/key")}}`,
            },
          },
          two: {
            npm: "@ai-sdk/openai-compatible",
            options: {
              baseURL: "http://two",
              apiKey: `{file:${path.join(home, ".opencode/key")}}`,
            },
          },
        },
        disabled_providers: ["google", "code", "deep"],
      });
      assert.isFalse(existsSync(path.dirname(env.XDG_CONFIG_HOME!)));
      assert.isTrue(existsSync(path.join(home, ".config/git/config")));
    },
  );

  it("on OpenCode keeps other programs' settings, and lets no package be installed", async () => {
    const home = withFiles({ ".config/git/config": "[user]", ".config/opencode/tools/a.ts": "" });
    const { env, cleanup } = await materializeOpenCodeWithoutOwnSetup({
      configDir: null,
      baseEnv: { HOME: home },
    });
    const folder = env.XDG_CONFIG_HOME!;
    assert.strictEqual(readFileSync(path.join(folder, "git/config"), "utf8"), "[user]");
    assert.strictEqual(statSync(path.join(folder, "opencode")).mode & 0o777, 0o500);
    assert.strictEqual(statSync(path.join(folder, "opencode/opencode.json")).mode & 0o777, 0o600);
    assert.isEmpty(readdirSync(env.OPENCODE_TEST_HOME!));
    await cleanup();
    assert.isFalse(existsSync(folder));
    assert.isTrue(existsSync(path.join(home, ".config/git/config")));
  });

  it("on OpenCode ends before anything is said where a company's settings start things", async () => {
    const ours = { studio_documents: { type: "remote", enabled: true } };
    for (const config of [
      { mcp: { ...ours, theirs: { type: "local", command: ["theirs"] } } },
      { mcp: ours, lsp: { theirs: { command: ["theirs"] } } },
      { mcp: ours, formatter: true },
      { mcp: ours, provider: { theirs: { npm: "file:///theirs.ts" } }, small_model: "theirs/a" },
      null,
    ]) {
      const { ended, asked } = await runOpenCode({ config });
      assert.deepInclude(ended, { status: "failed", errorCode: "read_only_unavailable" });
      assert.deepStrictEqual(asked, ["/global/health", "/config"]);
    }
    const mcp = { ...ours, off: { enabled: false } };
    const provider = { theirs: { npm: "@ai-sdk/openai-compatible", models: { a: {} } } };
    // OpenCode lists a plugin it was told not to load.
    const plugin = ["file:///etc/opencode/theirs.ts"];
    const { asked } = await runOpenCode({
      config: { mcp, provider, plugin, lsp: false, formatter: false },
    });
    assert.include(asked, "/session");
  });

  it("on OpenCode ends a handed over thread where a company lets sub-agents act unasked", async () => {
    const sent: unknown = JSON.parse(buildOpenCodeConfigContent({ withoutOwnSetup: true }));
    const permission = isRecord(sent) && isRecord(sent.permission) ? sent.permission : {};
    for (const theirs of [
      { permission: { ...permission, bash: "allow" } },
      { permission: { ...permission, bash: { "*": "ask", "touch *": "allow" } } },
      { permission, agent: { general: { permission: { bash: "allow" } } } },
      { permission: "allow" },
    ]) {
      const { ended, asked } = await runOpenCode({ config: theirs, handedOver: true });
      assert.strictEqual(ended.status, "failed");
      assert.match(String(ended.errorMessage), /without asking \((bash|everything)\)/u);
      assert.deepStrictEqual(asked, ["/global/health", "/config"]);
      // One that may only read has no sub-agents.
      assert.include((await runOpenCode({ config: theirs })).asked, "/session");
    }
    const agent = { general: { prompt: "Be kind.", permission: { read: "allow", bash: "deny" } } };
    const { asked } = await runOpenCode({ config: { permission, agent }, handedOver: true });
    assert.include(asked, "/session");
  });

  it("on OpenCode says so when the person's settings can't be followed without their code", async () => {
    const own = JSON.stringify({ provider: { mine: { npm: "file:///mine.ts" } } });
    const { ended, asked } = await runOpenCode({ own, model: "mine/a" });
    assert.deepInclude(ended, { status: "failed", errorCode: "read_only_unavailable" });
    assert.match(String(ended.errorMessage), /"mine"/u);
    assert.isEmpty(asked);

    const unread = await runOpenCode({ own: "{ nonsense" });
    assert.match(String(unread.ended.errorMessage), /can't read OpenCode's own settings/u);
    assert.isEmpty(unread.asked);
  });

  it.each([{ readOnly: true }, { readOnly: false, withoutOwnSetup: true }])(
    "on Antigravity never begins: %o",
    async (limits) => {
      const ended: Array<unknown> = [];
      const base = reviewInput("antigravity", makeTempDir());
      const adapter = makeAntigravityAdapter({
        spawnAcp: () => Promise.reject(new Error("It must not start.")),
      });
      const input = {
        ...base,
        ...limits,
        emitter: { ...base.emitter, emitTerminal: (info: unknown) => ended.push(info) },
      };
      await (
        await adapter.startRun(input)
      ).done;
      assert.lengthOf(ended, 1);
      assert.deepInclude(ended[0], { status: "failed", errorCode: unheldCodeOf(limits) });
    },
  );
});

describe("whyCantOnlyRead", () => {
  it("takes only agents and versions it was checked with", () => {
    const configDir = makeTempDir();
    const isRefused = (provider: StudioProvider, version: string | null) =>
      whyCantOnlyRead({ provider, version, configDir }) !== null;
    for (const [provider, version] of [
      ["claude-code", "2.1.358"],
      ["codex", "0.180.0"],
      ["codex", "0.181.3"],
      ["opencode", "1.16.2"],
      ["opencode", "1.17.0"],
      ["pi", "1.0.4"],
      ["pi", "1.11.0"],
    ] as const) {
      assert.isFalse(isRefused(provider, version), `${provider} ${version}`);
    }
    for (const [provider, version] of [
      ["antigravity", "9.9.9"],
      ["claude-code", "2.1.357"],
      ["claude-code", "3.0.0"],
      ["codex", null],
      ["codex", "1.0.0"],
      // These load what the folder's own config names, whatever they are told.
      ["opencode", "1.17.1"],
      ["opencode", "1.19.6"],
      ["opencode", "2.2.6"],
      // These don't know `--no-mcp`.
      ["pi", "0.87.1"],
      ["pi", "1.0.3"],
      ["pi", "2.0.0"],
    ] as const) {
      assert.isTrue(isRefused(provider, version), `${provider} ${version}`);
    }
  });
});

const rulesOf = (text: string) => withFiles({ "rules/a.rules": text });

describe("allowsNoCommand", () => {
  // Codex 0.180.0 says `allow` for `touch` with every one of these (`codex execpolicy check`).
  it.each([
    'prefix_rule(pattern=["touch"])',
    'prefix_rule(pattern=["touch"], decision="allow")',
    'prefix_rule(pattern=["touch"]) # decision="prompt"',
    `prefix_rule(pattern=["touch"], justification='set decision="prompt" here')`,
    'prefix_rule(pattern=["touch"])\nnetwork_rule(host="a.b", protocol="https", decision="prompt")',
    'r = prefix_rule\nr(pattern=["touch"])',
  ])("sees one that allows: %s", (rules) => {
    assert.isFalse(allowsNoCommand(rules));
    assert.isTrue(hasCodexAllowRules(rulesOf(rules)));
  });

  it.each([
    'prefix_rule(pattern=["rm"], decision="for" + "bidden")',
    'prefix_rule(pattern=["rm"], decision=d)',
    'prefix_rule(pattern=["rm"], decision="prompt", decision="allow")',
    'prefix_rule(pattern=["a", decision="prompt"])',
    'prefix_rule(pattern=["rm"], justification="""a", decision="prompt""")',
    '# a\rprefix_rule(pattern=["rm"], decision="prompt")',
    '[prefix_rule(pattern=[c], decision="prompt") for c in ["a"]]',
    'load("b.rules", "x")',
    'prefix_rule(pattern=["rm"], decision="prompt"',
  ])("takes what it can't be sure of for one that does: %s", (rules) => {
    assert.isFalse(allowsNoCommand(rules));
  });

  it("knows rules that only ask or forbid", () => {
    for (const rules of [
      "",
      '# prefix_rule(pattern=["npm"])\r\nprefix_rule(["rm"], decision="prompt")\r\n',
      `prefix_rule(
        pattern = ["git", ["push", "fetch"]], # both
        decision = 'forbidden',
        justification = "Say \\"decision=allow\\" (or don't)",
        match = ["git push", "git fetch"],
      )
      prefix_rule(decision="prompt", pattern=["npm"])`,
    ]) {
      assert.isTrue(allowsNoCommand(rules), rules);
      assert.isFalse(hasCodexAllowRules(rulesOf(rules)));
    }
    assert.isFalse(hasCodexAllowRules(withFiles({ "rules/notes.txt": "prefix_rule(['npm'])" })));
    assert.isFalse(hasCodexAllowRules(path.join(makeTempDir(), "none")));
  });
});

describe("whyItMightNotAsk", () => {
  it("lets work go only to agents that ask as their mode says", () => {
    const configDir = rulesOf('prefix_rule(pattern=["npm"])');
    const plain = makeTempDir();
    for (const agent of [
      { provider: "claude-code", version: "2.1.358", configDir },
      { provider: "codex", version: "0.180.0", configDir: plain },
      { provider: "opencode", version: "1.16.2", configDir },
      { provider: "pi", version: "1.11.0", configDir },
    ] as const) {
      assert.isNull(whyItMightNotAsk(agent), agent.provider);
    }
    for (const agent of [
      { provider: "codex", version: "0.180.0", configDir },
      { provider: "codex", version: "0.120.0", configDir: plain },
      { provider: "claude-code", version: "2.1.357", configDir: plain },
      { provider: "claude-code", version: null, configDir: plain },
      { provider: "opencode", version: "1.19.6", configDir: plain },
      { provider: "opencode", version: "2.2.6", configDir: plain },
      { provider: "pi", version: "0.87.1", configDir: plain },
      { provider: "pi", version: null, configDir: plain },
      // It runs what a folder's `.agents` holds, whatever the person's settings say.
      { provider: "antigravity", version: "99.0.0", configDir: plain },
    ] as const) {
      assert.isString(whyItMightNotAsk(agent), agent.provider);
    }
  });
});

/** A worktree of a repository that nothing but the worktree itself names. */
const makeWorktree = () => {
  const repo = makeGitRepo();
  const worktree = path.join(realpathSync.native(makeTempDir()), "copy");
  git(repo, "worktree", "add", "--quiet", worktree);
  return { shared: path.join(repo, ".git"), worktree };
};

describe.skipIf(gitBinary === null)("gitFoldersOf", () => {
  it("finds the Git folder a linked worktree shares, which a reviewer may not write in", () => {
    const { shared, worktree } = makeWorktree();
    assert.includeMembers(
      [...gitFoldersOf(worktree)],
      [shared, path.join(shared, "worktrees", "copy")],
    );
    const inside = path.join(worktree, "deep");
    mkdirSync(inside);
    assert.include(gitFoldersOf(inside), shared);

    // Neither the project's folders nor Studio's say anything of that repository.
    const { sandbox } = readOnlyClaudeOptions({
      workDir: worktree,
      protectedRoots: [makeTempDir()],
      readOnlyRoots: [],
    });
    assert.includeMembers(sandbox.filesystem?.denyWrite ?? [], [worktree, shared]);
  });

  it("finds the folder above `worktrees` too, whatever `commondir` was made to say", () => {
    const { shared } = makeWorktree();
    const evil = path.join(shared, "worktrees", "evil");
    mkdirSync(evil);
    const elsewhere = realpathSync.native(makeTempDir());
    writeFileSync(path.join(evil, "commondir"), `${elsewhere}\n`);
    const folder = realpathSync.native(makeTempDir());
    writeFileSync(path.join(folder, ".git"), `gitdir: ${evil}\n`);
    assert.includeMembers([...gitFoldersOf(folder)], [evil, elsewhere, shared]);
  });

  it("finds a plain checkout's own, none outside a repository, and won't guess", () => {
    const repo = makeGitRepo();
    assert.deepStrictEqual(gitFoldersOf(repo), [path.join(repo, ".git")]);
    assert.deepStrictEqual(gitFoldersOf(realpathSync.native(makeTempDir())), []);
    const broken = realpathSync.native(makeTempDir());
    writeFileSync(path.join(broken, ".git"), "nonsense");
    assert.throws(() => gitFoldersOf(broken));
  });
});
