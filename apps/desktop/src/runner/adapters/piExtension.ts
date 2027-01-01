import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectionGatewayServerName } from "../connections/connectionGateway.ts";
import { piGateTitlePrefix } from "./piProtocol.ts";

/**
 * Ephemeral per-run Pi extension (`--extension <path>`) materialized into a
 * private `0700` temp directory and removed on turn completion or teardown.
 *
 * Design & security invariants:
 * - Zero third-party package imports (only `node:path` + global `fetch`), so it
 *   loads identically across `@mariozechner/pi-coding-agent`,
 *   `@earendil-works/pi-coding-agent`, and future Pi forks.
 * - Reads the gate nonce and the addresses and tokens of the run's loopback MCP servers
 *   once on load and immediately deletes them from `process.env` so child `bash`
 *   commands spawned by Pi cannot inspect them.
 * - Routes every non-Studio-document `tool_call` through `ctx.ui.confirm` tagged
 *   with the per-run `ZEKE_TOOL_GATE:<nonce>` title so Zeke's runner answers
 *   by the permission mode.
 * - Registers connected apps' tools as Pi's own `deferred` ones, which the model finds with
 *   Pi's `tool_search`: 500 tools in full would be most of a megabyte in every request. Main
 *   asks about their calls itself, so those pass the gate.
 */

export const zekePiGateNonceEnv = "ZEKE_PI_GATE_NONCE";
export const zekeStudioMcpUrlEnv = "ZEKE_STUDIO_MCP_URL";
export const zekeStudioMcpTokenEnv = "ZEKE_STUDIO_MCP_TOKEN";
export const zekeGatewayUrlEnv = "ZEKE_GATEWAY_URL";
export const zekeGatewayTokenEnv = "ZEKE_GATEWAY_TOKEN";

/** The first Pi whose `deferred` tools were checked. An older one may register them in full. */
export const piMinimumVersionForApps = "1.12.0";

