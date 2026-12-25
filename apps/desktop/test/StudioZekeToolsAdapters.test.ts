import {
  type StudioProvider,
  studioDocumentToolSchemas,
  zekeAskUserTool,
  zekeCurrentThreadTool,
  zekeSendMessageTool,
  zekeToolDefinitions,
} from "@zeke/shared";
import { Schema } from "effect";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { makeClaudeCodeAdapter } from "../src/runner/adapters/claudeCodeAdapter.ts";
import { makeCodexAdapter } from "../src/runner/adapters/codexAdapter.ts";
import { codexToolCallRefusal } from "../src/runner/adapters/codexRouting.ts";
import {
  listStudioTools,
  openCodeStudioToolNames,
  studioDocumentMcpServerName,
} from "../src/runner/adapters/documentOpsTools.ts";
import { makeOpenCodeAdapter } from "../src/runner/adapters/opencodeAdapter.ts";
import {
  buildOpenCodeConfigContent,
  buildOpenCodePermissionRuleset,
} from "../src/runner/adapters/opencodeProtocol.ts";
import { makePiAdapter } from "../src/runner/adapters/piAdapter.ts";
import { zekeStudioMcpTokenEnv, zekeStudioMcpUrlEnv } from "../src/runner/adapters/piExtension.ts";
import { startStudioDocumentMcpHttpServer } from "../src/runner/adapters/studioDocumentMcpHttp.ts";
import type {
  AdapterRunInput,
  AdapterZekeToolsBridge,
  HarnessAdapter,
} from "../src/runner/HarnessAdapter.ts";
import {
  makeAntigravityRunInput,
  makeReadyAntigravityDeps,
  makeStandardMockAcpServer,
} from "./studioAntigravityTestHelpers.ts";
import {
  createDeferred,
  makeMockCodexRpcServer,
  makeReadyCodexDeps,
} from "./studioCodexTestHelpers.ts";
import {
  cleanupTempDirs,
  makeReadyClaudeDiscoveryDeps,
  makeTempDir,
  waitFor,
} from "./studioRunnerTestHelpers.ts";

/**
 * Every harness offers the Zeke tools beside the document tools, and hands a call
 * to the run's own bridge, in a new session and in one it resumes.
 */

afterEach(cleanupTempDirs);

const tool = zekeCurrentThreadTool.name;
const allTools = [...studioDocumentToolSchemas, ...zekeToolDefinitions].map(({ name }) => name);

/** What a harness saw of its tools, and what a call to one answered. */
interface Seen {
  names: ReadonlyArray<string>;
  answer: string;
  /** What it calls; `zeke_current_thread` unless given. */
  readonly call?: ToolCall;
}
interface ToolCall {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}
const plainCall: ToolCall = { name: tool, arguments: {} };
/** A question laid out as an agent sends it, nested as deep as arguments get. */
const askCall: ToolCall = {
  name: zekeAskUserTool.name,
  arguments: {
    layout: {
      root: "card",
      elements: {
        card: { type: "Stack", children: ["who"] },
        who: {
          type: "Choice",
          props: { id: "who", label: "Who first?", options: ["Small teams", { label: "Banks" }] },
        },
      },
    },
    onlyPerson: true,
  },
};

/** A message as an agent sends it: words with quotes, lines and a link, which must arrive unchanged. */
const sendCall: ToolCall = {
  name: zekeSendMessageTool.name,
  arguments: {
    thread: "zeke-desktop://studio/threads/00000000-0000-4000-8000-00000000000a",
    message: 'The page is called "Spring".\nPlease leave the old one alone — it stays.',
    askedFor: "Tell the website thread",
    questionId: "question-1",
    replyTo: "message-1",
    repeat: 2,
  },
};

const Listed = Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) });
const McpAnswer = Schema.Struct({
  content: Schema.Array(Schema.Struct({ text: Schema.String })),
  isError: Schema.Boolean,
});

