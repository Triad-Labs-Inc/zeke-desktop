import { studioMaxDocumentBytes } from "@zeke/shared";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type AcpHttpMcpServerConfig,
  type LoopbackMcpMessage,
  mcpServerConfigOf,
  mcpVersionFor,
  sendJson,
  startLoopbackMcpServer,
} from "../loopbackMcpServer.ts";
import { isRecord } from "./adapterUtils.ts";
import {
  dispatchStudioToolCall,
  formatMcpToolCallResult,
  listStudioTools,
  studioDocumentMcpServerName,
  type StudioToolsInput,
} from "./documentOpsTools.ts";

/**
 * Ephemeral loopback-only (`127.0.0.1:0`) Streamable HTTP MCP server exposing
 * the run's Studio tools to agents that take tools over MCP.
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1` on an ephemeral OS port (`0`).
 * - Enforces exact `Host` (`127.0.0.1:<port>`) and rejects browser `Origin`
 *   headers (MCP 2025-03-26 DNS rebinding protection).
 * - Requires a fresh 256-bit Bearer token verified with `timingSafeEqual`, one for each
 *   run, or for each thread where a server serves its runs in turn (Codex).
 * - Pre-checks `Content-Length`, bounds streamed request bytes (`<= 10 MiB + 128 KiB`),
 *   and handles client aborts/disconnects without leaking memory or unsettled promises.
 * - Answers `tools/call` only for the run being served, until it ends or its signal
 *   aborts, and where runs share an address only for calls `refusalFor` lets through.
 *   Closes deterministically on cancel, retire, dispose, or completion.
 */

export type { AcpHttpMcpServerConfig };

const maxHttpBodyBytes = studioMaxDocumentBytes + 128 * 1024;

const serverNameAlphabet = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * `base` with a random ending, for an agent that keeps what it learned of a server by the
 * server's name. Only characters every agent takes in a tool's name, and only eight, since
 * the server's name and the tool's go together into one name that model APIs cap at 64.
 */
export const uniqueMcpServerName = (base: string): string =>
  `${base}_${Array.from(randomBytes(8), (byte) => serverNameAlphabet[byte % 32]).join("")}`;

/**
 * Why a call, by its `_meta`, is not this run's, or `null` when it is. Needed where one
 * address serves several runs: whoever kept it from an earlier run can still call it.
 */
export type StudioCallRefusal = (meta: unknown) => Promise<string | null>;

export interface StudioDocumentMcpHttpServerHandle {
  readonly url: string;
  readonly token: string;
  readonly mcpServerConfig: AcpHttpMcpServerConfig;
  /** Answers from now on for this run, and for no other. */
  readonly serveRun: (
    input: StudioToolsInput,
    signal?: AbortSignal,
    refusalFor?: StudioCallRefusal,
  ) => void;
  /**
   * Refuses every call until the next `serveRun`, unless another run took over already,
   * and lets go of the run: only its tools stay listed.
   */
  readonly endRun: (input: StudioToolsInput) => void;
  readonly close: () => Promise<void>;
}

interface ServedRun {
  readonly input: StudioToolsInput;
  readonly signal: AbortSignal | undefined;
  readonly refusalFor: StudioCallRefusal | undefined;
}

export const startStudioDocumentMcpHttpServer = async (
  input: StudioToolsInput,
  signal?: AbortSignal,
  refusalFor?: StudioCallRefusal,
  serverName: string = studioDocumentMcpServerName,
): Promise<StudioDocumentMcpHttpServerHandle> => {
  let run: ServedRun | undefined = { input, signal, refusalFor };
  let tools = listStudioTools(input);

  const handleMessage = async (
    parsed: LoopbackMcpMessage,
    _req: IncomingMessage,
    res: ServerResponse,
  ) => {
    const id = parsed.id;
    const isNotification = id === undefined;
    const method = parsed.method;
    const params = isRecord(parsed.params) ? parsed.params : {};

    if (method === "notifications/initialized" || isNotification) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(202, { "Cache-Control": "no-store" });
        res.end();
      }
      return;
    }

    if (method === "initialize") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: mcpVersionFor(params.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: serverName, version: "1.0.0" },
        },
      });
      return;
    }

    if (method === "ping") {
      sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: { tools },
      });
      return;
    }

    if (method === "tools/call") {
      const caller = run;
      const refusal = (await caller?.refusalFor?.(params["_meta"])) ?? null;
      const isLive = caller !== undefined && run === caller && caller.signal?.aborted !== true;
      if (!isLive || refusal !== null) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: "not_found",
                  message: refusal ?? "Studio run is no longer active.",
                }),
              },
            ],
            isError: true,
          },
        });
        return;
      }
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolArgs = params.arguments ?? {};
      try {
        const result = await dispatchStudioToolCall(caller.input, toolName, toolArgs);
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: formatMcpToolCallResult(result),
        });
      } catch {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: "storage_error",
                  message: "The tool call failed unexpectedly.",
                }),
              },
            ],
            isError: true,
          },
        });
      }
      return;
    }

    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  };

  const server = await startLoopbackMcpServer({
    maxBodyBytes: maxHttpBodyBytes,
    onMessage: handleMessage,
  });
  return {
    ...server,
    mcpServerConfig: mcpServerConfigOf(serverName, server),
    serveRun: (nextInput, nextSignal, nextRefusalFor) => {
      run = { input: nextInput, signal: nextSignal, refusalFor: nextRefusalFor };
      tools = listStudioTools(nextInput);
    },
    endRun: (endedInput) => {
      if (run?.input === endedInput) {
        run = undefined;
      }
    },
  };
};
