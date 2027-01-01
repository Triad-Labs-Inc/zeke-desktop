import type { ConnectionCatalog, ConnectionToolResponse } from "@zeke/shared";
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CodexConnectionGateway,
  readCodexConnectionOffer,
  serveCodexConnections,
} from "../src/runner/adapters/codexConnectionGateway.ts";
import {
  type ConnectionGatewayHandle,
  freeGatewayName,
  startConnectionGateway,
} from "../src/runner/connections/connectionGateway.ts";
import type { AdapterConnectionToolsBridge } from "../src/runner/HarnessAdapter.ts";
import { makeCodexRunInput } from "./studioCodexTestHelpers.ts";
import { waitFor } from "./studioRunnerTestHelpers.ts";

const open: Array<ConnectionGatewayHandle> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map(({ close }) => close()));
});

const said = (text: string): ConnectionToolResponse => ({
  ok: true,
  content: [{ type: "text", text }],
  isError: false,
});

interface OpenCall {
  readonly tool: string;
  readonly args: unknown;
  readonly signal: AbortSignal;
  readonly answer: (response: ConnectionToolResponse) => void;
  readonly endRun: () => void;
}

/** A run whose calls wait until the test answers them. */
const makeBridge = (names: ReadonlyArray<string> = ["linear_find"]) => {
  const calls: Array<OpenCall> = [];
  const listeners = new Set<() => void>();
  let catalog: ConnectionCatalog = {
    tools: names.map((name) => ({ name, description: "", inputSchema: { type: "object" } })),
    notice: null,
  };
  const bridge: AdapterConnectionToolsBridge = {
    catalog: async () => catalog,
    onChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    call: (tool, args, signal) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) reject(new Error("cancelled"));
        signal.addEventListener("abort", () => reject(new Error("cancelled")));
        calls.push({
          tool,
          args,
          signal,
          answer: resolve,
          endRun: () => reject(new Error("run_completed")),
        });
      }),
  };
  return {
    bridge,
    calls,
    listeners,
    change: (next: ConnectionCatalog) => {
      catalog = next;
      for (const listener of listeners) listener();
    },
  };
};

const changed = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };

const start = async (...args: Parameters<typeof startConnectionGateway>) => {
  const gateway = await startConnectionGateway(...args);
  open.push(gateway);
  return gateway;
};

