import {
  studioDocumentToolSchemas,
  type StudioDocumentToolSchema,
  studioMaxDocumentBytes,
} from "@zeke/shared";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AdapterDocumentOpsBridge } from "../HarnessAdapter.ts";
import { isRecord } from "./adapterUtils.ts";
import { dispatchStudioDocumentToolCall, studioDocumentMcpServerName } from "./documentOpsTools.ts";

/**
 * Ephemeral loopback-only (`127.0.0.1:0`) Streamable HTTP MCP server exposing
 * Studio's canonical `studio_document_*` tools to ACP agents (Antigravity).
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1` on an ephemeral OS port (`0`).
 * - Enforces exact `Host` (`127.0.0.1:<port>`) and rejects browser `Origin`
 *   headers (MCP 2025-03-26 DNS rebinding protection).
 * - Requires a fresh per-run 256-bit Bearer token verified with `timingSafeEqual`.
 * - Pre-checks `Content-Length`, bounds streamed request bytes (`<= 10 MiB + 128 KiB`),
 *   and handles client aborts/disconnects without leaking memory or unsettled promises.
 * - Gates `tools/call` on the run's abort signal and closes deterministically on
 *   cancel, retire, dispose, or completion.
 */

const maxHttpBodyBytes = studioMaxDocumentBytes + 128 * 1024;
const mcpProtocolVersion = "2025-03-26";

export interface AcpHttpMcpServerConfig {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export interface StudioDocumentMcpHttpServerHandle {
  readonly url: string;
  readonly token: string;
  readonly mcpServerConfig: AcpHttpMcpServerConfig;
  readonly close: () => Promise<void>;
}

const isAuthorizedHeader = (authHeader: string | undefined, expectedHeaderBuf: Buffer): boolean => {
  if (typeof authHeader !== "string") {
    return false;
  }
  const actualBuf = Buffer.from(authHeader, "utf8");
  if (actualBuf.byteLength !== expectedHeaderBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedHeaderBuf);
};

type ReadBodyResult =
  | { readonly ok: true; readonly body: string }
  | { readonly ok: false; readonly reason: "too_large" };

const readBoundedBody = (req: IncomingMessage): Promise<ReadBodyResult> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    let done = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };

    const onData = (chunk: Buffer | string) => {
      if (done) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > maxHttpBodyBytes) {
        done = true;
        chunks.length = 0;
        cleanup();
        resolve({ ok: false, reason: "too_large" });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve({ ok: true, body: Buffer.concat(chunks, total).toString("utf8") });
    };

    const onError = (err: Error) => {
      if (done) return;
      done = true;
      chunks.length = 0;
      cleanup();
      reject(err);
    };

    const onAborted = () => {
      if (done) return;
      done = true;
      chunks.length = 0;
      cleanup();
      reject(new Error("request_aborted"));
    };

    const onClose = () => {
      if (done || req.complete) return;
      done = true;
      chunks.length = 0;
      cleanup();
      reject(new Error("request_closed_incomplete"));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });

const sendJson = (
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  closeConnection = false,
) => {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
    ...(closeConnection ? { Connection: "close" } : {}),
  });
  res.end(payload);
};

export const startStudioDocumentMcpHttpServer = async (
  documentOps: AdapterDocumentOpsBridge,
  schemas: ReadonlyArray<StudioDocumentToolSchema> = studioDocumentToolSchemas,
  signal?: AbortSignal,
): Promise<StudioDocumentMcpHttpServerHandle> => {
  const token = randomBytes(32).toString("hex");
  const expectedAuthBuf = Buffer.from(`Bearer ${token}`, "utf8");
  let expectedHost = "";

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    if (
      expectedHost.length === 0 ||
      req.headers.host !== expectedHost ||
      req.headers.origin !== undefined
    ) {
      sendJson(res, 403, { error: "forbidden" }, true);
      return;
    }
    if (!isAuthorizedHeader(req.headers.authorization, expectedAuthBuf)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    if (req.url !== "/mcp") {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    const declaredLength = req.headers["content-length"];
    if (typeof declaredLength === "string") {
      const parsedLen = Number(declaredLength);
      if (Number.isFinite(parsedLen) && parsedLen > maxHttpBodyBytes) {
        sendJson(res, 413, { error: "payload_too_large" }, true);
        req.destroy();
        return;
      }
    }

    let rawBodyResult: ReadBodyResult;
    try {
      rawBodyResult = await readBoundedBody(req);
    } catch {
      sendJson(res, 400, { error: "read_error" }, true);
      return;
    }
    if (!rawBodyResult.ok) {
      sendJson(res, 413, { error: "payload_too_large" }, true);
      req.destroy();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBodyResult.body);
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }
    if (!isRecord(parsed) || typeof parsed.method !== "string") {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      });
      return;
    }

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
      const requestedVersion =
        typeof params.protocolVersion === "string" &&
        (params.protocolVersion === "2025-06-18" || params.protocolVersion === "2025-03-26")
          ? params.protocolVersion
          : mcpProtocolVersion;
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: { name: studioDocumentMcpServerName, version: "1.0.0" },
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
        result: {
          tools: schemas.map((schema) => ({
            name: schema.name,
            description: schema.description,
            inputSchema: schema.inputSchema,
          })),
        },
      });
      return;
    }

    if (method === "tools/call") {
      if (signal?.aborted === true) {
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
                  message: "Studio run is no longer active.",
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
        const result = await dispatchStudioDocumentToolCall(documentOps, toolName, toolArgs);
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            isError: !result.ok,
          },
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
                  message: "Document operation failed unexpectedly.",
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

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      try {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          sendJson(res, 500, { error: "internal_error" }, true);
        }
      } catch {
        // Ignore write errors on already-closed sockets.
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (addr !== null && typeof addr !== "string") {
        expectedHost = `127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });

  if (expectedHost.length === 0) {
    server.close();
    throw new Error("Could not bind loopback MCP HTTP server.");
  }

  const url = `http://${expectedHost}/mcp`;
  let closePromise: Promise<void> | undefined;
  return {
    url,
    token,
    mcpServerConfig: {
      type: "http",
      name: studioDocumentMcpServerName,
      url,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    },
    close: () => {
      if (closePromise !== undefined) {
        return closePromise;
      }
      closePromise = new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      return closePromise;
    },
  };
};
