import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isRecord } from "./adapters/adapterUtils.ts";

/**
 * The loopback HTTP side of an MCP server for one agent, shared by the servers the
 * runner offers. It lets a message through only when it comes
 * - over `127.0.0.1` on a port of the server's own,
 * - with the exact `Host` and no browser's `Origin` (DNS rebinding),
 * - with the server's own fresh 256-bit bearer token, and
 * - within `maxBodyBytes`.
 * What a message means is up to the server.
 */

export interface AcpHttpMcpServerConfig {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export interface LoopbackMcpMessage extends Readonly<Record<string, unknown>> {
  readonly method: string;
}

export interface LoopbackMcpServer {
  readonly url: string;
  readonly token: string;
  readonly close: () => Promise<void>;
}

const mcpProtocolVersion = "2025-03-26";

/** The version to answer `initialize` with. */
export const mcpVersionFor = (requested: unknown): string =>
  requested === "2025-06-18" || requested === "2025-03-26" ? requested : mcpProtocolVersion;

export const mcpServerConfigOf = (
  name: string,
  { url, token }: LoopbackMcpServer,
): AcpHttpMcpServerConfig => ({
  type: "http",
  name,
  url,
  headers: [{ name: "Authorization", value: `Bearer ${token}` }],
});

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

const readBoundedBody = (req: IncomingMessage, maxBytes: number): Promise<ReadBodyResult> =>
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
      if (total > maxBytes) {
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

export const sendJson = (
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

const isMessage = (value: unknown): value is LoopbackMcpMessage =>
  isRecord(value) && typeof value.method === "string";

export const startLoopbackMcpServer = async ({
  maxBodyBytes,
  onMessage,
}: {
  readonly maxBodyBytes: number;
  readonly onMessage: (
    message: LoopbackMcpMessage,
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>;
}): Promise<LoopbackMcpServer> => {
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
      if (Number.isFinite(parsedLen) && parsedLen > maxBodyBytes) {
        sendJson(res, 413, { error: "payload_too_large" }, true);
        req.destroy();
        return;
      }
    }

    let rawBodyResult: ReadBodyResult;
    try {
      rawBodyResult = await readBoundedBody(req, maxBodyBytes);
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
    if (!isMessage(parsed)) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      });
      return;
    }

    await onMessage(parsed, req, res);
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
