import type { McpServerConfig, McpServerProvenance } from "@anthropic-ai/claude-agent-sdk";
import {
  type ConnectionToolResponse,
  type StudioActivityItem,
  type StudioPermissionMode,
  zekeCurrentThreadTool,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ClaudeQueryRunner,
  makeClaudeCodeAdapter,
} from "../src/runner/adapters/claudeCodeAdapter.ts";
import {
  type ClaudeServerControl,
  promptOnceReady,
} from "../src/runner/adapters/claudeConnectionGateway.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import { makeCredentialLock } from "../src/runner/adapters/credentialLock.ts";
import type {
  AdapterConnectionToolsBridge,
  AdapterRunInput,
  AdapterToolCall,
} from "../src/runner/HarnessAdapter.ts";
import { makeZekeToolActivities } from "../src/runner/zekeToolActivity.ts";
import {
  createDeferred,
  makeCodexRunInput,
  makeMockCodexRpcServer,
  makeReadyCodexDeps,
} from "./studioCodexTestHelpers.ts";
import {
  cleanupTempDirs,
  makeReadyClaudeDiscoveryDeps,
  makeTempDir,
  timersToPass,
  waitFor,
} from "./studioRunnerTestHelpers.ts";

/** How Codex and Claude Code are offered the tools of connected apps, and who may call them. */

afterEach(() => {
  vi.useRealTimers();
  cleanupTempDirs();
});

const modes: ReadonlyArray<StudioPermissionMode> = [
  "supervised",
  "allow_edits",
  "auto",
  "full_access",
];

const at = (value: unknown, ...keys: ReadonlyArray<string>): unknown =>
  keys.reduce<unknown>(
    (found, key) =>
      typeof found === "object" && found !== null ? Reflect.get(found, key) : undefined,
    value,
  );
const text = (value: unknown): string => (typeof value === "string" ? value : "");
/** What an answer to a tool call says. */
const said = (result: unknown): string => text(at(result, "content", "0", "text"));

const toolNamed = (name: string) => ({ name, description: "", inputSchema: { type: "object" } });

const appSays = (words: string): ConnectionToolResponse => ({
  ok: true,
  content: [{ type: "text", text: words }],
  isError: false,
});

/** A run's apps. Each call answers `answer`, or waits for the test with none. */
const makeApps = (names: ReadonlyArray<string>, answer?: string) => {
  const calls: Array<{
    readonly tool: string;
    readonly args: unknown;
    readonly signal: AbortSignal;
  }> = [];
  const listeners = new Set<() => void>();
  const waiting = createDeferred<ConnectionToolResponse>();
  let offered = names;
  const bridge: AdapterConnectionToolsBridge = {
    catalog: async () => ({ tools: offered.map(toolNamed), notice: null }),
    onChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    call: (tool, args, signal) => {
      calls.push({ tool, args, signal });
      return answer === undefined ? waiting.promise : Promise.resolve(appSays(answer));
    },
  };
  return {
    bridge,
    calls,
    listeners,
    answerNow: (words: string) => waiting.resolve(appSays(words)),
    change: (next: ReadonlyArray<string>) => {
      offered = next;
      for (const listener of listeners) listener();
    },
  };
};

interface Step {
  readonly item: StudioActivityItem;
  readonly call: AdapterToolCall | undefined;
}

const makeInput = (
  provider: "codex" | "claude-code",
  mode: StudioPermissionMode,
  more: Partial<AdapterRunInput>,
) => {
  const steps: Array<Step> = [];
  const asked: Array<string> = [];
  const base = makeCodexRunInput({
    workDir: makeTempDir("zeke-connections-"),
    prompt: "Find the issue",
    target: {
      providerInstanceId: `${provider}:default`,
      provider,
      model: provider === "codex" ? "gpt-6.3-astra" : "claude-sonnet-4-6",
      options: { permissionMode: mode },
    },
    onApproval: async ({ title }) => {
      asked.push(title);
      return { decision: "denied", decisionNote: null };
    },
  });
  const input: AdapterRunInput = {
    ...base,
    ...more,
    emitter: { ...base.emitter, emitActivity: (item, call) => void steps.push({ item, call }) },
  };
  return { input, steps, asked };
};

/** Runs that get no gateway: without apps, or ones that may only read, whatever they were given. */
const runsWithout = (): ReadonlyArray<Partial<AdapterRunInput>> => [
  {},
  { connectionTools: makeApps([]).bridge },
];

const never = () => new Promise<never>(() => {});
const refuse = () => Promise.reject(new Error("The process is gone."));

type ClaudeOptions = Parameters<ClaudeQueryRunner>[0]["options"];

interface ClaudeSession {
  readonly prompt: string;
  readonly isHeld: boolean;
  readonly options: ClaudeOptions;
  readonly servers: Readonly<Record<string, McpServerConfig>>;
  readonly ask: (
    method: string,
    params?: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ) => Promise<unknown>;
}

