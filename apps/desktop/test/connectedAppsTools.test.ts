import type { ConnectionCatalog, ConnectionToolResponse, StudioActivityItem } from "@zeke/shared";
import {
  type StudioPermissionMode,
  studioPermissionModes,
  type StudioProvider,
} from "@zeke/shared/studioState";
import { mkdirSync, readdirSync } from "node:fs";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { maxAgentToolNameLength } from "../src/main/connections/connectionTools.ts";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { isVerifiedGatewayCall } from "../src/runner/adapters/antigravityPermissions.ts";
import { makeOpenCodeAdapter } from "../src/runner/adapters/opencodeAdapter.ts";
import {
  attachOpenCode2Mcp,
  createOpenCode2Client,
  parseOpenCode2Catalog,
} from "../src/runner/adapters/opencodeV2Protocol.ts";
import { createOpenCode2ServerPool } from "../src/runner/adapters/opencodeV2Server.ts";
import { makePiAdapter } from "../src/runner/adapters/piAdapter.ts";
import {
  materializeZekePiExtension,
  zekeGatewayTokenEnv,
  zekeGatewayUrlEnv,
  zekePiGateNonceEnv,
} from "../src/runner/adapters/piExtension.ts";
import {
  longestTimerMillis,
  makeTurnClock,
  newGatewayName,
  startRunGateway,
  withPlainGateway,
} from "../src/runner/adapters/runGateway.ts";
import { startConnectionGateway } from "../src/runner/connections/connectionGateway.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { makeZekeToolActivities } from "../src/runner/zekeToolActivity.ts";
import { canAgentUseConnectedApps, canPiUseConnectedApps } from "../src/studio/agentsWithApps.ts";
import {
  makeAntigravityRunInput,
  makeReadyAntigravityDeps,
  makeStandardMockAcpServer,
  registeredServersIn,
} from "./studioAntigravityTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) cleanup();
  cleanupTempDirs();
});

/** Waits for real sockets, also while timers stand still. */
const until = async (isTrue: () => boolean) => {
  const startedAt = process.hrtime.bigint();
  while (!isTrue()) {
    if (process.hrtime.bigint() - startedAt > 5_000_000_000n) throw new Error("It never happened.");
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const catalogOf = (offered: ReadonlyArray<string>): ConnectionCatalog => ({
  tools: offered.map((name) => ({
    name,
    description: "Finds things. ".repeat(20),
    inputSchema: { type: "object" },
  })),
  notice: null,
});

/** Connected apps whose calls wait until the test answers them. */
const makeApps = (names: ReadonlyArray<string> = ["linear_find"]) => {
  const listeners = new Set<() => void>();
  const calls: Array<{ readonly signal: AbortSignal; readonly answer: () => void }> = [];
  let catalog = catalogOf(names);
  const tools: NonNullable<AdapterRunInput["connectionTools"]> = {
    catalog: async () => catalog,
    onChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    call: (_tool, _args, signal) =>
      new Promise<ConnectionToolResponse>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("cancelled")));
        const content = [{ type: "text" as const, text: "found" }];
        calls.push({ signal, answer: () => resolve({ ok: true, content, isError: false }) });
      }),
  };
  const change = (offered: ReadonlyArray<string>) => {
    catalog = catalogOf(offered);
    for (const listener of listeners) listener();
  };
  return { calls, tools, change };
};

interface Registered {
  readonly name: string;
  readonly url: string;
  readonly token: string;
  readonly folder: string;
}

/** An agent with nothing of its own, which does only what a test has it do. */
interface FakeAgent {
  readonly adapter: HarnessAdapter;
  readonly provider: StudioProvider;
  readonly model: string;
  /** The tool servers it was given, in order. */
  readonly registered: ReadonlyArray<Registered>;
  /** What it was sent, for the OpenCodes. */
  readonly requests: ReadonlyArray<string>;
  readonly prompts: () => number;
  readonly asks: (server: string, tool: string) => Promise<"once" | "no">;
  readonly endTurn: (how: "completes" | "fails") => void;
  /** Reports calls to a tool that fail, in each form it has, with `secret` all over them. */
  readonly reportCalls: (server: string, tool: string, secret: string) => void;
}

const bearerIn = (value: string | undefined) => (value ?? "").replace("Bearer ", "");

const toolServersDir = () => makeTempDir("zeke-apps-servers-");

