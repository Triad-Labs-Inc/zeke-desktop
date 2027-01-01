import type { ConnectionCatalog } from "@zeke/shared";
import { canonicalJsonStringify } from "@zeke/shared/studioState";
import { createHash } from "node:crypto";
import {
  type ConnectionCallRefusal,
  type ConnectionGatewayHandle,
  freeGatewayName,
  startConnectionGateway,
} from "../connections/connectionGateway.ts";
import type { AdapterConnectionToolsBridge, AdapterRunInput } from "../HarnessAdapter.ts";
import { canonicalizeFsPath, isRecord } from "./adapterUtils.ts";
import { buildCodexMcpServerConfig } from "./codexProtocol.ts";
import type { JsonRpcTransport } from "./jsonRpcTransport.ts";

/**
 * The tools of the person's connected apps for a Codex thread. Checked against codex-cli
 * 0.180.0.
 *
 * Codex reads a thread's servers and lists their tools only as it loads the thread. Neither
 * `thread/resume` nor `config/mcpServer/reload` makes it look again, and following
 * `list_changed` is behind an unfinished feature of its own. So a loaded thread whose tools
 * changed since is forked (`codexAdapter.ts`), and a change during a turn is seen in the
 * next. Main refuses a tool that is gone meanwhile.
 *
 * So Codex is given the very list its thread's key was made from. Main could answer otherwise
 * a moment later, and the thread would then go on without tools that its key says it has.
 */

/** What a run offers, and what a thread must have been loaded with to have the same. */
export interface CodexConnectionOffer {
  readonly bridge: AdapterConnectionToolsBridge;
  readonly tools: ConnectionCatalog["tools"];
  readonly serverName: string;
  readonly toolNames: ReadonlySet<string>;
  readonly key: string;
}

/** A gateway for a thread, which outlives the run for the reason `toolServers` do. */
export interface CodexConnectionGateway {
  readonly handle: ConnectionGatewayHandle;
  readonly serverName: string;
  readonly config: Readonly<Record<string, unknown>>;
}

/** A year, as Codex takes no "never". */
const toolTimeoutSeconds = 365 * 24 * 60 * 60;

/** The names of all servers in the config for this folder, also of those that are off. */
const readServerNames = async (
  transport: Pick<JsonRpcTransport, "request">,
  workDir: string,
  timeoutMillis: number,
): Promise<ReadonlyArray<string> | undefined> => {
  const answer = await transport
    .request(
      "config/read",
      { cwd: canonicalizeFsPath(workDir), includeLayers: true },
      timeoutMillis,
    )
    .catch(() => undefined);
  if (!isRecord(answer) || !isRecord(answer.config)) return undefined;
  const layers = Array.isArray(answer.layers) ? answer.layers : [];
  return [answer.config, ...layers.map((layer) => (isRecord(layer) ? layer.config : undefined))]
    .map((config) => (isRecord(config) ? config.mcp_servers : undefined))
    .flatMap((servers) => (isRecord(servers) ? Object.keys(servers) : []));
};

const keyOf = (serverName: string, tools: ConnectionCatalog["tools"]): string =>
  createHash("sha256")
    .update(
      canonicalJsonStringify([
        serverName,
        tools.toSorted((one, other) => (one.name < other.name ? -1 : 1)),
      ]),
    )
    .digest("hex");

/**
 * `undefined` for a run that has no apps to use, and always for one that may only read.
 * `current` is the gateway the thread has, whose name it keeps while Codex can't say which
 * are taken: a new one each time would fork the thread for every turn.
 */
export const readCodexConnectionOffer = async (
  transport: Pick<JsonRpcTransport, "request">,
  { connectionTools: bridge, readOnly, workDir }: AdapterRunInput,
  timeoutMillis: number,
  current: CodexConnectionGateway | undefined,
): Promise<CodexConnectionOffer | undefined> => {
  if (bridge === undefined || readOnly === true) return undefined;
  const { tools } = await bridge.catalog();
  if (tools.length === 0) return undefined;
  const taken = await readServerNames(transport, workDir, timeoutMillis);
  const serverName =
    taken === undefined && current !== undefined ? current.serverName : freeGatewayName(taken);
  return {
    bridge,
    tools,
    serverName,
    toolNames: new Set(tools.map(({ name }) => name)),
    key: keyOf(serverName, tools),
  };
};

/** `existing` is the gateway Codex loaded the thread with, whose address it goes on calling. */
export const serveCodexConnections = async (
  { bridge, tools, serverName }: CodexConnectionOffer,
  existing: CodexConnectionGateway | undefined,
  options: { readonly signal: AbortSignal; readonly refusalFor: ConnectionCallRefusal },
): Promise<CodexConnectionGateway> => {
  if (existing !== undefined) {
    existing.handle.serveRun(bridge, { ...options, tools });
    return existing;
  }
  const handle = await startConnectionGateway(bridge, { ...options, tools, serverName });
  return {
    handle,
    serverName,
    config: buildCodexMcpServerConfig(serverName, handle.url, handle.token, {
      tool_timeout_sec: toolTimeoutSeconds,
    }),
  };
};
