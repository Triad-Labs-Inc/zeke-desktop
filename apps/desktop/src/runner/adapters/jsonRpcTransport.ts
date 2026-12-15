import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { isRecord } from "./adapterUtils.ts";

/**
 * Newline-delimited JSON-RPC 2.0 stdio transport shared by Codex
 * (`codex app-server --stdio`) and Antigravity (`agy acp`).
 *
 * Safety invariants:
 * - Decodes UTF-8 with `StringDecoder` so multi-byte characters split across OS
 *   pipe chunk boundaries never corrupt into `U+FFFD`.
 * - Caps individual line length (`maxLineBytes`) without false-failing valid
 *   multi-line bursts, and exits the line loop immediately if closed mid-chunk.
 * - Rejects all pending outbound requests immediately on stream close, error,
 *   or unwritable `stdin`.
 * - Supports bidirectional JSON-RPC (outbound requests/notifications AND
 *   inbound server requests + notifications).
 */

export type JsonRpcId = string | number;

export interface JsonRpcServerRequest {
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params: unknown;
}

export interface JsonRpcNotification {
  readonly method: string;
  readonly params: unknown;
}

export interface JsonRpcTransportOptions {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly maxLineBytes?: number;
  readonly onNotification?: (notification: JsonRpcNotification) => void;
  readonly onServerRequest?: (request: JsonRpcServerRequest) => unknown;
  readonly onClose?: (reason: string) => void;
}

export interface JsonRpcTransport {
  readonly request: (method: string, params?: unknown, timeoutMillis?: number) => Promise<unknown>;
  readonly notify: (method: string, params?: unknown) => void;
  readonly respond: (id: JsonRpcId, result: unknown) => void;
  readonly respondError: (id: JsonRpcId, code: number, message: string) => void;
  readonly isClosed: () => boolean;
  readonly close: (reason?: string) => void;
}

const defaultMaxLineBytes = 16 * 1024 * 1024;
const defaultRequestTimeoutMillis = 30_000;

export class JsonRpcTransportError extends Error {
  readonly code: number;

  constructor(message: string, code = -32000) {
    super(message);
    this.name = "JsonRpcTransportError";
    this.code = code;
  }
}

export const isJsonRpcTransportFailure = (transport: JsonRpcTransport, error: unknown): boolean =>
  transport.isClosed() || (error instanceof JsonRpcTransportError && error.code === -32001);

const isJsonRpcId = (value: unknown): value is JsonRpcId =>
  typeof value === "string" || typeof value === "number";

