import {
  createSdkMcpServer,
  type HookCallbackMatcher,
  type McpSetServersResult,
  type McpServerConfig,
  type McpServerProvenance,
  type McpServerStatus,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  callResultOf,
  failedCall,
  freeGatewayName,
  lostAnswer,
} from "../connections/connectionGateway.ts";
import type { AdapterConnectionToolsBridge } from "../HarnessAdapter.ts";
import { isRecord, raceWithAbort, raceWithTimeout } from "./adapterUtils.ts";
import { setMcpHandler } from "./documentOpsTools.ts";

/**
 * The tools of the person's connected apps for one Claude Code process.
 *
 * They are served in this process, as Studio's own tools are (`documentOpsTools.ts`), but by
 * a server of their own. So there is no address and no token to keep out of the command
 * line, and Claude Code says of each call that it goes to a server of the SDK's
 * (`source: "sdk"`), which nothing in the person's settings can claim. Checked against
 * Claude Code 2.1.358.
 */

/** What the gateway needs of a running Claude Code. */
export interface ClaudeServerControl {
  readonly mcpServerStatus?: () => Promise<ReadonlyArray<Pick<McpServerStatus, "name">>>;
  readonly setMcpServers?: (
    servers: Record<string, McpServerConfig>,
  ) => Promise<Pick<McpSetServersResult, "added" | "errors">>;
}

export interface ClaudeConnectionGateway {
  /**
   * Offers the tools beside `ownServers`; `false` when this Claude Code didn't take them in
   * time, and then it never gets them. Never rejects.
   */
  readonly offer: (
    claude: ClaudeServerControl,
    ownServers: Readonly<Record<string, McpServerConfig>>,
  ) => Promise<boolean>;
  /** Whether a call surely goes to this gateway, by where Claude Code says the tool is from. */
  readonly isCall: (toolName: string, server: McpServerProvenance | undefined) => boolean;
  /** The gateway's own name of a tool Claude Code names `toolName`, for the timeline only. */
  readonly toolOf: (toolName: string) => string | undefined;
  /** Lets this gateway's calls through before Claude Code's mode or its reviewer has a say. */
  readonly hook: HookCallbackMatcher;
  readonly close: () => void;
}

/** The longest a timer can be. Claude Code takes no "never", and a person may take days. */
const longestTimeoutMillis = 2 ** 31 - 1;

/** For each of the two things asked of Claude Code before the prompt; it may still be starting. */
const answerTimeoutMillis = 15_000;

export const makeClaudeConnectionGateway = (
  bridge: AdapterConnectionToolsBridge,
  runSignal: AbortSignal,
): ClaudeConnectionGateway => {
  const closed = new AbortController();
  const ended = AbortSignal.any([runSignal, closed.signal]);
  /** Every tool this run was offered. One that is gone by now is for main to refuse. */
  const offered = new Set<string>();
  let serverName: string | undefined;
  let stopListening: (() => void) | undefined;

  /** What Claude Code answers; `undefined` when it fails, takes too long, or the run ends. */
  const answerOf = async <T>(ask: () => Promise<T> | undefined): Promise<T | undefined> => {
    try {
      const asked = ask();
      if (asked === undefined) return undefined;
      const raced = await raceWithAbort(raceWithTimeout(asked, answerTimeoutMillis), ended);
      return raced.aborted || raced.value.timedOut ? undefined : raced.value.value;
    } catch {
      return undefined;
    }
  };

  const close = () => {
    stopListening?.();
    closed.abort();
  };

  const listTools = async () => {
    const { tools } = await bridge.catalog();
    if (ended.aborted) return { tools: [] };
    for (const { name } of tools) offered.add(name);
    return { tools };
  };

  const callTool = async (request: unknown, extra: unknown): Promise<unknown> => {
    const params = isRecord(request) && isRecord(request.params) ? request.params : {};
    const { name, arguments: args = {} } = params;
    if (ended.aborted) return failedCall("not_found", "This run is no longer active.");
    if (typeof name !== "string") {
      return failedCall("invalid_payload", "A tool call needs the tool's name.");
    }
    // Aborts when Claude Code cancels the call, as it does on an interrupt.
    const cancelled = isRecord(extra) && extra.signal instanceof AbortSignal ? [extra.signal] : [];
    try {
      return callResultOf(await bridge.call(name, args, AbortSignal.any([ended, ...cancelled])));
    } catch {
      return lostAnswer();
    }
  };

  const toolOf = (toolName: string): string | undefined => {
    const prefix = `mcp__${serverName}__`;
    const name = toolName.slice(prefix.length);
    return serverName !== undefined && toolName.startsWith(prefix) && offered.has(name)
      ? name
      : undefined;
  };
  const isCall: ClaudeConnectionGateway["isCall"] = (toolName, server) =>
    !ended.aborted &&
    server?.source === "sdk" &&
    server.name === serverName &&
    toolOf(toolName) !== undefined;

  const register: ClaudeConnectionGateway["offer"] = async (claude, ownServers) => {
    // Without an answer it gets a name made up for it, which hides nobody's server either.
    const servers = await answerOf(() => claude.mcpServerStatus?.());
    if (ended.aborted) return false;
    const name = freeGatewayName(servers?.map((server) => server.name));
    const server = createSdkMcpServer({ name, version: "1.0.0", tools: [] });
    setMcpHandler(server, "tools/list", listTools);
    setMcpHandler(server, "tools/call", callTool);
    stopListening = bridge.onChanged(() => {
      void server.instance.server.sendToolListChanged().catch(() => undefined);
    });
    serverName = name;
    const config = {
      ...server,
      timeout: longestTimeoutMillis,
      // Or Claude Code goes on without the answer after two minutes and may end its turn,
      // with the person's question still open. The SDK reads it, but its types leave it out.
      disableAutoBackground: true,
    };
    const answer = await answerOf(() => claude.setMcpServers?.({ ...ownServers, [name]: config }));
    return answer?.added.includes(name) === true && answer.errors[name] === undefined;
  };

  return {
    offer: async (claude, ownServers) => {
      if (await register(claude, ownServers).catch(() => false)) return true;
      close();
      // It may only have been slow, so it is told to drop what the run says it doesn't have.
      // It does what it is asked in order, and the SDK cuts our server off at once.
      void answerOf(() => claude.setMcpServers?.({ ...ownServers }));
      return false;
    },
    isCall,
    toolOf,
    hook: {
      // Every name `freeGatewayName` gives; `isCall` has the say.
      matcher: "mcp__zeke_.*",
      hooks: [
        async (event) =>
          event.hook_event_name === "PreToolUse" && isCall(event.tool_name, event.mcp_server)
            ? {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "allow",
                },
              }
            : {},
      ],
    },
    close,
  };
};

/**
 * The prompt, held back until `ready` settles. Only a running Claude Code can say which
 * servers the person has, from all the places it knows of, and a server of ours by a name
 * of theirs would hide theirs for the whole session. So the prompt must not come first.
 */
export async function* promptOnceReady(
  text: string,
  ready: Promise<unknown>,
  signal: AbortSignal,
): AsyncGenerator<SDKUserMessage> {
  const { aborted } = await raceWithAbort(ready, signal);
  if (aborted || signal.aborted) return;
  yield {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    parent_tool_use_id: null,
  };
}