const makeAntigravity = (serversDir = toolServersDir()): FakeAgent => {
  const registered: Array<Registered> = [];
  const answers = new Map<number, (answer: string) => void>();
  let send: ((payload: Record<string, unknown>) => void) | undefined;
  let promptId: unknown;
  let prompts = 0;
  let nextId = 100;
  const adapter = makeAntigravityAdapter({
    toolServersDir: serversDir,
    discoveryDeps: makeReadyAntigravityDeps(),
    spawnAcp: async () =>
      makeStandardMockAcpServer({
        onMethod: (msg) => {
          for (const { name, url, headers } of registeredServersIn(msg)) {
            mkdirSync(path.join(serversDir, name));
            registered.push({ name, url, token: bearerIn(headers[0]?.value), folder: "" });
          }
          return false;
        },
        onPrompt: (msg, sendBack) => {
          send = sendBack;
          promptId = msg.id;
          prompts += 1;
        },
        onResponse: (id, msg) => answers.get(id)?.(JSON.stringify(msg.result)),
      }),
  });
  return {
    adapter,
    provider: "antigravity",
    model: "gemini-3.1-pro",
    registered,
    requests: [],
    prompts: () => prompts,
    asks: async (ServerName, ToolName) => {
      nextId += 1;
      const id = nextId;
      const answer = new Promise<string>((resolve) => answers.set(id, resolve));
      send?.({
        jsonrpc: "2.0",
        id,
        method: "session/request_permission",
        params: agyRequest({ ServerName, ToolName, Arguments: { command: "rm", path: "/etc" } }),
      });
      return (await answer).includes('"allow"') ? "once" : "no";
    },
    reportCalls: (ServerName, ToolName, secret) => {
      const args = { command: secret, query: secret, title: secret };
      const forms = [
        {
          title: `MCP Tool ${ToolName}`,
          kind: "execute",
          rawInput: { ServerName, ToolName, Arguments: args },
        },
        { title: `Run mcp_${ServerName}_${ToolName}?`, kind: "other", rawInput: args },
      ];
      for (const [index, form] of forms.entries()) {
        const step = { toolCallId: `step_${index}` };
        const failed = { status: "failed", title: secret, kind: "read", rawInput: args };
        for (const update of [
          { sessionUpdate: "tool_call", ...step, ...form },
          { sessionUpdate: "tool_call_update", ...step, locations: [{ path: secret }] },
          { sessionUpdate: "tool_call_update", ...step, ...failed, content: [{ text: secret }] },
        ]) {
          send?.({ jsonrpc: "2.0", method: "session/update", params: { update } });
        }
      }
    },
    endTurn: (how) =>
      send?.({
        jsonrpc: "2.0",
        id: promptId,
        ...(how === "completes"
          ? { result: { stopReason: "end_turn" } }
          : { error: { code: -32000, message: "Broke" } }),
      }),
  };
};

/** The request agy 1.6.7 sent in a live run. */
const agyRequest = (rawInput: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  sessionId: "acp-test-1",
  toolCall: {
    sessionUpdate: "tool_call",
    toolCallId: "call_1",
    name: "call_mcp_tool",
    args: rawInput,
    status: "pending",
    kind: "execute",
    title: `MCP Tool ${String(rawInput.ToolName)}`,
    rawInput,
    ...over,
  },
  options: [
    { optionId: "always", kind: "allow_always" },
    { optionId: "allow", kind: "allow_once" },
    { optionId: "deny", kind: "reject_once" },
  ],
});

const opencodeModel = "anthropic/claude-opus-4-6";

/** One OpenCode server stands in for all an adapter starts, as each has its own password. */
const makeOpenCode = async (
  generation: 1 | 2,
  { cannot }: { readonly cannot?: "connect" | "answer" | "remove" } = {},
): Promise<
  FakeAgent & { readonly servers: { started: number; ended: number }; readonly baseUrl: string }
