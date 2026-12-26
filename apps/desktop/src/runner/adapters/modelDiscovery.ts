import {
  type Options as ClaudeSdkOptions,
  type Query,
  query as defaultClaudeQuery,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  RunnerModelInfo,
  RunnerModelOptionDescriptor,
  RunnerModelOptionValue,
  StudioReasoningEffort,
} from "@zeke/shared";
import {
  codexPersistentEffort,
  formatStudioModelOptionValueLabel,
  isSafeModelOptionToken,
  runnerModelOptionLimits,
  studioMaxEffortWireAliases,
  studioReasoningEffortFromOptionValue,
  studioReasoningEfforts,
} from "@zeke/shared/studioState";
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import type { Readable, Writable } from "node:stream";
import { isProcessGroupAlive, isSafeTargetPgid, killProcessGroup } from "../ProcessHost.ts";
import { isRecord, raceWithAbort } from "./adapterUtils.ts";
import {
  createJsonRpcTransport,
  type JsonRpcNotification,
  type JsonRpcTransport,
} from "./jsonRpcTransport.ts";

/**
 * Live model catalog discovery for Studio's local CLI harnesses.
 *
 * Security & lifecycle invariants:
 * - Asks each CLI through its vendor's own interface: the Claude Agent SDK, and
 *   JSON-RPC for the others. Never an internal or undocumented command.
 * - Spawns binaries directly with `shell: false` and the caller's sanitized
 *   provider env (`ELECTRON_RUN_AS_NODE` stripped, zero cross-provider keys).
 * - Tracks detached probe processes inside an adapter-owned `ProbeTracker`
 *   (zero module-global state) so `HarnessAdapter.dispose()` and process exit
 *   never leave orphan CLIs and never signal already-reaped PIDs.
 */

export const defaultModelProbeTimeoutMillis = 10_000;
export const maxProbeStdoutBytes = 2 * 1024 * 1024;
export const maxProbeLineBytes = 1024 * 1024;
const maxDiscoveredModels = 64;
const probeKillGraceMillis = 500;

