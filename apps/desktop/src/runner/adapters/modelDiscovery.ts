import type { RunnerModelInfo, StudioProvider, StudioReasoningEffort } from "@zeke/shared";
import { isStudioReasoningEffort, studioReasoningEfforts } from "@zeke/shared/studioState";
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { isProcessGroupAlive, isSafeTargetPgid, killProcessGroup } from "../ProcessHost.ts";
import { isRecord, studioClientVersion } from "./adapterUtils.ts";
import { createJsonRpcTransport } from "./jsonRpcTransport.ts";

/**
 * Live model catalog discovery for Studio's local CLI harnesses (`claude`,
 * `codex`, `agy`).
 *
 * Security & lifecycle invariants:
 * - Spawns binaries directly with `shell: false` and the caller's sanitized
 *   provider env (`ELECTRON_RUN_AS_NODE` stripped, zero cross-provider keys).
 * - Reuses `createJsonRpcTransport` for Codex (`codex app-server --stdio`) and
 *   Antigravity (`agy acp`), and uses `StringDecoder` + strict byte caps for
 *   Claude Code's NDJSON control protocol.
 * - Tracks live detached probe processes so Runner shutdown (`terminateActiveModelProbes`)
 *   and process exit never leave orphan CLIs, and never signals already-reaped PIDs.
 */

export const defaultModelProbeTimeoutMillis = 4_000;
export const antigravityModelProbeTimeoutMillis = 20_000;

/**
 * Antigravity's `agy acp` `session/new` handshake starts its local language
 * server (~4–6s warm on macOS, longer on cold start alongside `claude` and
 * `codex`), so it receives a larger discovery budget.
 */
export const defaultModelProbeTimeoutForProvider = (provider: StudioProvider): number =>
  provider === "antigravity" ? antigravityModelProbeTimeoutMillis : defaultModelProbeTimeoutMillis;
const maxProbeStdoutBytes = 2 * 1024 * 1024;
const maxProbeLineBytes = 1024 * 1024;
const maxDiscoveredModels = 64;
const probeKillGraceMillis = 500;

export interface ProviderModelDiscoveryInput {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMillis: number;
}

export type ProviderModelDiscoverer = (
  provider: StudioProvider,
  input: ProviderModelDiscoveryInput,
) => Promise<ReadonlyArray<RunnerModelInfo> | null>;

interface ActiveProbeHandle {
  readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly detached: boolean;
  terminating: boolean;
  killTimer: ReturnType<typeof setTimeout> | undefined;
}

const activeProbes = new Set<ActiveProbeHandle>();
let processExitHookInstalled = false;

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

