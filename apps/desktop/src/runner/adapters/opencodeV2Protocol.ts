import type { RunnerModelInfo, StudioActivityItem, StudioReasoningEffort } from "@zeke/shared";
import { studioReasoningEfforts } from "@zeke/shared/studioState";
import { randomBytes } from "node:crypto";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { resolveConfigDir } from "../providerEnv.ts";
import {
  clampActivityDetail,
  clampStudioId,
  clampStudioTitle,
  firstSingleLine,
  isRecord,
} from "./adapterUtils.ts";
import {
  finalizeModels,
  normalizeDiscoveredEffort,
  type ProbeTracker,
  sanitizeModelText,
} from "./modelDiscovery.ts";
import {
  buildOpenCodeBasicAuth,
  maxOpenCodeSseEventBytes,
  type OpenCodeDiscoveredInventory,
  type OpenCodePermissionRequestPayload,
  parseLoopbackOpenCodeServerUrl,
} from "./opencodeProtocol.ts";

/**
 * OpenCode 2.x loopback HTTP + SSE protocol helpers (`/api/info`, `/api/model`,
 * `/api/provider`, `/api/session`, `/api/event`, `/api/session/:id/prompt`,
 * `/api/session/:id/interrupt`, and `/api/session/:id/permission/request/:reqId/reply`).
 *
 * Security invariants:
 * - Supplies a fresh 256-bit `OPENCODE_PASSWORD` and explicitly strips any
 *   inherited 1.x `OPENCODE_SERVER_PASSWORD`.
 * - Verifies `GET /api/info` returns JSON `{ version, pid }` (rejecting 1.x's
 *   `text/html` SPA fallback).
 * - Normalizes `permission.requested` events into Zeke's shared
 *   `evaluateOpenCodePermissionRequest` so `protectedRoots` and `readOnlyRoots`
 *   remain enforced across all permission tiers, replying strictly `"once"` or
 *   `"reject"`.
 */

const maxStartupOutputChars = 64 * 1024;

export interface OpenCode2Info {
  readonly version: string;
  readonly pid: number;
}

/** Builds the child env additions for an OpenCode 2.x server (`OPENCODE_PASSWORD`, never 1.x key). */
export const buildOpenCode2Env = (options: {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly password: string;
  readonly configContent: string;
  readonly configDirEnvKey: string;
  readonly configDir: string | null;
}): Record<string, string | undefined> => {
  const extra: Record<string, string | undefined> = {
    OPENCODE_SERVER_PASSWORD: undefined,
    OPENCODE_PASSWORD: options.password,
    OPENCODE_CONFIG_CONTENT: options.configContent,
  };
  const dir = resolveConfigDir(options.configDir, options.baseEnv?.[options.configDirEnvKey]);
  if (dir !== null) {
    extra[options.configDirEnvKey] = dir;
  }
  return extra;
};

