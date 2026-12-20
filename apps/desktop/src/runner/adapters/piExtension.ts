import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { piGateTitlePrefix } from "./piProtocol.ts";

/**
 * Ephemeral per-run Pi extension (`--extension <path>`) materialized into a
 * private `0700` temp directory and removed on turn completion or teardown.
 *
 * Design & security invariants:
 * - Zero third-party package imports (only `node:path` + global `fetch`), so it
 *   loads identically across `@mariozechner/pi-coding-agent`,
 *   `@earendil-works/pi-coding-agent`, and future Pi forks.
 * - Reads `ZEKE_PI_GATE_NONCE`, `ZEKE_STUDIO_MCP_URL`, and `ZEKE_STUDIO_MCP_TOKEN`
 *   once on load and immediately deletes them from `process.env` so child `bash`
 *   commands spawned by Pi cannot inspect the loopback MCP token or gate nonce.
 * - Routes every non-Studio-document `tool_call` through `ctx.ui.confirm` tagged
 *   with the per-run `ZEKE_TOOL_GATE:<nonce>` title so Zeke's runner enforces
 *   authoritative `fileWritePolicy`, `protectedRoots`, `readOnlyRoots`, and
 *   mediated approvals across all permission modes (including `full_access`).
 */

export const zekePiGateNonceEnv = "ZEKE_PI_GATE_NONCE";
export const zekeStudioMcpUrlEnv = "ZEKE_STUDIO_MCP_URL";
export const zekeStudioMcpTokenEnv = "ZEKE_STUDIO_MCP_TOKEN";

export const buildZekePiExtensionSource = (): string => `\
import * as NodePath from "node:path";

const GATE_PREFIX = ${JSON.stringify(piGateTitlePrefix)};
const NONCE_ENV = ${JSON.stringify(zekePiGateNonceEnv)};
const MCP_URL_ENV = ${JSON.stringify(zekeStudioMcpUrlEnv)};
const MCP_TOKEN_ENV = ${JSON.stringify(zekeStudioMcpTokenEnv)};
const MCP_PROTOCOL_VERSION = "2025-03-26";

const gateNonce = process.env[NONCE_ENV] ?? "";
const mcpUrl = process.env[MCP_URL_ENV] ?? "";
const mcpToken = process.env[MCP_TOKEN_ENV] ?? "";
delete process.env[NONCE_ENV];
delete process.env[MCP_URL_ENV];
delete process.env[MCP_TOKEN_ENV];

const createStudioMcpClient = (endpoint, token) => {
  let nextId = 1;
  const headers = () => ({
    accept: "application/json",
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
    const text = await response.text();
    if (!response.ok) {
      throw new Error("Studio MCP " + method + " failed (" + response.status + ")");
    }
    if (text.length === 0) return undefined;
    const parsed = JSON.parse(text);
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

export default async function zekeStudioPiExtension(pi) {
  const registeredDocTools = new Set();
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
    const client = createStudioMcpClient(mcpUrl, mcpToken);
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
            const content = Array.isArray(result?.content)
              ? result.content
              : [{ type: "text", text: JSON.stringify(result ?? {}) }];
            return {
              content,
              details: { server: "studio_documents", tool: tool.name },
              ...(result?.isError === true ? { isError: true } : {}),
            };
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

  pi.on("tool_call", async (event, ctx) => {
    if (isOwnRegisteredDocTool(event.toolName)) {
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