export interface ProviderModelDiscoveryInput {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMillis: number;
  readonly signal?: AbortSignal;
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

export const maxEffortWireAliases: ReadonlyArray<string> = studioMaxEffortWireAliases;

export const normalizeDiscoveredEffort = (raw: string): StudioReasoningEffort | null =>
  studioReasoningEffortFromOptionValue(raw) ?? null;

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

/**
 * Builds a bounded `RunnerModelOptionDescriptor` from raw wire value items
 * (preserving exact order and wire IDs, with human-formatted labels).
 */
export const buildModelOptionDescriptor = (input: {
  readonly id: string;
  readonly label: string;
  readonly values: ReadonlyArray<{ readonly id: string; readonly label?: string | null }>;
  readonly defaultValue?: string | null;
}): RunnerModelOptionDescriptor | null => {
  const safeId = sanitizeModelText(input.id, runnerModelOptionLimits.maxIdLength);
  if (safeId === null || !isSafeModelOptionToken(safeId)) {
    return null;
  }
  const safeLabel =
    sanitizeModelText(input.label, runnerModelOptionLimits.maxLabelLength) ??
    formatStudioModelOptionValueLabel(safeId);
  const values: Array<RunnerModelOptionValue> = [];
  const seen = new Set<string>();
  for (const raw of input.values) {
    if (values.length >= runnerModelOptionLimits.maxValuesPerOption) {
      break;
    }
    const valueId = sanitizeModelText(raw.id, runnerModelOptionLimits.maxIdLength);
    if (valueId === null || !isSafeModelOptionToken(valueId) || seen.has(valueId)) {
      continue;
    }
    seen.add(valueId);
    const label =
      sanitizeModelText(raw.label, runnerModelOptionLimits.maxLabelLength) ??
      formatStudioModelOptionValueLabel(valueId);
    values.push({ id: valueId, label });
  }
  if (values.length === 0) {
    return null;
  }
  const rawDefault =
    typeof input.defaultValue === "string"
      ? sanitizeModelText(input.defaultValue, runnerModelOptionLimits.maxIdLength)
      : null;
  const matchedDefault =
    rawDefault !== null
      ? (values.find((v) => v.id === rawDefault)?.id ??
        values.find((v) => v.id.toLowerCase() === rawDefault.toLowerCase())?.id ??
        null)
      : null;
  return {
    id: safeId,
    label: safeLabel,
    values,
    default: matchedDefault,
  };
};

/**
 * Appends any additional harness-declared option descriptors (e.g. from future
 * CLI/SDK metadata) without duplicating already-emitted IDs or exceeding caps.
 */
export const appendDeclaredModelOptions = (
  target: Array<RunnerModelOptionDescriptor>,
  rawOptions: unknown,
): void => {
  if (!Array.isArray(rawOptions)) {
    return;
  }
  const seen = new Set(target.map((opt) => opt.id));
  for (const raw of rawOptions) {
    if (target.length >= runnerModelOptionLimits.maxOptionsPerModel) {
      break;
    }
    if (!isRecord(raw) || typeof raw.id !== "string" || !Array.isArray(raw.values)) {
      continue;
    }
    const rawValues: Array<{ readonly id: string; readonly label?: string | null }> = [];
    for (const val of raw.values) {
      if (typeof val === "string") {
        rawValues.push({ id: val });
      } else if (isRecord(val)) {
        const valId =
          typeof val.id === "string" ? val.id : typeof val.value === "string" ? val.value : null;
        if (valId !== null) {
          const valLabel =
            typeof val.label === "string"
              ? val.label
              : typeof val.name === "string"
                ? val.name
                : null;
          rawValues.push({ id: valId, label: valLabel });
        }
      }
    }
    const descriptor = buildModelOptionDescriptor({
      id: raw.id,
      label: typeof raw.label === "string" ? raw.label : raw.id,
      values: rawValues,
      defaultValue: typeof raw.default === "string" ? raw.default : null,
    });
    if (descriptor !== null && !seen.has(descriptor.id)) {
      seen.add(descriptor.id);
      target.push(descriptor);
    }
  }
};

const fastTierValueDescriptor = (
  id: "service_tier" | "fast_mode",
  defaultFast: boolean,
): RunnerModelOptionDescriptor => ({
  id,
  label: "Speed",
  values: [
    { id: "standard", label: "Standard" },
    { id: "fast", label: "Fast" },
  ],
  default: defaultFast ? "fast" : "standard",
});

const defaultEffortIdFromValues = (
  rawDefault: unknown,
  values: ReadonlyArray<{ readonly id: string }>,
): string | null => {
  if (typeof rawDefault === "string") {
    const cleaned = rawDefault.trim().toLowerCase();
    const matched = values.find((v) => v.id.toLowerCase() === cleaned);
    if (matched !== undefined) {
      return matched.id;
    }
  }
  const medium = values.find((v) => v.id.toLowerCase() === "medium");
  return medium?.id ?? values[0]?.id ?? null;
};

/** Extracts Codex's fast-tier wire ID (`"priority"` or `"fast"`) only when the model advertises one. */
const extractCodexFastServiceTierWire = (entry: Record<string, unknown>): string | null => {
  if (Array.isArray(entry.serviceTiers)) {
    for (const tier of entry.serviceTiers) {
      if (!isRecord(tier) || typeof tier.id !== "string") {
        continue;
      }
      const trimmed = tier.id.trim();
      const lower = trimmed.toLowerCase();
      if ((lower === "priority" || lower === "fast") && isSafeModelOptionToken(trimmed)) {
        return trimmed;
      }
    }
  }
  if (Array.isArray(entry.additionalSpeedTiers)) {
    for (const tier of entry.additionalSpeedTiers) {
      if (typeof tier !== "string") {
        continue;
      }
      const trimmed = tier.trim();
      const lower = trimmed.toLowerCase();
      if ((lower === "fast" || lower === "priority") && isSafeModelOptionToken(trimmed)) {
        return trimmed;
      }
    }
  }
  return null;
};

/** Parses the `models` of the Claude Agent SDK's `initializationResult()`. */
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
    const rawEfforts = extractRawEffortStrings(entry.supportedEffortLevels);
    const efforts = normalizeRawEffortStrings(rawEfforts);
    const supportsEffort =
      typeof entry.supportsEffort === "boolean"
        ? entry.supportsEffort && (efforts === undefined || efforts.length > 0)
        : efforts !== undefined && efforts.length > 0;
    const hasNativeEfforts =
      entry.supportsEffort !== false && rawEfforts !== undefined && rawEfforts.length > 0;
    const isDefault =
      (defaultResolvedId !== null && id === defaultResolvedId) || value === "default";

