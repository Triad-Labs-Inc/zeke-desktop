import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { makeLocalServerWire } from "../src/main/connections/local/localServerTransport.ts";
import { connectLocalServer } from "../src/main/connections/remote/localMcpClient.ts";
import { waitFor } from "./studioRunnerTestHelpers.ts";

const { signal } = new AbortController();
const decodeAsked = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.optionalKey(Schema.Number), method: Schema.String }),
  ),
);

/** A client on a line whose other end is the test. Lists wait in `asked` for their answer. */
const connect = async (tellsOfChanges = true) => {
  const asked: Array<(tools: ReadonlyArray<Readonly<Record<string, unknown>>>) => void> = [];
  let notices = 0;
  const say = (message: object) =>
    queueMicrotask(() => wire.received(JSON.stringify({ jsonrpc: "2.0", ...message })));
  const hear = ({ id, method }: ReturnType<typeof decodeAsked>) => {
    if (method === "initialize") {
      const capabilities = { tools: tellsOfChanges ? { listChanged: true } : {} };
      const serverInfo = { name: "fixture", version: "1" };
      say({ id, result: { protocolVersion: "2025-06-18", capabilities, serverInfo } });
    }
    if (method === "tools/list") {
      asked.push((tools) => say({ id, result: { tools } }));
    }
  };
  const wire = makeLocalServerWire({
    send: (text) => {
      hear(decodeAsked(text));
      return true;
    },
    close: () => {},
  });
  const client = await connectLocalServer(
    wire.transport,
    signal,
    () => {
      notices += 1;
    },
    "1.2.3",
  );
  return {
    asked,
    listTools: () => client.listTools(signal),
    list: async () => (await client.listTools(signal)).map(({ name }) => name),
    mark: () => client.toolsMark(),
    notices: () => notices,
    saysChanged: () => say({ method: "notifications/tools/list_changed" }),
  };
};

describe("the tools of a server on this computer", () => {
  it("count as changed at once when it says so, and are told of once", async () => {
    const { asked, list, mark, notices, saysChanged } = await connect();
    const before = mark();
    expect(before).toBeDefined();
    const listing = list();
    await waitFor(() => asked.length === 1);
    expect(mark()).toBe(before);
    saysChanged();
    await waitFor(() => mark() !== before);
    expect(notices()).toBe(0);
    saysChanged();
    asked[0]?.([{ name: "old", inputSchema: { type: "object" } }]);
    expect(await listing).toEqual(["old"]);
    await waitFor(() => notices() > 0);
    expect(notices()).toBe(1);
  });

  it("classifies local tools from MCP annotations with safe defaults", async () => {
    const { asked, listTools } = await connect();
    const listing = listTools();
    await waitFor(() => asked.length === 1);
    asked[0]?.([
      { name: "read_it", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      {
        name: "write_it",
        inputSchema: { type: "object" },
        annotations: { destructiveHint: false },
      },
      { name: "plain", inputSchema: { type: "object" } },
    ]);
    expect((await listing).map(({ name, group }) => [name, group])).toEqual([
      ["read_it", "read"],
      ["write_it", "write"],
      ["plain", "delete"],
    ]);
  });

  it("have no mark when it doesn't say that it tells of changes", async () => {
    const { mark } = await connect(false);
    expect(mark()).toBeUndefined();
  });
});
