import type {
  RunnerModelInfo,
  RunnerModelOptionDescriptor,
  StudioActivityItem,
  StudioApprovalKind,
  StudioReasoningEffort,
} from "@zeke/shared";
import {
  clampPermissionModeToSupported,
  isSafeModelOptionToken,
  studioMaxEffortWireAliases,
  studioProviderPermissionModes,
  studioReasoningEfforts,
} from "@zeke/shared/studioState";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  doesDirectoryGrantEncloseProtectedRoot,
  evaluateStudioFileWritePolicy,
  isProtectedStudioWritePath,
  isReadableStudioPath,
  rootsGrantsMustNotEnclose,
  writeRootsOf,
} from "../../studio/fileWritePolicy.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import {
  clampActivityDetail,
  clampStudioId,
  clampStudioTitle,
  firstSingleLine,
  gitFolderQuestion,
  isRecord,
  requestMediatedApproval,
} from "./adapterUtils.ts";
import {
  buildModelOptionDescriptor,
  createProbeTracker,
  finalizeModels,
  type ProbeTracker,
  sanitizeModelText,
} from "./modelDiscovery.ts";
import {
  evaluateShellCommandPolicy,
  isTraversalOrAbsoluteGlobPattern,
} from "./shellCommandPolicy.ts";

/**
 * Pure Pi RPC (`pi --mode rpc`) JSONL transport, live model/thinking discovery,
 * event-to-Studio activity mappers, and fail-closed permission mediation.
 *
 * Security invariants:
 * - Uses LF-only framing (stripping trailing CR) so U+2028/U+2029 never split frames,
 *   and enforces a strict per-line byte ceiling (`maxPiRecordBytes`) to prevent OOM.
 * - Enforces `protectedRoots` and `readOnlyRoots` across ALL permission modes
 *   (including `full_access`) for file edits, reads, and shell commands.
 * - Delegates shell-command inspection to the shared `evaluateShellCommandPolicy`
 *   (hard-denying `protectedRoots` in all modes, auto-approving normal inspectable
 *   commands in `full_access`, and prompting on `readOnlyRoots`, uninspectable
 *   commands, or wildcard/shell evasions).
 * - Verifies per-run `gateNonce` on `ZEKE_TOOL_GATE:<nonce>` extension requests so
 *   third-party Pi extensions cannot spoof Zeke's permission gate.
 */

export const piMinimumVersion = "0.50.0";
export const piDiscoveryTimeoutMillis = 15_000;
export const maxPiRecordBytes = 8 * 1024 * 1024;
export const piGateTitlePrefix = "ZEKE_TOOL_GATE:";

export type PiRpcRecord = Record<string, unknown>;

export interface PiRpcTransportOptions {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly onEvent?: (record: PiRpcRecord) => void;
  readonly onClose?: (reason: string) => void;
  readonly maxLineBytes?: number;
}

export interface PiRpcTransport {
  readonly request: (record: PiRpcRecord, timeoutMillis?: number) => Promise<unknown>;
  readonly send: (record: PiRpcRecord) => void;
  readonly isClosed: () => boolean;
  readonly close: (reason?: string) => void;
}

interface PendingPiRpcRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class PiRpcTransportError extends Error {
  readonly code: "closed" | "timeout" | "rpc_error" | "write_error";
  constructor(code: PiRpcTransportError["code"], message: string) {
    super(message);
    this.name = "PiRpcTransportError";
    this.code = code;
  }
}

export const isPiRpcTransportFailure = (transport: PiRpcTransport, error: unknown): boolean =>
  transport.isClosed() ||
  (error instanceof PiRpcTransportError &&
    (error.code === "closed" || error.code === "timeout" || error.code === "write_error"));

/**
 * Bounded LF-delimited JSONL transport speaking Pi's `--mode rpc` wire format
 * (`{ id, type, ... }` requests matched against `{ id, type: "response", success, data, error }`).
 */