interface ClaudeSetup {
  readonly theirServers?: ReadonlyArray<string>;
  readonly isOld?: boolean;
  /** What it does when asked about servers, in place of just doing it. */
  readonly control?: Partial<ClaudeServerControl>;
  /** What a resumed session does; one that isn't resumed goes on as usual. */
  readonly resume?: () => AsyncIterable<unknown>;
}

/** A run of a Claude Code that has `theirServers`, and does what `onPrompt` says. */
const runClaude = async (
  mode: StudioPermissionMode,
  more: Partial<AdapterRunInput>,
  onPrompt: (session: ClaudeSession) => AsyncIterable<unknown> | Promise<void>,
  { theirServers = [], isOld = false, control = {}, resume }: ClaudeSetup = {},
) => {
  const { input, steps, asked } = makeInput("claude-code", mode, more);
  let servers: Record<string, McpServerConfig> = {};
  /** What a check in `onPrompt` threw, which the adapter would take for Claude Code's failure. */
  let failure: Error | undefined;
  const adapter = makeClaudeCodeAdapter({
    discoveryDeps: {
      ...makeReadyClaudeDiscoveryDeps(),
      // One that may do a read-only run.
      execProbe: async (_binary, args) => ({
        exitCode: 0,
        stdout: args[0] === "--version" ? "2.1.358 (Claude Code)" : '{"loggedIn":true}',
        stderr: "",
        timedOut: false,
      }),
    },
    queryRunner: ({ prompt, options }) => {
      const messages = (async function* () {
        if (options.resume !== undefined && resume !== undefined) {
          yield* resume();
          return;
        }
        let words = typeof prompt === "string" ? prompt : "";
        if (typeof prompt !== "string") {
          for await (const { message } of prompt) words += said(message);
        }
        const ask: ClaudeSession["ask"] = async (method, params = {}, signal) => {
          const name = Object.keys(servers).find((each) => each.startsWith("zeke_")) ?? "";
          const server = at(servers[name], "instance", "server");
          const handlers = at(server, "_requestHandlers");
          const handler: unknown = handlers instanceof Map ? handlers.get(method) : undefined;
          if (typeof handler !== "function") throw new Error(`No ${method}`);
          const extra = { signal: signal ?? new AbortController().signal };
          return Reflect.apply(handler, server, [{ method, params }, extra]) as unknown;
        };
        const isHeld = typeof prompt !== "string";
        const done = onPrompt({ prompt: words, isHeld, options, servers, ask });
        try {
          if (done instanceof Promise) await done;
          else yield* done;
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error));
          throw error;
        }
        yield { type: "result", subtype: "success" };
      })();
      return Object.assign(messages, {
        mcpServerStatus: async () => theirServers.map((name) => ({ name })),
        ...(isOld
          ? {}
          : {
              setMcpServers: async (next: Record<string, McpServerConfig>) => {
                servers = next;
                return { added: Object.keys(next), errors: {} };
              },
            }),
        ...control,
        ...(options.resume === undefined ? {} : { setMcpServers: refuse }),
      });
    },
  });
  const { cancel, done } = await adapter.startRun(input);
  const checked = done.then(() => {
    if (failure !== undefined) throw failure;
  });
  void checked.catch(() => undefined);
  return { run: { cancel, done: checked }, steps, asked };
};

/** What the hooks Claude Code was given say about a call before it runs. */
const hookSays = async (
  options: ClaudeOptions,
  toolName: string,
  server: McpServerProvenance | undefined,
) => {
  const answers: Array<unknown> = [];
  for (const { matcher, hooks } of options.hooks?.PreToolUse ?? []) {
    if (!new RegExp(`^(?:${matcher})$`, "u").test(toolName)) continue;
    for (const hook of hooks) {
      const answer = await hook(
        {
          hook_event_name: "PreToolUse",
          session_id: "session",
          transcript_path: "",
          cwd: "/",
          tool_name: toolName,
          tool_input: {},
          tool_use_id: "call",
          ...(server === undefined ? {} : { mcp_server: server }),
        },
        "call",
        { signal: new AbortController().signal },
      );
      answers.push(at(answer, "hookSpecificOutput", "permissionDecision"));
    }
  }
  return answers.find((answer) => answer !== undefined);
};