interface CallOptions {
  readonly mustAnswer?: boolean;
  readonly meta?: Readonly<Record<string, unknown>>;
}

const tryMcpTools = async (
  seen: Seen,
  send: (method: string, params: Readonly<Record<string, unknown>>) => Promise<unknown>,
  { mustAnswer = true, meta }: CallOptions = {},
) => {
  const listed = Schema.decodeUnknownSync(Listed)(await send("tools/list", {}));
  seen.names = listed.tools.map(({ name }) => name);
  const params = { ...(seen.call ?? plainCall), ...(meta === undefined ? {} : { _meta: meta }) };
  const answer = Schema.decodeUnknownSync(McpAnswer)(await send("tools/call", params));
  if (mustAnswer) expect(answer.isError).toBe(false);
  seen.answer = answer.content[0]?.text ?? "";
};

const tryHttpTools = (seen: Seen, url: string, authorization: string, options: CallOptions = {}) =>
  tryMcpTools(
    seen,
    async (method, params) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authorization },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const body: unknown = await response.json();
      return Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Unknown }))(body).result;
    },
    options,
  );

/** What Codex 0.180 says of the turn a call is from; older versions name only the turn. */
const codexMeta = (threadId: string, turnId: string) => ({
  threadId,
  "x-codex-turn-metadata": { thread_id: threadId, turn_id: turnId },
});

const at = (value: unknown, ...keys: ReadonlyArray<string>): unknown =>
  keys.reduce<unknown>(
    (found, key) =>
      typeof found === "object" && found !== null ? Reflect.get(found, key) : undefined,
    value,
  );
const text = (value: unknown): string => (typeof value === "string" ? value : "");

const claude = (seen: Seen): HarnessAdapter =>
  makeClaudeCodeAdapter({
    discoveryDeps: makeReadyClaudeDiscoveryDeps(),
    queryRunner: ({ options }) =>
      (async function* () {
        const server: unknown = at(
          options.mcpServers,
          studioDocumentMcpServerName,
          "instance",
          "server",
        );
        const handlers = at(server, "_requestHandlers");
        await tryMcpTools(seen, async (method, params) => {
          const handler: unknown = handlers instanceof Map ? handlers.get(method) : undefined;
          if (typeof handler !== "function") throw new Error(`No ${method}`);
          return Reflect.apply(handler, server, [{ method, params }]) as unknown;
        });
        yield { type: "system", subtype: "init", session_id: options.resume ?? "session" };
        yield { type: "result", subtype: "success" };
      })(),
  });

const codex = (seen: Seen): HarnessAdapter =>
  makeCodexAdapter({
    discoveryDeps: makeReadyCodexDeps(),
    spawnServer: async () => {
      const ids = { threadId: "thread", turnId: "turn" };
      let useTools: (() => Promise<void>) | undefined;
      const server = makeMockCodexRpcServer((message, send) => {
        const reply = (result: unknown) => send({ jsonrpc: "2.0", id: message.id, result });
        const finish = () =>
          send({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: { ...ids, turn: { id: ids.turnId, status: "completed" } },
          });
        switch (message.method) {
          case "thread/start": {
            const offered = at(message.params, "dynamicTools");
            seen.names = Array.isArray(offered)
              ? offered.map((each) => text(at(each, "name")))
              : [];
            reply({ thread: { id: ids.threadId } });
            return;
          }
          case "thread/resume": {
            const mcp = at(message.params, "config", "mcp_servers", studioDocumentMcpServerName);
            const authorization = text(at(mcp, "http_headers", "Authorization"));
            useTools = () =>
              tryHttpTools(seen, text(at(mcp, "url")), authorization, {
                meta: codexMeta(text(at(message.params, "threadId")), ids.turnId),
              });
            reply({ thread: { id: ids.threadId } });
            return;
          }
          case "turn/start":
            reply({ turn: { id: ids.turnId } });
            if (useTools !== undefined) {
              void useTools().finally(finish);
              return;
            }
            send({
              jsonrpc: "2.0",
              id: "call",
              method: "item/tool/call",
              params: {
                ...ids,
                tool: (seen.call ?? plainCall).name,
                arguments: (seen.call ?? plainCall).arguments,
              },
            });
            return;
          default:
            if (message.id === "call") {
              const [item] = [at(message.result, "contentItems")].flat();
              seen.answer = text(at(item, "text"));
              finish();
            } else if (message.id !== undefined) {
              reply({});
            }
        }
      });
      return { stdin: server.stdin, stdout: server.stdout, terminate: server.terminate };
    },
  });

