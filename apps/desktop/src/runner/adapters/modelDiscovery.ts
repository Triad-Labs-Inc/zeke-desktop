import type { RunnerModelInfo, StudioReasoningEffort } from "@zeke/shared";
import { isStudioReasoningEffort, studioReasoningEfforts } from "@zeke/shared/studioState";
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { isProcessGroupAlive, isSafeTargetPgid, killProcessGroup } from "../ProcessHost.ts";
import { isRecord, studioClientVersion } from "./adapterUtils.ts";
import { createJsonRpcTransport, type JsonRpcTransport } from "./jsonRpcTransport.ts";

/**
 * Live model catalog discovery for Studio's local CLI harnesses.
 *
 * Security & lifecycle invariants:
 * - Spawns binaries directly with `shell: false`, `--setting-sources ""`,
 *   `--strict-mcp-config`, and the caller's sanitized provider env
 *   (`ELECTRON_RUN_AS_NODE` stripped, zero cross-provider keys).
 * - Uses `StringDecoder` + O(n) strict byte caps for Claude Code's NDJSON
 *   control protocol.
 * - Tracks detached probe processes inside an adapter-owned `ProbeTracker`
 *   (zero module-global state) so `HarnessAdapter.dispose()` and process exit
 *   never leave orphan CLIs and never signal already-reaped PIDs.
 */

export const defaultModelProbeTimeoutMillis = 4_000;
export const maxProbeStdoutBytes = 2 * 1024 * 1024;
export const maxProbeLineBytes = 1024 * 1024;
const maxDiscoveredModels = 64;
const probeKillGraceMillis = 500;

export interface ProviderModelDiscoveryInput {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMillis: number;
}

export type ProviderModelDiscoverer = (
  input: ProviderModelDiscoveryInput,
) => Promise<ReadonlyArray<RunnerModelInfo> | null>;

export interface ActiveProbeHandle {
  readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly detached: boolean;
  terminating: boolean;
  killTimer: ReturnType<typeof setTimeout> | undefined;
}

export interface ProbeTracker {
  readonly spawnTrackedProbeChild: (
    binaryPath: string,
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
  ) => ActiveProbeHandle | null;
  readonly terminateProbeHandle: (handle: ActiveProbeHandle, forceKill?: boolean) => void;
  readonly terminateAll: () => void;
}

const isChildExited = (child: ChildProcessByStdio<Writable, Readable, Readable>): boolean =>
  child.exitCode !== null || child.signalCode !== null;

/**
 * Returns true while either the direct child OR any descendant worker remaining
 * in its detached POSIX process group is still alive.
 */
const isProbeAlive = (handle: ActiveProbeHandle): boolean => {
  const pid = handle.child.pid;
  if (pid === undefined || !isSafeTargetPgid(pid)) {
    return false;
  }
  if (!isChildExited(handle.child)) {
    return true;
  }
  return handle.detached && isProcessGroupAlive(pid);
};