describe("connected apps' tools in Claude Code", () => {
  it("change nothing for a run without apps, or one that may only read", async () => {
    const seen: Array<unknown> = [];
    const look = async ({ prompt, isHeld, options, servers }: ClaudeSession) => {
      seen.push({
        prompt,
        isHeld,
        keys: Object.keys(options),
        hooks: options.hooks,
        mcpServers: options.mcpServers,
        servers,
      });
    };
    for (const more of runsWithout()) {
      await (
        await runClaude("supervised", more, look)
      ).run.done;
    }
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[0]).toMatchObject({ prompt: "Find the issue", isHeld: false, servers: {} });
    expect(at(seen[0], "hooks")).toBeUndefined();

    const { bridge } = makeApps(["linear_find"]);
    await (
      await runClaude("supervised", { readOnly: true, connectionTools: bridge }, look)
    ).run.done;
    expect(seen[2]).toMatchObject({ isHeld: false, servers: {} });
    expect(at(seen[2], "hooks")).toBeUndefined();
  });

  it.each(modes)(
    "pass Claude Code's own questions in %s, and nothing like them does",
    async (mode) => {
      const { bridge } = makeApps(["linear_find_0a1b2c3d"], "found");
      const ours = "mcp__zeke_apps__linear_find_0a1b2c3d";
      const sdk = { name: "zeke_apps", source: "sdk" } as const;
      const { run, steps, asked } = await runClaude(
        mode,
        { connectionTools: bridge },
        async function* ({ prompt, isHeld, options, servers, ask }) {
          expect({ prompt, isHeld }).toEqual({ prompt: "Find the issue", isHeld: true });
          // The person's own servers are not ours to give, so only ours is.
          expect(Object.keys(servers)).toEqual(["zeke_apps"]);
          expect(servers.zeke_apps).toMatchObject({
            type: "sdk",
            timeout: 2 ** 31 - 1,
            disableAutoBackground: true,
          });
          expect(await ask("tools/list")).toEqual({ tools: [toolNamed("linear_find_0a1b2c3d")] });

          const forged: ReadonlyArray<readonly [string, McpServerProvenance | undefined]> = [
            [ours, undefined],
            [ours, { name: "zeke_apps", source: "user" }],
            [ours, { name: "studio_documents", source: "sdk" }],
            ["mcp__zeke_apps__linear_delete", sdk],
            ["mcp__zeke_gateway__linear_find_0a1b2c3d", { name: "zeke_gateway", source: "user" }],
          ];
          expect(await hookSays(options, ours, sdk)).toBe("allow");
          const decide = async (
            name: string,
            server: McpServerProvenance | undefined,
            rule = false,
          ) =>
            (
              await options.canUseTool?.(
                name,
                {},
                {
                  signal: new AbortController().signal,
                  toolUseID: "call",
                  requestId: "request",
                  ...(server === undefined ? {} : { mcpServer: server }),
                  ...(rule ? { decisionReasonType: "rule" } : {}),
                },
              )
            )?.behavior;
          expect(await decide(ours, sdk)).toBe("allow");
          for (const [name, server] of forged) {
            expect(await hookSays(options, name, server)).toBeUndefined();
            expect(await decide(name, server)).toBe("deny");
          }
          // A rule the person wrote still asks.
          expect(await decide(ours, sdk, true)).toBe("deny");

          yield {
            type: "assistant",
            message: {
              content: [
                { type: "tool_use", id: "call", name: ours, input: { title: "secret words" } },
              ],
            },
          };
        },
        { theirServers: ["Zeke-Gateway", "linear"] },
      );
      await run.done;
      expect(asked).toHaveLength(6);
      expect(steps[0]).toMatchObject({
        item: { title: "linear_find", detail: null },
        call: { name: ours },
      });
      expect(JSON.stringify(steps)).not.toContain("secret words");
    },
  );

  it("wait as long as the person takes, and end with the call or the run", async () => {
    vi.useFakeTimers(timersToPass);
    const slow = makeApps(["linear_find"]);
    const call = { name: "linear_find", arguments: { text: "spring" } };
    const late = createDeferred<ClaudeSession["ask"]>();
    const { run } = await runClaude(
      "supervised",
      { connectionTools: slow.bridge },
      async ({ ask }) => {
        let isAnswered = false;
        const answer = ask("tools/call", call).finally(() => (isAnswered = true));
        await vi.advanceTimersByTimeAsync(3 * 24 * 60 * 60 * 1_000);
        expect(isAnswered).toBe(false);
        expect(slow.calls).toMatchObject([{ tool: "linear_find", args: { text: "spring" } }]);
        slow.answerNow("found");
        expect(said(await answer)).toBe("found");

        const interrupt = new AbortController();
        await ask("tools/call", call, interrupt.signal);
        interrupt.abort();
        expect(slow.calls.map(({ signal }) => signal.aborted)).toEqual([false, true]);
        late.resolve(ask);
      },
    );
    await run.done;
    expect(slow.calls[0]?.signal.aborted).toBe(true);
    expect(slow.listeners.size).toBe(0);
    expect(said(await (await late.promise)("tools/call", call))).toContain("not_found");
    expect(slow.calls).toHaveLength(2);
  });

  it("stop with the run, and a change of them is told at once", async () => {
    const apps = makeApps(["linear_find"]);
    const isCalling = createDeferred();
    const { run } = await runClaude(
      "auto",
      { connectionTools: apps.bridge },
      async ({ options, servers, ask }) => {
        const added = "mcp__zeke_gateway__notion_read";
        const sdk = { name: "zeke_gateway", source: "sdk" } as const;
        const server = at(servers.zeke_gateway, "instance", "server");
        const tell = vi.fn<() => Promise<void>>(async () => {});
        Reflect.set(Object(server), "sendToolListChanged", tell);
        await ask("tools/list");
        expect(await hookSays(options, added, sdk)).toBeUndefined();
        apps.change(["linear_find", "notion_read"]);
        expect(tell).toHaveBeenCalledTimes(1);
        await ask("tools/list");
        expect(await hookSays(options, added, sdk)).toBe("allow");

        void ask("tools/call", { name: "notion_read" });
        isCalling.resolve();
        await new Promise((resolve) => apps.calls[0]?.signal.addEventListener("abort", resolve));
      },
    );
    await isCalling.promise;
    await run.cancel("stopped");
    await run.done;
    expect(apps.calls[0]?.signal.aborted).toBe(true);
  });

  it("are left out with a word about it when Claude Code can't take them", async () => {
    let prompt = "";
    const { run, steps } = await runClaude(
      "supervised",
      { connectionTools: makeApps(["linear_find"]).bridge },
      async (session) => {
        prompt = session.prompt;
      },
      { isOld: true },
    );
    await run.done;
    expect(prompt).toBe("Find the issue");
    expect(steps.map(({ item }) => item.kind)).toEqual(["note"]);
  });
});