    const options: Array<RunnerModelOptionDescriptor> = [];
    if (hasNativeEfforts) {
      const effortValues = rawEfforts.map((level) => ({ id: level }));
      const effortOption = buildModelOptionDescriptor({
        id: "effort",
        label: "Effort",
        values: effortValues,
        defaultValue: defaultEffortIdFromValues(
          entry.defaultEffortLevel ?? entry.defaultEffort,
          effortValues,
        ),
      });
      if (effortOption !== null) {
        options.push(effortOption);
      }
    }
    if (entry.supportsFastMode === true) {
      options.push(fastTierValueDescriptor("fast_mode", false));
    }
    appendDeclaredModelOptions(options, entry.options);

    parsed.push({
      id,
      label,
      description,
      ...(isDefault ? { isDefault: true } : {}),
      ...(entry.overflow === true ? { overflow: true } : {}),
      supportsEffort,
      ...(supportsEffort && efforts !== undefined ? { supportedEfforts: efforts } : {}),
      ...(options.length > 0 ? { options } : {}),
    });
  }

  return finalizeModels(parsed);
};

export interface CodexModelCatalog {
  readonly models: ReadonlyArray<RunnerModelInfo>;
  readonly rawWireEffortsByModel: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly fastServiceTierWireByModel: ReadonlyMap<string, string>;
}

/** Parses `model/list` JSON-RPC results from `codex app-server`, preserving raw wire effort names and speed tiers. */
export const parseCodexModelCatalog = (rawResult: unknown): CodexModelCatalog => {
  const list = Array.isArray(rawResult)
    ? rawResult
    : isRecord(rawResult) && Array.isArray(rawResult.data)
      ? rawResult.data
      : isRecord(rawResult) && Array.isArray(rawResult.models)
        ? rawResult.models
        : null;
  if (list === null) {
    return {
      models: [],
      rawWireEffortsByModel: new Map(),
      fastServiceTierWireByModel: new Map(),
    };
  }

  const parsed: Array<RunnerModelInfo> = [];
  const rawWireEffortsByModel = new Map<string, ReadonlyArray<string>>();
  const fastServiceTierWireByModel = new Map<string, string>();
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
    const rawEfforts = extractRawEffortStrings(entry.supportedReasoningEfforts)?.filter(
      (effort) => effort !== codexPersistentEffort,
    );
    if (rawEfforts !== undefined && !rawWireEffortsByModel.has(id)) {
      rawWireEffortsByModel.set(id, rawEfforts);
    }
    const efforts = normalizeRawEffortStrings(rawEfforts);
    const supportsEffort = efforts !== undefined ? efforts.length > 0 : true;

    const options: Array<RunnerModelOptionDescriptor> = [];
    if (rawEfforts !== undefined && rawEfforts.length > 0) {
      const effortValues = rawEfforts.map((level) => ({ id: level }));
      const reasoningOption = buildModelOptionDescriptor({
        id: "reasoning_effort",
        label: "Reasoning",
        values: effortValues,
        defaultValue: defaultEffortIdFromValues(entry.defaultReasoningEffort, effortValues),
      });
      if (reasoningOption !== null) {
        options.push(reasoningOption);
      }
    }

    const fastTierWire = extractCodexFastServiceTierWire(entry);
    if (fastTierWire !== null) {
      if (!fastServiceTierWireByModel.has(id)) {
        fastServiceTierWireByModel.set(id, fastTierWire);
      }
      const rawDefaultTier =
        typeof entry.defaultServiceTier === "string"
          ? entry.defaultServiceTier.trim().toLowerCase()
          : "";
      const defaultFast =
        rawDefaultTier === "fast" ||
        rawDefaultTier === "priority" ||
        rawDefaultTier === fastTierWire.toLowerCase();
      options.push(fastTierValueDescriptor("service_tier", defaultFast));
    }
    appendDeclaredModelOptions(options, entry.options);

    parsed.push({
      id,
      label,
      description,
      ...(entry.isDefault === true ? { isDefault: true } : {}),
      supportsEffort,
      ...(supportsEffort && efforts !== undefined ? { supportedEfforts: efforts } : {}),
      ...(options.length > 0 ? { options } : {}),
    });
  }

  return {
    models: finalizeModels(parsed),
    rawWireEffortsByModel,
    fastServiceTierWireByModel,
  };
};

export type ClaudeProbeQuery = (params: {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly options: ClaudeSdkOptions;
}) => Pick<Query, "initializationResult" | "close">;