const sendSignalToProbe = (handle: ActiveProbeHandle, signal: NodeJS.Signals): void => {
  const pid = handle.child.pid;
  if (pid === undefined || !isSafeTargetPgid(pid)) {
    return;
  }
  if (handle.detached && killProcessGroup(pid, signal)) {
    return;
  }
  if (!isChildExited(handle.child)) {
    try {
      handle.child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
};

const destroyProbeStreams = (child: ChildProcessByStdio<Writable, Readable, Readable>): void => {
  try {
    child.stdin.destroy();
  } catch {
    // Ignore already-destroyed stream.
  }
  try {
    child.stdout.destroy();
  } catch {
    // Ignore already-destroyed stream.
  }
  try {
    child.stderr.destroy();
  } catch {
    // Ignore already-destroyed stream.
  }
};

const clearHandleKillTimer = (handle: ActiveProbeHandle): void => {
  if (handle.killTimer !== undefined) {
    clearTimeout(handle.killTimer);
    handle.killTimer = undefined;
  }
};

/**
 * Creates a scoped tracker for short-lived detached discovery probe children.
 * Attaches a `process` exit listener only while at least one probe is live.
 */
export const createProbeTracker = (): ProbeTracker => {
  const activeProbes = new Set<ActiveProbeHandle>();
  let exitListenerAttached = false;

  const onProcessExit = () => {
    for (const handle of activeProbes) {
      if (isProbeAlive(handle)) {
        sendSignalToProbe(handle, "SIGKILL");
      }
    }
    activeProbes.clear();
    exitListenerAttached = false;
  };

  const syncExitListener = () => {
    if (activeProbes.size > 0 && !exitListenerAttached) {
      exitListenerAttached = true;
      process.once("exit", onProcessExit);
    } else if (activeProbes.size === 0 && exitListenerAttached) {
      exitListenerAttached = false;
      process.off("exit", onProcessExit);
    }
  };

  const untrack = (handle: ActiveProbeHandle) => {
    clearHandleKillTimer(handle);
    activeProbes.delete(handle);
    syncExitListener();
  };

  const terminateProbeHandle = (handle: ActiveProbeHandle, forceKill = false): void => {
    destroyProbeStreams(handle.child);
    if (!isProbeAlive(handle)) {
      handle.terminating = true;
      untrack(handle);
      return;
    }
    if (forceKill) {
      handle.terminating = true;
      sendSignalToProbe(handle, "SIGKILL");
      untrack(handle);
      return;
    }
    if (handle.terminating) {
      return;
    }
    handle.terminating = true;
    sendSignalToProbe(handle, "SIGTERM");
    // Keep `handle` tracked until the entire process group exits so adapter
    // disposal, process exit, or the grace timer still SIGKILLs lingering workers.
    const killTimer = setTimeout(() => {
      handle.killTimer = undefined;
      if (isProbeAlive(handle)) {
        sendSignalToProbe(handle, "SIGKILL");
      }
      untrack(handle);
    }, probeKillGraceMillis);
    killTimer.unref();
    handle.killTimer = killTimer;
  };

  const spawnTrackedProbeChild = (
    binaryPath: string,
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
  ): ActiveProbeHandle | null => {
    const detached = process.platform !== "win32";
    try {
      const child = spawn(binaryPath, [...args], {
        cwd: tmpdir(),
        env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        detached,
        windowsHide: true,
      });
      const handle: ActiveProbeHandle = {
        child,
        detached,
        terminating: false,
        killTimer: undefined,
      };
      activeProbes.add(handle);
      syncExitListener();
      child.stdin.on("error", () => undefined);
      child.stdout.on("error", () => undefined);
      child.stderr.on("error", () => undefined);
      // Always drain stderr so verbose CLI diagnostics never deadlock the pipe.
      child.stderr.on("data", () => undefined);
      child.once("exit", () => {
        if (!isProbeAlive(handle)) {
          untrack(handle);
        }
      });
      child.once("error", () => {
        untrack(handle);
      });
      return handle;
    } catch {
      return null;
    }
  };

  return {
    spawnTrackedProbeChild,
    terminateProbeHandle,
    terminateAll: () => {
      for (const handle of Array.from(activeProbes)) {
        terminateProbeHandle(handle, true);
      }
    },
  };
};

const stripControlChars = (input: string): string => {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if ((code >= 0 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      out += " ";
    } else {
      out += input[i];
    }
  }
  return out;
};

export const sanitizeModelText = (raw: unknown, maxLength: number): string | null => {
  if (typeof raw !== "string") {
    return null;
  }
  const cleaned = stripControlChars(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) {
    return null;
  }
  return cleaned.slice(0, maxLength);
};

export const maxEffortWireAliases: ReadonlyArray<string> = ["xhigh", "extra_high", "extra-high"];

export const normalizeDiscoveredEffort = (raw: string): StudioReasoningEffort | null => {
  const normalized = raw.trim().toLowerCase();
  if (isStudioReasoningEffort(normalized)) {
    return normalized;
  }
  if (maxEffortWireAliases.includes(normalized)) {
    return "max";
  }
  return null;
};

const extractRawEffortStrings = (raw: unknown): ReadonlyArray<string> | undefined => {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const item of raw) {
    const candidate =
      typeof item === "string"
        ? item
        : isRecord(item) && typeof item.reasoningEffort === "string"
          ? item.reasoningEffort
          : isRecord(item) && typeof item.value === "string"
            ? item.value
            : isRecord(item) && typeof item.id === "string"
              ? item.id
              : null;
    if (candidate !== null) {
      const cleaned = candidate.trim().toLowerCase();
      if (cleaned.length > 0 && !seen.has(cleaned)) {
        seen.add(cleaned);
        result.push(cleaned);
      }
    }
  }
  return result;
};

const normalizeRawEffortStrings = (
  rawEfforts: ReadonlyArray<string> | undefined,
): ReadonlyArray<StudioReasoningEffort> | undefined => {
  if (rawEfforts === undefined) {
    return undefined;
  }
  const found = new Set<StudioReasoningEffort>();
  for (const candidate of rawEfforts) {
    const normalized = normalizeDiscoveredEffort(candidate);
    if (normalized !== null) {
      found.add(normalized);
    }
  }
  return studioReasoningEfforts.filter((effort) => found.has(effort));
};

export const parseSupportedEfforts = (
  raw: unknown,
): ReadonlyArray<StudioReasoningEffort> | undefined =>
  normalizeRawEffortStrings(extractRawEffortStrings(raw));

export const finalizeModels = (
  items: ReadonlyArray<RunnerModelInfo>,
): ReadonlyArray<RunnerModelInfo> => {
  const seen = new Set<string>();
  const deduped: Array<RunnerModelInfo> = [];
  for (const item of items) {
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    deduped.push(item);
    if (deduped.length >= maxDiscoveredModels) {
      break;
    }
  }
  return deduped;
};

/** Parses `control_response` (`subtype: "initialize"`) models from Claude Code CLI. */
export const parseClaudeInitModels = (raw: unknown): ReadonlyArray<RunnerModelInfo> => {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.models)
      ? raw.models
      : null;
  if (list === null) {
    return [];
  }

  let defaultResolvedId: string | null = null;
  const concreteIds = new Set<string>();
  for (const entry of list) {
    if (!isRecord(entry)) {
      continue;
    }
    const value = sanitizeModelText(entry.value, 200);
    const resolved = sanitizeModelText(entry.resolvedModel, 200);
    if (value === "default") {
      defaultResolvedId = resolved;
    } else {
      const concreteId = resolved ?? value;
      if (concreteId !== null) {
        concreteIds.add(concreteId);
      }
    }
  }

  const parsed: Array<RunnerModelInfo> = [];
  for (const entry of list) {
    if (!isRecord(entry)) {
      continue;
    }
    const value = sanitizeModelText(entry.value, 200);
    const resolved = sanitizeModelText(entry.resolvedModel, 200);
    // Avoid duplicating the synthetic "Default (recommended)" row when its
    // concrete target model is already listed right below it.
    if (value === "default" && defaultResolvedId !== null && concreteIds.has(defaultResolvedId)) {
      continue;
    }
    const id = resolved ?? value;
    if (id === null) {
      continue;
    }
    const label = sanitizeModelText(entry.displayName, 200) ?? id;
    const description = sanitizeModelText(entry.description, 300);
    const efforts = parseSupportedEfforts(entry.supportedEffortLevels);
    const supportsEffort =
      typeof entry.supportsEffort === "boolean"
        ? entry.supportsEffort && (efforts === undefined || efforts.length > 0)
        : efforts !== undefined
          ? efforts.length > 0
          : false;
    const isDefault =
      (defaultResolvedId !== null && id === defaultResolvedId) || value === "default";

    parsed.push({
      id,
      label,
      description,
      ...(isDefault ? { isDefault: true } : {}),
      ...(entry.overflow === true ? { overflow: true } : {}),
      supportsEffort,
      ...(supportsEffort && efforts !== undefined ? { supportedEfforts: efforts } : {}),
    });
  }

  return finalizeModels(parsed);
};

