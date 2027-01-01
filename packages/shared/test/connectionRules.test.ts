import { assert, describe, it } from "@effect/vitest";
import {
  canAllowForThread,
  connectionAccessRules,
  type ConnectionCallDecision,
  type ConnectionCallFacts,
  connectionRuleOf,
  connectionToolGroupOf,
  connectionToolIdentity,
  decideConnectionCall,
  isConnectionInProject,
  isConnectionOnInThread,
  listedAppRules,
  mayRetryConnectionCall,
  studioPermissionModes,
  unlistedAppRules,
  withGroupRule,
} from "../src/index.ts";

const both = [false, true] as const;

const everyCall: ReadonlyArray<ConnectionCallFacts> = connectionAccessRules.flatMap((rule) =>
  studioPermissionModes.flatMap((permissionMode) =>
    both.flatMap((stillAsksInFullAccess) =>
      both.flatMap((fullAccessMayUseApps) =>
        both.map((isAllowedInThread) => ({
          rule,
          group: "write" as const,
          permissionMode,
          stillAsksInFullAccess,
          fullAccessMayUseApps,
          isAllowedInThread,
          toolState: "known" as const,
          isReadOnlyThread: false,
        })),
      ),
    ),
  ),
);

const run: ConnectionCallDecision = { kind: "run" };
const blocked: ConnectionCallDecision = { kind: "refuse", reason: "blocked_by_person" };

describe("decideConnectionCall", () => {
  it("always runs Allow and never runs Block, in every mode", () => {
    for (const facts of everyCall.filter(({ rule }) => rule === "allow")) {
      assert.deepStrictEqual(decideConnectionCall(facts), run);
    }
    for (const facts of everyCall.filter(({ rule }) => rule === "block")) {
      assert.deepStrictEqual(decideConnectionCall(facts), blocked);
    }
  });

  it("runs Ask only when allowed for the thread or covered by Full access", () => {
    for (const facts of everyCall.filter(({ rule }) => rule === "ask")) {
      const isCovered = facts.permissionMode === "full_access" && !facts.stillAsksInFullAccess;
      const expected: ConnectionCallDecision =
        facts.isAllowedInThread || (isCovered && facts.fullAccessMayUseApps)
          ? run
          : { kind: "ask", needsFullAccessConsent: isCovered };
      assert.deepStrictEqual(decideConnectionCall(facts), expected, JSON.stringify(facts));
    }
  });

  it("asks about a deletion again, even in a thread it was allowed in", () => {
    assert.deepStrictEqual(
      decideConnectionCall({
        rule: "ask",
        group: "delete",
        toolState: "known",
        permissionMode: "supervised",
        isReadOnlyThread: false,
        stillAsksInFullAccess: false,
        fullAccessMayUseApps: false,
        isAllowedInThread: true,
      }),
      { kind: "ask", needsFullAccessConsent: false },
    );
  });

  it("refuses everything in a thread that only reads", () => {
    for (const facts of everyCall) {
      assert.deepStrictEqual(decideConnectionCall({ ...facts, isReadOnlyThread: true }), {
        kind: "refuse",
        reason: "thread_only_reads",
      });
    }
  });

  it("refuses a new or changed tool whatever the rule says", () => {
    for (const facts of everyCall) {
      for (const toolState of ["new", "changed"] as const) {
        assert.deepStrictEqual(decideConnectionCall({ ...facts, toolState }), {
          kind: "refuse",
          reason: "tool_needs_review",
        });
      }
    }
  });
});

describe("connectionToolGroupOf", () => {
  it("classifies tools from MCP annotations with safe MCP defaults", () => {
    assert.strictEqual(connectionToolGroupOf({ readOnlyHint: true }), "read");
    assert.strictEqual(
      connectionToolGroupOf({ readOnlyHint: true, destructiveHint: false }),
      "read",
    );
    // Per MCP spec, destructiveHint is meaningful only when readOnlyHint is false.
    assert.strictEqual(
      connectionToolGroupOf({ readOnlyHint: true, destructiveHint: true }),
      "read",
    );
    assert.strictEqual(
      connectionToolGroupOf({ readOnlyHint: false, destructiveHint: false }),
      "write",
    );
    assert.strictEqual(connectionToolGroupOf({ destructiveHint: false }), "write");
    assert.strictEqual(
      connectionToolGroupOf({ readOnlyHint: false, destructiveHint: true }),
      "delete",
    );
    assert.strictEqual(connectionToolGroupOf({ readOnlyHint: false }), "delete");
    assert.strictEqual(connectionToolGroupOf({ destructiveHint: true }), "delete");
    assert.strictEqual(connectionToolGroupOf({}), "delete");
    assert.strictEqual(connectionToolGroupOf(undefined), "delete");
  });
});

describe("connectionRuleOf", () => {
  it("goes by the tool's own rule, then by its group, and blocks nothing by default", () => {
    const rules = { ...listedAppRules, tools: { create_issue: "allow" as const } };
    assert.strictEqual(connectionRuleOf(rules, { name: "lookup", group: "read" }), "allow");
    assert.strictEqual(connectionRuleOf(rules, { name: "create_issue", group: "write" }), "allow");
    assert.strictEqual(connectionRuleOf(rules, { name: "comment", group: "write" }), "ask");
    assert.strictEqual(connectionRuleOf(rules, { name: "remove", group: "delete" }), "ask");
  });

  it("is not fooled by a tool named like something every object has", () => {
    assert.strictEqual(
      connectionRuleOf(listedAppRules, { name: "constructor", group: "delete" }),
      "ask",
    );
  });

  it("asks about everything in an app that is not listed", () => {
    for (const group of ["read", "write", "delete"] as const) {
      assert.strictEqual(connectionRuleOf(unlistedAppRules, { name: "x", group }), "ask");
    }
  });
});

