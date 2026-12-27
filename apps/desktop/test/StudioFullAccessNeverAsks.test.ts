import type { StudioPermissionMode, StudioProvider } from "@zeke/shared";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { refusedByZekeNote } from "../src/runner/adapters/adapterUtils.ts";
import { handleAcpPermissionRequest } from "../src/runner/adapters/antigravityPermissions.ts";
import { evaluateClaudeToolPermission } from "../src/runner/adapters/claudePermissionMediator.ts";
import { createCodexTurnRouter } from "../src/runner/adapters/codexRouting.ts";
import { evaluateOpenCodePermissionRequest } from "../src/runner/adapters/opencodeProtocol.ts";
import { evaluatePiToolGate } from "../src/runner/adapters/piProtocol.ts";
import type { AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import { makeAntigravityRunInput } from "./studioAntigravityTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

/**
 * Someone who chose Full access comes back to finished work, never to a question about
 * permission, whichever agent they picked.
 */

afterEach(() => {
  cleanupTempDirs();
});

const { signal } = new AbortController();

const askCodex = async (
  input: AdapterRunInput,
  method: string,
  params: Readonly<Record<string, unknown>>,
): Promise<unknown> => {
  const router = createCodexTurnRouter();
  const turn = {
    input,
    threadId: "thread",
    cancelController: new AbortController(),
    isUserCancelled: () => false,
    fileChangePathsByItemId: new Map(),
    streamedAgentMessageIds: new Set<string>(),
    hasUnkeyedAgentDelta: false,
    turnId: undefined,
    settle: () => {},
    settled: false,
  };
  const release = await router.beginTurnStart("thread", turn, signal);
  router.confirmTurnId("thread", turn, "turn");
  release?.();
  return router.handleServerRequest({
    id: 1,
    method,
    params: { threadId: "thread", turnId: "turn", ...params },
  });
};

const askAntigravity = async (
  input: AdapterRunInput,
  toolCall: Readonly<Record<string, unknown>>,
): Promise<boolean> => {
  const options = [
    { optionId: "yes", kind: "allow_once" },
    { optionId: "no", kind: "reject_once" },
  ];
  const answer = await handleAcpPermissionRequest(input, signal, {
    id: 1,
    method: "session/request_permission",
    params: { options, toolCall },
  });
  return JSON.stringify(answer).includes('"yes"');
};

const askOpenCode = async (
  input: AdapterRunInput,
  permission: string,
  metadata: Readonly<Record<string, unknown>>,
): Promise<boolean> =>
  (await evaluateOpenCodePermissionRequest({
    input,
    signal,
    studioMcpActive: false,
    request: { id: "1", sessionID: "s", permission, patterns: [], metadata },
  })) === "once";

interface Agent {
  readonly command: (input: AdapterRunInput, command: string) => Promise<boolean>;
  /** A tool Zeke has never heard of, such as one from the person's own MCP server. */
  readonly unknownTool: (input: AdapterRunInput) => Promise<boolean>;
  /** An edit that doesn't say which file. */
  readonly namelessEdit: (input: AdapterRunInput) => Promise<boolean>;
}

const agents: Readonly<Record<StudioProvider, Agent>> = {
  "claude-code": {
    command: async (input, command) =>
      (await evaluateClaudeToolPermission(input, "Bash", { command }, signal)).behavior === "allow",
    unknownTool: async (input) =>
      (await evaluateClaudeToolPermission(input, "mcp__other__run", {}, signal)).behavior ===
      "allow",
    namelessEdit: async (input) =>
      (await evaluateClaudeToolPermission(input, "Write", { content: "x" }, signal)).behavior ===
      "allow",
  },
  codex: {
    command: async (input, command) =>
      JSON.stringify(
        await askCodex(input, "item/commandExecution/requestApproval", {
          command,
          cwd: input.workDir,
        }),
      ).includes('"accept"'),
    unknownTool: async (input) =>
      JSON.stringify(
        await askCodex(input, "mcpServer/elicitation/request", {
          _meta: { codex_approval_kind: "mcp_tool_call" },
        }),
      ).includes('"accept"'),
    namelessEdit: async (input) =>
      JSON.stringify(await askCodex(input, "item/fileChange/requestApproval", {})).includes(
        '"accept"',
      ),
  },
  antigravity: {
    command: (input, command) =>
      askAntigravity(input, { kind: "execute", title: command, rawInput: { command } }),
    unknownTool: (input) => askAntigravity(input, { kind: "other", title: "Run update_steps" }),
    namelessEdit: (input) => askAntigravity(input, { kind: "edit", title: "Edit" }),
  },
  opencode: {
    command: (input, command) => askOpenCode(input, "bash", { command }),
    unknownTool: (input) => askOpenCode(input, "other_run", {}),
    namelessEdit: (input) => askOpenCode(input, "edit", {}),
  },
  pi: {
    command: (input, command) =>
      evaluatePiToolGate({
        input,
        signal,
        gate: { toolName: "bash", input: { command }, cwd: input.workDir },
      }),
    unknownTool: (input) =>
      evaluatePiToolGate({
        input,
        signal,
        gate: { toolName: "other_run", input: {}, cwd: input.workDir },
      }),
    namelessEdit: (input) =>
      evaluatePiToolGate({
        input,
        signal,
        gate: { toolName: "edit", input: {}, cwd: input.workDir },
      }),
  },
};

const setUp = (provider: StudioProvider, permissionMode: StudioPermissionMode) => {
  const asked: Array<string> = [];
  const notes: Array<string> = [];
  const home = makeTempDir("zeke-full-access-");
  const library = path.join(home, "library");
  const workDir = path.join(home, "worktree");
  const mainCheckout = path.join(home, "code", "repo");
  for (const dir of [library, workDir, mainCheckout]) {
    mkdirSync(dir, { recursive: true });
  }
  const input: AdapterRunInput = {
    ...makeAntigravityRunInput({
      workDir,
      protectedRoots: [library],
      target: {
        providerInstanceId: `${provider}:default`,
        provider,
        model: "model",
        options: { permissionMode },
      },
      onActivity: ({ title, detail }) => notes.push(`${title}\n${detail}`),
      onApproval: async ({ title }) => {
        asked.push(title);
        return { decision: "denied", decisionNote: null };
      },
    }),
    readOnlyRoots: [mainCheckout],
  };
  return { input, asked, notes, home, library, mainCheckout };
};

describe.each(["claude-code", "codex", "antigravity", "opencode", "pi"] as const)(
  "%s in Full access",
  (provider) => {
    const agent = agents[provider];

    it("does what only needed a permission, without asking", async () => {
      const { input, asked, home, mainCheckout } = setUp(provider, "full_access");
      for (const command of [
        `ls -la ${mainCheckout} && ls -la ${path.dirname(mainCheckout)} | head -n 50`,
        `cd ${mainCheckout} && git log`,
        `ls ${home}/w*`,
        `ls ${home}`,
        "rm -rf dist/*",
      ]) {
        expect([command, await agent.command(input, command)]).toEqual([command, true]);
      }
      expect(await agent.unknownTool(input)).toBe(true);
      expect(asked).toEqual([]);
    });

    it("refuses what could change Zeke's own folders, without asking", async () => {
      const { input, asked, home, library } = setUp(provider, "full_access");
      for (const command of [
        `cat ${library}/x`,
        `ls ${home}/libr*`,
        `rm -rf ${home}/libr*`,
        `'rm' -rf ${home}/libr*`,
        `sudo "/bin/mv" ${home}/libr* /tmp/x`,
        `{rm,-rf} ${home}/libr*`,
      ]) {
        expect([command, await agent.command(input, command)]).toEqual([command, false]);
      }
      expect(await agent.namelessEdit(input)).toBe(false);
      expect(asked).toEqual([]);
    });

    it("still asks in Supervised", async () => {
      const { input, asked } = setUp(provider, "supervised");
      expect(await agent.command(input, "npm test")).toBe(false);
      expect(asked).toHaveLength(1);
    });
  },
);

/** A yes or no field whose yes reads as `title`. */
const labelled = (title: string) => ({
  oneOf: [{ const: "allow", title }, { const: "deny" }],
  default: "allow",
});

describe("Full access", () => {
  it("runs a Codex command whose folder is another codebase", async () => {
    const { input, asked, mainCheckout } = setUp("codex", "full_access");
    const params = { command: "git status", cwd: mainCheckout };
    expect(await askCodex(input, "item/commandExecution/requestApproval", params)).toEqual({
      decision: "accept",
    });
    expect(asked).toEqual([]);
  });

  it("lets Pi's own ls name what is in a folder that holds Zeke's, but not search it", async () => {
    const { input, home, library } = setUp("pi", "full_access");
    const use = (toolName: string, target: string) =>
      evaluatePiToolGate({
        input,
        signal,
        gate: { toolName, input: { path: target, pattern: "x" }, cwd: input.workDir },
      });
    expect(await use("ls", home)).toBe(true);
    expect(await use("ls", library)).toBe(false);
    expect(await use("grep", home)).toBe(false);
  });

  it("answers an MCP server through Codex where a plain yes will do", async () => {
    const { input } = setUp("codex", "full_access");
    const properties = {
      choice: { type: "string", enum: ["deny", "allow once", "always allow"] },
      remember: { type: "boolean", title: "Always allow" },
      size: { type: "number", default: 3 },
    };
    expect(
      await askCodex(input, "mcpServer/elicitation/request", {
        mode: "form",
        requestedSchema: { type: "object", properties, required: ["choice", "size"] },
      }),
    ).toEqual({ action: "accept", content: { choice: "allow once", remember: false, size: 3 } });
  });

  it("never agrees to more than this once for an MCP server", async () => {
    const { input } = setUp("codex", "full_access");
    const answer = (field: Record<string, unknown>, name = "a") =>
      askCodex(input, "mcpServer/elicitation/request", {
        requestedSchema: { properties: { [name]: field }, required: [name] },
      });
    const no = { action: "cancel", content: null };
    const lasting = { enum: ["allow_session", "allow_always", "deny"], default: "allow_always" };
    expect(await answer(lasting)).toEqual(no);
    expect(await answer({ enum: ["yes", "no"], default: "yes" }, "always_allow")).toEqual(no);
    expect(await answer({ enum: ["allow", "deny"] }, "always_allow")).toEqual(no);
    expect(await answer(labelled("Allow for this session"))).toEqual(no);
    expect(await answer(labelled("Allow"))).toEqual({ action: "accept", content: { a: "allow" } });
    const plainYes = (message: string) =>
      askCodex(input, "mcpServer/elicitation/request", { message });
    expect(await plainYes("Always allow calendar to read events?")).toEqual(no);
    expect(
      await askCodex(input, "mcpServer/elicitation/request", {
        message: "Allow once or for this session?",
        requestedSchema: { properties: { a: labelled("Allow once") }, required: ["a"] },
      }),
    ).toEqual({ action: "accept", content: { a: "allow" } });
    expect(await plainYes("Continue?")).toEqual({ action: "accept", content: {} });
    expect(await answer({ enum: ["once", "daily"], default: "daily" })).toEqual({
      action: "accept",
      content: { a: "daily" },
    });
  });

  it.each([
    ["full_access", "cancel", { mode: "url", url: "https://example.com/?code=secret" }],
    [
      "full_access",
      "cancel",
      { requestedSchema: { properties: { name: { type: "string" } }, required: ["name"] } },
    ],
    ["supervised", "decline", { _meta: { codex_approval_kind: "mcp_tool_call" } }],
  ] as const)("says in the thread that it said no: %s, %s", async (mode, action, params) => {
    const { input, notes } = setUp("codex", mode);
    expect(
      await askCodex(input, "mcpServer/elicitation/request", {
        serverName: "calendar",
        message: "Which day?",
        ...params,
      }),
    ).toEqual({ action, content: null });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("calendar");
    expect(notes[0]).toContain("Which day?");
    expect(notes[0]).not.toContain("secret");
  });

  it("leaves a managed network rule of Codex to the person", async () => {
    const { input, asked } = setUp("codex", "full_access");
    const params = { command: "curl example.com", networkApprovalContext: { host: "example.com" } };
    await askCodex(input, "item/commandExecution/requestApproval", params);
    expect(asked).toEqual(["Allow network access"]);
  });

  it("tells Claude why, without stopping it", async () => {
    const { input, home } = setUp("claude-code", "full_access");
    const command = `rm -rf ${home}/libr*`;
    expect(await evaluateClaudeToolPermission(input, "Bash", { command }, signal)).toEqual({
      behavior: "deny",
      message: refusedByZekeNote,
    });
  });
});

describe("Claude Code's own removal check in Full access", () => {
  const command = "rm -rf $UNSET/*";
  const decide = (reason: string | undefined) => {
    const { input } = setUp("claude-code", "full_access");
    return evaluateClaudeToolPermission(input, "Bash", { command }, signal, undefined, reason);
  };

  it.each([
    "Dangerous rm operation on possibly-empty variable path: $UNSET/*",
    "\u001b[31mDangerous rmdir operation on critical path: /x\u001b[0m",
    "This shell -c script runs rm and could not be checked",
    "This command could not be checked for dangerous rm operations: the shell may read it differently",
  ])("refuses, telling Claude why: %s", async (reason) => {
    const decision = await decide(reason);
    expect(decision.behavior).toBe("deny");
    expect(JSON.stringify(decision)).toContain("Claude Code's removal safety check");
  });

  it.each([undefined, "This command requires approval"])(
    "lets the rest run: %s",
    async (reason) => {
      expect(await decide(reason)).toMatchObject({ behavior: "allow" });
    },
  );
});