const ensureProcessExitHook = (): void => {
  if (processExitHookInstalled) {
    return;
  }
  processExitHookInstalled = true;
  process.once("exit", () => {
    for (const handle of activeProbes) {
      if (isProbeAlive(handle)) {
        sendSignalToProbe(handle, "SIGKILL");
      }
    }
    activeProbes.clear();
  });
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

const terminateProbeHandle = (handle: ActiveProbeHandle, forceKill = false): void => {
  destroyProbeStreams(handle.child);
  if (!isProbeAlive(handle)) {
    handle.terminating = true;
    clearHandleKillTimer(handle);
    activeProbes.delete(handle);
    return;
  }
  if (forceKill) {
    handle.terminating = true;
    clearHandleKillTimer(handle);
    sendSignalToProbe(handle, "SIGKILL");
    activeProbes.delete(handle);
    return;
  }
  if (handle.terminating) {
    return;
  }
  handle.terminating = true;
  sendSignalToProbe(handle, "SIGTERM");
  // Keep `handle` in `activeProbes` until the entire process group exits so
  // Runner shutdown, process exit, or the grace timer still SIGKILLs workers.
  const killTimer = setTimeout(() => {
    handle.killTimer = undefined;
    if (isProbeAlive(handle)) {
      sendSignalToProbe(handle, "SIGKILL");
    }
    activeProbes.delete(handle);
  }, probeKillGraceMillis);
  killTimer.unref();
  handle.killTimer = killTimer;
};

/** Synchronously terminates any in-flight or grace-window model discovery probes on Runner shutdown. */
export const terminateActiveModelProbes = (): void => {
  for (const handle of Array.from(activeProbes)) {
    terminateProbeHandle(handle, true);
  }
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

const sanitizeText = (raw: unknown, maxLength: number): string | null => {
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

const normalizeDiscoveredEffort = (raw: string): StudioReasoningEffort | null => {
  const normalized = raw.trim().toLowerCase();
  if (isStudioReasoningEffort(normalized)) {
    return normalized;
  }
  if (maxEffortWireAliases.includes(normalized)) {
    return "max";
  }
  return null;
};

const parseSupportedEfforts = (raw: unknown): ReadonlyArray<StudioReasoningEffort> | undefined => {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const found = new Set<StudioReasoningEffort>();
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
      const normalized = normalizeDiscoveredEffort(candidate);
      if (normalized !== null) {
        found.add(normalized);
      }
    }
  }
  return studioReasoningEfforts.filter((effort) => found.has(effort));
};

const finalizeModels = (items: ReadonlyArray<RunnerModelInfo>): ReadonlyArray<RunnerModelInfo> => {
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
    const value = sanitizeText(entry.value, 200);
    const resolved = sanitizeText(entry.resolvedModel, 200);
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
    const value = sanitizeText(entry.value, 200);
    const resolved = sanitizeText(entry.resolvedModel, 200);
    // Avoid duplicating the synthetic "Default (recommended)" row when its
    // concrete target model is already listed right below it.
    if (value === "default" && defaultResolvedId !== null && concreteIds.has(defaultResolvedId)) {
      continue;
    }
    const id = resolved ?? value;
    if (id === null) {
      continue;
    }
    const label = sanitizeText(entry.displayName, 200) ?? id;
    const description = sanitizeText(entry.description, 300);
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
      ...(description !== null ? { description } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      ...(entry.overflow === true ? { overflow: true } : {}),
      supportsEffort,
      ...(supportsEffort && efforts !== undefined ? { supportedEfforts: efforts } : {}),
    });
  }

  return finalizeModels(parsed);
};

/** Parses `model/list` JSON-RPC results from `codex app-server`. */
export const parseCodexModelList = (rawResult: unknown): ReadonlyArray<RunnerModelInfo> => {
  const list = Array.isArray(rawResult)
    ? rawResult
    : isRecord(rawResult) && Array.isArray(rawResult.data)
      ? rawResult.data
      : isRecord(rawResult) && Array.isArray(rawResult.models)
        ? rawResult.models
        : null;
  if (list === null) {
    return [];
  }

  const parsed: Array<RunnerModelInfo> = [];
  for (const entry of list) {
    if (!isRecord(entry) || entry.hidden === true) {
      continue;
    }
    const id = sanitizeText(entry.id, 200) ?? sanitizeText(entry.model, 200);
    if (id === null) {
      continue;
    }
    const label = sanitizeText(entry.displayName, 200) ?? id;
    const description = sanitizeText(entry.description, 300);
    const efforts = parseSupportedEfforts(entry.supportedReasoningEfforts);
    const supportsEffort = efforts !== undefined ? efforts.length > 0 : true;
    parsed.push({
      id,
      label,
      ...(description !== null ? { description } : {}),
      ...(entry.isDefault === true ? { isDefault: true } : {}),
      supportsEffort,
      ...(supportsEffort && efforts !== undefined ? { supportedEfforts: efforts } : {}),
    });
  }

  return finalizeModels(parsed);
};

export const flattenAcpSelectOptions = (
  rawOptions: unknown,
): ReadonlyArray<Record<string, unknown>> => {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const flat: Array<Record<string, unknown>> = [];
  for (const item of rawOptions) {
    if (!isRecord(item)) {
      continue;
    }
    if (Array.isArray(item.options)) {
      for (const nested of item.options) {
        if (isRecord(nested)) {
          flat.push(nested);
        }
      }
    } else {
      flat.push(item);
    }
  }
  return flat;
};

