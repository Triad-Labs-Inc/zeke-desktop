import type { StudioActivityItem } from "@zeke/shared";
import {
  connectionGatewayServerName,
  startConnectionGateway,
} from "../connections/connectionGateway.ts";
import type { AdapterRunEmitter, AdapterRunInput, AdapterToolCall } from "../HarnessAdapter.ts";
import type { AcpHttpMcpServerConfig } from "../loopbackMcpServer.ts";
import { clampStudioId, clampStudioTitle, isRecord } from "./adapterUtils.ts";
import { uniqueMcpServerName } from "./studioDocumentMcpHttp.ts";

/**
 * The connected apps' gateway as Antigravity, OpenCode and Pi use it: one for each run,
 * started only when the run may use an app, and closed with it.
 */

/** The longest a timer can wait, about 24 days, for clients that must be given a limit. */
export const longestTimerMillis = 2 ** 31 - 1;

/**
 * What a run registers its gateway as. Antigravity and OpenCode write a tool as
 * `<server>_<tool>`, which doesn't show where the server's name ends: `zeke_gateway_find`
 * could as well be the tool `gateway_find` of the person's own server `zeke`. So nobody can
 * know this name before the run, and it has no `_`, or a server called by its first part could
 * spell the rest. It is this short because providers take 64 characters for all of
 * `mcp_<server>_<tool>`, and a tool's name has up to 45.
 */
export const newGatewayName = (): string => uniqueMcpServerName("zeke").replace("_", "");

/** A turn's time limit. It stands still while an app's call is open, as that may wait for the person. */
export interface TurnClock {
  readonly start: () => Promise<"timeout">;
  readonly stop: () => void;
  readonly standStillFor: <T>(work: Promise<T>) => Promise<T>;
}

export const makeTurnClock = (limitMillis: number): TurnClock => {
  let left = limitMillis;
  let open = 0;
  let onTimeout: (() => void) | undefined;
  let running: { readonly timer: NodeJS.Timeout; readonly since: number } | undefined;

  const halt = () => {
    if (running === undefined) return;
    clearTimeout(running.timer);
    left -= performance.now() - running.since;
    running = undefined;
  };
  const go = () => {
    if (onTimeout === undefined || open > 0 || running !== undefined) return;
    const timer = setTimeout(onTimeout, Math.max(0, left));
    timer.unref();
    running = { timer, since: performance.now() };
  };
  return {
    start: () =>
      new Promise((resolve) => {
        onTimeout = () => resolve("timeout");
        go();
      }),
    stop: () => {
      halt();
      onTimeout = undefined;
    },
    standStillFor: async (work) => {
      open += 1;
      halt();
      try {
        return await work;
      } finally {
        open -= 1;
        go();
      }
    },
  };
};

export interface RunGateway {
  readonly name: string;
  readonly url: string;
  readonly token: string;
  readonly mcpServerConfig: AcpHttpMcpServerConfig;
  /** What the run may call right now, by the names the gateway gives. */
  readonly toolNames: () => Promise<ReadonlySet<string>>;
  readonly close: () => Promise<void>;
}

/** `undefined` when the run may use no app, and always for one that may only read. */
export const startRunGateway = async (
  { readOnly, connectionTools }: Pick<AdapterRunInput, "readOnly" | "connectionTools">,
  name: string,
  clock: TurnClock,
  signal: AbortSignal,
): Promise<RunGateway | undefined> => {
  if (readOnly === true || connectionTools === undefined || signal.aborted) return undefined;
  const toolNames = async () =>
    new Set((await connectionTools.catalog()).tools.map((tool) => tool.name));
  if ((await toolNames()).size === 0) return undefined;
  const { url, token, mcpServerConfig, close } = await startConnectionGateway(
    {
      catalog: connectionTools.catalog,
      onChanged: connectionTools.onChanged,
      call: (...call) => clock.standStillFor(connectionTools.call(...call)),
    },
    { signal, serverName: name },
  );
  return { name, url, token, mcpServerConfig, toolNames, close };
};

/** The gateway's own name of the tool a step calls, in any of the ways agents write one. */
const gatewayToolOf = (
  name: string,
  { kind, title }: Pick<StudioActivityItem, "kind" | "title">,
  call: AdapterToolCall | undefined,
): string | undefined => {
  const named = (call?.name ?? title).trim();
  if (isRecord(call?.input) && call.input.ServerName === name) {
    return /^MCP Tool (\S+?)\??$/.exec(named)?.[1];
  }
  // Antigravity titles a command in the model's own words, which must not hide the command.
  if (kind === "command") return undefined;
  const form = `^(?:Run )?(?:mcp__${name}__|(?:mcp\\(|mcp_)?${name}[/:._])([\\w-]+)\\)?\\??$`;
  return new RegExp(form).exec(named)?.[1];
};

/**
 * What the person reads, without the random name, and without the token should an agent repeat
 * it. A step that calls an app shows the tool's name alone, as its arguments and what went wrong
 * may hold anything of the person's.
 */
export const withPlainGateway = (
  emitter: AdapterRunEmitter,
  name: string,
  tokenOf: () => string | undefined,
): AdapterRunEmitter => {
  const plain = (text: string): string => {
    const token = tokenOf();
    const named = text.replaceAll(name, connectionGatewayServerName);
    return token === undefined ? named : named.replaceAll(token, "…");
  };
  /** By a step's ID, as its later events may no longer name the tool. */
  const appSteps = new Map<string, string>();
  return {
    ...emitter,
    emitActivity: (item, call) => {
      const tool =
        appSteps.get(item.id) ??
        (tokenOf() === undefined ? undefined : gatewayToolOf(name, item, call));
      if (tool !== undefined) {
        appSteps.set(item.id, tool);
        emitter.emitActivity(
          { ...item, kind: "tool", title: clampStudioTitle(tool, "Use tool"), detail: null },
          // With its server, as an app can name a tool like one of Zeke's.
          { name: `mcp__${connectionGatewayServerName}__${tool}` },
        );
        return;
      }
      emitter.emitActivity(
        {
          ...item,
          title: plain(item.title),
          ...(typeof item.detail === "string" ? { detail: plain(item.detail) } : {}),
        },
        call,
      );
    },
    requestApproval: (request) =>
      emitter.requestApproval({
        ...request,
        title: plain(request.title),
        plainSummary: plain(request.plainSummary),
      }),
    emitTerminal: (info) =>
      emitter.emitTerminal(
        typeof info.errorMessage === "string"
          ? { ...info, errorMessage: plain(info.errorMessage) }
          : info,
      ),
  };
};

/** Says that the run goes on without the person's apps, which nothing else would show. */
export const tellAppsUnavailable = (
  { runId, emitter }: Pick<AdapterRunInput, "runId" | "emitter">,
  agent: string,
): void => {
  const now = new Date().toISOString();
  emitter.emitActivity({
    id: clampStudioId(`apps-unavailable-${runId}`),
    kind: "note",
    title: "Your connected apps aren't available in this run",
    detail: `${agent} couldn't connect to them, so it works without them.`,
    status: "completed",
    startedAt: now,
    finishedAt: now,
  });
};
