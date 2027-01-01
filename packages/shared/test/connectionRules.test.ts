import { assert, describe, it } from "@effect/vitest";
import {
  canAllowForThread,
  connectionAccessRules,
  type ConnectionCallDecision,
  type ConnectionCallFacts,
  connectionRuleOf,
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

describe("connectionRuleOf", () => {
  it("goes by the tool's own rule, then by its group", () => {
    const rules = { ...listedAppRules, tools: { create_issue: "allow" as const } };
    assert.strictEqual(connectionRuleOf(rules, { name: "create_issue", group: "write" }), "allow");
    assert.strictEqual(connectionRuleOf(rules, { name: "comment", group: "write" }), "ask");
    assert.strictEqual(connectionRuleOf(rules, { name: "remove", group: "delete" }), "block");
  });

  it("is not fooled by a tool named like something every object has", () => {
    assert.strictEqual(
      connectionRuleOf(listedAppRules, { name: "constructor", group: "delete" }),
      "block",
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

  it("changes with the name, the description and what the tool takes", () => {
    const changed = [
      { ...tool, name: "create_issues" },
      { ...tool, description: "Creates an issue and emails it." },
      { ...tool, inputSchema: { ...tool.inputSchema, required: ["title"] } },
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
});
