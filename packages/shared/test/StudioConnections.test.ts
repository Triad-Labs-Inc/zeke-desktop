import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  ConnectionCatalog,
  ConnectionCatalogChangedCommand,
  ConnectionCatalogRequestEvent,
  ConnectionCatalogResponseCommand,
  connectionLimits,
  ConnectionToolCancelledEvent,
  ConnectionToolRequestEvent,
  ConnectionToolResponseCommand,
  ConnectionToolView,
  LocalConnectionServer,
  RemoteConnectionServer,
} from "../src/index.ts";

const throughJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const Frame = Schema.Union([
  ConnectionCatalogRequestEvent,
  ConnectionToolRequestEvent,
  ConnectionToolCancelledEvent,
  ConnectionCatalogResponseCommand,
  ConnectionToolResponseCommand,
  ConnectionCatalogChangedCommand,
]);

const ids = { requestId: "request-1", runId: "run-1" };
const tool = { name: "linear_create_issue", description: "", inputSchema: { type: "object" } };

describe("the connection frames", () => {
  it("come through the wire as they went in", () => {
    for (const frame of [
      { _tag: "connection_catalog_request", ...ids },
      { _tag: "connection_tool_request", ...ids, tool: "", arguments: { a: [1, null] } },
      { _tag: "connection_tool_request", ...ids, tool: "x", arguments: [] },
      { _tag: "connection_tool_request", ...ids, tool: "x", arguments: null },
      { _tag: "connection_tool_cancelled", ...ids },
      { _tag: "connection_catalog_response", ...ids, catalog: { tools: [tool], notice: null } },
      {
        _tag: "connection_tool_response",
        ...ids,
        response: { ok: true, content: [{ type: "text", text: "Hi" }], isError: false },
      },
      {
        _tag: "connection_tool_response",
        ...ids,
        response: { ok: false, error: "outcome_unknown", message: "It may have happened." },
      },
      { _tag: "connection_catalog_changed", runId: "run-1" },
    ]) {
      assert.deepStrictEqual<unknown>(Schema.decodeUnknownSync(Frame)(throughJson(frame)), frame);
    }
  });
});

describe("ConnectionCatalog", () => {
  const isCatalog = Schema.is(ConnectionCatalog);

  it("holds as many tools as a thread may have, and no more", () => {
    const tools = Array.from({ length: connectionLimits.maxToolsPerThread }, () => tool);
    assert.isTrue(isCatalog({ tools, notice: null }));
    assert.isFalse(isCatalog({ tools: [...tools, tool], notice: null }));
  });

  it("takes only names every agent accepts", () => {
    for (const name of ["", "a.b", "a b", "1tool", "-tool", "a".repeat(65)]) {
      assert.isFalse(isCatalog({ tools: [{ ...tool, name }], notice: null }), name);
    }
  });
});

describe("LocalConnectionServer", () => {
  it("takes the names of environment variables, never a value", () => {
    const isServer = Schema.is(LocalConnectionServer);
    const server = { _tag: "local", command: "node", args: ["a.mjs"], folder: "/work" };
    assert.isTrue(isServer({ ...server, environmentNames: ["TOKEN_PATH"] }));
    assert.isFalse(isServer({ ...server, environmentNames: ["API_KEY=abc"] }));
    assert.isFalse(isServer({ ...server, environmentNames: ["1KEY"] }));
  });
});

const isServer = (url: string) => Schema.is(RemoteConnectionServer)({ _tag: "remote", url });

describe("RemoteConnectionServer", () => {
  it("takes web addresses, never one with a sign-in inside", () => {
    assert.isTrue(isServer("https://mcp.example.com/mcp?project=1"));
    assert.isTrue(isServer("http://127.0.0.1:4000/mcp"));
    for (const url of [
      "https://user:secret@mcp.example.com/mcp",
      "https://mcp.example.com/mcp#token",
      "http://mcp.example.com/mcp",
      "file:///etc/hosts",
      "mcp.example.com",
    ]) {
      assert.isFalse(isServer(url), url);
    }
  });
});

describe("ConnectionToolView", () => {
  it("refuses a tool name under which a Block would be lost", () => {
    const isName = Schema.is(ConnectionToolView.fields.name);
    assert.isTrue(isName("constructor"));
    assert.isFalse(isName("__proto__"));
  });
});
