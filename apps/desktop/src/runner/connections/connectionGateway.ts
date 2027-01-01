import {
  type ConnectionCatalog,
  connectionLimits,
  type ConnectionToolResponse,
} from "@zeke/shared";
import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isRecord } from "../adapters/adapterUtils.ts";
import type { AdapterConnectionToolsBridge } from "../HarnessAdapter.ts";
import {
  type AcpHttpMcpServerConfig,
  type LoopbackMcpMessage,
  mcpServerConfigOf,
  mcpVersionFor,
  sendJson,
  startLoopbackMcpServer,
} from "../loopbackMcpServer.ts";

/**
 * The loopback MCP server through which an agent uses the person's connected apps.
 *
 * It is apart from `studio_documents`, with an address and a token of its own: what comes
 * back from an app is not Zeke's, so being let through as one of Zeke's tools must never
 * let a call through here. The gateway has no rules itself. Main decides every call, and
 * may ask the person first, so a call stays open for as long as the agent does.
 */

export const connectionGatewayServerName = "zeke_gateway" as const;

const maxHttpBodyBytes = connectionLimits.maxArgumentsBytes + 64 * 1024;
/** Well within the 30 seconds and more that agents and proxies wait for a sign of life. */
const defaultKeepAliveMillis = 10_000;
/** The token goes back with every sign of life, so a long one would be sent over and over. */
const maxProgressTokenLength = 256;
const listChanged = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };

/**
 * Why a call, by its `_meta`, is not this run's, or `null` when it is. Needed where one
 * address serves several runs (Codex): whoever kept it from an earlier run can still call it.
 */
export type ConnectionCallRefusal = (meta: unknown) => Promise<string | null>;

export interface ConnectionGatewayOptions {
  readonly signal?: AbortSignal;
  readonly refusalFor?: ConnectionCallRefusal;
  /** The list to give for as long as the run is served, instead of asking main each time. */
  readonly tools?: ConnectionCatalog["tools"] | undefined;
}

export interface ConnectionGatewayHandle {
  readonly url: string;
  readonly token: string;
  readonly mcpServerConfig: AcpHttpMcpServerConfig;
  /**
   * Every tool an agent was given here, also one that is gone by now, as it may still hold it.
   * By these a call is known as the gateway's; main says what becomes of it.
   */
  readonly givenTools: ReadonlySet<string>;
  /** Answers from now on for the run with this bridge, and for no other. */
  readonly serveRun: (
    bridge: AdapterConnectionToolsBridge,
    options?: ConnectionGatewayOptions,
  ) => void;
  /** Refuses every call until the next `serveRun`, unless another run took over already. */
  readonly endRun: (bridge: AdapterConnectionToolsBridge) => void;
  readonly close: () => Promise<void>;
}

interface ServedRun {
  readonly bridge: AdapterConnectionToolsBridge;
  readonly signal: AbortSignal | undefined;
  readonly refusalFor: ConnectionCallRefusal | undefined;
  readonly stopListening: () => void;
}

export const failedCall = (error: string, message: string) => ({
  content: [{ type: "text", text: JSON.stringify({ ok: false, error, message }) }],
  isError: true,
});

/** What an agent hears when a run ends while the app may have been at work. */
export const lostAnswer = () =>
  failedCall(
    "outcome_unknown",
    "This run ended before the app's answer came, so the call may or may not have gone through. Look in the app before you call it again.",
  );

/** Main's answer to a call as the MCP result of it. */
export const callResultOf = (response: ConnectionToolResponse) =>
  response.ok
    ? {
        content: response.content,
        ...(response.structuredContent === undefined
          ? {}
          : { structuredContent: response.structuredContent }),
        isError: response.isError,
      }
    : failedCall(response.error, response.message);

/** As agents rewrite a server's name for its tools' names, which some do without regard to case. */
const asInToolNames = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/gu, "_");

/**
 * A name for the gateway beside the servers the person already has. Two that agents write
 * alike would hide each other's tools, or have both renamed. `undefined` when an agent
 * won't say what they have: then it is one that nobody has. None is longer than the usual
 * one, by which the length of the tools' names is reckoned (`connectionTools.ts`).
 */