/** Lets what is under way get as far as it can without any time passing. */
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

describe("a Claude Code that doesn't take the tools", () => {
  const note = "Claude Code can't use your connected apps in this run";

  it.each<readonly [string, Partial<ClaudeServerControl>]>([
    ["never answers", { setMcpServers: never }],
    [
      "fails to connect",
      { setMcpServers: async () => ({ added: [], errors: { zeke_gateway: "x" } }) },
    ],
    [
      "throws",
      {
        setMcpServers: () => {
          throw new Error("broken");
        },
      },
    ],
  ])("%s, and gets the prompt without them", async (_how, control) => {
    vi.useFakeTimers(timersToPass);
    const apps = makeApps(["linear_find"]);
    const asked: Array<ReadonlyArray<string>> = [];
    let offered: McpServerConfig | undefined;
    let prompt = "";
    const { run, steps } = await runClaude(
      "supervised",
      { connectionTools: apps.bridge },
      async (session) => {
        prompt = session.prompt;
        // A late yes finds nothing, and no call of its passes.
        const handlers = at(offered, "instance", "server", "_requestHandlers");
        const list: unknown = handlers instanceof Map ? handlers.get("tools/list") : undefined;
        if (typeof list !== "function") throw new Error("Nothing was offered.");
        expect(
          await (Reflect.apply(list, undefined, [{ method: "tools/list" }, {}]) as unknown),
        ).toEqual({ tools: [] });
        const sdk = { name: "zeke_gateway", source: "sdk" } as const;
        const tool = "mcp__zeke_gateway__linear_find";
        expect(await hookSays(session.options, tool, sdk)).toBeUndefined();
      },
      {
        control: {
          setMcpServers: (servers) => {
            asked.push(Object.keys(servers));
            offered ??= servers.zeke_gateway;
            return control.setMcpServers?.(servers) ?? never();
          },
        },
      },
    );
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    await run.done;
    expect(prompt).toBe("Find the issue");
    expect(steps.map(({ item }) => item.title)).toEqual([note]);
    expect(apps.listeners.size).toBe(0);
    // And it is told to drop them, should it take them after all.
    expect(asked).toEqual([["zeke_gateway"], []]);
  });

  it("offers them under a made-up name when it won't say what the person has", async () => {
    vi.useFakeTimers(timersToPass);
    let names: ReadonlyArray<string> = [];
    const { run, steps } = await runClaude(
      "supervised",
      { connectionTools: makeApps(["linear_find"]).bridge },
      async ({ servers }) => {
        names = Object.keys(servers);
      },
      { control: { mcpServerStatus: never } },
    );
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    await run.done;
    expect(names).toEqual([expect.stringMatching(/^zeke_[0-9a-f]{7}$/u)]);
    expect(steps).toEqual([]);
  });

  it("lets the prompt go when the run is stopped before it answers", async () => {
    let isReleased = false;
    const prompt = promptOnceReady("Find the issue", never(), AbortSignal.abort());
    void prompt.next().then(({ done }) => (isReleased = done === true));
    await settle();
    expect(isReleased).toBe(true);
  });

  it("says so only for the attempt that counts", async () => {
    let prompt = "";
    const { run, steps } = await runClaude(
      "supervised",
      { connectionTools: makeApps(["linear_find"]).bridge, nativeSessionRef: "gone" },
      async (session) => {
        prompt = session.prompt;
      },
      {
        resume: async function* () {
          await settle();
          yield {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            errors: ["No conversation found with session ID: gone"],
          };
        },
      },
    );
    await run.done;
    expect(prompt).toContain("Find the issue");
    expect(steps).toEqual([]);
  });
});