export const createPiRpcTransport = (options: PiRpcTransportOptions): PiRpcTransport => {
  const maxLineBytes = options.maxLineBytes ?? maxPiRecordBytes;
  const decoder = new StringDecoder("utf8");
  const pending = new Map<string, PendingPiRpcRequest>();
  let nextId = 1;
  let closed = false;
  let buffer = "";
  let lineBytes = 0;
  let droppingOversizedLine = false;

  const rejectAllPending = (reason: string) => {
    const err = new PiRpcTransportError("closed", `Pi RPC transport closed: ${reason}`);
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(err);
    }
  };

  const handleParsedRecord = (record: PiRpcRecord) => {
    if (record.type === "response" && typeof record.id === "string") {
      const entry = pending.get(record.id);
      if (entry !== undefined) {
        clearTimeout(entry.timer);
        pending.delete(record.id);
        if (record.success === false) {
          const errMsg =
            typeof record.error === "string" && record.error.trim().length > 0
              ? record.error.trim()
              : `Pi RPC ${typeof record.command === "string" ? record.command : "request"} failed.`;
          entry.reject(new PiRpcTransportError("rpc_error", errMsg));
        } else {
          entry.resolve(record.data);
        }
        return;
      }
    }
    options.onEvent?.(record);
  };

  const processLine = (rawLine: string) => {
    const trimmed = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (trimmed.trim().length === 0) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (isRecord(parsed)) {
      handleParsedRecord(parsed);
    }
  };

  const onData = (chunk: Buffer) => {
    if (closed) {
      return;
    }
    const decoded = decoder.write(chunk);
    let cursor = 0;
    while (cursor < decoded.length) {
      const newlineIndex = decoded.indexOf("\n", cursor);
      if (newlineIndex === -1) {
        const tail = decoded.slice(cursor);
        if (!droppingOversizedLine) {
          lineBytes += Buffer.byteLength(tail, "utf8");
          if (lineBytes > maxLineBytes) {
            buffer = "";
            lineBytes = 0;
            droppingOversizedLine = true;
          } else {
            buffer += tail;
          }
        }
        return;
      }
      const segment = decoded.slice(cursor, newlineIndex);
      cursor = newlineIndex + 1;
      if (droppingOversizedLine) {
        droppingOversizedLine = false;
        buffer = "";
        lineBytes = 0;
        continue;
      }
      lineBytes += Buffer.byteLength(segment, "utf8");
      if (lineBytes > maxLineBytes) {
        buffer = "";
        lineBytes = 0;
        continue;
      }
      const completeLine = buffer + segment;
      buffer = "";
      lineBytes = 0;
      processLine(completeLine);
    }
  };

  const onEnd = () => {
    if (closed) {
      return;
    }
    const trailing = decoder.end();
    if (!droppingOversizedLine) {
      const combined = buffer + trailing;
      buffer = "";
      lineBytes = 0;
      if (Buffer.byteLength(combined, "utf8") <= maxLineBytes) {
        processLine(combined);
      }
    }
    close("stdout_closed");
  };

  const onError = () => {
    close("stream_error");
  };

  const close = (reason = "closed") => {
    if (closed) {
      return;
    }
    closed = true;
    options.stdout.off("data", onData);
    options.stdout.off("end", onEnd);
    options.stdout.off("error", onError);
    options.stdout.off("close", onEnd);
    options.stdin.off("error", onError);
    rejectAllPending(reason);
    options.onClose?.(reason);
  };

  options.stdout.on("data", onData);
  options.stdout.once("end", onEnd);
  options.stdout.once("close", onEnd);
  options.stdout.on("error", onError);
  options.stdin.on("error", onError);

  const send = (record: PiRpcRecord) => {
    if (closed || options.stdin.destroyed || !options.stdin.writable) {
      return;
    }
    try {
      options.stdin.write(`${JSON.stringify(record)}\n`);
    } catch {
      close("stdin_write_error");
    }
  };

  const request = (record: PiRpcRecord, timeoutMillis = 30_000): Promise<unknown> => {
    if (closed || options.stdin.destroyed || !options.stdin.writable) {
      return Promise.reject(new PiRpcTransportError("closed", "Pi RPC transport is closed."));
    }
    const id = `zeke-${nextId++}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new PiRpcTransportError(
            "timeout",
            `Pi RPC ${typeof record.type === "string" ? record.type : "request"} timed out after ${timeoutMillis}ms.`,
          ),
        );
      }, timeoutMillis);
      timer.unref();
      pending.set(id, { resolve, reject, timer });
      try {
        options.stdin.write(`${JSON.stringify({ ...record, id })}\n`);
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        reject(new PiRpcTransportError("write_error", "Failed to write to Pi RPC stdin."));
        close("stdin_write_error");
      }
    });
  };

  return {
    request,
    send,
    isClosed: () => closed,
    close,
  };
};

export interface PiModelRecord {
  readonly provider: string;
  readonly id: string;
  readonly name: string | null;
  readonly reasoning: boolean;
  readonly thinkingLevelMap: Record<string, unknown> | null;
}

const parsePiModelRecord = (raw: unknown): PiModelRecord | null => {
  if (!isRecord(raw)) {
    return null;
  }
  const provider = sanitizeModelText(raw.provider, 120);
  const id = sanitizeModelText(raw.id, 180);
  if (provider === null || id === null) {
    return null;
  }
  return {
    provider,
    id,
    name: sanitizeModelText(raw.name, 200),
    reasoning: raw.reasoning === true,
    thinkingLevelMap: isRecord(raw.thinkingLevelMap) ? raw.thinkingLevelMap : null,
  };
};

const piBaseThinkingLevels: ReadonlyArray<string> = ["off", "minimal", "low", "medium", "high"];
const knownPiThinkingLevels: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/** Returns the exact ordered Pi wire thinking levels supported by `model`. */
export const thinkingLevelsForPiModel = (
  model: Pick<PiModelRecord, "reasoning" | "thinkingLevelMap">,
): ReadonlyArray<string> => {
  if (!model.reasoning) {
    return [];
  }
  const map = model.thinkingLevelMap;
  const levels: Array<string> = [];
  const seen = new Set<string>();
  for (const base of piBaseThinkingLevels) {
    if (map !== null && map[base] === null) {
      continue;
    }
    seen.add(base);
    levels.push(base);
  }
  if (map !== null) {
    for (const [key, val] of Object.entries(map)) {
      if (val === null || val === undefined) {
        continue;
      }
      const trimmed = key.trim();
      const lower = trimmed.toLowerCase();
      if (isSafeModelOptionToken(trimmed) && !seen.has(lower)) {
        seen.add(lower);
        levels.push(trimmed);
      }
    }
  }
  return levels;
};

/** Maps a Pi model's `reasoning` + `thinkingLevelMap` onto Studio's 4 reasoning effort levels. */
export const supportedStudioEffortsForPiModel = (
  model: Pick<PiModelRecord, "reasoning" | "thinkingLevelMap">,
): ReadonlyArray<StudioReasoningEffort> => {
  if (!model.reasoning) {
    return [];
  }
  const map = model.thinkingLevelMap;
  const supported: Array<StudioReasoningEffort> = [];
  for (const effort of studioReasoningEfforts) {
    if (effort === "max") {
      if (
        map !== null &&
        ((map.max !== undefined && map.max !== null) ||
          (map.xhigh !== undefined && map.xhigh !== null))
      ) {
        supported.push("max");
      }
      continue;
    }
    if (map !== null && map[effort] === null) {
      continue;
    }
    supported.push(effort);
  }
  return supported;
};

/** Resolves Studio's `reasoningEffort` to the wire thinking level Pi accepts for `model`. */
export const resolvePiThinkingLevel = (
  effort: StudioReasoningEffort,
  model: Pick<PiModelRecord, "reasoning" | "thinkingLevelMap"> | null,
): string | null => {
  if (model !== null && !model.reasoning) {
    return null;
  }
  const map = model?.thinkingLevelMap ?? null;
  if (effort === "max") {
    if (map !== null && map.max !== undefined && map.max !== null) {
      return "max";
    }
    if (map !== null) {
      for (const alias of studioMaxEffortWireAliases) {
        if (map[alias] !== undefined && map[alias] !== null) {
          return alias;
        }
      }
    }
    return "high";
  }
  if (map !== null && map[effort] === null) {
    return null;
  }
  return effort;
};

/**
 * Resolves a Pi turn's thinking level from native `extra.thinking_level`
 * (validated against `model`) with seamless fallback to legacy `reasoningEffort`.
 */
export const resolvePiTurnThinkingLevel = (options: {
  readonly requestedExtra?: Readonly<Record<string, unknown>> | undefined;
  readonly requestedEffort: StudioReasoningEffort | undefined;
  readonly model: Pick<PiModelRecord, "reasoning" | "thinkingLevelMap"> | null;
}): string | null => {
  const { requestedExtra, requestedEffort, model } = options;
  if (model !== null && !model.reasoning) {
    return null;
  }
  const rawNative = requestedExtra?.thinking_level;
  if (typeof rawNative === "string" && rawNative.trim().length > 0) {
    const trimmed = rawNative.trim();
    const lower = trimmed.toLowerCase();
    if (model !== null) {
      const supported = thinkingLevelsForPiModel(model);
      const matched = supported.find((level) => level.toLowerCase() === lower);
      return matched ?? null;
    }
    return knownPiThinkingLevels.has(lower) ? lower : null;
  }
  return requestedEffort !== undefined ? resolvePiThinkingLevel(requestedEffort, model) : null;
};

/**
 * Resolves a `"provider/modelId"` slug safely even when either provider or model id
 * contains `"/"`, checking Pi's live `get_available_models` inventory first.
 */
export const resolvePiModelSlug = (
  slug: string,
  reportedModels: ReadonlyArray<PiModelRecord>,
): {
  readonly provider: string;
  readonly modelId: string;
  readonly model: PiModelRecord | null;
} | null => {
  const trimmed = slug.trim();
  if (trimmed.length === 0 || trimmed === "default") {
    return null;
  }
  for (const entry of reportedModels) {
    if (`${entry.provider}/${entry.id}` === trimmed) {
      return { provider: entry.provider, modelId: entry.id, model: entry };
    }
  }
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) {
    return null;
  }
  return {
    provider: trimmed.slice(0, slashIndex),
    modelId: trimmed.slice(slashIndex + 1),
    model: null,
  };
};

export interface PiDiscoveredInventory {
  readonly models: ReadonlyArray<RunnerModelInfo>;
  readonly rawModels: ReadonlyArray<PiModelRecord>;
  readonly activeModelSlug: string | null;
  readonly authenticated: boolean;
}

/** Parses Pi's `get_available_models` and `get_state` responses into Studio `RunnerModelInfo[]`. */
export const parsePiDiscoveredInventory = (
  modelsData: unknown,
  stateData?: unknown,
): PiDiscoveredInventory => {
  const rawList =
    isRecord(modelsData) && Array.isArray(modelsData.models)
      ? modelsData.models
      : Array.isArray(modelsData)
        ? modelsData
        : [];
  const activeModel =
    isRecord(stateData) && isRecord(stateData.model) ? parsePiModelRecord(stateData.model) : null;
  const activeModelSlug = activeModel !== null ? `${activeModel.provider}/${activeModel.id}` : null;
  const activeThinkingLevel =
    isRecord(stateData) && typeof stateData.thinkingLevel === "string"
      ? stateData.thinkingLevel.trim()
      : null;

  const rawModels: Array<PiModelRecord> = [];
  const parsed: Array<RunnerModelInfo> = [];
  for (const entry of rawList) {
    const model = parsePiModelRecord(entry);
    if (model === null) {
      continue;
    }
    rawModels.push(model);
    const id = `${model.provider}/${model.id}`;
    if (id.length > 200) {
      continue;
    }
    const efforts = supportedStudioEffortsForPiModel(model);
    const thinkingLevels = thinkingLevelsForPiModel(model);
    const supportsEffort = efforts.length > 0;
    const defaultThinkingLevel =
      activeModelSlug !== null &&
      id === activeModelSlug &&
      activeThinkingLevel !== null &&
      thinkingLevels.some((l) => l.toLowerCase() === activeThinkingLevel.toLowerCase())
        ? activeThinkingLevel
        : thinkingLevels.includes("medium")
          ? "medium"
          : (thinkingLevels[0] ?? null);
    const thinkingOption: RunnerModelOptionDescriptor | null =
      thinkingLevels.length > 0
        ? buildModelOptionDescriptor({
            id: "thinking_level",
            label: "Thinking Level",
            values: thinkingLevels.map((level) => ({ id: level })),
            defaultValue: defaultThinkingLevel,
          })
        : null;
    parsed.push({
      id,
      label: model.name ?? id.slice(0, 200),
      description: model.provider,
      ...(activeModelSlug !== null && id === activeModelSlug ? { isDefault: true } : {}),
      supportsEffort,
      ...(efforts.length > 0 ? { supportedEfforts: efforts } : {}),
      ...(thinkingOption !== null ? { options: [thinkingOption] } : {}),
    });
  }

  // Put the active default model first when present so Studio's 64-model cap keeps it visible.
  if (activeModelSlug !== null) {
    const idx = parsed.findIndex((entry) => entry.id === activeModelSlug);
    if (idx > 0) {
      const [active] = parsed.splice(idx, 1);
      if (active !== undefined) {
        parsed.unshift(active);
      }
    }
  }

  const finalized = finalizeModels(parsed);
  return {
    models: finalized,
    rawModels,
    activeModelSlug,
    authenticated: rawModels.length > 0,
  };
};

const runPiRpcDiscoveryOnce = async (options: {
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMillis: number;
  readonly tracker: ProbeTracker;
}): Promise<PiDiscoveredInventory | null> => {
  const handle = options.tracker.spawnTrackedProbeChild(
    options.binaryPath,
    options.args,
    options.env,
  );
  if (handle === null) {
    return null;
  }

  const deadline = Date.now() + options.timeoutMillis;
  const remaining = () => Math.max(100, deadline - Date.now());
  const transport = createPiRpcTransport({
    stdin: handle.child.stdin,
    stdout: handle.child.stdout,
  });

  handle.child.on("error", () => transport.close("spawn_error"));
  handle.child.once("close", () => transport.close("process_closed"));

  const hardTimer = setTimeout(() => transport.close("probe_timeout"), options.timeoutMillis);
  hardTimer.unref();

  try {
    const stateData = await transport.request({ type: "get_state" }, remaining());
    const modelsData = await transport.request({ type: "get_available_models" }, remaining());
    return parsePiDiscoveredInventory(modelsData, stateData);
  } catch {
    return null;
  } finally {
    clearTimeout(hardTimer);
    transport.close("probe_complete");
    options.tracker.terminateProbeHandle(handle);
  }
};

/**
 * Probes Pi's live configured providers and models via a short-lived ephemeral
 * `pi --mode rpc --no-session --offline` process, retrying with `--no-approve`
 * if an untrusted startup prompt closes RPC early.
 */
export const probePiInventory = async (options: {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMillis?: number;
  readonly tracker?: ProbeTracker;
}): Promise<PiDiscoveredInventory | null> => {
  const tracker = options.tracker ?? createProbeTracker();
  const timeoutMillis = options.timeoutMillis ?? piDiscoveryTimeoutMillis;
  const first = await runPiRpcDiscoveryOnce({
    binaryPath: options.binaryPath,
    args: ["--mode", "rpc", "--no-session", "--offline"],
    env: options.env,
    timeoutMillis,
    tracker,
  });
  if (first !== null) {
    return first;
  }
  return runPiRpcDiscoveryOnce({
    binaryPath: options.binaryPath,
    args: ["--mode", "rpc", "--no-session", "--offline", "--no-approve"],
    env: options.env,
    timeoutMillis,
    tracker,
  });
};

export interface TrackedPiToolCall {
  readonly kind: StudioActivityItem["kind"];
  readonly title: string;
  readonly detail: string | null;
  readonly startedAt: string;
}

const piReadOnlyToolNames = new Set(["read", "grep", "find", "ls"]);
const piFileChangeToolNames = new Set(["edit", "write"]);
const piCommandToolNames = new Set(["bash", "powershell"]);

const piToolActivityKind = (toolName: string): StudioActivityItem["kind"] => {
  const lower = toolName.trim().toLowerCase();
  if (lower === "bash" || lower === "powershell") {
    return "command";
  }
  if (lower === "read" || lower === "edit" || lower === "write" || lower === "ls") {
    return "file";
  }
  if (lower === "grep" || lower === "find") {
    return "search";
  }
  return "tool";
};

const extractPiToolDetail = (args: unknown): string | null => {
  if (!isRecord(args)) {
    return null;
  }
  for (const key of ["command", "cmd", "path", "file_path", "pattern", "query", "title", "url"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return clampActivityDetail(val);
    }
  }
  return null;
};

const formatPiToolTitle = (toolName: string, args: unknown): string => {
  const lower = toolName.trim().toLowerCase();
  const detail = extractPiToolDetail(args);
  if (lower === "bash" || lower === "powershell") {
    return clampStudioTitle(
      detail !== null ? `Run ${firstSingleLine(detail, 100)}` : "Run command",
      "Run command",
    );
  }
  if (lower === "read") {
    return clampStudioTitle(
      detail !== null ? `Read ${firstSingleLine(detail, 100)}` : "Read file",
      "Read file",
    );
  }
  if (lower === "edit") {
    return clampStudioTitle(
      detail !== null ? `Edit ${firstSingleLine(detail, 100)}` : "Edit file",
      "Edit file",
    );
  }
  if (lower === "write") {
    return clampStudioTitle(
      detail !== null ? `Write ${firstSingleLine(detail, 100)}` : "Write file",
      "Write file",
    );
  }
  if (lower === "grep" || lower === "find") {
    return clampStudioTitle(
      detail !== null ? `Search ${firstSingleLine(detail, 100)}` : "Search files",
      "Search files",
    );
  }
  if (lower === "ls") {
    return clampStudioTitle(
      detail !== null ? `List ${firstSingleLine(detail, 100)}` : "List files",
      "List files",
    );
  }
  return clampStudioTitle(toolName, "Tool call");
};

export interface PiEventHandlerState {
  readonly trackedTools: Map<string, TrackedPiToolCall>;
  sawTextDelta: boolean;
  turnErrorMessage: string | null;
}

export const createPiEventHandlerState = (): PiEventHandlerState => ({
  trackedTools: new Map(),
  sawTextDelta: false,
  turnErrorMessage: null,
});

/**
 * Translates Pi RPC streaming events (`message_update`, `message_end`,
 * `tool_execution_*`) into Studio emitter calls. Returns `true` when the turn
 * has reached a terminal Pi event (`agent_end` without retry, or `agent_settled`).
 */
export const handlePiRpcStreamEvent = (
  emitter: AdapterRunInput["emitter"],
  event: PiRpcRecord,
  state: PiEventHandlerState,
): { readonly turnEnded: boolean } => {
  const eventType = typeof event.type === "string" ? event.type : "";

  if (eventType === "auto_retry_start") {
    state.turnErrorMessage = null;
    return { turnEnded: false };
  }

  if (eventType === "message_start") {
    const message = isRecord(event.message) ? event.message : null;
    if (message?.role === "assistant") {
      state.sawTextDelta = false;
      state.turnErrorMessage = null;
    }
    return { turnEnded: false };
  }

  if (eventType === "message_update") {
    const delta = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : null;
    const deltaType = typeof delta?.type === "string" ? delta.type : "";
    if (deltaType === "text_delta" && typeof delta?.delta === "string" && delta.delta.length > 0) {
      state.sawTextDelta = true;
      emitter.emitTextDelta(delta.delta);
    } else if (
      deltaType === "text_end" &&
      !state.sawTextDelta &&
      typeof delta?.content === "string" &&
      delta.content.length > 0
    ) {
      state.sawTextDelta = true;
      emitter.emitTextDelta(delta.content);
    }
    return { turnEnded: false };
  }

  if (eventType === "message_end") {
    const message = isRecord(event.message) ? event.message : null;
    if (message !== null && message.role === "assistant") {
      if (!state.sawTextDelta && Array.isArray(message.content)) {
        const fallbackText = message.content
          .filter(
            (part): part is { readonly type: "text"; readonly text: string } =>
              isRecord(part) && part.type === "text" && typeof part.text === "string",
          )
          .map((part) => part.text)
          .join("");
        if (fallbackText.length > 0) {
          state.sawTextDelta = true;
          emitter.emitTextDelta(fallbackText);
        }
      }
      if (message.stopReason === "error" && state.turnErrorMessage === null) {
        state.turnErrorMessage =
          typeof message.errorMessage === "string" && message.errorMessage.trim().length > 0
            ? message.errorMessage.trim()
            : "Pi reported a model error.";
      }
    }
    return { turnEnded: false };
  }

  if (
    eventType === "tool_execution_start" ||
    eventType === "tool_execution_update" ||
    eventType === "tool_execution_end"
  ) {
    const id = clampStudioId(event.toolCallId);
    const existing = state.trackedTools.get(id);
    const toolName =
      typeof event.toolName === "string" && event.toolName.trim().length > 0
        ? event.toolName.trim()
        : (existing?.title ?? "Tool call");
    const kind = existing?.kind ?? piToolActivityKind(toolName);
    const detail = extractPiToolDetail(event.args) ?? existing?.detail ?? null;
    const title = existing?.title ?? formatPiToolTitle(toolName, event.args);
    const startedAt = existing?.startedAt ?? new Date().toISOString();
    const isEnd = eventType === "tool_execution_end";
    const status: StudioActivityItem["status"] = !isEnd
      ? "running"
      : event.isError === true
        ? "failed"
        : "completed";
    state.trackedTools.set(id, { kind, title, detail, startedAt });
    emitter.emitActivity(
      {
        id,
        kind,
        title,
        detail,
        status,
        startedAt,
        finishedAt: isEnd ? new Date().toISOString() : null,
      },
      { name: toolName, input: event.args },
    );
    return { turnEnded: false };
  }

  if (eventType === "agent_end") {
    if (event.willRetry === true) {
      state.turnErrorMessage = null;
      return { turnEnded: false };
    }
    return { turnEnded: true };
  }
  if (eventType === "agent_settled") {
    return { turnEnded: true };
  }

  return { turnEnded: false };
};

const piPathFieldKeys = new Set([
  "path",
  "filepath",
  "file_path",
  "target",
  "targetpath",
  "target_path",
  "destination",
  "dest",
  "cwd",
  "directory",
  "dir",
]);

const withPlainSpaces = (text: string): string =>
  text.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");

/** The names Pi looks for when it finds no file called `text`: spellings macOS gives a name. */
const otherSpellings = (text: string): ReadonlyArray<string> =>
  [text, text.normalize("NFD")].flatMap((each) => [
    each,
    each.replace(/ (AM|PM)\./gi, "\u202F$1."),
    each.replace(/'/g, "\u2019"),
  ]);

/**
 * Every file `raw` may name to Pi, the likeliest first. Pi's versions (0.50 to 1.12) differ in
 * what they do with odd spaces, one leading `@`, `file:` addresses, and the `..` of an absolute
 * path, which on disk leads elsewhere behind a link. All must pass, whichever version runs.
 * Throws for a `file:` address that names no path.
 */
const piPathReadings = (raw: string, cwd: string): ReadonlyArray<string> => {
  const placed = (text: string): ReadonlyArray<string> => {
    const file = text === "~" || text.startsWith("~/") ? `${homedir()}${text.slice(1)}` : text;
    return path.isAbsolute(file) ? [path.resolve(file), file] : [path.resolve(cwd, file)];
  };
  const bare = raw.replace(/^@/, "");
  const texts = [withPlainSpaces(bare), bare, raw]
    .flatMap((text) => [text.startsWith("file://") ? fileURLToPath(text) : text, text])
    .flatMap((text) => [text, withPlainSpaces(text)]);
  const spellings = new Set(texts.flatMap(otherSpellings));
  return [
    ...texts.flatMap(placed),
    ...Array.from(spellings)
      .filter((text) => !texts.includes(text))
      .flatMap(placed)
      .filter((file) => existsSync(file)),
  ];
};

const extractPiToolTargetPaths = (rawInput: unknown): ReadonlyArray<string> => {
  if (!isRecord(rawInput)) {
    return [];
  }
  const paths: Array<string> = [];
  for (const [key, val] of Object.entries(rawInput)) {
    const norm = key.toLowerCase();
    if (piPathFieldKeys.has(norm) && typeof val === "string" && val.trim().length > 0) {
      paths.push(val);
    }
  }
  return Array.from(new Set(paths));
};

const mapPiApprovalKind = (toolName: string): StudioApprovalKind => {
  const lower = toolName.trim().toLowerCase();
  if (piCommandToolNames.has(lower)) {
    return "command";
  }
  if (piFileChangeToolNames.has(lower)) {
    return "file_write";
  }
  return "tool";
};

export interface PiToolGatePayload {
  readonly toolName: string;
  readonly input: unknown;
  readonly cwd: string | null;
}

export const parsePiToolGateRequest = (
  event: PiRpcRecord,
  expectedNonce: string,
): PiToolGatePayload | null => {
  if (event.method !== "confirm" || typeof event.title !== "string") {
    return null;
  }
  const expectedTitle = `${piGateTitlePrefix}${expectedNonce}`;
  if (event.title !== expectedTitle || typeof event.message !== "string") {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(event.message);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.toolName !== "string" || parsed.toolName.trim() === "") {
    return null;
  }
  return {
    toolName: parsed.toolName.trim(),
    input: parsed.input,
    cwd: typeof parsed.cwd === "string" && parsed.cwd.trim().length > 0 ? parsed.cwd.trim() : null,
  };
};

/**
 * Evaluates a verified Zeke tool gate request from the Pi extension using Zeke's
 * authoritative file-write policy, protected/read-only root guards, and mediated
 * one-shot approval flow. Returns `true` to allow or `false` to block.
 */
export const evaluatePiToolGate = async (options: {
  readonly input: AdapterRunInput;
  readonly signal: AbortSignal;
  readonly gate: PiToolGatePayload;
}): Promise<boolean> => {
  const { input, signal, gate } = options;
  if (signal.aborted || input.abortSignal.aborted) {
    return false;
  }

  const mode = clampPermissionModeToSupported(
    input.target.options.permissionMode,
    studioProviderPermissionModes.pi,
  );
  const lowerTool = gate.toolName.toLowerCase();
  const isReadOnly = piReadOnlyToolNames.has(lowerTool);
  const isFileChange = piFileChangeToolNames.has(lowerTool);
  const isCommand = piCommandToolNames.has(lowerTool);
  const rawTargetPaths = extractPiToolTargetPaths(gate.input);
  const baseCwd = gate.cwd ?? input.workDir;
  let targetPaths: ReadonlyArray<string>;
  try {
    targetPaths = Array.from(
      new Set(rawTargetPaths.flatMap((raw) => piPathReadings(raw, baseCwd))),
    );
  } catch {
    return false;
  }
  const primaryPath = targetPaths[0] ?? null;
  // Where Zeke can't tell that a path stays out of its protected folders.
  let mayReachProtected = isFileChange && targetPaths.length === 0;

  // Read-only tools (`read`, `grep`, `find`, `ls`):
  // Hard-deny protected roots; auto-allow reads inside workDir, inputsDir, or readOnlyRoots.
  if (isReadOnly) {
    const isDirectorySearch = lowerTool === "grep" || lowerTool === "find" || lowerTool === "ls";
    const hasTraversalPattern =
      (lowerTool === "find" || lowerTool === "grep") &&
      isRecord(gate.input) &&
      [gate.input.pattern, gate.input.glob].some(
        (candidate) => typeof candidate === "string" && isTraversalOrAbsoluteGlobPattern(candidate),
      );
    // Pi's `ls` names what is in one folder and goes no deeper.
    const listsOneFolder = lowerTool === "ls";
    let enclosesProtectedRoot = false;
    if (gate.cwd !== null && !isReadableStudioPath(input, gate.cwd)) {
      if (
        isProtectedStudioWritePath(
          input.workDir,
          gate.cwd,
          input.protectedRoots,
          input.extraWritableRoots,
          input.readOnlyRoots,
        )
      ) {
        return false;
      }
      if (
        isDirectorySearch &&
        !listsOneFolder &&
        doesDirectoryGrantEncloseProtectedRoot(gate.cwd, input.workDir, input.protectedRoots)
      ) {
        enclosesProtectedRoot = true;
      }
    }
    for (const candidate of targetPaths) {
      if (!isReadableStudioPath(input, candidate, baseCwd)) {
        if (
          isProtectedStudioWritePath(
            input.workDir,
            candidate,
            input.protectedRoots,
            input.extraWritableRoots,
            input.readOnlyRoots,
          )
        ) {
          return false;
        }
        if (
          isDirectorySearch &&
          !listsOneFolder &&
          doesDirectoryGrantEncloseProtectedRoot(candidate, input.workDir, input.protectedRoots)
        ) {
          enclosesProtectedRoot = true;
        }
      }
    }
    if (
      !hasTraversalPattern &&
      !enclosesProtectedRoot &&
      ((targetPaths.length === 0 && (gate.cwd === null || isReadableStudioPath(input, gate.cwd))) ||
        (targetPaths.length > 0 &&
          targetPaths.every((candidate) => isReadableStudioPath(input, candidate, baseCwd))))
    ) {
      return true;
    }
    mayReachProtected = hasTraversalPattern || enclosesProtectedRoot;
    if (mode === "full_access" && !mayReachProtected) {
      return true;
    }
  }

  // File-change tools (`edit`, `write`) and any non-read-only, non-command path-bearing tools:
  // Always enforce `evaluateStudioFileWritePolicy` and directory-grant enclosure.
  let gitPath: string | null = null;
  if (!isReadOnly && !isCommand) {
    if (gate.cwd !== null && targetPaths.length === 0) {
      const cwdPolicy = evaluateStudioFileWritePolicy({
        workDir: input.workDir,
        targetPath: gate.cwd,
        mode,
        ...writeRootsOf(input),
        allowCreateInSupervised: false,
        canEnforceNewFileOnly: false,
      });
      if (
        cwdPolicy.decision === "deny" ||
        doesDirectoryGrantEncloseProtectedRoot(
          gate.cwd,
          input.workDir,
          rootsGrantsMustNotEnclose(input),
        )
      ) {
        return false;
      }
    }
    if (targetPaths.length > 0) {
      let allAllowed = true;
      for (const candidate of targetPaths) {
        const policy = evaluateStudioFileWritePolicy({
          workDir: input.workDir,
          targetPath: candidate,
          mode,
          ...writeRootsOf(input),
          allowCreateInSupervised: false,
          canEnforceNewFileOnly: false,
        });
        if (
          policy.decision === "deny" ||
          doesDirectoryGrantEncloseProtectedRoot(
            candidate,
            input.workDir,
            rootsGrantsMustNotEnclose(input),
          )
        ) {
          return false;
        }
        if (policy.decision !== "allow") {
          allAllowed = false;
          if (isFileChange && policy.reason === "git_folder_requires_approval") {
            gitPath ??= policy.canonicalTarget;
          }
        }
      }
      if (isFileChange && allAllowed) {
        return true;
      }
    }
  }

  // Shell commands (`bash`, `powershell`):
  if (isCommand) {
    const rawInput = isRecord(gate.input)
      ? (() => {
          const { description: _description, ...rest } = gate.input;
          return {
            ...(gate.cwd !== null && rest.cwd === undefined ? { cwd: gate.cwd } : {}),
            ...rest,
          };
        })()
      : gate.input;
    const commandToolCall: Record<string, unknown> = {
      title: gate.toolName,
      rawInput,
    };
    const shellPolicy = evaluateShellCommandPolicy({
      toolCall: commandToolCall,
      mode,
      workDir: input.workDir,
      inputsDir: input.inputsDir,
      ...writeRootsOf(input),
    });
    if (shellPolicy.decision === "deny") {
      return false;
    }
    if (shellPolicy.decision === "allow") {
      return true;
    }
    const commandText = shellPolicy.commandText;
    const title = formatPiToolTitle(gate.toolName, gate.input);
    const plainSummary =
      commandText.length > 0
        ? `Pi wants to run a shell command (unsandboxed — runs with your user permissions): ${commandText.slice(0, 140)}`
        : `Pi wants to run a shell command (unsandboxed — runs with your user permissions): ${title}.`;
    const mediated = await requestMediatedApproval({
      input,
      signal,
      kind: "command",
      title,
      plainSummary,
      technicalDetails: isRecord(gate.input) ? gate.input : { input: gate.input },
      targetPath: primaryPath,
      // The shell policy already answered in Full access.
      inFullAccess: "refuse",
    });
    return mediated.outcome === "approved";
  }

  // Everything else (e.g. `edit`/`write` in `supervised`, outside reads, custom extension tools):
  // Route through mediated one-shot user approval.
  const title = formatPiToolTitle(gate.toolName, gate.input);
  const plainSummary =
    primaryPath !== null
      ? `Pi wants permission to run ${gate.toolName} (${primaryPath}).`
      : `Pi wants permission to run ${gate.toolName}.`;
  const mediated = await requestMediatedApproval({
    input,
    signal,
    kind: mapPiApprovalKind(gate.toolName),
    title,
    plainSummary,
    technicalDetails: isRecord(gate.input) ? gate.input : { input: gate.input },
    targetPath: primaryPath,
    ...(gitPath !== null ? gitFolderQuestion("Pi", gitPath) : {}),
    inFullAccess: mayReachProtected ? "refuse" : "allow",
  });
  return mediated.outcome === "approved";
};