export const freeGatewayName = (taken: ReadonlyArray<string> | undefined): string => {
  if (taken === undefined) return `zeke_${randomBytes(4).toString("hex").slice(0, 7)}`;
  const theirs = taken.map(asInToolNames);
  // One that goes on after ours could still have a tool that reads like one of ours.
  const isFree = (name: string) =>
    !theirs.some((other) => other === name || other.startsWith(`${name}_`));
  let name: string = connectionGatewayServerName;
  for (let next = 1; !isFree(name); next += 1) {
    name = next === 1 ? "zeke_apps" : `zeke_apps_${next}`;
  }
  return name;
};

const headerOf = (req: IncomingMessage, name: string): string => {
  const value = req.headers[name];
  return typeof value === "string" ? value : "";
};

/** The answer to one call, sent as events when the client reads those, so it can wait. */
const openAnswer = (
  req: IncomingMessage,
  res: ServerResponse,
  progressToken: unknown,
  keepAliveMillis: number,
) => {
  if (!headerOf(req, "accept").includes("text/event-stream")) {
    return {
      notify: () => false,
      finish: (message: unknown) => sendJson(res, 200, message),
      end: () => res.end(),
    };
  }
  const isOpen = () => !res.writableEnded && !res.destroyed;
  const send = (message: unknown) => {
    if (isOpen()) res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  };
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
  res.write(": waiting\n\n");
  const takesProgress =
    typeof progressToken === "number" ||
    (typeof progressToken === "string" && progressToken.length <= maxProgressTokenLength);
  let progress = 0;
  const keepAlive = setInterval(() => {
    // A client that stopped reading would only have them pile up here.
    if (res.writableNeedDrain) return;
    if (takesProgress) {
      progress += 1;
      send({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken, progress },
      });
    } else if (isOpen()) {
      res.write(": waiting\n\n");
    }
  }, keepAliveMillis);
  const end = () => {
    clearInterval(keepAlive);
    if (isOpen()) res.end();
  };
  res.once("close", end);
  return {
    /** Whether it was sent: not to a client that left or stopped reading. */
    notify: (message: unknown) => {
      if (!isOpen() || res.writableNeedDrain) return false;
      send(message);
      return true;
    },
    finish: (message: unknown) => {
      send(message);
      end();
    },
    end,
  };
};