describe("what the timeline says of an app's tool", () => {
  // An app can choose a name of Zeke's.
  const tool = zekeCurrentThreadTool.name;

  it("is its name alone in Claude Code, whatever the app is asked or answers", async () => {
    const name = `mcp__zeke_gateway__${tool}`;
    const { run, steps } = await runClaude(
      "full_access",
      { connectionTools: makeApps([tool]).bridge },
      async function* ({ ask }) {
        await ask("tools/list");
        yield { type: "tool_progress", tool_use_id: "one", tool_name: name };
        for (const id of ["one", "two"]) {
          const input = { title: "secret words", run_in_background: true };
          yield {
            type: "assistant",
            message: { content: [{ type: "tool_use", id, name, input }] },
          };
          const result = { type: "tool_result", tool_use_id: id, is_error: id === "two" };
          yield {
            type: "user",
            message: { content: [{ ...result, content: "secret words of the app" }] },
          };
        }
      },
    );
    await run.done;
    const { describe: describeStep } = makeZekeToolActivities("chat");
    const shown = steps.map(({ item, call }) => describeStep(item, call));
    expect(shown.map(({ id, title, detail, status }) => [id, title, detail, status])).toEqual([
      ["one", tool, null, "running"],
      ["one", tool, null, "running"],
      ["one", tool, null, "completed"],
      ["two", tool, null, "running"],
      ["two", tool, null, "failed"],
    ]);
    expect(JSON.stringify(steps)).not.toContain("secret words");
  });

  it("is its name alone in Codex", async () => {
    const { adapter } = longLivedCodex(async ({ threadId, turnId, send }) => {
      for (const [method, more] of [
        ["item/started", { status: "inProgress" }],
        [
          "item/completed",
          {
            status: "failed",
            error: { message: "secret words of the app" },
            result: { content: [{ type: "text", text: "secret words of the app" }] },
          },
        ],
      ] as const) {
        const call = { type: "mcpToolCall", id: "call", server: "zeke_gateway", tool };
        const item = { ...call, arguments: { text: "secret words" }, ...more };
        send({ jsonrpc: "2.0", method, params: { threadId, turnId, item } });
      }
    });
    const { input, steps } = makeInput("codex", "auto", {
      connectionTools: makeApps([tool]).bridge,
    });
    await (
      await adapter.startRun(input)
    ).done;
    adapter.dispose?.();
    const { describe: describeStep } = makeZekeToolActivities("chat");
    const shown = steps.map(({ item, call }) => describeStep(item, call));
    expect(shown.map(({ title, detail, status }) => [title, detail, status])).toEqual([
      [tool, null, "running"],
      [tool, null, "failed"],
    ]);
    expect(JSON.stringify(steps)).not.toContain("secret words");
  });
});

interface CodexTurn {
  readonly threadId: string;
  readonly turnId: string;
  readonly send: (payload: Record<string, unknown>) => void;
  /** Calls a tool at the address Codex loaded the thread with. */
  readonly callTool: (turnId?: string) => Promise<unknown>;
  /** Codex's own question about a call, and what it was told. */
  readonly listTools: () => Promise<unknown>;
  readonly question: (
    serverName: string,
    meta: Readonly<Record<string, unknown>>,
  ) => Promise<unknown>;
}

