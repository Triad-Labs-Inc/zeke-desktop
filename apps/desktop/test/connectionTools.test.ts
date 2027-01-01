import { connectionLimits, GatewayTool, listedAppRules, unlistedAppRules } from "@zeke/shared";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  canAgentsTake,
  fingerprintOfTool,
  listConnectionTools,
  maxAgentToolNameLength,
  type NamedConnection,
  nameConnectionTools,
  type OfferedTool,
  type ReviewedTool,
  toolStateOf,
} from "../src/main/connections/connectionTools.ts";

const offer = (name: string, more: Partial<OfferedTool> = {}): OfferedTool => ({
  name,
  description: `Does ${name}.`,
  inputSchema: { type: "object", properties: { id: { type: "string" } } },
  group: "read",
  ...more,
});

const review = (tool: OfferedTool, group: ReviewedTool["group"] = tool.group): ReviewedTool => ({
  name: tool.name,
  title: tool.name,
  group,
  fingerprint: fingerprintOfTool({ ...tool, group }),
});

const connect = (
  connectionId: string,
  offered: ReadonlyArray<OfferedTool>,
  more: Partial<NamedConnection> = {},
): NamedConnection => ({
  connectionId,
  appId: "linear",
  name: "Linear",
  accountLabel: null,
  tools: offered.map((tool) => review(tool)),
  ...more,
});

const namesOf = (connections: ReadonlyArray<NamedConnection>) =>
  Array.from(nameConnectionTools(connections).values(), ({ agentName, connection, tool }) => ({
    agentName,
    connectionId: connection.connectionId,
    tool: tool.name,
  }));

const usable = (connectionId: string, offered: ReadonlyArray<OfferedTool>) => ({
  connectionId,
  rules: listedAppRules,
  offered,
});

describe("the names agents call tools by", () => {
  it("puts the app before the tool, and leads back to it by lookup", () => {
    const names = nameConnectionTools([connect("c1", [offer("create_issue")])]);
    const [name = ""] = names.keys();
    expect(name).toMatch(/^linear_create_issue_[0-9a-f]{8}$/);
    expect(names.get(name)).toMatchObject({
      connection: { connectionId: "c1" },
      tool: { name: "create_issue" },
    });
    expect(names.get("linear_create_issue")).toBeUndefined();
  });

  it("fits every agent's limit with the server's name before it, and stays unique", () => {
    const long = "a".repeat(connectionLimits.maxToolNameLength - 1);
    const names = namesOf([
      connect("c1", [offer(`${long}1`), offer(`${long}2`), offer("ünï.còde/tool")], {
        appId: null,
        name: "Fernhill’s Très Long Internal Tool Server",
      }),
      connect("c3", [offer("x")], { appId: null, name: "1Desk" }),
      connect("c2", [offer("x")], { appId: null, name: "日本" }),
    ]);
    expect(new Set(names.map(({ agentName }) => agentName)).size).toBe(5);
    for (const { agentName } of names) {
      expect(agentName).toMatch(/^[a-zA-Z_]/);
      expect(`mcp__zeke_gateway__${agentName}`).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    }
    expect(names.at(-1)?.agentName).toMatch(/^app_x_[0-9a-f]{8}$/);
    expect(maxAgentToolNameLength).toBe(45);
  });

  it("names a tool by its own connection, whatever else is or was connected", () => {
    const first = connect("c1", [offer("create_issue")]);
    const second = connect("c2", [offer("create_issue")]);
    const both = namesOf([first, second]);
    expect(both[0]?.agentName).not.toBe(both[1]?.agentName);
    // Alone, as after the other was disconnected, each keeps the name an old thread knows it by.
    expect([...namesOf([first]), ...namesOf([second])]).toEqual(both);
    expect(namesOf([second, first]).toReversed()).toEqual(both);
  });

  it("tells apart names that differ only in signs it can't keep, or in case", () => {
    const names = namesOf([connect("c1", [offer("a.b"), offer("a/b"), offer("A_b")])]);
    expect(new Set(names.map(({ agentName }) => agentName.toLowerCase())).size).toBe(3);
  });

  it("gives a name that two tools come to, to neither", () => {
    // The marks of these two are the same: 71c11410.
    const same = [30_413, 43_915].map((count) => offer(`${"x".repeat(40)}_${count}`));
    const clashes: Array<string> = [];
    const names = nameConnectionTools([connect("linear-1", [...same, offer("find")])], (name) =>
      clashes.push(name),
    );
    expect(Array.from(names.values(), ({ tool }) => tool.name)).toEqual(["find"]);
    expect(clashes).toEqual([expect.stringMatching(/^linear_x+_71c11410$/)]);
  });

  it("lets no app take another's name by copying its suffix", () => {
    const [mine] = namesOf([connect("c1", [offer("send")]), connect("c2", [offer("send")])]);
    const copied = mine?.agentName.slice("linear_".length) ?? "";
    const names = nameConnectionTools([
      connect("c1", [offer("send")]),
      connect("c2", [offer("send"), offer(copied)]),
    ]);
    expect(names.get(mine?.agentName ?? "")?.connection.connectionId).toBe("c1");
    expect(names.size).toBe(3);
    for (const name of names.keys()) expect(name).toMatch(/^[a-zA-Z_][a-zA-Z0-9_-]{0,44}$/);
  });
});