export const startConnectionGateway = async (
  firstBridge: AdapterConnectionToolsBridge,
  {
    keepAliveMillis = defaultKeepAliveMillis,
    serverName = connectionGatewayServerName,
    ...firstOptions
  }: ConnectionGatewayOptions & {
    readonly keepAliveMillis?: number;
    /** For an agent that already has a server by the usual name. */
    readonly serverName?: string;
  } = {},
): Promise<ConnectionGatewayHandle> => {
  let run: ServedRun | undefined;
  let lastTools: ConnectionCatalog["tools"] = [];
  const givenTools = new Set<string>();
  /** The list changed, and no client was told yet. */
  let isListOld = false;
  const openCalls = new Map<
    string,
    { readonly cancel: () => void; readonly tellListChanged: () => boolean }
  >();

  const tellListChanged = () => {
    isListOld = true;
    for (const call of openCalls.values()) {
      if (call.tellListChanged()) isListOld = false;
    }
  };

  const letGo = () => {
    run?.stopListening();
    run = undefined;
  };

  /** `undefined` while main is asked for the list. */
  let fixedTools: ConnectionCatalog["tools"] | undefined;
  const serveRun: ConnectionGatewayHandle["serveRun"] = (
    bridge,
    { signal, refusalFor, tools } = {},
  ) => {
    letGo();
    fixedTools = tools;
    run = { bridge, signal, refusalFor, stopListening: bridge.onChanged(tellListChanged) };
  };
  serveRun(firstBridge, firstOptions);

  const listTools = async () => {
    if (fixedTools !== undefined) return fixedTools;
    const asked = run;
    if (asked !== undefined) {
      const { tools } = await asked.bridge.catalog();
      if (run === asked) lastTools = tools;
    }
    return lastTools;
  };

  const callTool = async (
    message: LoopbackMcpMessage,
    params: Readonly<Record<string, unknown>>,
    callKey: string,
    req: IncomingMessage,
    res: ServerResponse,
  ) => {
    // A closed connection says so only once, so nothing would end this call.
    if (res.destroyed || res.closed) return;
    const { id } = message;
    const answer = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    if (openCalls.has(callKey)) {
      sendJson(
        res,
        200,
        answer(failedCall("invalid_payload", "A call with this ID is still open.")),
      );
      return;
    }
    const meta = params["_meta"];
    const progressToken = isRecord(meta) ? meta.progressToken : undefined;
    const caller = run;
    const gone = new AbortController();
    const stream = openAnswer(req, res, progressToken, keepAliveMillis);
    const onClose = () => gone.abort();
    res.once("close", onClose);
    // A client may drop what comes with a refusal, or for a call it cancelled.
    let isAccepted = false;
    const tellCallerListChanged = () =>
      isAccepted && !gone.signal.aborted && stream.notify(listChanged);
    // MCP wants no answer to a call that was cancelled, and whoever waits for one goes at once.
    const cancel = () => {
      // Whoever cancelled may use the ID again at once.
      if (openCalls.get(callKey) === open) openCalls.delete(callKey);
      gone.abort();
      stream.end();
    };
    const open = { cancel, tellListChanged: tellCallerListChanged };
    openCalls.set(callKey, open);

    const respond = async (): Promise<unknown> => {
      const refusal = (await caller?.refusalFor?.(meta)) ?? null;
      gone.signal.throwIfAborted();
      const isLive = caller !== undefined && run === caller && caller.signal?.aborted !== true;
      if (!isLive || refusal !== null) {
        return failedCall("not_found", refusal ?? "This run is no longer active.");
      }
      const { name, arguments: args = {} } = params;
      if (typeof name !== "string") {
        return failedCall("invalid_payload", "A tool call needs the tool's name.");
      }
      isAccepted = true;
      if (isListOld && tellCallerListChanged()) isListOld = false;
      const signal =
        caller.signal === undefined ? gone.signal : AbortSignal.any([gone.signal, caller.signal]);
      return callResultOf(await caller.bridge.call(name, args, signal));
    };
    try {
      stream.finish(answer(await respond()));
    } catch {
      // Goes nowhere when the client left or cancelled.
      stream.finish(answer(lostAnswer()));
    } finally {
      res.off("close", onClose);
      if (openCalls.get(callKey) === open) openCalls.delete(callKey);
    }
  };

  const onMessage = async (
    message: LoopbackMcpMessage,
    req: IncomingMessage,
    res: ServerResponse,
  ) => {
    const { id, method } = message;
    const params = isRecord(message.params) ? message.params : {};
    // Clients that share an address count their calls alike, so an ID alone says little.
    const callKeyOf = (callId: unknown) =>
      JSON.stringify([headerOf(req, "mcp-session-id"), callId]);

    if (id === undefined) {
      const { requestId } = params;
      if (
        method === "notifications/cancelled" &&
        (typeof requestId === "string" || typeof requestId === "number")
      ) {
        openCalls.get(callKeyOf(requestId))?.cancel();
      }
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(202, { "Cache-Control": "no-store" });
        res.end();
      }
      return;
    }
    switch (method) {
      case "initialize":
        res.setHeader("Mcp-Session-Id", randomUUID());
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: mcpVersionFor(params.protocolVersion),
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: serverName, version: "1.0.0" },
          },
        });
        return;
      case "ping":
        sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
        return;
      case "tools/list": {
        // Before it asks, so that a change meanwhile is still told.
        isListOld = false;
        const tools = await listTools();
        for (const { name } of tools) givenTools.add(name);
        sendJson(res, 200, { jsonrpc: "2.0", id, result: { tools } });
        return;
      }
      case "tools/call":
        await callTool(message, params, callKeyOf(id), req, res);
        return;
      default:
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
    }
  };

  const server = await startLoopbackMcpServer({ maxBodyBytes: maxHttpBodyBytes, onMessage });
  return {
    url: server.url,
    token: server.token,
    mcpServerConfig: mcpServerConfigOf(serverName, server),
    givenTools,
    serveRun: (bridge, options) => {
      serveRun(bridge, options);
      // A client that kept its session still has the earlier run's tools.
      isListOld = true;
    },
    endRun: (bridge) => {
      if (run?.bridge === bridge) letGo();
    },
    close: () => {
      letGo();
      return server.close();
    },
  };
};