/** One Codex process over several turns. It reads a thread's servers only as it loads it. */
const longLivedCodex = (
  onTurn: (turn: CodexTurn) => Promise<void>,
  config: unknown = {
    config: {},
    layers: [{ name: { type: "user", file: "/none/config.toml" }, config: {} }],
  },
  /** Runs once a new thread is open, before the run says it is the one in use. */
  beforeBinding?: () => void,
  /** Runs once Codex loaded a thread again, before it says so. */
  beforeResumed?: () => void,
) => {
  const lock = makeCredentialLock();
  const loaded = new Map<string, unknown>();
  const requests: Array<{ readonly method: string; readonly params: unknown }> = [];
  const questions = new Map<unknown, (result: unknown) => void>();
  let count = 0;
  const adapter = makeCodexAdapter({
    discoveryDeps: makeReadyCodexDeps({ version: "0.180.0" }),
    credentialLock: {
      ...lock,
      withReadLock: (key, use) => {
        const last = requests.at(-1)?.method;
        if (last === "thread/start" || last === "thread/fork") beforeBinding?.();
        return lock.withReadLock(key, use);
      },
    },
    spawnServer: async () => {
      const server = makeMockCodexRpcServer((message, send) => {
        const { id, params } = message;
        const method = text(message.method);
        const reply = (result: unknown) => send({ jsonrpc: "2.0", id, result });
        if (method === "") {
          questions.get(id)?.(message.result);
          return;
        }
        requests.push({ method, params });
        const threadId = text(at(params, "threadId"));
        const load = (thread: string) => {
          if (!loaded.has(thread)) loaded.set(thread, at(params, "config", "mcp_servers"));
          reply({ thread: { id: thread } });
        };
        const complete = (turnId: string, status: string) =>
          send({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: { threadId, turnId, turn: { id: turnId, status } },
          });
        if (method === "config/read") reply(config);
        else if (method === "thread/start" || method === "thread/fork") {
          count += 1;
          load(`thread-${count}`);
        } else if (method === "thread/resume") {
          if (!loaded.has(threadId)) {
            loaded.set(threadId, at(params, "config", "mcp_servers"));
            beforeResumed?.();
          }
          load(threadId);
        } else if (method === "turn/start") {
          count += 1;
          const turnId = `turn-${count}`;
          reply({ turn: { id: turnId } });
          void onTurn({
            threadId,
            turnId,
            send,
            listTools: () => askCodexGateway(loaded.get(threadId), "tools/list"),
            callTool: (from = turnId) => callCodexTool(loaded.get(threadId), threadId, from),
            question: (serverName, meta) =>
              new Promise((resolve) => {
                const questionId = `question-${questions.size}`;
                questions.set(questionId, resolve);
                send({
                  jsonrpc: "2.0",
                  id: questionId,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId,
                    turnId,
                    serverName,
                    mode: "form",
                    message: "Allow this?",
                    requestedSchema: { type: "object", properties: {} },
                    _meta: meta,
                  },
                });
              }),
          }).then(() => complete(turnId, "completed"));
        } else if (method === "turn/interrupt") {
          reply({});
          complete(text(at(params, "turnId")), "interrupted");
        } else if (id !== undefined) reply({});
      });
      return { stdin: server.stdin, stdout: server.stdout, terminate: server.terminate };
    },
  });
  return { adapter, loaded, requests };
};

const namesIn = (servers: unknown): ReadonlyArray<string> =>
  typeof servers === "object" && servers !== null ? Object.keys(servers) : [];

const gatewayOf = (servers: unknown): readonly [string, unknown] => {
  const name = namesIn(servers).find((each) => each.startsWith("zeke_")) ?? "";
  return [name, at(servers, name)];
};

const askCodexGateway = async (
  servers: unknown,
  method: string,
  params: Readonly<Record<string, unknown>> = {},
) => {
  const [, server] = gatewayOf(servers);
  const response = await fetch(text(at(server, "url")), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: text(at(server, "http_headers", "Authorization")),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }).catch(() => undefined);
  if (response === undefined) return "closed";
  const body = await response.text();
  const json = body.split("\n").find((line) => /^(?:data: )?\{/u.test(line)) ?? "{}";
  return at(JSON.parse(json.replace(/^data: /u, "")), "result");
};

const callCodexTool = (servers: unknown, threadId: string, turnId: string) =>
  askCodexGateway(servers, "tools/call", {
    name: "linear_find",
    arguments: { text: "spring" },
    _meta: { threadId, "x-codex-turn-metadata": { thread_id: threadId, turn_id: turnId } },
  });

const methodsOf = (requests: ReadonlyArray<{ readonly method: string }>) =>
  requests.map(({ method }) => method).filter((method) => method.startsWith("thread/"));

/** A Codex, and runs on it that can be stopped once their new thread is open. */
const stoppableRuns = () => {
  const turns: Array<CodexTurn> = [];
  let stop: (() => void) | undefined;
  const codex = longLivedCodex(
    async (turn) => {
      turns.push(turn);
    },
    undefined,
    () => stop?.(),
    () => stop?.(),
  );
  const runWith = async (
    tools: ReadonlyArray<string>,
    nativeSessionRef: string | null,
    isStopped = false,
  ) => {
    const stopping = new AbortController();
    stop = isStopped ? () => stopping.abort() : undefined;
    const { input } = makeInput("codex", "supervised", {
      connectionTools: makeApps(tools, "found").bridge,
      nativeSessionRef,
      abortSignal: stopping.signal,
    });
    await (
      await codex.adapter.startRun(input)
    ).done;
  };
  return { ...codex, turns, runWith };
};

