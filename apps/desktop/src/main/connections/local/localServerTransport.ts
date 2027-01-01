import { localServerLimits } from "@zeke/shared/localServerRules";

/**
 * The messages of one local server, for an MCP client to sit on. It has the shape of the MCP
 * SDK's `Transport`, which only `connections/remote` may import, and knows nothing of the
 * process: that runs under the runner, and main holds the other end of the line here.
 */

export type JsonRpcMessage = Readonly<Record<string, unknown>> & { readonly jsonrpc: "2.0" };

export interface LocalServerTransport {
  start(): Promise<void>;
  send(message: JsonRpcMessage): Promise<void>;
  /** Ends the process. */
  close(): Promise<void>;
  onmessage?: (message: JsonRpcMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
}

export interface LocalServerWire {
  readonly transport: LocalServerTransport;
  /**
   * Answers `false` for a line that was cut off or damaged, or that the client threw on: nothing
   * after it can be trusted. Never throws, as the runner's queue is behind it.
   */
  readonly received: (text: string) => boolean;
  /** The process has ended or is being ended: whoever waits for an answer is told so. */
  readonly closed: () => void;
}

const isJsonRpc = (value: unknown): value is JsonRpcMessage =>
  typeof value === "object" && value !== null && "jsonrpc" in value && value.jsonrpc === "2.0";

export const makeLocalServerWire = (options: {
  /** `false` when it could not be sent. */
  readonly send: (text: string) => boolean;
  readonly close: () => void;
}): LocalServerWire => {
  let isClosed = false;
  const transport: LocalServerTransport = {
    // The process runs by the time a client gets this.
    start: () => Promise.resolve(),
    send: (message) => {
      const text = JSON.stringify(message);
      return !isClosed &&
        Buffer.byteLength(text, "utf8") <= localServerLimits.maxMessageBytes &&
        options.send(text)
        ? Promise.resolve()
        : Promise.reject(new Error("local_server_not_sent"));
    },
    close: () => {
      options.close();
      return Promise.resolve();
    },
  };
  return {
    transport,
    received: (text) => {
      if (isClosed) return true;
      try {
        const message: unknown = JSON.parse(text);
        // Some servers log JSON of their own there.
        if (isJsonRpc(message)) transport.onmessage?.(message);
        return true;
      } catch {
        return false;
      }
    },
    closed: () => {
      if (isClosed) return;
      isClosed = true;
      try {
        transport.onclose?.();
      } catch {
        // The process has to go all the same.
      }
    },
  };
};