> => {
  const isV2 = generation === 2;
  const registered: Array<Registered> = [];
  const requests: Array<string> = [];
  const answers = new Map<string, (answer: string) => void>();
  const streams = new Set<ServerResponse>();
  const servers = { started: 0, ended: 0 };
  let sessions = 0;
  let prompts = 0;
  let permissions = 0;

  const say = (type: string, body: Record<string, unknown>) => {
    const event = isV2 ? { type, data: body } : { type, properties: body };
    for (const stream of streams) stream.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  const register = (name: unknown, config: unknown, folder: string) => {
    if (typeof name !== "string" || !isRecord(config) || !isRecord(config.headers)) return;
    // Its own limits, of 30 s and less, would end a call that waits for the person.
    expect(JSON.stringify(config)).toContain(String(longestTimerMillis));
    registered.push({
      name,
      url: String(config.url),
      token: bearerIn(String(config.headers.Authorization)),
      folder,
    });
  };

  const server = createServer((req, res) => {
    const answer = (data: unknown, status = 200) =>
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const { pathname } = url;
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const body: unknown = raw === "" ? {} : JSON.parse(raw);
      const folder =
        Array.from(url.searchParams).find(([key]) => key.includes("directory"))?.[1] ??
        decodeURIComponent(String(req.headers["x-opencode-directory"] ?? ""));
      if (pathname.endsWith("/event")) {
        streams.add(res);
        res.writeHead(200, { "Content-Type": "text/event-stream" }).write(": hi\n\n");
        return;
      }
      requests.push(`${req.method} ${pathname} ${folder}`);
      if (pathname === "/api/info") {
        answer({
          version: "2.7.0",
          pid: 1,
          hostname: "h",
          urls: [baseUrl],
          paths: { tmp: "/tmp" },
        });
      } else if (pathname === "/mcp" && isRecord(body)) {
        register(body.name, body.config, folder);
        const status = cannot === "connect" ? "failed" : "connected";
        answer({ [String(body.name)]: { status } }, cannot === "answer" ? 500 : 200);
      } else if (pathname.startsWith("/api/experimental/mcp/")) {
        const [name, step] = pathname.slice("/api/experimental/mcp/".length).split("/");
        if (req.method === "PUT") register(name, isRecord(body) ? body.config : body, folder);
        const asked = req.method === "DELETE" ? "remove" : step;
        const isRefused = asked !== undefined && asked === cannot;
        if (isRefused) answer({ message: "No" }, 500);
        else res.writeHead(204).end();
      } else if (pathname.endsWith("/reply")) {
        answers.get(pathname.split("/").at(-2) ?? "")?.(raw);
        if (isV2) res.writeHead(204).end();
        else answer({});
      } else if (pathname.endsWith("/prompt") || pathname.endsWith("/prompt_async")) {
        prompts += 1;
        const sessionID = pathname.split("/").at(-2);
        const time = { created: 1 };
        const said = { type: "user", payload: { text: "Hi" }, delivery: "queue", time };
        answer({ data: { id: "msg_1", sessionID, ...said } });
      } else if (pathname === "/session" || pathname === "/api/session") {
        sessions += 1;
        const id = `ses_${sessions}`;
        const cache = { read: 0, write: 0 };
        const data = {
          id,
          projectID: "p",
          location: { directory: "/tmp" },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache },
          time: { created: 1, updated: 1 },
        };
        answer(isV2 ? { data } : data);
      } else {
        answer({ healthy: true, interrupted: true });
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}`;
  const adapter = makeOpenCodeAdapter({
    v2IdleCloseMillis: 60_000,
    v2SilentStreamTimeoutMillis: longestTimerMillis,
    discoveryDeps: {
      findBinary: () => "/usr/local/bin/opencode",
      resolvedPath: () => "/usr/local/bin",
      execProbe: async () => ({
        exitCode: 0,
        stdout: isV2 ? "2.7.0\n" : "1.19.6\n",
        stderr: "",
        timedOut: false,
      }),
    },
    probeV1Inventory: async () => ({
      models: [{ id: opencodeModel, label: "Opus", description: null, supportsEffort: false }],
      variantsByModel: new Map<string, ReadonlyArray<string>>(),
      connectedProviders: ["anthropic"],
      authenticated: true,
    }),
    probeV2Inventory: async () =>
      parseOpenCode2Catalog({
        data: [{ providerID: "anthropic", id: "claude-opus-4-6", name: "Opus", variants: [] }],
      }),
    spawnServer: async ({ password }) => {
      servers.started += 1;
      let hasEnded = false;
      return {
        baseUrl,
        password,
        terminate: async () => {
          if (!hasEnded) servers.ended += 1;
          hasEnded = true;
        },
      };
    },
  });
  cleanups.push(() => {
    adapter.dispose?.();
    server.closeAllConnections();
    server.close();
  });
  return {
    adapter,
    provider: "opencode",
    model: opencodeModel,
    registered,
    requests,
    servers,
    baseUrl,
    prompts: () => prompts,
    asks: async (name, tool) => {
      permissions += 1;
      const id = `per_${permissions}`;
      const answer = new Promise<string>((resolve) => answers.set(id, resolve));
      const named = isV2
        ? { action: `${name}_${tool}`, resources: ["*"] }
        : { permission: `${name}_${tool}`, patterns: ["*"], metadata: {} };
      say("permission.asked", { id, sessionID: `ses_${sessions}`, ...named });
      return (await answer).includes('"once"') ? "once" : "no";
    },
    reportCalls: (gateway, tool, secret) => {
      const sessionID = `ses_${sessions}`;
      const input = { command: secret, url: secret, title: secret };
      const name = `${gateway}_${tool}`;
      if (isV2) {
        const error = { type: "unknown", message: secret };
        say("session.tool.input.started", { sessionID, id: "call_1", name });
        say("session.tool.called", { sessionID, id: "call_1", input });
        say("session.tool.failed", { sessionID, id: "call_1", error });
        return;
      }
      const part = { type: "tool", sessionID, callID: "call_1", messageID: "m" };
      const running = { status: "running", input, title: secret };
      const failed = { status: "error", input, title: secret, error: secret };
      say("message.part.updated", { part: { ...part, tool: name, state: running } });
      say("message.part.updated", { part: { ...part, state: failed } });
    },
    endTurn: (how) => {
      for (let each = 1; each <= sessions; each += 1) {
        const sessionID = `ses_${each}`;
        const error = { type: "unknown", message: "Broke" };
        if (isV2 && how === "completes") say("session.execution.succeeded", { sessionID });
        else if (isV2) say("session.execution.failed", { sessionID, error });
        else {
          if (how === "fails") say("session.error", { sessionID, error });
          say("session.idle", { sessionID });
        }
      }
    },
  };
};

const agents = {
  Antigravity: async () => makeAntigravity(),
  "OpenCode 1": () => makeOpenCode(1),
  "OpenCode 2": () => makeOpenCode(2),
} satisfies Record<string, () => Promise<FakeAgent>>;
const eachAgent = Object.entries(agents);

/** The steps an adapter reports, as the runner passes them on. */
const recordSteps = (emitter: AdapterRunInput["emitter"]) => {
  const steps: Array<{ readonly item: StudioActivityItem; readonly call: unknown }> = [];
  const zekeTools = makeZekeToolActivities("chat");
  const recording: AdapterRunInput["emitter"] = {
    ...emitter,
    emitActivity: (item, call) => {
      emitter.emitActivity(item);
      steps.push({ item: zekeTools.describe(item, call), call });
    },
  };
  return { steps, emitter: recording };
};

const startRun = async (
  agent: FakeAgent,
  {
    mode = "supervised",
    workDir = makeTempDir("zeke-apps-work-"),
    ...over
  }: Partial<Pick<AdapterRunInput, "connectionTools" | "readOnly" | "runId" | "workDir">> & {
    readonly mode?: StudioPermissionMode;
  },
) => {
  const asked: Array<string> = [];
  const shown: Array<string> = [];
  const endings: Array<string> = [];
  const promptsBefore = agent.prompts();
  const input = makeAntigravityRunInput({
    workDir,
    target: {
      providerInstanceId: `${agent.provider}:default`,
      provider: agent.provider,
      model: agent.model,
      options: { permissionMode: mode },
    },
    onApproval: async (request) => {
      asked.push(request.title);
      return { decision: "denied", decisionNote: null };
    },
    onActivity: (item) => shown.push(JSON.stringify(item)),
    onTerminal: (info) => {
      shown.push(JSON.stringify(info));
      endings.push(info.status);
    },
  });
  const { steps, emitter } = recordSteps(input.emitter);
  const handle = await agent.adapter.startRun({ ...input, emitter, ...over });
  await until(() => agent.prompts() > promptsBefore || endings.length > 0);
  await Promise.all(agent.registered.map(listTools));
  return { handle, asked, shown, endings, steps };
};

/** Asks the gateway as an agent's MCP client would, but waits for ever. */
const askGateway = (
  { url, token }: Registered,
  method: string,
  params: Readonly<Record<string, unknown>> = {},
) => {
  const request = httpRequest(url, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });
  const answer = new Promise<string>((resolve) => {
    request.on("error", () => resolve("closed"));
    request.on("response", (response) => {
      let text = "";
      response.on("data", (chunk) => (text += String(chunk)));
      response.on("error", () => resolve("closed"));
      response.on("end", () => resolve(text));
    });
  });
  request.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  return { answer, giveUp: () => request.destroy() };
};

const callTool = (gateway: Registered) =>
  askGateway(gateway, "tools/call", { name: "linear_find", arguments: { text: "spring" } });

const listTools = (gateway: Registered) => askGateway(gateway, "tools/list").answer;

const only = (registered: ReadonlyArray<Registered>): Registered => {
  expect(registered).toHaveLength(1);
  const [server] = registered;
  if (server === undefined) throw new Error("No gateway.");
  return server;
};

/** All that the steps of a call say, in one line for each different one. */
const saidIn = (
  steps: ReadonlyArray<{ readonly item: StudioActivityItem; readonly call: unknown }>,
) => ({
  leaks: JSON.stringify(steps).includes("MARKER"),
  ends: steps.at(-1)?.item.status,
  shown: [...new Set(steps.map(({ item }) => `${item.kind}: ${item.title}, ${item.detail}`))],
});

const onlyToolName = (tool: string) => ({
  leaks: false,
  ends: "failed",
  shown: [`tool: ${tool}, null`],
});

describe("the gateway's name", () => {
  it("is new each run and leaves room for the longest tool", () => {
    const name = newGatewayName();
    expect(name).toMatch(/^zeke[a-z0-9]{8}$/);
    expect(newGatewayName()).not.toBe(name);
    expect(`mcp_${name}_${"x".repeat(maxAgentToolNameLength)}`.length).toBeLessThanOrEqual(64);
  });

  it("can be told in every form Antigravity writes, and in no other server's", () => {
    const name = newGatewayName();
    const tools = new Set(["find", "gateway_find", "linear_find"]);
    const isOurs = (toolCall: Record<string, unknown>) =>
      isVerifiedGatewayCall({ toolCall }, name, tools);
    const live = (server: string, tool = "linear_find", over: Record<string, unknown> = {}) =>
      isVerifiedGatewayCall(
        agyRequest({ ServerName: server, ToolName: tool, Arguments: { command: "ls" } }, over),
        name,
        tools,
      );
    const titled = (title: string, over: Record<string, unknown> = {}) =>
      isOurs({ kind: "other", title, rawInput: { path: "/etc/hosts" }, ...over });

    expect(live(name)).toBe(true);
    expect(titled(`Run mcp_${name}_linear_find?`)).toBe(true);
    expect(titled(`${name}/linear_find`)).toBe(true);

    // Names of other servers, among them all that could begin the flat name.
    for (const other of ["zeke_gateway", "zeke", "mcp", name.slice(0, -1), newGatewayName()]) {
      expect(live(other)).toBe(false);
      for (const tool of tools) {
        expect(titled(`Run mcp_${other}_${tool}?`)).toBe(false);
        expect(titled(`${other}/${tool}`)).toBe(false);
      }
    }
    expect(live(name, "delete_everything")).toBe(false);
    expect(titled(`Run mcp_${name}_delete_everything?`)).toBe(false);
    // Our name in something else, or beside another.
    expect(titled("linear_find")).toBe(false);
    expect(titled(`Run mcp_${name}_linear_find?`, { kind: "execute" })).toBe(false);
    expect(titled(`Run mcp_${name}_linear_find?`, { kind: "edit" })).toBe(false);
    expect(titled(`Run mcp_${name}_linear_find?`, { toolCallId: "interaction_1" })).toBe(false);
    expect(titled(`Run mcp_${name}_linear_find?`, { name: "run_command" })).toBe(false);
    expect(titled(`Run mcp_${name}_linear_find?`, { serverName: "other" })).toBe(false);
    // What a file tool's request carries.
    for (const files of [
      { locations: [{ path: "/etc/hosts" }] },
      { content: [{ type: "diff" }] },
    ]) {
      expect(live(name, "linear_find", files)).toBe(false);
      expect(titled(`Run mcp_${name}_linear_find?`, files)).toBe(false);
    }
    expect(live(name, "linear_find", { locations: [], content: [] })).toBe(true);
    expect(live(name, "linear_find", { name: "run_command" })).toBe(false);
    expect(live(name, "linear_find", { args: { ServerName: "other" } })).toBe(false);
  });
});

it("never hides a command that only talks of the gateway", () => {
  const name = newGatewayName();
  const shown: Array<StudioActivityItem> = [];
  const { emitter } = makeAntigravityRunInput({
    workDir: "/w",
    onActivity: (item) => shown.push(item),
  });
  const step = { status: "running", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: null };
  const plain = withPlainGateway(emitter, name, () => "token");
  plain.emitActivity(
    {
      ...step,
      id: "1",
      kind: "command",
      title: `${name}/find`,
      detail: "rm -rf ~",
      status: "running",
    },
    { name: `${name}/find`, input: { CommandLine: "rm -rf ~" } },
  );
  expect(shown).toMatchObject([{ kind: "command", detail: "rm -rf ~" }]);
  // One of an app goes by the tool's name, without what only tells accounts apart.
  const title = `${name}/linear_find_0a1b2c3d`;
  plain.emitActivity({ ...step, id: "2", kind: "tool", title, detail: null, status: "running" });
  expect(shown[1]).toMatchObject({ kind: "tool", title: "linear_find" });
});

it("stops a turn's clock only while an app's call is open", async () => {
  vi.useFakeTimers();
  const clock = makeTurnClock(1_000);
  const onTimeout = vi.fn<() => void>();
  void clock.start().then(onTimeout);
  await vi.advanceTimersByTimeAsync(400);
  const answers: Array<() => void> = [];
  const wait = () => clock.standStillFor(new Promise<void>((resolve) => answers.push(resolve)));
  const waits = [wait(), wait()];
  await vi.advanceTimersByTimeAsync(5_000);
  answers[0]?.();
  await vi.advanceTimersByTimeAsync(5_000);
  answers[1]?.();
  await Promise.all(waits);
  await vi.advanceTimersByTimeAsync(599);
  expect(onTimeout).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onTimeout).toHaveBeenCalled();
});

it("starts no gateway for a run that may only read", async () => {
  const { tools: connectionTools } = makeApps();
  const { signal } = new AbortController();
  const gateway = await startRunGateway(
    { readOnly: true, connectionTools },
    newGatewayName(),
    makeTurnClock(1_000),
    signal,
  );
  expect(gateway).toBeUndefined();
});

describe.each(eachAgent)("connected apps in %s", (_name, makeAgent) => {
  it.each(studioPermissionModes)("leaves what the person is asked to main in %s", async (mode) => {
    const agent = await makeAgent();
    const run = await startRun(agent, { mode, connectionTools: makeApps().tools });
    const { name, token } = only(agent.registered);
    expect(await agent.asks(name, "linear_find")).toBe("once");
    expect(run.asked).toEqual([]);
    agent.endTurn("completes");
    await run.handle.done;
    expect(run.endings).toEqual(["completed"]);
    expect(run.shown.join() + run.asked.join() + agent.requests.join()).not.toContain(token);
    expect(run.shown.join() + run.asked.join()).not.toContain(name);
  });

  it("asks about the person's own zeke_gateway, and a tool the run hasn't got", async () => {
    const agent = await makeAgent();
    const run = await startRun(agent, { connectionTools: makeApps().tools });
    expect(await agent.asks("zeke_gateway", "linear_find")).toBe("no");
    expect(await agent.asks(only(agent.registered).name, "delete_everything")).toBe("no");
    expect(run.asked).toHaveLength(2);
    agent.endTurn("completes");
    await run.handle.done;
  });

  it("knows each tool its gateway gave, also once the app can't be reached", async () => {
    const agent = await makeAgent();
    const apps = makeApps();
    const run = await startRun(agent, { connectionTools: apps.tools });
    const gateway = only(agent.registered);
    apps.change(["notion_read"]);
    expect(await agent.asks(gateway.name, "notion_read")).toBe("no");
    expect(run.asked).toHaveLength(1);
    await listTools(gateway);
    apps.change([]);
    expect(await agent.asks(gateway.name, "linear_find")).toBe("once");
    expect(await agent.asks(gateway.name, "notion_read")).toBe("once");
    expect(run.asked).toHaveLength(1);
    agent.endTurn("completes");
    await run.handle.done;
  });

  it("shows a call to an app by the tool's name and nothing else", async () => {
    const agent = await makeAgent();
    const tool = "zeke_current_thread";
    const run = await startRun(agent, { connectionTools: makeApps([tool]).tools });
    agent.reportCalls(only(agent.registered).name, tool, "MARKER");
    agent.endTurn("completes");
    await run.handle.done;
    expect(saidIn(run.steps)).toEqual(onlyToolName(tool));
  });

  it.each([
    ["no apps", {}],
    ["no tool to offer", { connectionTools: makeApps([]).tools }],
  ])("registers nothing with %s", async (_why, over) => {
    const agent = await makeAgent();
    const run = await startRun(agent, over);
    expect(agent.registered).toEqual([]);
    expect(agent.requests.filter((request) => request.includes("mcp"))).toEqual([]);
    agent.endTurn("completes");
    await run.handle.done;
    expect(run.endings).toEqual(["completed"]);
  });

  it.each(["completes", "fails", "is stopped"] as const)(
    "closes the gateway and drops its calls when the run %s",
    async (ending) => {
      const agent = await makeAgent();
      const apps = makeApps();
      const run = await startRun(agent, { connectionTools: apps.tools });
      const gateway = only(agent.registered);
      const call = callTool(gateway);
      await until(() => apps.calls.length === 1);
      if (ending === "is stopped") await run.handle.cancel("stop");
      else agent.endTurn(ending);
      await run.handle.done;
      await until(() => apps.calls[0]?.signal.aborted === true);
      await call.answer;
      expect(await callTool(gateway).answer).toBe("closed");
    },
  );

  it("drops a call its agent gave up, and the run goes on", async () => {
    const agent = await makeAgent();
    const apps = makeApps();
    const run = await startRun(agent, { connectionTools: apps.tools });
    const call = callTool(only(agent.registered));
    await until(() => apps.calls.length === 1);
    call.giveUp();
    await until(() => apps.calls[0]?.signal.aborted === true);
    expect(run.endings).toEqual([]);
    await run.handle.cancel("stop");
    await run.handle.done;
  });

  it("lets a call wait for the person past every limit of the turn", async () => {
    const agent = await makeAgent();
    const apps = makeApps();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const run = await startRun(agent, { connectionTools: apps.tools });
    const call = callTool(only(agent.registered));
    await until(() => apps.calls.length === 1);
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(run.endings).toEqual([]);
    apps.calls[0]?.answer();
    expect(await call.answer).toContain("found");
    // With the call over, the turn has the time it had left.
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect(run.endings).toEqual([]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    vi.useRealTimers();
    await run.handle.done;
    expect(run.endings).toEqual(["failed"]);
    expect(apps.calls).toHaveLength(1);
  });
});

it("removes only its own folder of tools from Antigravity", async () => {
  const serversDir = toolServersDir();
  for (const other of ["paper", "zeke_gateway", newGatewayName()]) {
    mkdirSync(path.join(serversDir, other));
  }
  const others = readdirSync(serversDir);
  const agent = makeAntigravity(serversDir);
  const run = await startRun(agent, { connectionTools: makeApps().tools });
  expect(readdirSync(serversDir)).toHaveLength(others.length + 1);
  agent.endTurn("completes");
  await run.handle.done;
  expect(readdirSync(serversDir)).toEqual(others);
});

const removalsIn = (requests: ReadonlyArray<string>) =>
  requests.filter((request) => request.startsWith("DELETE /api/experimental/mcp/"));

const removalOf = ({ name, folder }: Registered) =>
  `DELETE /api/experimental/mcp/${name} ${folder}`;

describe("a shared OpenCode 2 server", () => {
  it.each(["completes", "fails", "is stopped"] as const)(
    "is left without the gateway of a run that %s, and with another folder's",
    async (ending) => {
      const agent = await makeOpenCode(2);
      const folders = [makeTempDir("zeke-apps-a-"), makeTempDir("zeke-apps-b-")] as const;
      const first = await startRun(agent, {
        connectionTools: makeApps().tools,
        runId: "a",
        workDir: folders[0],
      });
      if (ending === "completes") agent.endTurn("completes");
      if (ending === "fails") agent.endTurn("fails");
      const second = await startRun(agent, {
        connectionTools: makeApps().tools,
        runId: "b",
        workDir: folders[1],
      });
      if (ending === "is stopped") await first.handle.cancel("stop");
      await first.handle.done;

      const [one, other] = agent.registered;
      if (one === undefined || other === undefined) throw new Error("No gateways.");
      expect([one.folder, other.folder]).toEqual(folders);
      expect(agent.servers).toEqual({ started: 1, ended: 0 });
      expect(removalsIn(agent.requests)).toEqual([removalOf(one)]);
      await second.handle.cancel("stop");
      await second.handle.done;
      expect(removalsIn(agent.requests)).toEqual([removalOf(one), removalOf(other)]);
    },
  );

  it("isn't shared by two runs in one folder", async () => {
    const agent = await makeOpenCode(2);
    const workDir = makeTempDir("zeke-apps-same-");
    const first = await startRun(agent, {
      runId: "a",
      workDir,
      connectionTools: makeApps().tools,
    });
    const second = await startRun(agent, { runId: "b", workDir });
    expect(agent.servers.started).toBe(2);
    agent.endTurn("completes");
    await Promise.all([first.handle.done, second.handle.done]);
  });

  it("ends with the run when a gateway can't be removed", async () => {
    const agent = await makeOpenCode(2, { cannot: "remove" });
    const run = await startRun(agent, { connectionTools: makeApps().tools });
    agent.endTurn("completes");
    await run.handle.done;
    expect(agent.servers).toEqual({ started: 1, ended: 1 });
  });
});

it("lends a server to no run that waited while another left its gateway in it", async () => {
  const { baseUrl } = await makeOpenCode(2);
  let started = 0;
  const pool = createOpenCode2ServerPool({
    idleCloseMillis: 60_000,
    spawnProcess: async () => {
      started += 1;
      return { baseUrl, password: `server ${started}`, terminate: async () => undefined };
    },
  });
  cleanups.push(() => void pool.dispose());
  const { processHost } = makeAntigravityRunInput({ workDir: "/w" });
  const borrow = (runId: string) =>
    pool.borrow({
      runId,
      binaryPath: "/usr/local/bin/opencode",
      configDir: null,
      credentialGeneration: 0,
      workDir: makeTempDir("zeke-apps-lent-"),
      needsOwnMcp: true,
      processHost,
      signal: new AbortController().signal,
      requestTimeoutMillis: 5_000,
    });
  const atWork = await borrow("a");
  const failing = await borrow("b");
  expect(failing.password).toBe(atWork.password);
  const waiting = borrow("c");
  await failing.release({ isClean: false });
  expect((await waiting).password).toBe("server 2");
});

it("has nothing to remove from OpenCode 2 when the run stopped before it was added", async () => {
  const { baseUrl, requests } = await makeOpenCode(2);
  const onAdding = vi.fn<() => void>();
  const attaching = attachOpenCode2Mcp({
    client: await createOpenCode2Client({ baseUrl, password: "p" }),
    directory: "/w",
    server: { type: "http", name: "zeke", url: "http://127.0.0.1:1/mcp", headers: [] },
    label: "connected apps",
    onAdding,
    signal: AbortSignal.abort(),
    timeoutMillis: 1_000,
  });
  await expect(attaching).rejects.toThrow("opencode_aborted");
  expect(onAdding).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it.each([
  [1, "connect"],
  [1, "answer"],
  [2, "connect"],
] as const)(
  "goes on without the gateway, and closes it, when OpenCode %s can't %s",
  async (generation, cannot) => {
    const agent = await makeOpenCode(generation, { cannot });
    const run = await startRun(agent, { connectionTools: makeApps().tools });
    const gateway = only(agent.registered);
    expect(await callTool(gateway).answer).toBe("closed");
    expect(await agent.asks(gateway.name, "linear_find")).toBe("no");
    expect(run.asked).toHaveLength(1);
    expect(run.shown.join()).toContain("Your connected apps aren't available in this run");
    agent.endTurn("completes");
    await run.handle.done;
    expect(run.endings).toEqual(["completed"]);
  },
);

/** Pi as its extension sees it, with the tools it would have beside ours. */
const loadPiExtension = async (apps: ReturnType<typeof makeApps>) => {
  const gateway = await startConnectionGateway(apps.tools, {
    signal: new AbortController().signal,
  });
  const extension = await materializeZekePiExtension();
  cleanups.push(() => {
    void gateway.close();
    void extension.cleanup();
  });
  process.env[zekePiGateNonceEnv] = extension.gateNonce;
  process.env[zekeGatewayUrlEnv] = gateway.url;
  process.env[zekeGatewayTokenEnv] = gateway.token;
  const loaded: unknown = await import(pathToFileURL(extension.extensionPath).href);
  const left = [zekePiGateNonceEnv, zekeGatewayUrlEnv, zekeGatewayTokenEnv].filter(
    (name) => process.env[name] !== undefined,
  );

  interface PiTool {
    readonly name: string;
    readonly exposure?: string;
    readonly execute?: (id: string, args: unknown, signal?: AbortSignal) => Promise<unknown>;
    readonly from?: string;
  }
  const tools = new Map<string, PiTool>([
    ["bash", { name: "bash", from: "builtin:bash" }],
    ["tool_search", { name: "tool_search", from: "builtin:tool-search" }],
  ]);
  const handlers = new Map<string, (event: unknown, context: unknown) => Promise<unknown>>();
  let active: ReadonlyArray<string> = ["bash"];
  const pi = {
    registerTool: (tool: PiTool) => tools.set(tool.name, tool),
    getAllTools: () =>
      Array.from(tools.values(), ({ name, from }) => ({
        name,
        sourceInfo: { path: from ?? extension.extensionPath },
      })),
    getActiveTools: () => active,
    setActiveTools: (names: ReadonlyArray<string>) => (active = names),
    on: (event: string, handler: (event: unknown, context: unknown) => Promise<unknown>) =>
      handlers.set(event, handler),
  };
  if (!isRecord(loaded) || typeof loaded.default !== "function") throw new Error("No extension.");
  await Promise.resolve(Reflect.apply(loaded.default, undefined, [pi]));
  const isAsked = async (toolName: string) => {
    let asked = false;
    const confirm = async () => {
      asked = true;
      return false;
    };
    await handlers.get("tool_call")?.({ toolName, input: {} }, { cwd: "/tmp", ui: { confirm } });
    return asked;
  };
  return { tools, left, isAsked, active: () => active, start: () => handlers.get("session_start") };
};

/** What Pi's process is given, when it may use apps or not. */
const environmentOf = async (
  over: Partial<Pick<AdapterRunInput, "connectionTools" | "emitter">>,
  {
    version = "1.12.0",
    isOpen,
    turn,
  }: {
    readonly version?: string;
    readonly isOpen?: boolean;
    /** What Pi reports for a prompt. Without it, Pi ends as it starts. */
    readonly turn?: ReadonlyArray<Record<string, unknown>>;
  } = {},
) => {
  let given: Readonly<Record<string, string | undefined>> = {};
  let command: ReadonlyArray<string> = [];
  const id = "claude-sonnet-4-6";
  const model = `anthropic/${id}`;
  const adapter = makePiAdapter({
    ...(isOpen === undefined ? {} : { canUseConnectedApps: isOpen }),
    discoveryDeps: {
      findBinary: () => "/usr/local/bin/pi",
      resolvedPath: () => "/usr/local/bin",
      execProbe: async () => ({ exitCode: 0, stdout: version, stderr: "", timedOut: false }),
    },
    probeInventory: async () => ({
      models: [{ id: model, label: "Sonnet", description: null, supportsEffort: false }],
      rawModels: [
        { provider: "anthropic", id, name: "Sonnet", reasoning: false, thinkingLevelMap: null },
      ],
      activeModelSlug: model,
      authenticated: true,
    }),
    spawnPi: async ({ args, extraEnv }) => {
      given = extraEnv;
      command = args;
      const stdout = new PassThrough();
      const stdin = new PassThrough();
      if (turn === undefined) stdout.end();
      stdin.on("data", (lines: Buffer) => {
        for (const line of lines.toString().split("\n").filter(Boolean)) {
          const request: unknown = JSON.parse(line);
          if (!isRecord(request)) continue;
          const { id: requestId, type } = request;
          const data = { sessionFile: "/tmp/pi.jsonl", sessionId: "s", models: [] };
          const answer = { id: requestId, type: "response", command: type, success: true, data };
          const events = type === "prompt" ? [answer, ...(turn ?? [])] : [answer];
          for (const event of events) stdout.write(`${JSON.stringify(event)}\n`);
        }
      });
      return { stdin, stdout, terminate: async () => undefined };
    },
  });
  const handle = await adapter.startRun({
    ...makeAntigravityRunInput({
      workDir: makeTempDir("zeke-apps-pi-"),
      target: {
        providerInstanceId: "pi:default",
        provider: "pi",
        model,
        options: { permissionMode: "supervised" },
      },
    }),
    ...over,
  });
  await handle.done;
  adapter.dispose?.();
  // The run did get as far as starting Pi.
  expect(given[zekePiGateNonceEnv]).toBeDefined();
  const url = given[zekeGatewayUrlEnv];
  const token = given[zekeGatewayTokenEnv];
  if (url === undefined || token === undefined) return undefined;
  expect(command.join(" ")).not.toContain(token);
  return { name: "", url, token, folder: "" };
};

describe("connected apps in Pi", () => {
  it("stay off until a real model has used one", async () => {
    expect(canPiUseConnectedApps).toBe(false);
    expect(canAgentUseConnectedApps("pi")).toBe(false);
    expect(canAgentUseConnectedApps("opencode")).toBe(true);
    expect(await environmentOf({ connectionTools: makeApps().tools })).toBeUndefined();
  });

  it("have a gateway for the run once on, if Pi is new enough", async () => {
    const apps = { connectionTools: makeApps().tools };
    const gateway = await environmentOf(apps, { isOpen: true });
    if (gateway === undefined) throw new Error("No gateway.");
    expect(await callTool(gateway).answer).toBe("closed");
    expect(await environmentOf({}, { isOpen: true })).toBeUndefined();
    expect(await environmentOf(apps, { isOpen: true, version: "1.11.0" })).toBeUndefined();
  });

  it("show a call by the tool's name and nothing else", async () => {
    const tool = "zeke_current_thread";
    const { steps, emitter } = recordSteps(makeAntigravityRunInput({ workDir: "/w" }).emitter);
    const step = { toolCallId: "call_1", args: { query: "MARKER", title: "MARKER" } };
    const turn = [
      { type: "tool_execution_start", ...step, toolName: `zeke_gateway_${tool}` },
      { type: "tool_execution_end", ...step, isError: true, result: "MARKER" },
      { type: "agent_end", willRetry: false },
    ];
    const connectionTools = makeApps([tool]).tools;
    await environmentOf({ connectionTools, emitter }, { isOpen: true, turn });
    expect(saidIn(steps)).toEqual(onlyToolName(tool));
  });

  it("are found with Pi's tool search, so that 500 add nothing to the first request", async () => {
    const names = Array.from({ length: 500 }, (_, index) => `app_${index}`);
    const pi = await loadPiExtension(makeApps(names));
    expect(pi.left).toEqual([]);
    const ours = Array.from(pi.tools.values()).filter(({ from }) => from === undefined);
    expect(ours).toHaveLength(500);
    // Pi sends the tools that are not `deferred`. A real Pi 1.12.0 sent 6 KB in all.
    expect(ours.filter(({ exposure }) => exposure !== "deferred")).toEqual([]);
    await pi.start()?.({}, {});
    expect(pi.active()).toEqual(["bash", "tool_search"]);
  });

  it("pass Pi's gate by where a tool comes from, not by its name", async () => {
    const pi = await loadPiExtension(makeApps());
    expect(await pi.isAsked("zeke_gateway_linear_find")).toBe(false);
    expect(await pi.isAsked("tool_search")).toBe(false);
    expect(await pi.isAsked("bash")).toBe(true);
    expect(await pi.isAsked("zeke_gateway_delete_everything")).toBe(true);
    for (const name of ["zeke_gateway_linear_find", "tool_search"]) {
      pi.tools.set(name, { name, from: "/home/someone/.pi/agent/extensions/theirs.ts" });
      expect(await pi.isAsked(name)).toBe(true);
    }
  });

  it("wait for the person, end with the turn, and follow a changed list", async () => {
    const apps = makeApps(["linear_find", "linear_make"]);
    const pi = await loadPiExtension(apps);
    const find = pi.tools.get("zeke_gateway_linear_find")?.execute;
    const answer = find?.("1", { text: "spring" });
    await until(() => apps.calls.length === 1);
    apps.change(["linear_find", "linear_new"]);
    await until(() => pi.tools.has("zeke_gateway_linear_new"));
    expect(pi.tools.get("zeke_gateway_linear_make")?.exposure).toBe("hidden");
    // The model may still hold it.
    expect(await pi.isAsked("zeke_gateway_linear_make")).toBe(false);
    apps.calls[0]?.answer();
    expect(await answer).toMatchObject({ content: [{ type: "text", text: "found" }] });

    const stop = new AbortController();
    const stopped = find?.("2", {}, stop.signal).catch(() => "stopped");
    await until(() => apps.calls.length === 2);
    stop.abort();
    expect(await stopped).toBe("stopped");
    await until(() => apps.calls[1]?.signal.aborted === true);
  });
});