describe("where a connection works", () => {
  it("covers threads without a project only when it covers all of them", () => {
    assert.isTrue(isConnectionInProject(null, null));
    assert.isTrue(isConnectionInProject(null, "p1"));
    assert.isTrue(isConnectionInProject(["p1"], "p1"));
    assert.isFalse(isConnectionInProject(["p1"], "p2"));
    assert.isFalse(isConnectionInProject(["p1"], null));
    assert.isFalse(isConnectionInProject([], "p1"));
  });

  it("goes by the thread's choice, but never beyond the threads above it", () => {
    const thread = { choice: undefined, isOnInNewThreads: true, isOnInThreadsAbove: true };
    assert.isTrue(isConnectionOnInThread(thread));
    assert.isFalse(isConnectionOnInThread({ ...thread, choice: false }));
    assert.isTrue(isConnectionOnInThread({ ...thread, isOnInNewThreads: false, choice: true }));
    assert.isFalse(isConnectionOnInThread({ ...thread, choice: true, isOnInThreadsAbove: false }));
  });
});

describe("what one yes and one try cover", () => {
  it("never lets a yes to a deletion cover the next one", () => {
    assert.isTrue(canAllowForThread("write"));
    assert.isFalse(canAllowForThread("delete"));
  });

  it("only sends a lookup again by itself", () => {
    assert.isTrue(mayRetryConnectionCall("read"));
    assert.isFalse(mayRetryConnectionCall("write"));
    assert.isFalse(mayRetryConnectionCall("delete"));
  });
});

describe("connectionToolIdentity", () => {
  const tool = {
    name: "create_issue",
    description: "Creates an issue.",
    inputSchema: { type: "object", properties: { title: { type: "string" }, team: {} } },
    group: "write" as const,
  };

  it("is the same whatever order an app sends the keys in", () => {
    assert.strictEqual(
      connectionToolIdentity({
        ...tool,
        inputSchema: { properties: { team: {}, title: { type: "string" } }, type: "object" },
      }),
      connectionToolIdentity(tool),
    );
  });

  it("changes with the name, description, schema, or classified group", () => {
    const changed = [
      { ...tool, name: "create_issues" },
      { ...tool, description: "Creates an issue and emails it." },
      { ...tool, inputSchema: { ...tool.inputSchema, required: ["title"] } },
      { ...tool, group: "read" as const },
      { ...tool, group: "delete" as const },
    ];
    for (const other of changed) {
      assert.notStrictEqual(connectionToolIdentity(other), connectionToolIdentity(tool));
    }
  });
});

describe("a group's new rule", () => {
  const rules = {
    groups: listedAppRules.groups,
    tools: { find: "block", open: "allow", gone: "ask" },
  } as const;
  const offered = [
    { name: "find", group: "read" },
    { name: "open", group: "write" },
  ] as const;
  const toolsWith = (rule: "allow" | "ask" | "block") =>
    withGroupRule(rules, offered, { group: "read", rule }).tools;

  it("leaves a tool that isn't offered with the stricter of the two", () => {
    assert.deepStrictEqual(toolsWith("allow"), { open: "allow", gone: "ask" });
    assert.deepStrictEqual(toolsWith("ask"), { open: "allow", gone: "ask" });
    assert.deepStrictEqual(toolsWith("block"), { open: "allow", gone: "block" });
  });

  it("scopes group edits per group when a tool spans known groups or has an unloaded variant", () => {
    const multiOffered = [
      { name: "echo", group: "read" as const },
      { name: "echo", group: "delete" as const },
      { name: "dual", group: "read" as const },
    ];
    // Allowing Read splits echo's Block onto Delete so Delete stays blocked while Read is allowed.
    const allowedRead = withGroupRule(
      { groups: listedAppRules.groups, tools: { echo: "block", dual: "block" } },
      multiOffered,
      { group: "read", rule: "allow" },
      new Set(["dual"]),
    );
    assert.strictEqual(connectionRuleOf(allowedRead, { name: "echo", group: "read" }), "allow");
    assert.strictEqual(connectionRuleOf(allowedRead, { name: "echo", group: "delete" }), "block");
    // Unloaded variant of dual stays blocked when loosening another group.
    assert.strictEqual(connectionRuleOf(allowedRead, { name: "dual", group: "delete" }), "block");

    // Blocking Read splits echo's Allow onto Delete so Delete is not blocked by editing Read.
    const blockedRead = withGroupRule(
      { groups: listedAppRules.groups, tools: { echo: "allow", dual: "allow" } },
      multiOffered,
      { group: "read", rule: "block" },
      new Set(["dual"]),
    );
    assert.strictEqual(connectionRuleOf(blockedRead, { name: "echo", group: "read" }), "block");
    assert.strictEqual(connectionRuleOf(blockedRead, { name: "echo", group: "delete" }), "allow");
    assert.strictEqual(connectionRuleOf(blockedRead, { name: "dual", group: "read" }), "block");
    assert.strictEqual(connectionRuleOf(blockedRead, { name: "dual", group: "delete" }), "allow");

    // Tightening Delete to Block also tightens an unloaded variant of unknown group, without
    // changing the known Read variant.
    const blockedDelete = withGroupRule(
      { groups: listedAppRules.groups, tools: { dual: "allow" } },
      [{ name: "dual", group: "read" as const }],
      { group: "delete", rule: "block" },
      new Set(["dual"]),
    );
    assert.strictEqual(connectionRuleOf(blockedDelete, { name: "dual", group: "read" }), "allow");
    assert.strictEqual(connectionRuleOf(blockedDelete, { name: "dual", group: "delete" }), "block");
  });
});