export interface CodexModelCatalog {
  readonly models: ReadonlyArray<RunnerModelInfo>;
  readonly rawWireEffortsByModel: ReadonlyMap<string, ReadonlyArray<string>>;
}

/** Parses `model/list` JSON-RPC results from `codex app-server`, preserving raw wire effort names. */
export const parseCodexModelCatalog = (rawResult: unknown): CodexModelCatalog => {
  const list = Array.isArray(rawResult)
    ? rawResult
    : isRecord(rawResult) && Array.isArray(rawResult.data)
      ? rawResult.data
      : isRecord(rawResult) && Array.isArray(rawResult.models)
        ? rawResult.models
        : null;
  if (list === null) {
    return { models: [], rawWireEffortsByModel: new Map() };
  }

  const parsed: Array<RunnerModelInfo> = [];
  const rawWireEffortsByModel = new Map<string, ReadonlyArray<string>>();
  for (const entry of list) {
    if (!isRecord(entry) || entry.hidden === true) {
      continue;
    }
    const id = sanitizeModelText(entry.id, 200) ?? sanitizeModelText(entry.model, 200);
    if (id === null) {
      continue;
    }
    const label = sanitizeModelText(entry.displayName, 200) ?? id;
    const description = sanitizeModelText(entry.description, 300);
    const rawEfforts = extractRawEffortStrings(entry.supportedReasoningEfforts);
    if (rawEfforts !== undefined && !rawWireEffortsByModel.has(id)) {
      rawWireEffortsByModel.set(id, rawEfforts);
    }
    const efforts = normalizeRawEffortStrings(rawEfforts);
    const supportsEffort = efforts !== undefined ? efforts.length > 0 : true;
    parsed.push({
      id,
      label,
      description,
      ...(entry.isDefault === true ? { isDefault: true } : {}),
      supportsEffort,
      ...(supportsEffort && efforts !== undefined ? { supportedEfforts: efforts } : {}),
    });
  }

  return {
    models: finalizeModels(parsed),
    rawWireEffortsByModel,
  };
};

