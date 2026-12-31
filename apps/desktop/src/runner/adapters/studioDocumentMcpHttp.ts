import { studioMaxDocumentBytes } from "@zeke/shared";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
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

const maxHttpBodyBytes = studioMaxDocumentBytes + 128 * 1024;
const mcpProtocolVersion = "2025-03-26";

const serverNameAlphabet = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * `base` with a random ending, for an agent that keeps what it learned of a server by the
 * server's name. Only characters every agent takes in a tool's name, and only eight, since
 * the server's name and the tool's go together into one name that model APIs cap at 64.
 */
export const uniqueMcpServerName = (base: string): string =>
  `${base}_${Array.from(randomBytes(8), (byte) => serverNameAlphabet[byte % 32]).join("")}`;

export interface AcpHttpMcpServerConfig {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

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
  const token = randomBytes(32).toString("hex");
  const expectedAuthBuf = Buffer.from(`Bearer ${token}`, "utf8");
  let expectedHost = "";
  let run: ServedRun | undefined = { input, signal, refusalFor };
  let tools = listStudioTools(input);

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
      name: serverName,
      url,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    },
    serveRun: (nextInput, nextSignal, nextRefusalFor) => {
      run = { input: nextInput, signal: nextSignal, refusalFor: nextRefusalFor };
      tools = listStudioTools(nextInput);
    },
    endRun: (endedInput) => {
      if (run?.input === endedInput) {
        run = undefined;
      }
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