export type AcpConfigOptionKind = "model" | "thought_level";

/**
 * Shared ACP `configOptions` classifier used by both live model discovery and
 * `antigravityAdapter.ts` so discovery and runtime never drift.
 */
export const classifyAcpConfigOption = (
  opt: unknown,
): { readonly kind: AcpConfigOptionKind; readonly id: string } | null => {
  if (!isRecord(opt)) {
    return null;
  }
  if (typeof opt.type === "string" && opt.type.trim().toLowerCase() !== "select") {
    return null;
  }
  const id = typeof opt.id === "string" ? opt.id.trim() : "";
  if (id.length === 0) {
    return null;
  }
  const lowerId = id.toLowerCase();
  const category = typeof opt.category === "string" ? opt.category.trim().toLowerCase() : "";
  if (category === "model" || lowerId === "model") {
    return { kind: "model", id };
  }
  if (
    category === "thought_level" ||
    lowerId === "thought_level" ||
    lowerId === "reasoning_effort" ||
    lowerId === "effort"
  ) {
    return { kind: "thought_level", id };
  }
  return null;
};

const extractVariantEffortsByBaseModel = (
  availableModels: ReadonlyArray<Record<string, unknown>>,
  baseModelIds: ReadonlySet<string>,
): ReadonlyMap<string, ReadonlyArray<StudioReasoningEffort>> => {
  const byBase = new Map<string, Set<StudioReasoningEffort>>();
  for (const entry of availableModels) {
    const modelId = sanitizeText(entry.modelId, 200) ?? sanitizeText(entry.id, 200);
    if (modelId === null || baseModelIds.has(modelId)) {
      continue;
    }
    const dashIndex = modelId.lastIndexOf("-");
    if (dashIndex <= 0) {
      continue;
    }
    const base = modelId.slice(0, dashIndex);
    if (!baseModelIds.has(base)) {
      continue;
    }
    const suffix = normalizeDiscoveredEffort(modelId.slice(dashIndex + 1));
    if (suffix === null) {
      continue;
    }
    let set = byBase.get(base);
    if (set === undefined) {
      set = new Set<StudioReasoningEffort>();
      byBase.set(base, set);
    }
    set.add(suffix);
  }
  const normalized = new Map<string, ReadonlyArray<StudioReasoningEffort>>();
  for (const [base, set] of byBase) {
    normalized.set(
      base,
      studioReasoningEfforts.filter((effort) => set.has(effort)),
    );
  }
  return normalized;
};

const extractAcpModelId = (entry: Record<string, unknown>): string | null =>
  sanitizeText(entry.modelId, 200) ?? sanitizeText(entry.value, 200) ?? sanitizeText(entry.id, 200);

