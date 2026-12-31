import { assert, describe, it } from "@effect/vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { localServerOrigin } from "@zeke/shared";
import { type Duration, Effect } from "effect";
import { afterEach, vi } from "vitest";
import { answerMcp } from "../src/connectedAgents/agentMcpServer.ts";
import { defineConnectionTool } from "../src/connectedAgents/agentTool.ts";
import { agentTools } from "../src/connectedAgents/agentTools.ts";
import { callTool, depsOf, listOf, postMcp, toolAnswerOf, toolCall } from "./testAgentCalls.ts";
import { type Ada, makeAda, makeAdaWith } from "./testAgentSignIn.ts";
import { makeSignInServer, makeTestHandler } from "./testBetterAuth.ts";
import { readJson, timeout } from "./testConnectedAgents.ts";

/** `/mcp` itself: every protocol version apps speak, who gets in, and its limits. */

afterEach(() => {
  vi.restoreAllMocks();
});

const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const versions = ["2024-10-07", "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const modern = "2026-07-28";

const headersOf = (init: RequestInit | undefined) =>
  init?.headers === undefined ? {} : { headers: init.headers };

const statusOf = (answer: Effect.Effect<Response>) => Effect.map(answer, ({ status }) => status);

/** The official client over the Worker's handler; `types` is what each POST was answered with. */
const clientOf = (
  { fetch }: Ada,
  token: string,
  options: ConstructorParameters<typeof Client>[1],
) => {
  const types: Array<string | null> = [];
  const client = new Client({ name: "test", version: "1.0.0" }, options);
  const transport = new StreamableHTTPClientTransport(new URL(`${localServerOrigin}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: async (url, init) => {
      const answer = await Effect.runPromise(fetch(new URL(url).pathname, init));
      if (init?.method === "POST" && answer.status === 200) {
        types.push(answer.headers.get("content-type"));
      }
      return answer;
    },
  });
  return { client, transport, types };
};

const useClient = (t: Ada, token: string, options: ConstructorParameters<typeof Client>[1]) =>
  Effect.promise(async () => {
    const { client, transport, types } = clientOf(t, token, options);
    await client.connect(transport);
    const { tools } = await client.listTools();
    const called = await client.callTool({ name: "list_workspaces", arguments: {} });
    const said = {
      version: client.getNegotiatedProtocolVersion(),
      instructions: client.getInstructions(),
      session: transport.sessionId,
      tools,
      workspaces: listOf(toolAnswerOf(called).data["workspaces"]).map(({ name }) => name),
    };
    await client.close();
    return { ...said, types };
  });

describe("the MCP server", () => {
  it.live(
    "speaks every version of the protocol apps use, without a session",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const { access } = yield* t.connect(yield* t.register);
        const spoken = [
          ...versions.map((version) => ({
            version,
            options: { supportedProtocolVersions: [version] },
          })),
          { version: modern, options: { versionNegotiation: { mode: { pin: modern } } } },
          { version: modern, options: { versionNegotiation: { mode: "auto" as const } } },
        ];
        for (const { version, options } of spoken) {
          const said = yield* useClient(t, access, options);
          assert.strictEqual(said.version, version);
          assert.include(said.instructions ?? "", "Call list_workspaces first.", version);
          assert.isUndefined(said.session, version);
          assert.deepStrictEqual(
            said.tools.map(({ name }) => name),
            agentTools.map(({ name }) => name),
            version,
          );
          assert.deepStrictEqual(
            said.tools.filter(({ annotations }) => annotations?.readOnlyHint !== true),
            said.tools.filter(({ name }) => name === "send_message"),
          );
          assert.deepStrictEqual(said.workspaces, ["Fernhill Labs"], version);
          assert.isAbove(said.types.length, 0);
          assert.isTrue(said.types.every((type) => type?.startsWith("application/json") === true));
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "answers a request that nothing came before, and a batch",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const { access } = yield* t.connect(yield* t.register);
        assert.isFalse((yield* callTool(t, access, "list_workspaces", {})).refused);
        const notified = yield* postMcp(t, access, {
          jsonrpc: "2.0",
          method: "notifications/initialized",
        });
        assert.strictEqual(notified.status, 202);
        const batch = yield* postMcp(
          t,
          access,
          [toolCall("list_workspaces", {}, 1), toolCall("list_workspaces", {}, 2)],
          { "mcp-protocol-version": "2025-03-26" },
        );
        const answers = yield* Effect.promise(async (): Promise<unknown> => batch.json());
        assert.deepStrictEqual(
          listOf(answers).map(({ id }) => id),
          [1, 2],
        );
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "refuses an unknown tool and wrong arguments without doing anything",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const { access } = yield* t.connect(yield* t.register);
        const unknown = yield* readJson(yield* postMcp(t, access, toolCall("delete_all", {})));
        assert.isUndefined(unknown["result"]);
        assert.isDefined(unknown["error"]);
        for (const [name, input] of [
          ["list_channels", {}],
          ["list_channels", { workspace: t.fernhill, limit: 1_000 }],
          ["list_channels", { workspace: t.fernhill, userId: "someone" }],
          ["list_workspaces", { workspace: t.fernhill }],
          ["read_channel", { workspace: t.fernhill }],
          ["read_channel", { workspace: `${t.fernhill}\u0000`, channel: "general" }],
          ["search_messages", { workspace: t.fernhill, query: "a".repeat(5_000) }],
        ] as const) {
          assert.isTrue((yield* callTool(t, access, name, input)).refused, name);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("who gets in to /mcp", () => {
  it.live(
    "sends an app without a live token to sign in, whatever it asks",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const about = `resource_metadata="${localServerOrigin}/.well-known/oauth-protected-resource/mcp", scope="read"`;
        const first = yield* postMcp(t, undefined, listTools);
        assert.strictEqual(first.status, 401);
        assert.strictEqual(first.headers.get("www-authenticate"), `Bearer ${about}`);
        // A web page's app must be able to read where to sign in.
        assert.strictEqual(first.headers.get("access-control-allow-origin"), "*");
        for (const header of ["www-authenticate", "retry-after", "mcp-protocol-version"]) {
          assert.include(first.headers.get("access-control-expose-headers"), header);
        }
        assert.isNull(first.headers.get("access-control-allow-credentials"));

        const clientId = yield* t.register;
        const { access, refresh } = yield* t.connect(clientId);
        assert.strictEqual(yield* statusOf(postMcp(t, access, listTools)), 200);
        // Ada's own session is no way in: neither its cookie nor its token.
        const cookie = yield* postMcp(t, undefined, listTools, { cookie: t.ada.cookie });
        assert.strictEqual(cookie.status, 401);
        for (const token of [t.ada.token, refresh, "made-up", `${access}x`]) {
          assert.strictEqual(yield* statusOf(postMcp(t, token, listTools)), 401);
        }
        const connection = yield* t.connectionTo(clientId);
        assert.isDefined(connection);
        yield* t.disconnect(connection);
        const ended = yield* postMcp(t, access, listTools);
        assert.strictEqual(ended.status, 401);
        assert.strictEqual(
          ended.headers.get("www-authenticate"),
          `Bearer error="invalid_token", ${about}`,
        );
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "has no stream to open and no session to end, and lets a web page ask",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const { access } = yield* t.connect(yield* t.register);
        for (const method of ["GET", "DELETE"]) {
          const signedIn = yield* t.fetch("/mcp", {
            method,
            headers: { authorization: `Bearer ${access}` },
          });
          assert.strictEqual(signedIn.status, 405, method);
          assert.strictEqual(signedIn.headers.get("allow"), "POST");
          assert.strictEqual(yield* statusOf(t.fetch("/mcp", { method })), 401, method);
        }
        const preflight = yield* t.fetch("/mcp", {
          method: "OPTIONS",
          headers: {
            origin: "http://localhost:6274",
            "access-control-request-method": "POST",
            "access-control-request-headers": "authorization, mcp-protocol-version, mcp-method",
          },
        });
        assert.isTrue(preflight.ok);
        assert.strictEqual(preflight.headers.get("access-control-allow-origin"), "*");
        const allowed = preflight.headers.get("access-control-allow-headers")?.toLowerCase() ?? "";
        for (const header of [
          "authorization",
          "content-type",
          "mcp-protocol-version",
          "mcp-method",
          "mcp-name",
        ]) {
          assert.include(allowed, header);
        }
        const page = yield* postMcp(t, access, listTools, { origin: "http://localhost:6274" });
        assert.strictEqual(page.status, 200);
        assert.strictEqual(page.headers.get("access-control-allow-origin"), "*");
        assert.strictEqual(page.headers.get("cache-control"), "no-store");
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is a plain 404 while connected agents are off",
    () =>
      Effect.gen(function* () {
        const { auth } = yield* makeSignInServer;
        const handler = makeTestHandler(auth);
        for (const method of ["GET", "POST", "OPTIONS"]) {
          const answer = yield* Effect.promise(() => handler("/mcp", { method }));
          const other = yield* Effect.promise(() => handler("/nothing-here", { method }));
          assert.strictEqual(answer.status, other.status);
          assert.isNull(answer.headers.get("www-authenticate"));
        }
      }),
    timeout,
  );
});

describe("the limits of /mcp", () => {
  it.live(
    "refuses what is too large, too many at once or not JSON",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const { access } = yield* t.connect(yield* t.register);
        const large = toolCall("list_workspaces", { filler: "a".repeat(300 * 1024) });
        assert.strictEqual(yield* statusOf(postMcp(t, access, large)), 413);
        assert.strictEqual(yield* statusOf(postMcp(t, access, "{")), 400);
        assert.strictEqual(yield* statusOf(postMcp(t, access, "")), 400);
        const many = Array.from({ length: 11 }, (_, id) => toolCall("list_workspaces", {}, id));
        assert.strictEqual(yield* statusOf(postMcp(t, access, many)), 400);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "counts every message of a connection, and strangers by address",
    () =>
      Effect.gen(function* () {
        const calls = new Map<string, number>();
        let strangers = 0;
        let lookups = 0;
        const t = yield* makeAdaWith({
          allowsCall: (id) =>
            Effect.sync(() => {
              calls.set(id, (calls.get(id) ?? 0) + 1);
              return (calls.get(id) ?? 0) <= 3;
            }),
          allowsRequest: () => Effect.sync(() => (strangers += 1) <= 60),
          allowsLookup: () => Effect.sync(() => (lookups += 1) <= 1000),
        });
        const clientId = yield* t.register;
        const { access } = yield* t.connect(clientId);
        const id = (yield* t.connectionTo(clientId))?.id ?? "";
        const two = [toolCall("list_workspaces", {}, 1), toolCall("list_workspaces", {}, 2)];
        const before = strangers;
        assert.strictEqual(yield* statusOf(postMcp(t, access, two)), 200);
        assert.deepStrictEqual([...calls], [[id, 2]]);
        const over = yield* postMcp(t, access, two);
        assert.strictEqual(over.status, 429);
        assert.strictEqual(over.headers.get("retry-after"), "60");
        assert.strictEqual(strangers, before);
        // Refused before its body is read.
        assert.strictEqual(yield* statusOf(postMcp(t, access, "{")), 429);

        for (const method of ["GET", "DELETE"]) {
          strangers = 59;
          const ask = t.fetch("/mcp", { method, headers: { authorization: "Bearer made-up" } });
          assert.strictEqual(yield* statusOf(ask), 405, method);
          assert.strictEqual(yield* statusOf(ask), 429, method);
        }
        strangers = 60;
        assert.strictEqual(yield* statusOf(postMcp(t, "made-up", listTools)), 429);
        assert.strictEqual(yield* statusOf(postMcp(t, undefined, listTools)), 429);

        // Past the wide limit nothing is looked up: not one call or stranger more is counted.
        strangers = 0;
        lookups = 1000;
        const counted = [...calls];
        for (const token of ["made-up", access]) {
          assert.strictEqual(yield* statusOf(postMcp(t, token, listTools)), 429);
        }
        assert.strictEqual(strangers, 0);
        assert.deepStrictEqual([...calls], counted);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "stop a tool that takes too long, or whose request ended, in either form of the protocol",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAda;
        const clientId = yield* t.register;
        yield* t.connect(clientId);
        const connection = yield* t.connectionTo(clientId);
        assert.isDefined(connection);
        let started = 0;
        let stopped = 0;
        const slow = defineConnectionTool({
          name: "take_ages",
          title: "Take ages",
          description: "For this test.",
          run: () =>
            Effect.suspend(() => {
              started += 1;
              return Effect.never;
            }).pipe(Effect.onInterrupt(() => Effect.sync(() => (stopped += 1)))),
        });
        /** One call by the official client, over a server with these limits. */
        const call = (
          options: ConstructorParameters<typeof Client>[1],
          limits: { readonly call: Duration.Input; readonly request: Duration.Input },
        ) =>
          Effect.promise(async () => {
            const client = new Client({ name: "test", version: "1.0.0" }, options);
            const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
              fetch: (url, init) =>
                Effect.runPromise(
                  answerMcp({
                    connection,
                    ...depsOf(t),
                    request: new Request(url, {
                      method: init?.method ?? "GET",
                      ...headersOf(init),
                    }),
                    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
                    tools: [slow],
                    callTimeout: limits.call,
                  }).pipe(
                    Effect.map((answer) =>
                      answer === "ended" ? new Response(null, { status: 401 }) : answer,
                    ),
                    Effect.timeoutOrElse({
                      duration: limits.request,
                      orElse: () => Effect.succeed(new Response(null, { status: 504 })),
                    }),
                  ),
                ),
            });
            await client.connect(transport);
            try {
              return toolAnswerOf(await client.callTool({ name: "take_ages", arguments: {} })).text;
            } catch {
              return "failed";
            } finally {
              await client.close();
            }
          });
        for (const options of [
          { supportedProtocolVersions: ["2025-11-25"] },
          { versionNegotiation: { mode: { pin: modern } } },
        ]) {
          started = 0;
          stopped = 0;
          assert.strictEqual(
            yield* call(options, { call: "50 millis", request: "10 seconds" }),
            "Zeke took too long to answer. Try again.",
          );
          assert.deepStrictEqual([started, stopped], [1, 1]);
          assert.strictEqual(
            yield* call(options, { call: "10 seconds", request: "500 millis" }),
            "failed",
          );
          assert.deepStrictEqual([started, stopped], [2, 2]);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "answer a request that nothing else answered in time",
    () =>
      Effect.gen(function* () {
        const t = yield* makeAdaWith({ mcpTimeout: "50 millis", allowsCall: () => Effect.never });
        const { access } = yield* t.connect(yield* t.register);
        const late = yield* postMcp(t, access, listTools);
        assert.strictEqual(late.status, 504);
        assert.strictEqual(late.headers.get("access-control-allow-origin"), "*");
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "writes nothing about a call anywhere",
    () =>
      Effect.gen(function* () {
        const lines: Array<string> = [];
        for (const level of ["debug", "log", "info", "warn", "error"] as const) {
          vi.spyOn(console, level).mockImplementation((...said: Array<unknown>) => {
            lines.push(said.map(String).join(" "));
          });
        }
        const t = yield* makeAda;
        const { access } = yield* t.connect(yield* t.register);
        yield* callTool(t, access, "search_messages", {
          workspace: t.fernhill,
          query: "zebrafish",
        });
        yield* postMcp(t, access, toolCall("zebrafish", { zebrafish: "zebrafish" }));
        yield* callTool(t, access, "list_channels", { workspace: 7, zebrafish: "zebrafish" });
        yield* postMcp(t, access, '{"zebrafish":');
        const all = [...lines, ...t.logLines].join("\n");
        for (const secret of ["zebrafish", access, "Fernhill", t.fernhill, t.ada.user.id]) {
          assert.notInclude(all, secret);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );
});