export const probeClaudeModels = (
  input: ProviderModelDiscoveryInput,
  tracker: ProbeTracker = createProbeTracker(),
): Promise<ReadonlyArray<RunnerModelInfo> | null> =>
  new Promise<ReadonlyArray<RunnerModelInfo> | null>((resolve) => {
    const handle = tracker.spawnTrackedProbeChild(
      input.binaryPath,
      [
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--setting-sources",
        "",
        "--strict-mcp-config",
      ],
      input.env,
    );
    if (handle === null) {
      resolve(null);
      return;
    }

    const { child } = handle;
    const decoder = new StringDecoder("utf8");
    let settled = false;
    let totalBytes = 0;
    let lineBuffer = "";
    let lineBytes = 0;

    const finish = (models: ReadonlyArray<RunnerModelInfo> | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      tracker.terminateProbeHandle(handle);
      resolve(models !== null && models.length > 0 ? models : null);
    };

    const handleLine = (rawLine: string) => {
      if (settled) {
        return;
      }
      if (Buffer.byteLength(rawLine, "utf8") > maxProbeLineBytes) {
        finish(null);
        return;
      }
      const line = rawLine.trim();
      if (line.length === 0) {
        return;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        if (
          isRecord(parsed) &&
          parsed.type === "control_response" &&
          isRecord(parsed.response) &&
          parsed.response.request_id === "zeke-models-1"
        ) {
          finish(parseClaudeInitModels(parsed.response.response));
        }
      } catch {
        // Ignore non-JSON CLI startup noise.
      }
    };

    const timer = setTimeout(() => {
      finish(null);
    }, input.timeoutMillis);
    timer.unref();

    child.on("error", () => finish(null));
    child.stdout.on("error", () => finish(null));

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > maxProbeStdoutBytes) {
        finish(null);
        return;
      }
      const decoded = decoder.write(chunk);
      if (!decoded.includes("\n")) {
        lineBuffer += decoded;
        lineBytes += chunk.byteLength;
        if (lineBytes > maxProbeLineBytes) {
          finish(null);
        }
        return;
      }
      lineBuffer += decoded;
      let newlineIndex = lineBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        if (settled) {
          return;
        }
        const rawLine = lineBuffer.slice(0, newlineIndex);
        lineBuffer = lineBuffer.slice(newlineIndex + 1);
        handleLine(rawLine);
        newlineIndex = lineBuffer.indexOf("\n");
      }
      if (!settled) {
        lineBytes = Buffer.byteLength(lineBuffer, "utf8");
        if (lineBytes > maxProbeLineBytes) {
          finish(null);
        }
      }
    });

    child.stdout.once("end", () => {
      if (settled) {
        return;
      }
      lineBuffer += decoder.end();
      if (lineBuffer.length > 0) {
        handleLine(lineBuffer);
        lineBuffer = "";
        lineBytes = 0;
      }
    });

    // Wait for `close` (never `exit`) so fast-exiting CLIs finish draining stdout first.
    child.once("close", () => finish(null));

    try {
      child.stdin.write(
        `${JSON.stringify({
          type: "control_request",
          request_id: "zeke-models-1",
          request: { subtype: "initialize" },
        })}\n`,
      );
    } catch {
      finish(null);
    }
  });