const antigravity = (seen: Seen): HarnessAdapter =>
  makeAntigravityAdapter({
    discoveryDeps: makeReadyAntigravityDeps(),
    spawnAcp: async () => {
      let used = Promise.resolve();
      const server = makeStandardMockAcpServer({
        onMethod: (message, send) => {
          if (message.method !== "session/new" && message.method !== "session/resume") return false;
          const [mcp] = [at(message.params, "mcpServers")].flat();
          const [header] = [at(mcp, "headers")].flat();
          used = tryHttpTools(seen, text(at(mcp, "url")), text(at(header, "value")));
          send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "session" } });
          return true;
        },
        onPrompt: (message, send) =>
          void used.finally(() =>
            send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }),
          ),
      });
      return { stdin: server.stdin, stdout: server.stdout, terminate: server.terminate };
    },
  });

const openCodeModel = {
  id: "anthropic/claude-opus-4-6",
  label: "Claude Opus 4.6",
  description: null,
  supportsEffort: false,
};
const openCodeInventory = async () => ({
  models: [openCodeModel],
  variantsByModel: new Map<string, ReadonlyArray<string>>(),
  connectedProviders: ["anthropic"],
  authenticated: true,
});
const openCodeDeps = (version: string) => ({
  findBinary: () => "/usr/local/bin/opencode",
  resolvedPath: () => "/usr/local/bin",
  execProbe: async () => ({ exitCode: 0, stdout: `${version}\n`, stderr: "", timedOut: false }),
});

/** Its config is all OpenCode 1 is given, before it opens or resumes a session. */
const openCode = (seen: Seen): HarnessAdapter =>
  makeOpenCodeAdapter({
    discoveryDeps: openCodeDeps("1.18.3"),
    probeV1Inventory: openCodeInventory,
    spawnServer: async ({ configContent }) => {
      const mcp = at(JSON.parse(configContent), "mcp", studioDocumentMcpServerName);
      await tryHttpTools(seen, text(at(mcp, "url")), text(at(mcp, "headers", "Authorization")));
      throw new Error("That was all this test needed.");
    },
  });