export const createJsonRpcTransport = (options: JsonRpcTransportOptions): JsonRpcTransport => {
  const maxLineBytes = options.maxLineBytes ?? defaultMaxLineBytes;
  const decoder = new StringDecoder("utf8");
  let nextId = 0;
  let closed = false;
  let partialLine = "";

  const pending = new Map<
    JsonRpcId,
    {
      readonly resolve: (result: unknown) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const writeMessage = (payload: Record<string, unknown>): boolean => {
    if (closed) {
      return false;
    }
    if (options.stdin.destroyed || !options.stdin.writable) {
      close("stdin_not_writable");
      return false;
    }
    try {
      options.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      close("stdin_write_failed");
      return false;
    }
  };

  const respond = (id: JsonRpcId, result: unknown) => {
    writeMessage({ jsonrpc: "2.0", id, result: result ?? null });
  };

  const respondError = (id: JsonRpcId, code: number, message: string) => {
    writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const handleLine = (line: string) => {
    if (closed) {
      return;
    }
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Ignore non-JSON diagnostic lines emitted on stdout before handshake.
      return;
    }
    if (!isRecord(parsed)) {
      return;
    }

    const rawId = parsed.id;
    const id = isJsonRpcId(rawId) ? rawId : null;
    const rawMethod = parsed.method;
    const method = typeof rawMethod === "string" ? rawMethod : null;

    // Response to an outbound request.
    if (id !== null && method === null) {
      const waiter = pending.get(id);
      if (waiter === undefined) {
        return;
      }
      clearTimeout(waiter.timer);
      pending.delete(id);
      if ("error" in parsed && isRecord(parsed.error)) {
        const message =
          typeof parsed.error.message === "string" ? parsed.error.message : "JSON-RPC error";
        const code = typeof parsed.error.code === "number" ? parsed.error.code : -32000;
        waiter.reject(new JsonRpcTransportError(message, code));
      } else {
        waiter.resolve(parsed.result);
      }
      return;
    }

    // Inbound server -> client request (e.g. approval / permission callback).
    if (id !== null && method !== null) {
      const params = parsed.params;
      if (options.onServerRequest === undefined) {
        respondError(id, -32601, `Unhandled server request: ${method}`);
        return;
      }
      void Promise.resolve()
        .then(() => options.onServerRequest?.({ id, method, params }))
        .then((result) => {
          if (!closed) {
            respond(id, result);
          }
        })
        .catch((error) => {
          if (!closed) {
            const msg = error instanceof Error ? error.message : "Server request handler failed";
            respondError(id, -32000, msg);
          }
        });
      return;
    }

    // Inbound notification.
    if (method !== null) {
      options.onNotification?.({ method, params: parsed.params });
    }
  };

  const processText = (text: string) => {
    if (closed || text.length === 0) {
      return;
    }
    let start = 0;
    let newlineIndex = text.indexOf("\n", start);
    while (newlineIndex !== -1) {
      const segment = text.slice(start, newlineIndex);
      const line = partialLine.length > 0 ? `${partialLine}${segment}` : segment;
      partialLine = "";
      if (Buffer.byteLength(line, "utf8") > maxLineBytes) {
        close("jsonrpc_line_limit_exceeded");
        return;
      }
      handleLine(line);
      if (closed) {
        return;
      }
      start = newlineIndex + 1;
      newlineIndex = text.indexOf("\n", start);
    }
    if (start < text.length) {
      partialLine += text.slice(start);
      if (Buffer.byteLength(partialLine, "utf8") > maxLineBytes) {
        close("jsonrpc_line_limit_exceeded");
      }
    }
  };

  const onData = (chunk: Buffer | string) => {
    if (closed) {
      return;
    }
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    processText(text);
  };

  const onEnd = () => {
    if (!closed) {
      const trailing = decoder.end();
      if (trailing.length > 0) {
        processText(trailing);
      }
      if (!closed && partialLine.trim().length > 0) {
        handleLine(partialLine);
      }
    }
    close("stdout_closed");
  };

  const onError = () => close("stream_error");

  options.stdout.on("data", onData);
  options.stdout.once("end", onEnd);
  options.stdout.once("close", onEnd);
  options.stdout.on("error", onError);
  options.stdin.on("error", onError);

  const close = (reason = "transport_closed") => {
    if (closed) {
      return;
    }
    closed = true;
    partialLine = "";
    options.stdout.off("data", onData);
    options.stdout.off("end", onEnd);
    options.stdout.off("close", onEnd);
    options.stdout.off("error", onError);
    options.stdin.off("error", onError);
    for (const [id, waiter] of Array.from(pending.entries())) {
      clearTimeout(waiter.timer);
      pending.delete(id);
      waiter.reject(new JsonRpcTransportError(reason));
    }
    options.onClose?.(reason);
  };

  return {
    request: (method, params, timeoutMillis = defaultRequestTimeoutMillis) =>
      new Promise<unknown>((resolve, reject) => {
        if (closed) {
          reject(new JsonRpcTransportError("transport_closed"));
          return;
        }
        nextId += 1;
        const id = nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new JsonRpcTransportError(`JSON-RPC request timed out: ${method}`, -32001));
        }, timeoutMillis);
        pending.set(id, { resolve, reject, timer });
        writeMessage({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      }),
    notify: (method, params) => {
      writeMessage({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      });
    },
    respond,
    respondError,
    isClosed: () => closed,
    close,
  };
};