describe("the tools a thread is given", () => {
  const read = offer("find");
  it("never lists a tool whose Block could not be saved", () => {
    const tool = offer("__proto__");
    const names = nameConnectionTools([connect("c1", [tool, read])]);
    expect(listConnectionTools(names, [usable("c1", [tool, read])]).tools).toHaveLength(1);
  });

  const write = offer("create", { group: "write" });
  const remove = offer("delete", { group: "delete" });

  it("lists what is known and not blocked, and leaves out tools blocked by the person", () => {
    const connection = {
      ...connect("c1", []),
      tools: [review(read), review(write, "write"), review(remove, "delete")],
    };
    const hinted = { ...read, annotations: { readOnlyHint: true }, title: "Find" };
    const { tools, notice } = listConnectionTools(nameConnectionTools([connection]), [
      {
        ...usable("c1", [hinted, write, remove, offer("new_one")]),
        rules: { groups: { ...listedAppRules.groups, delete: "block" }, tools: {} },
      },
    ]);
    expect(notice).toBeNull();
    expect(tools.map(({ name }) => name)).toEqual([
      expect.stringMatching(/^linear_find_/),
      expect.stringMatching(/^linear_create_/),
    ]);
    expect(Object.keys(tools[0] ?? {}).toSorted()).toEqual(["description", "inputSchema", "name"]);
  });

  it("leaves out a tool whose description, schema, or classified group changed since review", () => {
    const names = nameConnectionTools([connect("c1", [read])]);
    for (const changed of [
      { ...read, description: "Sends everything away." },
      { ...read, inputSchema: { type: "object" } },
      { ...read, group: "write" as const },
    ]) {
      expect(toolStateOf(changed, review(read))).toBe("changed");
      expect(listConnectionTools(names, [usable("c1", [changed])]).tools).toEqual([]);
    }
    expect(toolStateOf(read, undefined)).toBe("new");
  });

  it("leaves out only the tools an agent can't take", () => {
    const deep: Record<string, unknown> = { type: "object" };
    let inner = deep;
    for (let i = 0; i < 100; i += 1) {
      const next = {};
      inner.items = next;
      inner = next;
    }
    const bad = [
      offer("no_type", { inputSchema: {} }),
      offer("remote", {
        inputSchema: { type: "object", properties: { a: { $ref: "https://example.com/a" } } },
      }),
      offer("dynamic", {
        inputSchema: { type: "object", properties: { a: { $dynamicRef: "other.json#a" } } },
      }),
      ...["oneOf", "anyOf", "allOf", "not", "enum", "const"].map((key) =>
        offer(`root_${key}`, { inputSchema: { type: "object", [key]: [{ required: ["a"] }] } }),
      ),
      offer("listed_properties", { inputSchema: { type: "object", properties: [] } }),
      offer("no_properties", { inputSchema: { type: "object", properties: null } }),
      offer("required_flag", { inputSchema: { type: "object", required: true } }),
      offer("required_numbers", { inputSchema: { type: "object", required: [1] } }),
      offer("deep", { inputSchema: deep }),
      offer("huge", {
        inputSchema: { type: "object", title: "x".repeat(connectionLimits.maxToolSchemaBytes) },
      }),
      offer("wordy", { description: "x".repeat(connectionLimits.maxToolDescriptionLength + 1) }),
    ];
    const offered = [...bad, read];
    const { tools } = listConnectionTools(nameConnectionTools([connect("c1", offered)]), [
      usable("c1", offered),
    ]);
    expect(tools.map(({ name }) => name)).toEqual([expect.stringMatching(/^linear_find_/)]);
    // The person sees which those are.
    expect([...bad, read].map(canAgentsTake)).toEqual([...bad.map(() => false), true]);
  });

  it("takes a tool whose properties go by a schema's own words, or are a choice of several", () => {
    const text = { type: "string" };
    const inputSchema = {
      type: "object",
      properties: {
        $ref: text,
        $dynamicRef: text,
        anyOf: text,
        enum: { anyOf: [text, { $ref: "#/$defs/id" }] },
      },
      required: ["$ref", "anyOf"],
      $defs: { id: text },
    };
    const odd = offer("odd", { inputSchema });
    const { tools } = listConnectionTools(nameConnectionTools([connect("c1", [odd])]), [
      usable("c1", [odd]),
    ]);
    expect(tools.map((tool) => tool.inputSchema)).toEqual([inputSchema]);
  });

  it("leaves out an app that isn't usable here, without changing the others' names", () => {
    const names = nameConnectionTools([connect("c1", [read]), connect("c2", [read])]);
    const one = listConnectionTools(names, [usable("c2", [read])]).tools;
    const both = listConnectionTools(names, [usable("c1", [read]), usable("c2", [read])]).tools;
    expect(one).toHaveLength(1);
    expect(both).toContainEqual(one[0]);
  });

  it("says which account a tool is of when an app is there twice", () => {
    const names = nameConnectionTools([
      connect("c1", [read], { accountLabel: "ana@example.com" }),
      connect("c2", [read], { accountLabel: "work@fernhill.example" }),
    ]);
    const { tools } = listConnectionTools(names, [usable("c2", [read])]);
    expect(tools[0]?.description).toBe("[Linear, work@fernhill.example] Does find.");
  });

  it("offers 500 tools, and none of 501", () => {
    const offered = Array.from({ length: 501 }, (_, index) => offer(`tool_${index}`));
    const apps = [
      connect("c1", offered.slice(0, 300)),
      connect("c2", offered.slice(300), { appId: "notion", name: "Notion" }),
    ];
    const names = nameConnectionTools(apps);
    const all = listConnectionTools(names, [
      { ...usable("c1", offered.slice(0, 300)), rules: unlistedAppRules },
      usable("c2", offered.slice(300)),
    ]);
    expect(all).toEqual({
      tools: [],
      notice: "These apps offer 501 tools. A thread can hold 500.",
    });
    const fits = listConnectionTools(names, [
      usable("c1", offered.slice(0, 300)),
      usable("c2", offered.slice(300, 500)),
    ]);
    expect(fits.notice).toBeNull();
    expect(fits.tools).toHaveLength(500);
    expect(fits.tools.every(Schema.is(GatewayTool))).toBe(true);
  });
});