/** Performs a JSON HTTP request against an OpenCode 2.x loopback server. */
export const fetchOpenCode2Json = async (options: {
  readonly baseUrl: string;
  readonly pathname: string;
  readonly method?: "GET" | "POST";
  readonly password: string;
  readonly body?: unknown;
  readonly signal?: AbortSignal;
  readonly timeoutMillis?: number;
}): Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly contentType: string;
  readonly data: unknown;
}> => {
  const headers: Record<string, string> = {
    Authorization: buildOpenCodeBasicAuth(options.password),
    Accept: "application/json",
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const timeoutSignal = AbortSignal.timeout(options.timeoutMillis ?? 15_000);
  const combinedSignal =
    options.signal !== undefined ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(`${options.baseUrl}${options.pathname}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: combinedSignal,
  });
  const contentType = response.headers.get("content-type") ?? "";
  const text = await response.text();
  let data: unknown = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { ok: response.ok, status: response.status, contentType, data };
};

/** Verifies `/api/info` returns JSON `{ version: string, pid: number }`. */
export const verifyOpenCode2Info = async (options: {
  readonly baseUrl: string;
  readonly password: string;
  readonly signal?: AbortSignal;
  readonly timeoutMillis?: number;
}): Promise<OpenCode2Info | null> => {
  const resp = await fetchOpenCode2Json({
    baseUrl: options.baseUrl,
    pathname: "/api/info",
    password: options.password,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeoutMillis !== undefined ? { timeoutMillis: options.timeoutMillis } : {}),
  });
  const mediaType = resp.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!resp.ok || mediaType !== "application/json" || !isRecord(resp.data)) {
    return null;
  }
  const version = typeof resp.data.version === "string" ? resp.data.version.trim() : "";
  const pid =
    typeof resp.data.pid === "number" && Number.isInteger(resp.data.pid) ? resp.data.pid : -1;
  if (version.length === 0 || pid <= 0) {
    return null;
  }
  return { version, pid };
};

const extractV2VariantIds = (rawVariants: unknown): ReadonlyArray<string> => {
  if (Array.isArray(rawVariants)) {
    const ids: Array<string> = [];
    for (const entry of rawVariants) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        ids.push(entry.trim());
      } else if (isRecord(entry) && typeof entry.id === "string" && entry.id.trim().length > 0) {
        ids.push(entry.id.trim());
      }
    }
    return ids;
  }
  if (isRecord(rawVariants)) {
    return Object.keys(rawVariants).filter((k) => k.trim().length > 0);
  }
  return [];
};

const mapV2VariantsToEfforts = (
  rawVariants: ReadonlyArray<string>,
): ReadonlyArray<StudioReasoningEffort> => {
  const found = new Set<StudioReasoningEffort>();
  for (const variant of rawVariants) {
    const normalized = normalizeDiscoveredEffort(variant);
    if (normalized !== null) {
      found.add(normalized);
    }
  }
  return studioReasoningEfforts.filter((effort) => found.has(effort));
};

const readExactV2ModelToken = (raw: unknown): string | null => {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if ((code >= 0 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      return null;
    }
  }
  return trimmed;
};

/** Parses OpenCode 2.x `/api/model`, `/api/provider`, and `/api/model/default` payloads. */
export const parseOpenCode2Catalog = (
  modelsPayload: unknown,
  providersPayload?: unknown,
  defaultModelPayload?: unknown,
): OpenCodeDiscoveredInventory => {
  const providerNames = new Map<string, string>();
  const rawProviders =
    isRecord(providersPayload) && Array.isArray(providersPayload.data)
      ? providersPayload.data
      : Array.isArray(providersPayload)
        ? providersPayload
        : [];
  for (const entry of rawProviders) {
    if (!isRecord(entry) || typeof entry.id !== "string") continue;
    const id = entry.id.trim();
    const name = sanitizeModelText(entry.name, 120);
    if (id.length > 0 && name !== null) {
      providerNames.set(id, name);
    }
  }

  const defaultData =
    isRecord(defaultModelPayload) && isRecord(defaultModelPayload.data)
      ? defaultModelPayload.data
      : isRecord(defaultModelPayload)
        ? defaultModelPayload
        : null;
  const defaultProviderId =
    defaultData !== null && typeof defaultData.providerID === "string"
      ? defaultData.providerID.trim()
      : null;
  const defaultModelId =
    defaultData !== null && typeof defaultData.id === "string" ? defaultData.id.trim() : null;
  const defaultSlug =
    defaultProviderId !== null &&
    defaultProviderId.length > 0 &&
    defaultModelId !== null &&
    defaultModelId.length > 0
      ? `${defaultProviderId}/${defaultModelId}`
      : null;

  const rawModels =
    isRecord(modelsPayload) && Array.isArray(modelsPayload.data)
      ? modelsPayload.data
      : Array.isArray(modelsPayload)
        ? modelsPayload
        : [];

  const parsed: Array<RunnerModelInfo> = [];
  const variantsByModel = new Map<string, ReadonlyArray<string>>();
  const connectedProviders = new Set<string>();

  for (const entry of rawModels) {
    if (!isRecord(entry)) continue;
    const providerId = readExactV2ModelToken(entry.providerID);
    const modelId = readExactV2ModelToken(entry.id);
    if (providerId === null || modelId === null) continue;
    const slug = `${providerId}/${modelId}`;
    if (slug.length > 200) continue;

    connectedProviders.add(providerId);
    const rawVariants = extractV2VariantIds(entry.variants);
    if (rawVariants.length > 0) {
      variantsByModel.set(slug, rawVariants);
    }
    const efforts = mapV2VariantsToEfforts(rawVariants);
    const label = sanitizeModelText(entry.name, 200) ?? slug.slice(0, 200);
    const providerLabel = providerNames.get(providerId) ?? providerId.slice(0, 120);

    parsed.push({
      id: slug,
      label,
      description: providerLabel,
      ...(defaultSlug !== null && slug === defaultSlug ? { isDefault: true } : {}),
      supportsEffort: efforts.length > 0,
      ...(efforts.length > 0 ? { supportedEfforts: efforts } : {}),
    });
  }

  if (defaultSlug !== null) {
    const idx = parsed.findIndex((m) => m.id === defaultSlug);
    if (idx > 0) {
      const [first] = parsed.splice(idx, 1);
      if (first !== undefined) {
        parsed.unshift(first);
      }
    }
  }

  const finalized = finalizeModels(parsed);
  return {
    models: finalized,
    variantsByModel,
    connectedProviders: Array.from(connectedProviders),
    authenticated: finalized.length > 0,
  };
};

/** Probes a short-lived loopback OpenCode 2.x server for `/api/info` + `/api/model` catalog. */
export const probeOpenCode2Inventory = async (options: {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMillis: number;
  readonly tracker: ProbeTracker;
}): Promise<OpenCodeDiscoveredInventory | null> => {
  const password = randomBytes(32).toString("hex");
  const probeEnv: NodeJS.ProcessEnv = { ...options.env };
  delete probeEnv.OPENCODE_SERVER_PASSWORD;
  probeEnv.OPENCODE_PASSWORD = password;
  probeEnv.OPENCODE_CONFIG_CONTENT = "{}";

  const handle = options.tracker.spawnTrackedProbeChild(
    options.binaryPath,
    ["serve", "--hostname", "127.0.0.1", "--port", "0"],
    probeEnv,
  );
  if (handle === null) {
    return null;
  }

  const deadline = Date.now() + options.timeoutMillis;
  const remaining = () => Math.max(250, deadline - Date.now());

  try {
    const baseUrl = await new Promise<string | null>((resolve) => {
      let output = "";
      let settled = false;
      const finish = (url: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        handle.child.stdout.off("data", onChunk);
        handle.child.stderr.off("data", onChunk);
        resolve(url);
      };
      const onChunk = (chunk: Buffer) => {
        if (output.length < maxStartupOutputChars) {
          output += chunk.toString("utf8");
        }
        const found = parseLoopbackOpenCodeServerUrl(output);
        if (found !== null) {
          finish(found);
        }
      };
      const timer = setTimeout(() => finish(null), remaining());
      timer.unref();
      handle.child.stdout.on("data", onChunk);
      handle.child.stderr.on("data", onChunk);
      handle.child.once("exit", () => finish(null));
      handle.child.once("error", () => finish(null));
    });

    if (baseUrl === null) {
      return null;
    }

    const info = await verifyOpenCode2Info({ baseUrl, password, timeoutMillis: remaining() });
    if (info === null) {
      return null;
    }

    const [modelsResp, providersResp, defaultResp] = await Promise.all([
      fetchOpenCode2Json({
        baseUrl,
        pathname: "/api/model",
        password,
        timeoutMillis: remaining(),
      }),
      fetchOpenCode2Json({
        baseUrl,
        pathname: "/api/provider",
        password,
        timeoutMillis: Math.min(3_000, remaining()),
      }).catch(() => null),
      fetchOpenCode2Json({
        baseUrl,
        pathname: "/api/model/default",
        password,
        timeoutMillis: Math.min(1_500, remaining()),
      }).catch(() => null),
    ]);

    if (!modelsResp.ok) {
      return null;
    }
    return parseOpenCode2Catalog(
      modelsResp.data,
      providersResp?.ok ? providersResp.data : undefined,
      defaultResp?.ok ? defaultResp.data : undefined,
    );
  } catch {
    return null;
  } finally {
    options.tracker.terminateProbeHandle(handle);
  }
};

export interface OpenCode2SseEvent {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

/** Consumes an OpenCode 2.x `/api/event` SSE stream with a strict 4 MiB per-event cap. */
export const consumeOpenCode2SseStream = async (options: {
  readonly body: ReadableStream<Uint8Array>;
  readonly signal: AbortSignal;
  readonly onEvent: (event: OpenCode2SseEvent) => void;
  readonly maxEventBytes?: number;
}): Promise<void> => {
  const maxBytes = options.maxEventBytes ?? maxOpenCodeSseEventBytes;
  const reader = options.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let dataLines: Array<string> = [];
  let eventBytes = 0;
  let droppingEvent = false;

  const flushEvent = () => {
    if (droppingEvent) {
      droppingEvent = false;
      dataLines = [];
      eventBytes = 0;
      return;
    }
    if (dataLines.length === 0) {
      return;
    }
    const payloadText = dataLines.join("\n").trim();
    dataLines = [];
    eventBytes = 0;
    if (payloadText.length === 0) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadText);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") {
      return;
    }
    const data = isRecord(parsed.data)
      ? parsed.data
      : isRecord(parsed.properties)
        ? parsed.properties
        : {};
    options.onEvent({ type: parsed.type, data });
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      flushEvent();
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    if (line.startsWith("data:")) {
      const value = line.slice(5).startsWith(" ") ? line.slice(6) : line.slice(5);
      if (!droppingEvent) {
        // Count the newline separator too so repeated empty `data:\n` lines stay bounded.
        eventBytes += Buffer.byteLength(value, "utf8") + 1;
        if (eventBytes > maxBytes) {
          droppingEvent = true;
          dataLines = [];
        } else {
          dataLines.push(value);
        }
      }
    }
  };

  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  options.signal.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      if (options.signal.aborted) {
        break;
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        processLine(line);
        nl = buffer.indexOf("\n");
      }
      if (Buffer.byteLength(buffer, "utf8") > maxBytes) {
        buffer = "";
        droppingEvent = true;
        dataLines = [];
      }
    }
    const trailing = decoder.decode();
    if (trailing.length > 0) {
      buffer += trailing;
    }
    if (buffer.length > 0) {
      processLine(buffer);
    }
    flushEvent();
  } catch {
    if (!options.signal.aborted) {
      throw new Error("opencode_v2_sse_stream_failed");
    }
  } finally {
    options.signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
};

export interface TrackedOpenCode2Tool {
  readonly name: string;
  readonly kind: StudioActivityItem["kind"];
  readonly title: string;
  readonly detail: string | null;
  readonly startedAt: string;
}

export interface OpenCode2StreamState {
  readonly sessionId: string;
  readonly sawDeltaForTextId: Set<string>;
  readonly trackedTools: Map<string, TrackedOpenCode2Tool>;
  turnErrorMessage: string | null;
  interrupted: boolean;
}

export const createOpenCode2StreamState = (sessionId: string): OpenCode2StreamState => ({
  sessionId,
  sawDeltaForTextId: new Set(),
  trackedTools: new Map(),
  turnErrorMessage: null,
  interrupted: false,
});

const v2ToolKind = (toolName: string): StudioActivityItem["kind"] => {
  const lower = toolName.trim().toLowerCase();
  if (lower === "shell" || lower === "bash" || lower === "execute") {
    return "command";
  }
  if (
    lower === "read" ||
    lower === "edit" ||
    lower === "write" ||
    lower === "patch" ||
    lower === "list"
  ) {
    return "file";
  }
  if (lower === "grep" || lower === "glob" || lower === "search" || lower === "websearch") {
    return "search";
  }
  if (lower === "webfetch" || lower === "fetch") {
    return "web";
  }
  return "tool";
};

const extractV2ToolDetail = (input: unknown): string | null => {
  if (!isRecord(input)) {
    return null;
  }
  for (const key of [
    "command",
    "cmd",
    "filePath",
    "file_path",
    "path",
    "pattern",
    "query",
    "url",
  ]) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return clampActivityDetail(val);
    }
  }
  return null;
};

const formatV2ToolTitle = (toolName: string, input: unknown): string => {
  const detail = extractV2ToolDetail(input);
  const lower = toolName.trim().toLowerCase();
  if (lower === "shell" || lower === "bash") {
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
  if (lower === "edit" || lower === "write" || lower === "patch") {
    return clampStudioTitle(
      detail !== null ? `Edit ${firstSingleLine(detail, 100)}` : "Edit file",
      "Edit file",
    );
  }
  return clampStudioTitle(toolName, "Tool call");
};

/** Normalizes an OpenCode 2.x `permission.requested` payload to Zeke's shared permission payload. */
export const parseOpenCode2PermissionRequest = (
  data: Record<string, unknown>,
): OpenCodePermissionRequestPayload | null => {
  const id = typeof data.id === "string" ? data.id.trim() : "";
  const sessionID = typeof data.sessionID === "string" ? data.sessionID.trim() : "";
  const action =
    typeof data.action === "string"
      ? data.action.trim()
      : typeof data.permission === "string"
        ? data.permission.trim()
        : "";
  if (id.length === 0 || sessionID.length === 0 || action.length === 0) {
    return null;
  }
  const rawResources = Array.isArray(data.resources)
    ? data.resources
    : Array.isArray(data.patterns)
      ? data.patterns
      : [];
  const patterns = rawResources.filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
  );
  const metadata = isRecord(data.metadata) ? data.metadata : {};
  return { id, sessionID, permission: action, patterns, metadata };
};

/**
 * Translates OpenCode 2.x `/api/event` SSE events for `state.sessionId` into
 * Studio text deltas and activity items.
 */
export const handleOpenCode2SseEvent = (
  emitter: AdapterRunInput["emitter"],
  event: OpenCode2SseEvent,
  state: OpenCode2StreamState,
): { readonly turnEnded: boolean } => {
  const data = event.data;
  if (data.sessionID !== state.sessionId) {
    return { turnEnded: false };
  }

  if (event.type === "session.retry.scheduled" || event.type === "session.execution.started") {
    state.turnErrorMessage = null;
    return { turnEnded: false };
  }

  if (event.type === "session.text.delta") {
    const delta = typeof data.delta === "string" ? data.delta : "";
    if (delta.length > 0) {
      const textId = typeof data.id === "string" ? data.id : "default";
      state.sawDeltaForTextId.add(textId);
      emitter.emitTextDelta(delta);
    }
    return { turnEnded: false };
  }

  if (event.type === "session.text.ended") {
    const textId = typeof data.id === "string" ? data.id : "default";
    const text = typeof data.text === "string" ? data.text : "";
    if (!state.sawDeltaForTextId.has(textId) && text.length > 0) {
      state.sawDeltaForTextId.add(textId);
      emitter.emitTextDelta(text);
    }
    return { turnEnded: false };
  }

  if (event.type === "session.tool.input.started") {
    const id = clampStudioId(data.id);
    const name =
      typeof data.name === "string" && data.name.trim().length > 0 ? data.name.trim() : "Tool";
    const kind = v2ToolKind(name);
    const startedAt = new Date().toISOString();
    const title = formatV2ToolTitle(name, undefined);
    state.trackedTools.set(id, { name, kind, title, detail: null, startedAt });
    emitter.emitActivity({
      id,
      kind,
      title,
      detail: null,
      status: "running",
      startedAt,
      finishedAt: null,
    });
    return { turnEnded: false };
  }

  if (event.type === "session.tool.called") {
    const id = clampStudioId(data.id);
    const existing = state.trackedTools.get(id);
    const name =
      existing?.name ??
      (typeof data.name === "string" && data.name.trim().length > 0 ? data.name.trim() : "Tool");
    const kind = existing?.kind ?? v2ToolKind(name);
    const detail = extractV2ToolDetail(data.input) ?? existing?.detail ?? null;
    const title = formatV2ToolTitle(name, data.input);
    const startedAt = existing?.startedAt ?? new Date().toISOString();
    state.trackedTools.set(id, { name, kind, title, detail, startedAt });
    emitter.emitActivity({
      id,
      kind,
      title,
      detail,
      status: "running",
      startedAt,
      finishedAt: null,
    });
    return { turnEnded: false };
  }

  if (event.type === "session.tool.success" || event.type === "session.tool.failed") {
    const id = clampStudioId(data.id);
    const existing = state.trackedTools.get(id);
    const name = existing?.name ?? "Tool";
    const kind = existing?.kind ?? "tool";
    const title = existing?.title ?? name;
    const detail = existing?.detail ?? null;
    const startedAt = existing?.startedAt ?? new Date().toISOString();
    state.trackedTools.delete(id);
    emitter.emitActivity({
      id,
      kind,
      title,
      detail,
      status: event.type === "session.tool.success" ? "completed" : "failed",
      startedAt,
      finishedAt: new Date().toISOString(),
    });
    return { turnEnded: false };
  }

  if (event.type === "session.execution.succeeded") {
    return { turnEnded: true };
  }

  if (event.type === "session.execution.interrupted") {
    state.interrupted = true;
    return { turnEnded: true };
  }

  if (event.type === "session.execution.failed") {
    const errObj = isRecord(data.error) ? data.error : null;
    const message =
      errObj !== null && typeof errObj.message === "string" && errObj.message.trim().length > 0
        ? errObj.message.trim()
        : "OpenCode 2.x reported an execution error.";
    state.turnErrorMessage = message;
    return { turnEnded: true };
  }

  return { turnEnded: false };
};