export const buildZekePiExtensionSource = (): string => `\
import * as NodePath from "node:path";

const GATE_PREFIX = ${JSON.stringify(piGateTitlePrefix)};
const NONCE_ENV = ${JSON.stringify(zekePiGateNonceEnv)};
const MCP_URL_ENV = ${JSON.stringify(zekeStudioMcpUrlEnv)};
const MCP_TOKEN_ENV = ${JSON.stringify(zekeStudioMcpTokenEnv)};
const GATEWAY_URL_ENV = ${JSON.stringify(zekeGatewayUrlEnv)};
const GATEWAY_TOKEN_ENV = ${JSON.stringify(zekeGatewayTokenEnv)};
const GATEWAY_NAME = ${JSON.stringify(connectionGatewayServerName)};
const MCP_PROTOCOL_VERSION = "2025-03-26";

const gateNonce = process.env[NONCE_ENV] ?? "";
const mcpUrl = process.env[MCP_URL_ENV] ?? "";
const mcpToken = process.env[MCP_TOKEN_ENV] ?? "";
const gatewayUrl = process.env[GATEWAY_URL_ENV] ?? "";
const gatewayToken = process.env[GATEWAY_TOKEN_ENV] ?? "";
delete process.env[NONCE_ENV];
delete process.env[MCP_URL_ENV];
delete process.env[MCP_TOKEN_ENV];
delete process.env[GATEWAY_URL_ENV];
delete process.env[GATEWAY_TOKEN_ENV];

// The answer among the events of a call that may take as long as the person does.
const readEvents = async (response, id, onListChanged) => {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of response.body) {
    rest += decoder.decode(chunk, { stream: true });
    for (let end = rest.indexOf("\\n\\n"); end !== -1; end = rest.indexOf("\\n\\n")) {
      const line = rest.slice(0, end).split("\\n").find((each) => each.startsWith("data:"));
      rest = rest.slice(end + 2);
      if (line === undefined) continue;
      const message = JSON.parse(line.slice("data:".length));
      if (message.id === id) return message;
      if (message.method === "notifications/tools/list_changed") onListChanged();
    }
  }
  throw new Error("The call ended without an answer.");
};

const createMcpClient = (endpoint, token, onListChanged) => {
  let nextId = 1;
  const headers = () => ({
    accept: onListChanged ? "application/json, text/event-stream" : "application/json",
    authorization: token.startsWith("Bearer ") ? token : "Bearer " + token,
    "content-type": "application/json",
    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
  });

  const request = async (method, params, signal) => {
    const id = nextId++;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal,
    });
    const isEvents =
      response.ok && (response.headers.get("content-type") ?? "").startsWith("text/event-stream");
    const text = isEvents ? "" : await response.text();
    if (!response.ok) {
      throw new Error("Studio MCP " + method + " failed (" + response.status + ")");
    }
    if (!isEvents && text.length === 0) return undefined;
    const parsed = isEvents ? await readEvents(response, id, onListChanged) : JSON.parse(text);
    if (parsed.error) {
      throw new Error(parsed.error.message || "Studio MCP " + method + " error");
    }
    return parsed.result;
  };

  const notify = async (method, params, signal) => {
    await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      signal,
    }).catch(() => undefined);
  };

  return {
    async connect(signal) {
      await request(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "zeke-pi-extension", version: "1.0.0" },
        },
        signal,
      );
      await notify("notifications/initialized", {}, signal);
    },
    async listTools(signal) {
      const result = await request("tools/list", {}, signal);
      return Array.isArray(result?.tools) ? result.tools : [];
    },
    async callTool(name, args, signal) {
      return request("tools/call", { name, arguments: args }, signal);
    },
  };
};

const normalizeSchema = (schema) => {
  if (typeof schema === "object" && schema !== null && !Array.isArray(schema)) {
    return {
      ...schema,
      type: schema.type ?? "object",
      properties: schema.properties ?? {},
    };
  }
  return { type: "object", properties: {} };
};

const toToolResult = (result, server, tool) => ({
  content: Array.isArray(result?.content)
    ? result.content
    : [{ type: "text", text: JSON.stringify(result ?? {}) }],
  details: { server, tool },
  ...(result?.isError === true ? { isError: true } : {}),
});

export default async function zekeStudioPiExtension(pi) {
  const registeredDocTools = new Set();
  // By the name Pi has them under, with what was last registered. A withdrawn one stays, with no
  // "said": the model may still hold it, and main says what becomes of a call.
  const appTools = new Map();
  const selfPath = import.meta.url.startsWith("file://")
    ? NodePath.resolve(new URL(import.meta.url).pathname)
    : null;

  const isOwnRegisteredDocTool = (toolName) => {
    if (!registeredDocTools.has(toolName)) {
      return false;
    }
    if (typeof pi.getAllTools !== "function" || selfPath === null) {
      return true;
    }
    return pi.getAllTools().some(
      (tool) =>
        tool.name === toolName &&
        typeof tool.sourceInfo?.path === "string" &&
        NodePath.resolve(tool.sourceInfo.path) === selfPath,
    );
  };

  if (mcpUrl.length > 0 && mcpToken.length > 0) {
    const client = createMcpClient(mcpUrl, mcpToken);
    let connected = false;
    const ensureConnected = async () => {
      if (connected) return;
      const signal = AbortSignal.timeout(8_000);
      await client.connect(signal);
      const tools = await client.listTools(signal);
      for (const tool of tools) {
        if (typeof tool?.name !== "string" || tool.name.length === 0) continue;
        registeredDocTools.add(tool.name);
        pi.registerTool({
          name: tool.name,
          label: tool.name,
          description: typeof tool.description === "string" ? tool.description : tool.name,
          parameters: normalizeSchema(tool.inputSchema),
          async execute(_toolCallId, params, signal) {
            const result = await client.callTool(tool.name, params ?? {}, signal);
            return toToolResult(result, "studio_documents", tool.name);
          },
        });
      }
      connected = true;
    };

    let initialError = null;
    try {
      await ensureConnected();
    } catch (error) {
      initialError = error instanceof Error ? error.message : String(error);
    }
    pi.on("session_start", async (_event, ctx) => {
      if (connected) return;
      try {
        await ensureConnected();
        initialError = null;
      } catch (error) {
        const msg = (error instanceof Error ? error.message : String(error)) || initialError || "connection failed";
        ctx?.ui?.notify?.("Zeke Studio document tools unavailable: " + msg.slice(0, 200), "warning");
      }
    });
  }

  const registeredTool = (name) =>
    typeof pi.getAllTools === "function"
      ? pi.getAllTools().find((tool) => tool.name === name)
      : undefined;
  const isAppTool = (name) => {
    const from = appTools.has(name) ? registeredTool(name)?.sourceInfo?.path : undefined;
    return typeof from === "string" && selfPath !== null && NodePath.resolve(from) === selfPath;
  };
  // Pi's own, which only shows the model more of the tools the run has.
  const isPisToolSearch = (name) =>
    name === "tool_search" && registeredTool(name)?.sourceInfo?.path === "builtin:tool-search";

  if (gatewayUrl.length > 0 && gatewayToken.length > 0) {
    const onListChanged = () => void offerAppTools().catch(() => undefined);
    const client = createMcpClient(gatewayUrl, gatewayToken, onListChanged);
    const offerAppTools = async () => {
      const listed = await client.listTools(AbortSignal.timeout(20_000));
      const offered = new Map(
        listed.map((tool) => [GATEWAY_NAME + "_" + tool.name, { tool, said: JSON.stringify(tool) }]),
      );
      for (const [name, { said, definition }] of appTools) {
        if (offered.has(name) || said === undefined) continue;
        appTools.set(name, { definition });
        pi.registerTool({ ...definition, exposure: "hidden" });
      }
      for (const [name, { tool, said }] of offered) {
        if (appTools.get(name)?.said === said) continue;
        const definition = {
          name,
          label: name,
          description: typeof tool.description === "string" ? tool.description : name,
          parameters: normalizeSchema(tool.inputSchema),
          exposure: "deferred",
          namespace: { name: GATEWAY_NAME, description: "The person's connected apps" },
          async execute(_toolCallId, params, signal) {
            return toToolResult(
              await client.callTool(tool.name, params ?? {}, signal),
              GATEWAY_NAME,
              tool.name,
            );
          },
        };
        appTools.set(name, { said, definition });
        pi.registerTool(definition);
      }
    };
    await client
      .connect(AbortSignal.timeout(8_000))
      .then(offerAppTools)
      .catch(() => undefined);
    pi.on("session_start", async () => {
      const active = pi.getActiveTools();
      if (appTools.size > 0 && isPisToolSearch("tool_search") && !active.includes("tool_search")) {
        pi.setActiveTools([...active, "tool_search"]);
      }
    });
  }

  pi.on("tool_call", async (event, ctx) => {
    if (
      isOwnRegisteredDocTool(event.toolName) ||
      isAppTool(event.toolName) ||
      (appTools.size > 0 && isPisToolSearch(event.toolName))
    ) {
      return undefined;
    }
    if (gateNonce.length === 0 || !ctx?.ui?.confirm) {
      return { block: true, reason: event.toolName + " is unavailable without Zeke Studio gate." };
    }
    const approved = await ctx.ui.confirm(
      GATE_PREFIX + gateNonce,
      JSON.stringify({
        toolName: event.toolName,
        input: event.input,
        cwd: typeof ctx.cwd === "string" ? ctx.cwd : null,
      }),
      { signal: ctx.signal },
    );
    if (!approved) {
      return { block: true, reason: event.toolName + " was blocked by Zeke Studio permissions." };
    }
    return undefined;
  });
}
`;

export interface MaterializedPiExtension {
  readonly extensionPath: string;
  readonly gateNonce: string;
  readonly cleanup: () => Promise<void>;
}

/** Materializes the ephemeral per-run Zeke Pi extension in a private `0700` temp directory. */
export const materializeZekePiExtension = async (): Promise<MaterializedPiExtension> => {
  const dir = await mkdtemp(path.join(tmpdir(), "zeke-pi-ext-"));
  const extensionPath = path.join(dir, "zeke-pi-extension.mjs");
  const gateNonce = randomBytes(16).toString("hex");
  await writeFile(extensionPath, buildZekePiExtensionSource(), { encoding: "utf8", mode: 0o600 });
  let cleaned = false;
  return {
    extensionPath,
    gateNonce,
    cleanup: async () => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
};