/** OpenCode 2 gets the tools for the run's folder, before it opens or resumes a session. */
const openCode2 = (seen: Seen): HarnessAdapter =>
  makeOpenCodeAdapter({
    discoveryDeps: openCodeDeps("2.2.6"),
    probeV2Inventory: openCodeInventory,
    spawnServer: async ({ password }) => {
      const mcpRoute = `/api/experimental/mcp/${studioDocumentMcpServerName}`;
      let baseUrl = "";
      const server = createServer((request, response) => {
        void (async () => {
          const { pathname } = new URL(request.url ?? "/", baseUrl);
          if (pathname === "/api/info") {
            response.writeHead(200, { "Content-Type": "application/json" });
            const paths = { tmp: "/tmp" };
            const info = { version: "2.2.6", pid: 4242, hostname: "localhost", paths };
            response.end(JSON.stringify({ ...info, urls: [baseUrl] }));
            return;
          }
          if (pathname === mcpRoute && request.method === "PUT") {
            let body = "";
            for await (const chunk of request) body += String(chunk);
            const config = at(JSON.parse(body), "config");
            const authorization = text(at(config, "headers", "Authorization"));
            await tryHttpTools(seen, text(at(config, "url")), authorization);
          }
          response.writeHead(pathname.startsWith(mcpRoute) ? 204 : 404).end();
        })();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      baseUrl = `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}`;
      const terminate = async () => {
        server.closeAllConnections();
        server.close();
      };
      return { baseUrl, password, terminate };
    },
  });

/** Pi's extension reads the tools as it loads, whichever session file Pi was given. */
const pi = (seen: Seen): HarnessAdapter =>
  makePiAdapter({
    discoveryDeps: {
      findBinary: () => "/usr/local/bin/pi",
      resolvedPath: () => "/usr/local/bin",
      execProbe: async () => ({ exitCode: 0, stdout: "0.87.1\n", stderr: "", timedOut: false }),
    },
    probeInventory: async () => ({
      models: [{ id: "default", label: "Pi", description: null, supportsEffort: false }],
      rawModels: [],
      activeModelSlug: null,
      authenticated: true,
    }),
    spawnPi: async ({ extraEnv }) => {
      const url = extraEnv[zekeStudioMcpUrlEnv] ?? "";
      await tryHttpTools(seen, url, `Bearer ${extraEnv[zekeStudioMcpTokenEnv] ?? ""}`);
      throw new Error("That was all this test needed.");
    },
  });

const harnesses: ReadonlyArray<
  readonly [string, StudioProvider, string, (seen: Seen) => HarnessAdapter]
> = [
  ["Claude Code", "claude-code", "claude-sonnet-4-6", claude],
  ["Codex", "codex", "gpt-6.3-astra", codex],
  ["Antigravity", "antigravity", "gemini-3.1-pro", antigravity],
  ["OpenCode 1", "opencode", openCodeModel.id, openCode],
  ["OpenCode 2", "opencode", openCodeModel.id, openCode2],
  ["Pi", "pi", "default", pi],
];

const refuse = async () => ({ ok: false, error: "not_found", message: "unused" }) as const;
const documentOps = {
  create: refuse,
  read: refuse,
  patch: refuse,
  export: refuse,
  historyList: refuse,
  historyRestore: refuse,
  execute: refuse,
};

const isStudio = (name: string) => name.startsWith("studio_documents");

describe("the tools every harness lists", () => {
  it("are the document tools as they were, then the Zeke tools", () => {
    const documents = studioDocumentToolSchemas.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
    expect(listStudioTools({ documentOps })).toEqual(documents);
    const zekeTools = { definitions: zekeToolDefinitions, execute: refuse };
    expect(listStudioTools({ documentOps, zekeTools })).toEqual([
      ...documents,
      ...zekeToolDefinitions,
    ]);
  });

  it("are let through OpenCode by their exact names, never by a prefix", () => {
    const zekeTools = { definitions: zekeToolDefinitions, execute: refuse };
    const studioToolNames = openCodeStudioToolNames({ documentOps, zekeTools });
    expect(studioToolNames).toEqual(allTools.map((name) => `studio_documents_${name}`));
    const rules = buildOpenCodePermissionRuleset(studioToolNames);
    expect(rules.filter(({ permission }) => isStudio(permission))).toEqual(
      studioToolNames.map((permission) => ({ permission, pattern: "*", action: "allow" })),
    );
    const permission = at(
      JSON.parse(buildOpenCodeConfigContent({ studioToolNames })),
      "permission",
    );
    expect(Object.entries(permission ?? {}).filter(([name]) => isStudio(name))).toEqual(
      studioToolNames.map((name) => [name, "allow"]),
    );
  });
});

/**
 * One Codex process over several turns. Like the real one it reads a thread's MCP
 * config only as it loads the thread, and keeps the thread loaded between turns.
 */
const longLivedCodex = (
  onTurn: (callTool: () => Promise<string>, turnId: string) => Promise<void>,
) => {
  const loaded = new Map<string, { readonly url: string; readonly authorization: string }>();
  let turns = 0;
  const approvalModes: Array<unknown> = [];
  const adapter = makeCodexAdapter({
    discoveryDeps: makeReadyCodexDeps(),
    spawnServer: async () => {
      const server = makeMockCodexRpcServer((message, send) => {
        const reply = (result: unknown) => send({ jsonrpc: "2.0", id: message.id, result });
        const threadId = text(at(message.params, "threadId"));
        const completed = (turnId: string, status: string) =>
          send({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: { threadId, turnId, turn: { id: turnId, status } },
          });
        if (message.method === "thread/resume") {
          const mcp = at(message.params, "config", "mcp_servers", studioDocumentMcpServerName);
          approvalModes.push(at(mcp, "default_tools_approval_mode"));
          if (!loaded.has(threadId)) {
            const authorization = text(at(mcp, "http_headers", "Authorization"));
            loaded.set(threadId, { url: text(at(mcp, "url")), authorization });
          }
          reply({ thread: { id: threadId } });
        } else if (message.method === "turn/start") {
          turns += 1;
          const turnId = `turn-${turns}`;
          reply({ turn: { id: turnId } });
          const meta = codexMeta(threadId, turnId);
          void onTurn(() => callOver(loaded.get(threadId)!, meta), turnId).then(() =>
            completed(turnId, "completed"),
          );
        } else if (message.method === "turn/interrupt") {
          reply({});
          completed(text(at(message.params, "turnId")), "interrupted");
        } else if (message.id !== undefined) {
          reply({});
        }
      });
      return { stdin: server.stdin, stdout: server.stdout, terminate: server.terminate };
    },
  });
  return { adapter, loaded, approvalModes };
};

/** What one call over a thread's connection answers, or `closed` when nobody is there. */
const callOver = async (
  server: { readonly url: string; readonly authorization: string },
  meta?: Readonly<Record<string, unknown>>,
) => {
  const seen: Seen = { names: [], answer: "" };
  return tryHttpTools(seen, server.url, server.authorization, {
    mustAnswer: false,
    ...(meta === undefined ? {} : { meta }),
  }).then(
    () => seen.answer,
    () => "closed",
  );
};

const startCodexRun = (
  adapter: HarnessAdapter,
  runId: string,
  execute: AdapterZekeToolsBridge["execute"],
  threadId = "old-thread",
) =>
  adapter.startRun({
    ...makeAntigravityRunInput({
      runId,
      workDir: makeTempDir("zeke-tools-turns-"),
      target: {
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-6.3-astra",
        options: { permissionMode: "supervised" },
      },
      nativeSessionRef: threadId,
      providerSessionId: "provider-session",
    }),
    documentOps,
    zekeTools: { definitions: zekeToolDefinitions, execute },
  });
const answering = (runId: string) => async () => ({ ok: true, data: { runId } }) as const;

describe("a Codex thread resumed turn after turn in one Codex process", () => {
  it("keeps its tools, each call answered for the run at work and none in between", async () => {
    const answers: Array<string> = [];
    const { adapter, loaded, approvalModes } = longLivedCodex(async (callTool) => {
      answers.push(await callTool());
    });
    for (const runId of ["one", "two", "three"]) {
      await (
        await startCodexRun(adapter, runId, answering(runId))
      ).done;
      expect(JSON.parse(answers.at(-1) ?? "")).toEqual({ ok: true, data: { runId } });
      expect(
        JSON.parse(await callOver(loaded.get("old-thread")!, codexMeta("old-thread", "turn-1"))),
      ).toMatchObject({
        ok: false,
        error: "not_found",
      });
    }
    await (
      await startCodexRun(adapter, "other", answering("other"), "other-thread")
    ).done;
    expect(answers).toHaveLength(4);
    expect(loaded.get("other-thread")!.url).not.toBe(loaded.get("old-thread")!.url);
    expect(loaded.get("other-thread")!.authorization).not.toBe(
      loaded.get("old-thread")!.authorization,
    );
    expect(approvalModes).toEqual(["approve", "approve", "approve", "approve"]);

    adapter.dispose?.();
    for (const server of loaded.values()) {
      await waitFor(async () => (await callOver(server)) === "closed");
    }
  });

  it("refuses a stopped run's late call, and answers the next run's", async () => {
    const answers: Array<string> = [];
    let stop: (() => Promise<void>) | undefined;
    const { adapter } = longLivedCodex(async (callTool) => {
      if (stop !== undefined) {
        await stop();
        stop = undefined;
      }
      answers.push(await callTool());
    });
    const execute = vi.fn<AdapterZekeToolsBridge["execute"]>(answering("stopped"));
    const started = createDeferred();
    stop = async () => {
      await started.promise;
      void stopped.cancel("stopped");
    };
    const stopped = await startCodexRun(adapter, "stopped", execute);
    started.resolve();
    await stopped.done;
    await waitFor(() => answers.length === 1);
    expect(JSON.parse(answers[0]!)).toMatchObject({ ok: false, error: "not_found" });
    expect(execute).not.toHaveBeenCalled();

    await (
      await startCodexRun(adapter, "next", answering("next"))
    ).done;
    expect(JSON.parse(answers[1]!)).toEqual({ ok: true, data: { runId: "next" } });
    adapter.dispose?.();
  });
});

const turnOf = (id: string) => ({ "x-codex-turn-metadata": { turn_id: id } });

/** A server whose run has ended, and a weak hold on what that run gave it. */
const serveEndedRun = async () => {
  const input = {
    documentOps,
    zekeTools: { definitions: zekeToolDefinitions, execute: answering("ended") },
  };
  const server = await startStudioDocumentMcpHttpServer(input);
  server.endRun(input);
  return { server, input: new WeakRef(input) };
};

describe("a call left over from an earlier run of a resumed Codex thread", () => {
  const thread = "old-thread";

  it.each(["finished", "stopped"])(
    "never acts as the next run, once its own has %s",
    async (ending) => {
      const answers = new Map<string, string>();
      let firstTurn = "";
      let stop: (() => void) | undefined;
      const { adapter, loaded } = longLivedCodex(async (callTool, turnId) => {
        if (firstTurn === "") {
          firstTurn = turnId;
          answers.set("first run", await callTool());
          stop?.();
          return;
        }
        const call = async (whose: string, meta?: Readonly<Record<string, unknown>>) => {
          answers.set(whose, await callOver(loaded.get(thread)!, meta));
        };
        const child = codexMeta("child-thread", "child-turn");
        await call("child", child);
        // Whatever else it says, a call from another thread is not this one's.
        await call("child, named once", { ...codexMeta(thread, turnId), threadId: "child-thread" });
        await call("child, claiming its parent's turn", codexMeta("child-thread", turnId));
        await call("child, thread not named", turnOf("child-turn"));
        await call("older turn", codexMeta(thread, firstTurn));
        await call("older turn, thread not named", turnOf(firstTurn));
        await call("no turn named", { threadId: thread });
        await call("nothing named");
        await call("this turn, thread not named", turnOf(turnId));
        answers.set("this turn", await callTool());
      });
      try {
        const first = vi.fn<AdapterZekeToolsBridge["execute"]>(answering("first"));
        const next = vi.fn<AdapterZekeToolsBridge["execute"]>(answering("next"));
        const started = createDeferred();
        if (ending === "stopped") {
          stop = () => void started.promise.then(() => run.cancel("stopped"));
        }
        const run = await startCodexRun(adapter, "first", first);
        started.resolve();
        await run.done;
        await (
          await startCodexRun(adapter, "next", next)
        ).done;

        const isAnswered = (answer: string) => at(JSON.parse(answer), "ok") === true;
        expect([...answers].filter(([, answer]) => isAnswered(answer)).map(([who]) => who)).toEqual(
          ["first run", "this turn, thread not named", "this turn"],
        );
        expect(answers.size).toBe(11);
        expect(first).toHaveBeenCalledTimes(1);
        expect(next).toHaveBeenCalledTimes(2);
        expect(answers.get("child")).toContain("sub-agent");
        expect(answers.get("nothing named")).toContain("update Codex");
      } finally {
        adapter.dispose?.();
      }
    },
  );

  it("waits for the new turn's name before it decides about a call", async () => {
    let isKnown = false;
    const refusals: Array<string | null> = [];
    const known = createDeferred();
    const server = await startStudioDocumentMcpHttpServer(
      { documentOps, zekeTools: { definitions: zekeToolDefinitions, execute: answering("early") } },
      undefined,
      async (meta) => {
        await known.promise;
        const refusal = codexToolCallRefusal(meta, thread, isKnown ? "turn" : undefined);
        refusals.push(refusal);
        return refusal;
      },
    );
    try {
      const address = { url: server.url, authorization: `Bearer ${server.token}` };
      const early = callOver(address, codexMeta(thread, "turn"));
      isKnown = true;
      known.resolve();
      expect(JSON.parse(await early)).toEqual({ ok: true, data: { runId: "early" } });
      expect(refusals).toEqual([null]);
    } finally {
      await server.close();
    }
  });

  it("finds nothing of the ended run but its tools", async () => {
    setFlagsFromString("--expose-gc");
    const collect: unknown = runInNewContext("gc");
    const { server, input } = await serveEndedRun();
    try {
      await waitFor(() => {
        if (typeof collect === "function") Reflect.apply(collect, undefined, []);
        return input.deref() === undefined;
      });
      const seen: Seen = { names: [], answer: "" };
      await tryHttpTools(seen, server.url, `Bearer ${server.token}`, { mustAnswer: false });
      expect(seen.names).toEqual(allTools);
      expect(JSON.parse(seen.answer)).toMatchObject({ ok: false, error: "not_found" });
    } finally {
      await server.close();
    }
  });
});

describe.each(harnesses)("%s", (_harness, provider, model, makeAdapter) => {
  it.each([
    ["new", plainCall],
    ["resumed", plainCall],
    ["new", askCall],
    ["resumed", askCall],
    ["new", sendCall],
    ["resumed", sendCall],
  ])(
    "offers and answers the Zeke tools in a %s session, without an approval: $name",
    async (session, call) => {
      const seen: Seen = { names: [], answer: "", call };
      const called: Array<readonly [string, unknown]> = [];
      const asked: Array<string> = [];
      const workDir = makeTempDir("zeke-tools-adapter-");
      const sessionFile = path.join(workDir, "session.jsonl");
      writeFileSync(sessionFile, "");
      const input: AdapterRunInput = {
        ...makeAntigravityRunInput({
          workDir,
          target: {
            providerInstanceId: `${provider}:default`,
            provider,
            model,
            options: { permissionMode: "supervised" },
          },
          nativeSessionRef: session === "new" ? null : sessionFile,
          providerSessionId: session === "new" ? null : "provider-session",
          onApproval: async ({ title }) => {
            asked.push(title);
            return { decision: "denied", decisionNote: null };
          },
        }),
        documentOps,
        zekeTools: {
          definitions: zekeToolDefinitions,
          execute: async (name, args) => {
            called.push([name, args]);
            return { ok: true, data: { threadId: "this-one" } };
          },
        },
      };
      const adapter = makeAdapter(seen);
      try {
        await (
          await adapter.startRun(input)
        ).done;
      } finally {
        adapter.dispose?.();
      }
      expect(seen.names).toEqual(allTools);
      expect(JSON.parse(seen.answer)).toEqual({ ok: true, data: { threadId: "this-one" } });
      // Pi, stopped above in a resumed session, tries once more in a new one.
      expect(called[0]).toEqual([call.name, call.arguments]);
      expect(called).toHaveLength(provider === "pi" && session === "resumed" ? 2 : 1);
      expect(asked).toEqual([]);
    },
  );
});