const extractAcpModelEntries = (
  payload: unknown,
): {
  readonly currentModelId: string | null;
  readonly entries: ReadonlyArray<Record<string, unknown>>;
  readonly efforts: ReadonlyArray<StudioReasoningEffort> | undefined;
  readonly variantEffortsByModel: ReadonlyMap<string, ReadonlyArray<StudioReasoningEffort>> | null;
} => {
  if (!isRecord(payload)) {
    return {
      currentModelId: null,
      entries: [],
      efforts: undefined,
      variantEffortsByModel: null,
    };
  }

  let efforts: ReadonlyArray<StudioReasoningEffort> | undefined;
  let configModelId: string | null = null;
  let configEntries: ReadonlyArray<Record<string, unknown>> = [];

  if (Array.isArray(payload.configOptions)) {
    for (const opt of payload.configOptions) {
      const classified = classifyAcpConfigOption(opt);
      if (classified === null || !isRecord(opt)) {
        continue;
      }
      if (classified.kind === "model" && configEntries.length === 0) {
        configModelId = sanitizeText(opt.currentValue, 200);
        configEntries = flattenAcpSelectOptions(opt.options);
      } else if (classified.kind === "thought_level" && efforts === undefined) {
        efforts = parseSupportedEfforts(flattenAcpSelectOptions(opt.options));
      }
    }
  }

  const availableModels =
    isRecord(payload.models) && Array.isArray(payload.models.availableModels)
      ? payload.models.availableModels.filter(isRecord)
      : Array.isArray(payload.availableModels)
        ? payload.availableModels.filter(isRecord)
        : null;

  // Prefer structured ACP `configOptions[category="model"]` over flattened
  // `models.availableModels` (`<model>-low`/`-medium`/`-high` duplicates) so
  // Studio displays clean base models paired with its Reasoning Effort picker.
  if (configEntries.length > 0) {
    const baseModelIds = new Set<string>();
    for (const entry of configEntries) {
      const id = extractAcpModelId(entry);
      if (id !== null) {
        baseModelIds.add(id);
      }
    }
    const variantEffortsByModel =
      availableModels !== null && availableModels.length > 0
        ? extractVariantEffortsByBaseModel(availableModels, baseModelIds)
        : null;
    return {
      currentModelId: configModelId,
      entries: configEntries,
      efforts,
      variantEffortsByModel,
    };
  }

  if (availableModels !== null && availableModels.length > 0) {
    const currentModelId =
      (isRecord(payload.models) ? sanitizeText(payload.models.currentModelId, 200) : null) ??
      sanitizeText(payload.currentModelId, 200);
    return {
      currentModelId,
      entries: availableModels,
      efforts,
      variantEffortsByModel: null,
    };
  }
  if (Array.isArray(payload.models)) {
    return {
      currentModelId: sanitizeText(payload.currentModelId, 200),
      entries: payload.models.filter(isRecord),
      efforts,
      variantEffortsByModel: null,
    };
  }
  return {
    currentModelId: configModelId,
    entries: configEntries,
    efforts,
    variantEffortsByModel: null,
  };
};

/** Parses ACP `initialize` / `session/new` model advertisements from `agy acp`. */
export const parseAcpModelDiscovery = (
  initResult: unknown,
  sessionResult?: unknown,
): ReadonlyArray<RunnerModelInfo> => {
  const fromSession = extractAcpModelEntries(sessionResult);
  const fromInit = extractAcpModelEntries(initResult);
  const chosen = fromSession.entries.length > 0 ? fromSession : fromInit;
  const efforts = fromSession.efforts ?? fromInit.efforts;

  const parsed: Array<RunnerModelInfo> = [];
  for (const entry of chosen.entries) {
    const id = extractAcpModelId(entry);
    if (id === null) {
      continue;
    }
    const label =
      sanitizeText(entry.name, 200) ??
      sanitizeText(entry.displayName, 200) ??
      sanitizeText(entry.label, 200) ??
      id;
    const description = sanitizeText(entry.description, 300);
    const isDefault =
      (chosen.currentModelId !== null && id === chosen.currentModelId) || entry.isDefault === true;
    const explicitEntryEfforts = parseSupportedEfforts(entry.supportedEfforts);
    const variantEfforts = chosen.variantEffortsByModel?.get(id);
    const entryEfforts =
      explicitEntryEfforts !== undefined
        ? explicitEntryEfforts
        : chosen.variantEffortsByModel !== null && chosen.variantEffortsByModel.size > 0
          ? (variantEfforts ?? [])
          : efforts;
    const supportsEffort = entryEfforts !== undefined ? entryEfforts.length > 0 : true;
    parsed.push({
      id,
      label,
      ...(description !== null ? { description } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      supportsEffort,
      ...(supportsEffort && entryEfforts !== undefined ? { supportedEfforts: entryEfforts } : {}),
    });
  }

  return finalizeModels(parsed);
};

const spawnTrackedProbeChild = (
  binaryPath: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): ActiveProbeHandle | null => {
  ensureProcessExitHook();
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
    child.stdin.on("error", () => undefined);
    child.stdout.on("error", () => undefined);
    child.stderr.on("error", () => undefined);
    // Always drain stderr so verbose CLI diagnostics never deadlock the pipe.
    child.stderr.on("data", () => undefined);
    child.once("exit", () => {
      // Keep the handle tracked if a detached CLI wrapper left descendant workers alive in -pgid.
      if (!isProbeAlive(handle)) {
        clearHandleKillTimer(handle);
        activeProbes.delete(handle);
      }
    });
    child.once("error", () => {
      clearHandleKillTimer(handle);
      activeProbes.delete(handle);
    });
    return handle;
  } catch {
    return null;
  }
};