/** Holds the SDK's input stream open without sending a message, so no turn ever runs. */
const promptThatNeverYields = (signal: AbortSignal): AsyncIterable<SDKUserMessage> => ({
  [Symbol.asyncIterator]: () => ({
    next: async () => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { done: true, value: undefined };
    },
  }),
});

/**
 * Reads Claude Code's model list from the Agent SDK's `initializationResult()`.
 * The prompt never yields, so this costs no tokens and leaves no session. The
 * CLI runs as a tracked probe child: `finally`, `terminateAll()`, and process
 * exit each reap its whole process group.
 */
export const probeClaudeModels = async (
  input: ProviderModelDiscoveryInput,
  tracker: ProbeTracker = createProbeTracker(),
  startQuery: ClaudeProbeQuery = defaultClaudeQuery,
): Promise<ReadonlyArray<RunnerModelInfo> | null> => {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort("probe_timeout"), input.timeoutMillis);
  timer.unref();
  const onOuterAbort = () => abort.abort("probe_aborted");
  if (input.signal?.aborted === true) {
    onOuterAbort();
  }
  input.signal?.addEventListener("abort", onOuterAbort, { once: true });
  const handles: Array<ActiveProbeHandle> = [];
  let session: ReturnType<ClaudeProbeQuery> | undefined;
  try {
    session = startQuery({
      prompt: promptThatNeverYields(abort.signal),
      options: {
        abortController: abort,
        cwd: tmpdir(),
        // Tells Anthropic honestly which app is asking, whoever built `input.env`.
        env: { ...input.env, CLAUDE_CODE_ENTRYPOINT: "zeke-desktop" },
        pathToClaudeCodeExecutable: input.binaryPath,
        permissionMode: "default",
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        tools: [],
        persistSession: false,
        spawnClaudeCodeProcess: ({ command, args, env }) => {
          const handle = tracker.spawnTrackedProbeChild(command, args, env);
          if (handle === null) {
            throw new Error("claude_probe_spawn_failed");
          }
          handles.push(handle);
          return handle.child;
        },
      },
    });
    const initialized = await raceWithAbort(session.initializationResult(), abort.signal);
    if (initialized.aborted) {
      return null;
    }
    const models = parseClaudeInitModels(initialized.value.models);
    return models.length > 0 ? models : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onOuterAbort);
    // Signal the whole process group first: the SDK's own abort reaches only the CLI itself.
    for (const handle of handles) {
      tracker.terminateProbeHandle(handle);
    }
    abort.abort("probe_complete");
    try {
      session?.close();
    } catch {
      // The SDK already tore the process down.
    }
  }
};

export const runJsonRpcProbe = async <T>(options: {
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMillis: number;
  readonly tracker?: ProbeTracker;
  readonly signal?: AbortSignal;
  readonly onNotification?: (notification: JsonRpcNotification) => void;
  /** The CLI ended, or the probe timed out or was aborted. */
  readonly onClose?: () => void;
  readonly run: (transport: JsonRpcTransport, remainingMillis: () => number) => Promise<T | null>;
}): Promise<T | null> => {
  if (options.signal?.aborted === true) {
    return null;
  }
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
    ...(options.onNotification !== undefined ? { onNotification: options.onNotification } : {}),
    ...(options.onClose !== undefined ? { onClose: options.onClose } : {}),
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

  const onAbort = () => {
    transport.close("probe_aborted");
    tracker.terminateProbeHandle(handle);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    return await options.run(transport, remainingMillis);
  } catch {
    return null;
  } finally {
    clearTimeout(hardTimer);
    options.signal?.removeEventListener("abort", onAbort);
    transport.close("probe_complete");
    tracker.terminateProbeHandle(handle);
  }
};

const maxCodexModelListPages = 3;

/** Reads every `model/list` page on an initialized `codex app-server` session. */
export const readCodexModelCatalog = async (
  transport: JsonRpcTransport,
  remainingMillis: () => number,
): Promise<CodexModelCatalog | null> => {
  const allModels: Array<RunnerModelInfo> = [];
  const rawWireEffortsByModel = new Map<string, ReadonlyArray<string>>();
  const fastServiceTierWireByModel = new Map<string, string>();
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
    for (const [modelId, tier] of catalog.fastServiceTierWireByModel) {
      if (!fastServiceTierWireByModel.has(modelId)) {
        fastServiceTierWireByModel.set(modelId, tier);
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
  return finalized.length > 0
    ? { models: finalized, rawWireEffortsByModel, fastServiceTierWireByModel }
    : null;
};