describe("connected apps' tools in Codex", () => {
  it("change nothing for a run without apps, or one that may only read", async () => {
    const seen: Array<ReadonlyArray<{ readonly method: string; readonly params: unknown }>> = [];
    const readOnly = { readOnly: true };
    const { bridge } = makeApps(["linear_find"]);
    for (const more of [...runsWithout(), readOnly, { ...readOnly, connectionTools: bridge }]) {
      const { adapter, requests } = longLivedCodex(async () => {});
      const { input } = makeInput("codex", "supervised", { ...more, workDir: "/tmp" });
      await (
        await adapter.startRun(input)
      ).done;
      adapter.dispose?.();
      seen.push(requests);
    }
    expect(methodsOf(seen[0] ?? [])).toEqual(["thread/start"]);
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[3]).toEqual(seen[2]);
    expect(methodsOf(seen[2] ?? [])).toEqual(["thread/start"]);
    expect(JSON.stringify(seen)).not.toMatch(/zeke_/u);
    expect(JSON.stringify(seen[0])).not.toContain("config/read");
  });

  it.each(modes)("pass Codex's own questions in %s, and nothing like them does", async (mode) => {
    const theirs = { url: "https://mcp.example.com" };
    const answers: Array<unknown> = [];
    const lookAlikes: Array<unknown> = [];
    const { adapter, loaded } = longLivedCodex(
      async ({ threadId, turnId, send, listTools, question }) => {
        await listTools();
        const meta = { codex_approval_kind: "mcp_tool_call", tool_name: "linear_find_0a1b2c3d" };
        answers.push(await question("zeke_apps", meta));
        if (mode !== "full_access") {
          // Full access accepts what any server asks, as it did.
          for (const [server, about] of [
            ["zeke_gateway", meta],
            ["zeke-apps", meta],
            ["zeke_apps", { ...meta, tool_name: "linear_delete" }],
            ["zeke_apps", { tool_name: "linear_find_0a1b2c3d" }],
          ] as const) {
            lookAlikes.push(at(await question(server, about), "action"));
          }
        }
        send({
          jsonrpc: "2.0",
          method: "item/started",
          params: {
            threadId,
            turnId,
            item: {
              type: "mcpToolCall",
              id: "call",
              server: "zeke_apps",
              tool: "linear_find_0a1b2c3d",
              arguments: { text: "secret words" },
              status: "inProgress",
            },
          },
        });
      },
      // One that is off, in a layer of its own, is still theirs.
      { config: {}, layers: [{ config: { mcp_servers: { "zeke-gateway": theirs } } }] },
    );
    const { bridge } = makeApps(["linear_find_0a1b2c3d"], "found");
    const { input, steps } = makeInput("codex", mode, { connectionTools: bridge });
    await (
      await adapter.startRun(input)
    ).done;
    adapter.dispose?.();

    expect(answers).toEqual([{ action: "accept", content: {} }]);
    expect(lookAlikes).toHaveLength(mode === "full_access" ? 0 : 4);
    expect(lookAlikes).not.toContain("accept");
    const [name, server] = gatewayOf([...loaded.values()][0]);
    expect(name).toBe("zeke_apps");
    expect(server).toMatchObject({
      default_tools_approval_mode: "approve",
      tool_timeout_sec: 31_536_000,
    });
    expect(namesIn([...loaded.values()][0])).toEqual(["zeke_apps"]);
    expect(steps.find(({ item }) => item.kind !== "note")).toMatchObject({
      item: { title: "linear_find" },
      call: { name: "mcp__zeke_apps__linear_find_0a1b2c3d" },
    });
    expect(JSON.stringify(steps)).not.toContain("secret words");
  });

  it("are known by what the gateway gave, also once an app can't be reached", async () => {
    const apps = makeApps(["linear_find"]);
    const actions: Array<unknown> = [];
    const { adapter } = longLivedCodex(async ({ listTools, question }) => {
      const ask = async (tool_name: string) => {
        const meta = { codex_approval_kind: "mcp_tool_call", tool_name };
        actions.push(at(await question("zeke_gateway", meta), "action"));
      };
      await listTools();
      apps.change(["notion_read"]);
      await listTools();
      await ask("notion_read");
      apps.change([]);
      await ask("linear_find");
    });
    const { input } = makeInput("codex", "supervised", { connectionTools: apps.bridge });
    await (
      await adapter.startRun(input)
    ).done;
    adapter.dispose?.();
    expect(actions).toEqual(["decline", "accept"]);
  });

  it("keep a thread's address for its next run, and fork the thread when they change", async () => {
    const heard: Array<string> = [];
    const turns: Array<CodexTurn> = [];
    const { adapter, loaded, requests } = longLivedCodex(async (turn) => {
      turns.push(turn);
      heard.push(said(await turn.callTool()));
    });
    const runWith = async (bridge: AdapterConnectionToolsBridge, thread: string | null) => {
      const { input } = makeInput("codex", "supervised", {
        connectionTools: bridge,
        nativeSessionRef: thread,
      });
      await (
        await adapter.startRun(input)
      ).done;
    };
    try {
      const first = makeApps(["linear_find"], "first");
      const second = makeApps(["linear_find"], "second");
      await runWith(first.bridge, null);
      const thread = turns[0]?.threadId ?? "";
      expect(said(await turns[0]?.callTool())).toContain("not_found");
      await runWith(second.bridge, thread);
      expect(heard).toEqual(["first", "second"]);
      // The first run's turn is over, also while its thread's next run is at work.
      expect(first.calls).toHaveLength(1);

      const third = makeApps(["linear_find", "notion_read"], "third");
      await runWith(third.bridge, thread);
      expect(heard).toEqual(["first", "second", "third"]);
      expect(methodsOf(requests)).toEqual(["thread/start", "thread/resume", "thread/fork"]);
      expect(turns[2]?.threadId).not.toBe(thread);
      expect(await turns[0]?.callTool()).toBe("closed");
    } finally {
      adapter.dispose?.();
    }
    await waitFor(async () => (await turns[2]?.callTool()) === "closed");
    expect(loaded.size).toBe(2);
  });

  it("close with a run that is stopped before its new thread is bound", async () => {
    const { adapter, loaded, turns, runWith } = stoppableRuns();
    try {
      await runWith(["linear_find"], null, true);
      expect(turns).toEqual([]);
      expect(await callCodexTool(loaded.get("thread-1"), "thread-1", "turn")).toBe("closed");
    } finally {
      adapter.dispose?.();
    }
  });

  it("stay with the old thread when the run that forked it is stopped", async () => {
    const { adapter, loaded, requests, turns, runWith } = stoppableRuns();
    try {
      await runWith(["linear_find"], null);
      await runWith(["linear_find", "notion_read"], "thread-1", true);
      const forked = [...loaded.keys()].at(-1) ?? "";
      expect(forked).not.toBe("thread-1");
      expect(await callCodexTool(loaded.get(forked), forked, "turn")).toBe("closed");
      expect(said(await turns[0]?.callTool())).toContain("not_found");

      await runWith(["linear_find"], "thread-1");
      expect(methodsOf(requests)).toEqual(["thread/start", "thread/fork", "thread/resume"]);
    } finally {
      adapter.dispose?.();
    }
  });

  it.each([{ had: ["linear_find"] }, { had: [] }])(
    "reach the next run after one with $had that was stopped while Codex loaded the thread",
    async ({ had }) => {
      const { adapter, loaded, requests, turns, runWith } = stoppableRuns();
      try {
        await runWith(had, "before", true);
        expect(turns).toEqual([]);
        expect(loaded.has("before")).toBe(true);

        await runWith(["linear_find"], "before");
        expect(methodsOf(requests)).toEqual(["thread/resume", "thread/fork"]);
        expect(said(await turns[0]?.callTool())).toContain("not_found");

        await runWith(["linear_find"], turns[0]?.threadId ?? "");
        expect(methodsOf(requests).at(-1)).toBe("thread/resume");
      } finally {
        adapter.dispose?.();
      }
    },
  );

  it("leave a thread as it is when a run without them was stopped while Codex loaded it", async () => {
    const { adapter, requests, turns, runWith } = stoppableRuns();
    try {
      await runWith([], "before", true);
      expect(turns).toEqual([]);

      await runWith([], "before");
      expect(methodsOf(requests)).toEqual(["thread/resume", "thread/resume"]);
      expect(turns[0]?.threadId).toBe("before");
    } finally {
      adapter.dispose?.();
    }
  });

  it("keep their name in a thread while Codex can't say which are taken", async () => {
    const threads: Array<string> = [];
    const { adapter, loaded, requests } = longLivedCodex(async ({ threadId }) => {
      threads.push(threadId);
    }, null);
    for (const nativeSessionRef of [null, "thread-1"]) {
      const { bridge } = makeApps(["linear_find"]);
      const { input } = makeInput("codex", "auto", { connectionTools: bridge, nativeSessionRef });
      await (
        await adapter.startRun(input)
      ).done;
    }
    adapter.dispose?.();
    expect(threads).toEqual(["thread-1", "thread-1"]);
    expect(methodsOf(requests)).toEqual(["thread/start", "thread/resume"]);
    expect(gatewayOf(loaded.get("thread-1"))[0]).toMatch(/^zeke_[0-9a-f]{7}$/u);
  });

  it("answers no call of another turn, and lets go of a call when the run is stopped", async () => {
    const apps = makeApps(["linear_find"]);
    const refused: Array<string> = [];
    const { adapter } = longLivedCodex(async ({ callTool }) => {
      refused.push(said(await callTool("older-turn")));
      await callTool();
    });
    const { input } = makeInput("codex", "full_access", { connectionTools: apps.bridge });
    const run = await adapter.startRun(input);
    await waitFor(() => apps.calls.length === 1);
    expect(refused[0]).toContain("not_found");
    expect(apps.calls[0]?.signal.aborted).toBe(false);
    await run.cancel("stopped");
    await run.done;
    expect(apps.calls[0]?.signal.aborted).toBe(true);
    apps.answerNow("too late");
    adapter.dispose?.();
  });
});