export const runJsonRpcModelProbe = async <T>(options: {
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMillis: number;
  readonly tracker?: ProbeTracker;
  readonly run: (transport: JsonRpcTransport, remainingMillis: () => number) => Promise<T | null>;
}): Promise<T | null> => {
  const tracker = options.tracker ?? createProbeTracker();
  const handle = tracker.spawnTrackedProbeChild(options.binaryPath, options.args, options.env);
  if (handle === null) {
    return null;
  }

  const deadline = Date.now() + options.timeoutMillis;
  const remainingMillis = (): number => Math.max(1, deadline - Date.now());
  const transport = createJsonRpcTransport({
    stdin: handle.child.stdin,
    stdout: handle.child.stdout,
    maxLineBytes: maxProbeLineBytes,
    maxTotalBytes: maxProbeStdoutBytes,
  });

  handle.child.on("error", () => {
    if (!transport.isClosed()) {
      transport.close("spawn_error");
    }
  });
  handle.child.once("close", () => {
    if (!transport.isClosed()) {
      transport.close("process_closed");
    }
  });

  const hardTimer = setTimeout(() => {
    if (!transport.isClosed()) {
      transport.close("probe_timeout");
    }
  }, options.timeoutMillis);
  hardTimer.unref();

  try {
    return await options.run(transport, remainingMillis);
  } catch {
    return null;
  } finally {
    clearTimeout(hardTimer);
    transport.close("probe_complete");
    tracker.terminateProbeHandle(handle);
  }
};

const maxCodexModelListPages = 3;

export const probeCodexModelCatalog = async (
  input: ProviderModelDiscoveryInput,
  tracker?: ProbeTracker,
): Promise<CodexModelCatalog | null> =>
  runJsonRpcModelProbe({
    binaryPath: input.binaryPath,
    args: ["app-server", "--stdio"],
    env: input.env,
    timeoutMillis: input.timeoutMillis,
    ...(tracker !== undefined ? { tracker } : {}),
    run: async (transport, remainingMillis) => {
      await transport.request(
        "initialize",
        {
          clientInfo: { name: "zeke-desktop", version: studioClientVersion },
          capabilities: null,
        },
        remainingMillis(),
      );
      transport.notify("initialized", {});

      const allModels: Array<RunnerModelInfo> = [];
      const rawWireEffortsByModel = new Map<string, ReadonlyArray<string>>();
      let cursor: string | undefined;

      for (let page = 0; page < maxCodexModelListPages; page += 1) {
        const listResp = await transport.request(
          "model/list",
          cursor !== undefined ? { cursor } : {},
          remainingMillis(),
        );
        const catalog = parseCodexModelCatalog(listResp);
        allModels.push(...catalog.models);
        for (const [modelId, efforts] of catalog.rawWireEffortsByModel) {
          if (!rawWireEffortsByModel.has(modelId)) {
            rawWireEffortsByModel.set(modelId, efforts);
          }
        }
        const nextCursor =
          isRecord(listResp) &&
          typeof listResp.nextCursor === "string" &&
          listResp.nextCursor.length > 0
            ? listResp.nextCursor
            : undefined;
        if (nextCursor === undefined || remainingMillis() <= 250) {
          break;
        }
        cursor = nextCursor;
      }

      const finalized = finalizeModels(allModels);
      if (finalized.length === 0) {
        return null;
      }
      return { models: finalized, rawWireEffortsByModel };
    },
  });

export const probeCodexModels = async (
  input: ProviderModelDiscoveryInput,
  tracker?: ProbeTracker,
): Promise<ReadonlyArray<RunnerModelInfo> | null> => {
  const catalog = await probeCodexModelCatalog(input, tracker);
  return catalog?.models ?? null;
};