const probeClaudeModels = (
  input: ProviderModelDiscoveryInput,
): Promise<ReadonlyArray<RunnerModelInfo> | null> =>
  new Promise<ReadonlyArray<RunnerModelInfo> | null>((resolve) => {
    const handle = spawnTrackedProbeChild(
      input.binaryPath,
      ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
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

    const finish = (models: ReadonlyArray<RunnerModelInfo> | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      terminateProbeHandle(handle);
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
      lineBuffer += decoder.write(chunk);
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
      if (!settled && Buffer.byteLength(lineBuffer, "utf8") > maxProbeLineBytes) {
        finish(null);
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

const runJsonRpcModelProbe = async (options: {
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMillis: number;
  readonly run: (
    transport: ReturnType<typeof createJsonRpcTransport>,
    remainingMillis: () => number,
  ) => Promise<ReadonlyArray<RunnerModelInfo> | null>;
}): Promise<ReadonlyArray<RunnerModelInfo> | null> => {
  const handle = spawnTrackedProbeChild(options.binaryPath, options.args, options.env);
  if (handle === null) {
    return null;
  }

  const deadline = Date.now() + options.timeoutMillis;
  const remainingMillis = (): number => Math.max(1, deadline - Date.now());
  const transport = createJsonRpcTransport({
    stdin: handle.child.stdin,
    stdout: handle.child.stdout,
    maxLineBytes: maxProbeLineBytes,
  });

  let totalBytes = 0;
  handle.child.stdout.on("data", (chunk: Buffer) => {
    totalBytes += chunk.byteLength;
    if (totalBytes > maxProbeStdoutBytes && !transport.isClosed()) {
      transport.close("stdout_limit_exceeded");
    }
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
    const models = await options.run(transport, remainingMillis);
    return models !== null && models.length > 0 ? models : null;
  } catch {
    return null;
  } finally {
    clearTimeout(hardTimer);
    transport.close("probe_complete");
    terminateProbeHandle(handle);
  }
};

const probeCodexModels = (
  input: ProviderModelDiscoveryInput,
): Promise<ReadonlyArray<RunnerModelInfo> | null> =>
  runJsonRpcModelProbe({
    binaryPath: input.binaryPath,
    args: ["app-server", "--stdio"],
    env: input.env,
    timeoutMillis: input.timeoutMillis,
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
      const listResp = await transport.request("model/list", {}, remainingMillis());
      return parseCodexModelList(listResp);
    },
  });

const probeAntigravityModels = (
  input: ProviderModelDiscoveryInput,
): Promise<ReadonlyArray<RunnerModelInfo> | null> =>
  runJsonRpcModelProbe({
    binaryPath: input.binaryPath,
    args: ["acp"],
    env: input.env,
    timeoutMillis: input.timeoutMillis,
    run: async (transport, remainingMillis) => {
      const initResult = await transport.request(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "zeke-desktop", version: studioClientVersion },
          clientCapabilities: {},
        },
        remainingMillis(),
      );
      if (isRecord(initResult) && initResult.authRequired === true) {
        return null;
      }
      const fromInit = parseAcpModelDiscovery(initResult);
      if (fromInit.length > 0) {
        return fromInit;
      }
      const sessionResult = await transport.request(
        "session/new",
        { cwd: tmpdir(), mcpServers: [] },
        remainingMillis(),
      );
      return parseAcpModelDiscovery(initResult, sessionResult);
    },
  });

export const defaultDiscoverProviderModels: ProviderModelDiscoverer = (provider, input) => {
  switch (provider) {
    case "claude-code":
      return probeClaudeModels(input);
    case "codex":
      return probeCodexModels(input);
    case "antigravity":
      return probeAntigravityModels(input);
    default: {
      const exhaustive: never = provider;
      return exhaustive;
    }
  }
};