const post = (
  gateway: Pick<ConnectionGatewayHandle, "url" | "token">,
  body: Readonly<Record<string, unknown>>,
  { headers = {}, signal }: { headers?: Record<string, string>; signal?: AbortSignal } = {},
) =>
  fetch(gateway.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${gateway.token}`,
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    ...(signal === undefined ? {} : { signal }),
  });

const callOf = (id: number, meta?: Readonly<Record<string, unknown>>) => ({
  id,
  method: "tools/call",
  params: {
    name: "linear_find",
    arguments: { text: "spring" },
    ...(meta === undefined ? {} : { _meta: meta }),
  },
});

const eventsOf = (text: string): ReadonlyArray<unknown> =>
  text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line): unknown => JSON.parse(line.slice("data: ".length)));

/** Of the calls to an address several runs share, only those of one turn are the run's. */
const refusalFor = async (meta: unknown) =>
  JSON.stringify(meta) === '{"turn":"mine"}' ? null : "That turn is over.";

/** What Node's `fetch` won't send. */
const postWithHost = (gateway: ConnectionGatewayHandle, headers: Record<string, string>) =>
  new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      gateway.url,
      { method: "POST", headers: { Authorization: `Bearer ${gateway.token}`, ...headers } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
  });

describe("who may talk to the gateway", () => {
  it("refuses another host, any browser page, and a wrong or missing token", async () => {
    const gateway = await start(makeBridge().bridge);
    expect(await postWithHost(gateway, {})).toBe(200);
    expect(await postWithHost(gateway, { Host: "zeke.example:80" })).toBe(403);
    expect(await postWithHost(gateway, { Origin: "https://example.com" })).toBe(403);
    expect(await postWithHost(gateway, { Origin: gateway.url })).toBe(403);
    const ping = { id: 1, method: "ping" };
    for (const token of ["", "0".repeat(64), `${gateway.token}0`]) {
      expect((await post({ ...gateway, token }, ping)).status).toBe(401);
    }
  });

  it("has a token of its own for each server", async () => {
    const [one, two] = [await start(makeBridge().bridge), await start(makeBridge().bridge)];
    expect(one.token).toMatch(/^[0-9a-f]{64}$/);
    expect(one.token).not.toBe(two.token);
    expect((await post({ url: two.url, token: one.token }, { id: 1, method: "ping" })).status).toBe(
      401,
    );
  });

  it("takes no body over what arguments may be", async () => {
    const { bridge, calls } = makeBridge();
    const gateway = await start(bridge);
    const response = await post(gateway, {
      id: 1,
      method: "tools/call",
      params: { name: "linear_find", arguments: { text: "x".repeat(1_200_000) } },
    }).then(
      ({ status }) => status,
      () => 413, // The server may close before the body is through.
    );
    expect(response).toBe(413);
    expect(calls).toHaveLength(0);
  });
});

describe("a call", () => {
  it("says what it is and lists the run's tools as they are now", async () => {
    const world = makeBridge();
    const gateway = await start(world.bridge);
    const hello: unknown = await (await post(gateway, { id: 1, method: "initialize" })).json();
    expect(hello).toMatchObject({
      result: {
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "zeke_gateway" },
      },
    });
    const list = async (): Promise<unknown> =>
      (await post(gateway, { id: 2, method: "tools/list" })).json();
    expect(await list()).toMatchObject({ result: { tools: [{ name: "linear_find" }] } });
    world.change({ tools: [], notice: null });
    expect(await list()).toMatchObject({ result: { tools: [] } });
  });

  it("passes on the arguments and the app's whole answer", async () => {
    const { bridge, calls } = makeBridge();
    const gateway = await start(bridge);
    const response = post(gateway, callOf(7));
    await waitFor(() => calls.length === 1);
    expect(calls[0]).toMatchObject({ tool: "linear_find", args: { text: "spring" } });
    calls[0]?.answer({
      ok: true,
      content: [{ type: "text", text: "no such issue" }],
      structuredContent: { n: 0 },
      isError: true,
    });
    expect(eventsOf(await (await response).text())).toEqual([
      {
        jsonrpc: "2.0",
        id: 7,
        result: {
          content: [{ type: "text", text: "no such issue" }],
          structuredContent: { n: 0 },
          isError: true,
        },
      },
    ]);
  });

  it("answers in plain JSON a client that reads no events", async () => {
    const { bridge, calls } = makeBridge();
    const gateway = await start(bridge);
    const response = post(gateway, callOf(1), { headers: { Accept: "application/json" } });
    await waitFor(() => calls.length === 1);
    calls[0]?.answer({ ok: false, error: "declined", message: "They said no." });
    const body: unknown = await (await response).json();
    expect(body).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(body)).toContain("They said no.");
  });

  it("shows signs of life for as long as the person takes, as progress where asked", async () => {
    const { bridge, calls } = makeBridge();
    const gateway = await start(bridge, { keepAliveMillis: 5 });
    const [plain, withProgress] = [
      post(gateway, callOf(1)),
      post(gateway, callOf(2, { progressToken: "p" })),
    ];
    await waitFor(() => calls.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 60));
    for (const { answer } of calls) answer(said("done"));
    const text = await (await plain).text();
    expect(text.split(": waiting").length).toBeGreaterThan(3);
    expect(eventsOf(text)).toHaveLength(1);
    const events = eventsOf(await (await withProgress).text());
    expect(events.length).toBeGreaterThan(3);
    expect(events.slice(0, 2)).toEqual(
      [1, 2].map((progress) => ({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: "p", progress },
      })),
    );
  });

  it("sends no long progress token back over and over", async () => {
    const { bridge, calls } = makeBridge();
    const gateway = await start(bridge, { keepAliveMillis: 5 });
    const response = post(gateway, callOf(1, { progressToken: "p".repeat(257) }));
    await waitFor(() => calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    calls[0]?.answer(said("done"));
    const text = await (await response).text();
    expect(text.split(": waiting").length).toBeGreaterThan(3);
    expect(eventsOf(text)).toHaveLength(1);
  });

  it("tells of changed tools within an open call's answer, or else in the next one", async () => {
    const world = makeBridge();
    const gateway = await start(world.bridge);
    const first = post(gateway, callOf(1));
    await waitFor(() => world.calls.length === 1);
    world.change({ tools: [], notice: null });
    world.calls[0]?.answer(said("one"));
    expect(eventsOf(await (await first).text())[0]).toEqual(changed);

    const quiet = post(gateway, callOf(2));
    await waitFor(() => world.calls.length === 2);
    world.calls[1]?.answer(said("two"));
    expect(eventsOf(await (await quiet).text())).toHaveLength(1);

    world.change({ tools: [], notice: null });
    const next = post(gateway, callOf(3));
    await waitFor(() => world.calls.length === 3);
    world.calls[2]?.answer(said("three"));
    expect(eventsOf(await (await next).text())[0]).toEqual(changed);
  });
});

describe("an agent that stops waiting", () => {
  it("ends the call when it disconnects", async () => {
    const { bridge, calls } = makeBridge();
    const gateway = await start(bridge);
    const leaving = new AbortController();
    const response = post(gateway, callOf(1), { signal: leaving.signal });
    await waitFor(() => calls.length === 1);
    leaving.abort();
    await response.then((res) => res.text()).catch(() => undefined);
    await waitFor(() => calls[0]?.signal.aborted === true);
    expect(calls).toHaveLength(1);
  });

  it("ends only its own call when it cancels, though another client counts alike", async () => {
    const { bridge, calls } = makeBridge();
    const gateway = await start(bridge);
    const sessions = await Promise.all(
      [1, 2].map(async () => {
        const hello = await post(gateway, { id: 1, method: "initialize" });
        return hello.headers.get("mcp-session-id") ?? "";
      }),
    );
    expect(new Set(sessions).size).toBe(2);
    const [mine = "", other = ""] = sessions;
    const cancelled = post(gateway, callOf(5), { headers: { "Mcp-Session-Id": mine } });
    await waitFor(() => calls.length === 1);
    const kept = post(gateway, callOf(5), { headers: { "Mcp-Session-Id": other } });
    await waitFor(() => calls.length === 2);
    await post(
      gateway,
      { method: "notifications/cancelled", params: { requestId: 5 } },
      { headers: { "Mcp-Session-Id": mine } },
    );
    expect(eventsOf(await (await cancelled).text())).toEqual([]);
    expect(calls.map(({ signal }) => signal.aborted)).toEqual([true, false]);
    calls[1]?.answer(said("kept"));
    expect(eventsOf(await (await kept).text())).toHaveLength(1);
  });

  it.each(["application/json, text/event-stream", "application/json"])(
    "hears nothing more of a call it cancels while nobody knows yet whose it is (%s)",
    async (accept) => {
      const { bridge, calls } = makeBridge();
      const checks: Array<(refusal: string | null) => void> = [];
      const gateway = await start(bridge, {
        refusalFor: () => new Promise((resolve) => checks.push(resolve)),
      });
      for (const refusal of ["That turn is over.", null]) {
        const response = post(gateway, callOf(1), { headers: { Accept: accept } });
        await waitFor(() => checks.length === 1);
        await post(gateway, { method: "notifications/cancelled", params: { requestId: 1 } });
        // The check is still under way: the answer ends without it.
        expect(eventsOf(await (await response).text())).toEqual([]);
        checks.pop()?.(refusal);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(calls).toEqual([]);
    },
  );

  it("takes another call by the ID of one it cancelled, and can cancel that one too", async () => {
    const { bridge, calls } = makeBridge();
    const checks: Array<(refusal: string | null) => void> = [];
    const gateway = await start(bridge, {
      refusalFor: () => new Promise((resolve) => checks.push(resolve)),
    });
    const cancel = () =>
      post(gateway, { method: "notifications/cancelled", params: { requestId: 1 } });
    const first = post(gateway, callOf(1));
    await waitFor(() => checks.length === 1);
    await cancel();
    await (await first).text();
    const second = post(gateway, callOf(1));
    await waitFor(() => checks.length === 2);
    // The first one's end must not take the ID from the second.
    checks[0]?.(null);
    checks[1]?.(null);
    await waitFor(() => calls.length === 1);
    await cancel();
    expect(eventsOf(await (await second).text())).toEqual([]);
    expect(calls[0]?.signal.aborted).toBe(true);
  });

  it("ends no call when it doesn't say which", async () => {
    const { bridge, calls } = makeBridge();
    const gateway = await start(bridge);
    const response = post(gateway, { ...callOf(1), id: null });
    await waitFor(() => calls.length === 1);
    await post(gateway, { method: "notifications/cancelled", params: {} });
    expect(calls[0]?.signal.aborted).toBe(false);
    calls[0]?.answer(said("kept"));
    expect(eventsOf(await (await response).text())).toHaveLength(1);
  });
});

describe("an address that serves several runs", () => {
  it("tells a client that stayed of the next run's tools", async () => {
    const [first, second] = [makeBridge(), makeBridge()];
    const gateway = await start(first.bridge);
    const one = post(gateway, callOf(1));
    await waitFor(() => first.calls.length === 1);
    first.calls[0]?.answer(said("one"));
    expect(eventsOf(await (await one).text())).toHaveLength(1);
    gateway.serveRun(second.bridge);
    const two = post(gateway, callOf(2));
    await waitFor(() => second.calls.length === 1);
    second.calls[0]?.answer(said("two"));
    expect(eventsOf(await (await two).text())[0]).toEqual(changed);
  });

  it("keeps the news of changed tools for a call that is neither refused nor cancelled", async () => {
    const world = makeBridge();
    const held = Promise.withResolvers<void>();
    const gateway = await start(world.bridge, {
      refusalFor: async (meta) => {
        if (JSON.stringify(meta) === '{"turn":"slow"}') {
          await held.promise;
          return null;
        }
        return refusalFor(meta);
      },
    });
    const slow = post(gateway, callOf(1, { turn: "slow" }));
    const slowText = slow.then((response) => response.text());
    await slow;
    world.change({ tools: [], notice: null });
    await post(gateway, { method: "notifications/cancelled", params: { requestId: 1 } });
    held.resolve();
    expect(eventsOf(await slowText)).toEqual([]);
    const refused = await post(gateway, callOf(2, { turn: "old" }));
    expect(eventsOf(await refused.text())).toHaveLength(1);
    const before = world.calls.length;
    const mine = post(gateway, callOf(3, { turn: "mine" }));
    await waitFor(() => world.calls.length > before);
    world.calls.at(-1)?.answer(said("mine"));
    expect(eventsOf(await (await mine).text())[0]).toEqual(changed);
  });

  it("answers only the run being served, and only the calls that are its own", async () => {
    const [first, second] = [makeBridge(), makeBridge(["linear_other"])];
    const gateway = await start(first.bridge, { refusalFor });
    expect(await (await post(gateway, callOf(1, { turn: "old" }))).text()).toContain(
      "That turn is over.",
    );
    gateway.serveRun(second.bridge, { refusalFor });
    expect(first.listeners.size).toBe(0);
    // The first run ends after the second took over.
    gateway.endRun(first.bridge);
    const response = post(gateway, callOf(2, { turn: "mine" }));
    await waitFor(() => second.calls.length === 1);
    second.calls[0]?.answer(said("second"));
    expect(await (await response).text()).toContain("second");
    gateway.endRun(second.bridge);
    expect(await (await post(gateway, callOf(3, { turn: "mine" }))).text()).toContain(
      "no longer active",
    );
    expect(first.calls).toHaveLength(0);
    expect(second.calls).toHaveLength(1);
  });

  it("refuses once the run was cancelled, and says so of a call the run's end cut off", async () => {
    const { bridge, calls } = makeBridge();
    const stop = new AbortController();
    const gateway = await start(bridge, { signal: stop.signal });
    const cutOff = post(gateway, callOf(1));
    await waitFor(() => calls.length === 1);
    calls[0]?.endRun();
    expect(await (await cutOff).text()).toContain("outcome_unknown");
    stop.abort();
    expect(await (await post(gateway, callOf(2))).text()).toContain("no longer active");
    expect(calls).toHaveLength(1);
  });
});

/** The tools Codex gets as it loads a thread with this gateway. */
const toolsAt = async ({ handle }: CodexConnectionGateway) => {
  const answer: unknown = await (await post(handle, { id: 1, method: "tools/list" })).json();
  return JSON.stringify(answer).match(/linear_\w+/gu);
};

describe("the tools of a Codex thread", () => {
  it("are those its key was made from, also for the thread's next run", async () => {
    const transport = { request: async () => ({ config: {} }) };
    const options = { signal: new AbortController().signal, refusalFor: async () => null };
    const none = { tools: [], notice: null };
    const offerOf = async (
      { bridge }: ReturnType<typeof makeBridge>,
      current?: CodexConnectionGateway,
    ) => {
      const input = { ...makeCodexRunInput({ workDir: "/tmp" }), connectionTools: bridge };
      const offer = await readCodexConnectionOffer(transport, input, 1_000, current);
      if (offer === undefined) throw new Error("no offer");
      return offer;
    };

    const first = makeBridge(["linear_find", "linear_create"]);
    const firstOffer = await offerOf(first);
    const gateway = await serveCodexConnections(firstOffer, undefined, options);
    open.push(gateway.handle);
    first.change(none);
    expect(await toolsAt(gateway)).toEqual(["linear_find", "linear_create"]);

    const second = makeBridge(["linear_find", "linear_create"]);
    const secondOffer = await offerOf(second, gateway);
    expect(secondOffer.key).toBe(firstOffer.key);
    expect(await serveCodexConnections(secondOffer, gateway, options)).toBe(gateway);
    second.change(none);
    expect(await toolsAt(gateway)).toEqual(["linear_find", "linear_create"]);
    gateway.handle.endRun(second.bridge);
    expect(await toolsAt(gateway)).toEqual(["linear_find", "linear_create"]);

    // A change meanwhile is the next run's to see, which then has another key.
    second.change({ tools: secondOffer.tools.slice(0, 1), notice: null });
    expect((await offerOf(second, gateway)).key).not.toBe(firstOffer.key);
  });
});

describe("the gateway's name", () => {
  it("is never one that an agent could write like a server the person has", () => {
    expect(freeGatewayName([])).toBe("zeke_gateway");
    expect(freeGatewayName(["linear", "zeke"])).toBe("zeke_gateway");
    for (const theirs of ["zeke_gateway", "Zeke-Gateway", "zeke.gateway", "zeke_gateway__x"]) {
      expect(freeGatewayName([theirs])).toBe("zeke_apps");
    }
    expect(freeGatewayName(["zeke_gateway", "zeke-apps"])).toBe("zeke_apps_2");
    expect(freeGatewayName(undefined)).toMatch(/^zeke_[0-9a-f]{7}$/u);
  });
});
