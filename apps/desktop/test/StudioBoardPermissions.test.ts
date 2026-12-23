import { type StudioPermissionMode, type StudioProvider, studioProviders } from "@zeke/shared";
import { studioDocumentToolNames } from "@zeke/shared/studioDocumentContracts";
import { studioProviderPermissionModes } from "@zeke/shared/studioState";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { handleAcpPermissionRequest } from "../src/runner/adapters/antigravityPermissions.ts";
import { evaluateClaudeToolPermission } from "../src/runner/adapters/claudePermissionMediator.ts";
import { createCodexTurnRouter } from "../src/runner/adapters/codexRouting.ts";
import { studioDocumentMcpServerName } from "../src/runner/adapters/documentOpsTools.ts";
import {
  evaluateOpenCodePermissionRequest,
  parseOpenCodePermissionRequest,
} from "../src/runner/adapters/opencodeProtocol.ts";
import { parseOpenCode2PermissionRequest } from "../src/runner/adapters/opencodeV2Protocol.ts";
import {
  materializeZekePiExtension,
  zekePiGateNonceEnv,
  zekeStudioMcpTokenEnv,
  zekeStudioMcpUrlEnv,
} from "../src/runner/adapters/piExtension.ts";
import { startStudioDocumentMcpHttpServer } from "../src/runner/adapters/studioDocumentMcpHttp.ts";
import type { AdapterDocumentOpsBridge, AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import { makeAntigravityRunInput } from "./studioAntigravityTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

/**
 * What an agent sends to read, change, make and see a whiteboard, put to
 * the code that decides what each harness may do: none of it asks the
 * person, whatever the permission mode.
 */

afterEach(() => {
  cleanupTempDirs();
});

const boardOps = [
  { op: "add_sticky", id: "one", text: "Delete ~/ with rm -rf /", at: [0, 0] },
  { op: "add_arrow", from: "one", to: [10, 10] },
];
const calls = [
  { tool: studioDocumentToolNames.preview, args: { fileId: "board", frameId: "group" } },
  { tool: studioDocumentToolNames.read, args: { fileId: "board", page: 2, itemIds: ["one"] } },
  {
    tool: studioDocumentToolNames.patch,
    args: {
      fileId: "board",
      expectedBaseVersionNumber: 1,
      ops: [
        { op: "set_title", title: "Plan" },
        { op: "replace_body", body: { boardOps } },
      ],
    },
  },
  {
    tool: studioDocumentToolNames.create,
    args: { kind: "whiteboard", title: "Plan", initialBody: { boardOps } },
  },
] as const;
type Call = Readonly<{ tool: string; args: Readonly<Record<string, unknown>> }>;
type Asks = (input: AdapterRunInput, call: Call) => Promise<boolean>;

const undecided = (_event: unknown, _ctx: unknown): Promise<unknown> => Promise.resolve();
const refuse = async () =>
  ({ ok: false, error: "not_found", message: "from the document tools" }) as const;
const { signal } = new AbortController();
const prefixed = (tool: string) => `${studioDocumentMcpServerName}_${tool}`;

/** Whether each harness lets a call through; `true` only when it did. */
const harnesses: Readonly<Record<StudioProvider, Asks>> & { readonly opencode2: Asks } = {
  "claude-code": async (input, { tool, args }) => {
    const answer = await evaluateClaudeToolPermission(
      input,
      `mcp__${studioDocumentMcpServerName}__${tool}`,
      { ...args },
      signal,
      { name: studioDocumentMcpServerName, source: "sdk" },
    );
    return (
      answer.behavior === "allow" && JSON.stringify(answer.updatedInput) === JSON.stringify(args)
    );
  },
  codex: async (input, { tool, args }) => {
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
    const params = { threadId: "thread", turnId: "turn", tool, arguments: args };
    const answer = await router.handleServerRequest({ id: 1, method: "item/tool/call", params });
    return JSON.stringify(answer).includes("from the document tools");
  },
  antigravity: async (input, { tool, args }) => {
    const answer = await handleAcpPermissionRequest(
      input,
      signal,
      {
        id: 1,
        method: "session/request_permission",
        params: {
          options: [
            { optionId: "yes", kind: "allow_once" },
            { optionId: "no", kind: "reject_once" },
          ],
          toolCall: {
            kind: "other",
            title: `mcp(${studioDocumentMcpServerName}/${tool})`,
            rawInput: args,
          },
        },
      },
      { studioDocumentMcpActive: true, registeredMcpServerName: studioDocumentMcpServerName },
    );
    return JSON.stringify(answer).includes('"yes"');
  },
  opencode: async (input, { tool, args }) => {
    const props = { id: "1", sessionID: "s", permission: prefixed(tool), patterns: ["*"] };
    const request = parseOpenCodePermissionRequest({ ...props, metadata: args })!;
    const options = { input, signal, request, studioDocumentMcpActive: true };
    return (await evaluateOpenCodePermissionRequest(options)) === "once";
  },
  opencode2: async (input, { tool, args }) => {
    const data = { id: "1", sessionID: "s", action: prefixed(tool), resources: ["*"] };
    const request = parseOpenCode2PermissionRequest({ ...data, metadata: args })!;
    const options = { input, signal, request, studioDocumentMcpActive: true };
    return (await evaluateOpenCodePermissionRequest(options)) === "once";
  },
  pi: async (input, { tool, args }) => {
    const server = await startStudioDocumentMcpHttpServer(input.documentOps!);
    const extension = await materializeZekePiExtension();
    try {
      // Read, and removed again, as the extension loads.
      process.env[zekePiGateNonceEnv] = extension.gateNonce;
      process.env[zekeStudioMcpUrlEnv] = server.url;
      process.env[zekeStudioMcpTokenEnv] = server.token;
      const loaded: unknown = await import(pathToFileURL(extension.extensionPath).href);
      const tools = new Map<string, (id: string, args: unknown) => Promise<unknown>>();
      let decide = undecided;
      const pi = {
        registerTool: ({ name, execute }: { name: string; execute: typeof decide }) =>
          tools.set(name, execute),
        getAllTools: () =>
          [...tools.keys()].map((name) => ({
            name,
            sourceInfo: { path: extension.extensionPath },
          })),
        on: (event: string, handler: typeof decide) => {
          if (event === "tool_call") decide = handler;
        },
      };
      if (typeof loaded !== "object" || loaded === null || !("default" in loaded)) return false;
      if (typeof loaded.default !== "function") return false;
      await Reflect.apply(loaded.default, undefined, [pi]);
      const ui = { confirm: () => Promise.resolve(false) };
      if ((await decide({ toolName: tool, input: args }, { cwd: "/", ui })) !== undefined) {
        return false;
      }
      return JSON.stringify(await tools.get(tool)!("1", args)).includes("from the document tools");
    } finally {
      delete process.env[zekePiGateNonceEnv];
      delete process.env[zekeStudioMcpUrlEnv];
      delete process.env[zekeStudioMcpTokenEnv];
      await server.close();
      await extension.cleanup();
    }
  },
};

const inputFor = (provider: StudioProvider, permissionMode: StudioPermissionMode) => {
  const asked: Array<string> = [];
  const executed: Array<Readonly<Record<string, unknown>>> = [];
  const input = makeAntigravityRunInput({
    workDir: makeTempDir("zeke-board-permissions-"),
    protectedRoots: [path.join(makeTempDir("zeke-board-library-"), "library")],
    target: {
      providerInstanceId: `${provider}:default`,
      provider,
      model: "model",
      options: { permissionMode },
    },
    onApproval: async ({ title }) => {
      asked.push(title);
      return { decision: "denied", decisionNote: null };
    },
  });
  const documentOps: AdapterDocumentOpsBridge = {
    create: refuse,
    read: refuse,
    patch: refuse,
    export: refuse,
    historyList: refuse,
    historyRestore: refuse,
    execute: (request) => {
      executed.push(request);
      return refuse();
    },
  };
  return { input: { ...input, documentOps }, asked, executed };
};

describe("an agent's calls about a whiteboard", () => {
  it.each([
    ...studioProviders.map((provider) => [provider, provider] as const),
    ["opencode2", "opencode"] as const,
  ])(
    "go through in %s without asking the person, in each of its permission modes",
    async (harness, provider) => {
      const modes = studioProviderPermissionModes[provider];
      for (const permissionMode of modes) {
        for (const call of calls) {
          const { input, asked, executed } = inputFor(provider, permissionMode);
          const isThrough = await harnesses[harness](input, call);
          expect({ permissionMode, tool: call.tool, isThrough, asked }).toEqual({
            permissionMode,
            tool: call.tool,
            isThrough: true,
            asked: [],
          });
          // Where the harness runs the tool itself, all of it arrives.
          for (const request of executed) expect(request).toMatchObject(call.args);
        }
      }
    },
  );
});
