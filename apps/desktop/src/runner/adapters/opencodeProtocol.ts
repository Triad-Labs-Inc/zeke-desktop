import type {
  RunProviderLimit,
  RunnerModelInfo,
  RunnerModelOptionDescriptor,
  StudioActivityItem,
  StudioApprovalKind,
  StudioPlan,
  StudioPlanStep,
  StudioReasoningEffort,
} from "@zeke/shared";
import {
  clampPermissionModeToSupported,
  studioMaxEffortWireAliases,
  studioProviderPermissionModes,
  studioReasoningEfforts,
} from "@zeke/shared/studioState";
import semver from "semver";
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
  normalizePlanStepStatus,
  pathReadings,
  requestMediatedApproval,
} from "./adapterUtils.ts";
import { openCodeLimitOf, openCodeRetryLimitOf } from "./agentLimits.ts";
import { parseCliVersion } from "./cliDiscovery.ts";
import { isStudioToolOf, studioDocumentMcpServerName } from "./documentOpsTools.ts";
import {
  buildModelOptionDescriptor,
  finalizeModels,
  normalizeDiscoveredEffort,
  sanitizeModelText,
} from "./modelDiscovery.ts";
import {
  evaluateShellCommandPolicy,
  isTraversalOrAbsoluteGlobPattern,
} from "./shellCommandPolicy.ts";
import type { StudioDocumentMcpHttpServerHandle } from "./studioDocumentMcpHttp.ts";

/**
 * Pure OpenCode 1.x REST/SSE protocol helpers, CLI version generation seam
 * (`v1` vs `v2`), live provider/model catalog parsers, `OPENCODE_CONFIG_CONTENT`
 * builder, bounded SSE parser, and fail-closed permission mediation.
 *
 * Security invariants:
 * - Strictly restricts parsed server URLs to loopback hosts (`127.0.0.1`,
 *   `localhost`, `[::1]`) before sending `Authorization: Basic` credentials.
 * - Routes all mutating/command/external permissions through `"ask"` so Zeke's
 *   runner enforces `protectedRoots` and `readOnlyRoots` across ALL permission
 *   modes (including `full_access`) and replies strictly `"once"` or `"reject"`
 *   (never persistent `"always"`).
 * - Bounds SSE event buffering (`maxOpenCodeSseEventBytes`) to prevent OOM.
 */

export const opencodeMinimumVersion = "1.0.0";
export const opencodeDiscoveryTimeoutMillis = 15_000;
export const maxOpenCodeSseEventBytes = 4 * 1024 * 1024;

export interface ClassifiedOpenCodeVersion {
  readonly generation: "v1" | "v2";
  readonly version: string;
}

/** Classifies `opencode --version` output into generation `"v1"` (1.x) or `"v2"` (>= 2.x). */
export const classifyOpenCodeCliVersion = (output: string): ClassifiedOpenCodeVersion | null => {
  const version = parseCliVersion(output);
  if (version === null) {
    return null;
  }
  const parsed = semver.parse(version);
  if (parsed === null || parsed.major < 1) {
    return null;
  }
  return {
    generation: parsed.major >= 2 ? "v2" : "v1",
    version: parsed.version,
  };
};

/** Builds OpenCode's UTF-8 HTTP Basic Authorization header (`opencode:<password>`). */
export const buildOpenCodeBasicAuth = (password: string): string =>
  `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;

const loopbackHostnames = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Extracts a verified loopback `http://` server URL from complete lines of
 * `opencode serve` output, refusing any non-loopback host.
 */
export const parseLoopbackOpenCodeServerUrl = (output: string): string | null => {
  const lines = output.split("\n");
  // Ignore the trailing incomplete line so a chunk split mid-URL never parses early.
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i] ?? "";
    const match = /server listening on\s+(https?:\/\/[^\s]+)/i.exec(line);
    const rawUrl = match?.[1];
    if (rawUrl === undefined) {
      continue;
    }
    try {
      const parsed = new URL(rawUrl);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        loopbackHostnames.has(parsed.hostname.toLowerCase())
      ) {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed candidate URLs.
    }
  }
  return null;
};

export interface OpenCodePermissionRule {
  readonly permission: string;
  readonly pattern: string;
  readonly action: "allow" | "deny" | "ask";
}

/**
 * What keeps an OpenCode run that may only read to it. Checked against OpenCode
 * 1.16.2 and 1.17.0 (`readOnlyAgents.ts`). `*` is denied first, which takes every
 * other tool from the model: its own, a plugin's, an MCP server's. A denied tool can
 * still run code as it loads, so nothing of the reviewed folder's or the person's is
 * loaded (`opencodeOwnSetup.ts`), and no language server or formatter is started.
 */
const openCodeConfigWithoutOwnSetup = { lsp: false, formatter: false };
const readOnlyOpenCodeConfig = {
  ...openCodeConfigWithoutOwnSetup,
  snapshot: false,
  share: "disabled",
};

const readOnlyOpenCodeRules = (
  studioToolNames: ReadonlyArray<string>,
): ReadonlyArray<OpenCodePermissionRule> => [
  { permission: "*", pattern: "*", action: "deny" },
  ...["read", "glob", "grep", "list", ...studioToolNames].map((permission) => ({
    permission,
    pattern: "*",
    action: "allow" as const,
  })),
  { permission: "read", pattern: "*.env", action: "deny" },
  { permission: "read", pattern: "*.env.*", action: "deny" },
  { permission: "read", pattern: "*.env.example", action: "allow" },
  // Its attachments are outside the folder; anything else out there is denied when asked about.
  { permission: "external_directory", pattern: "*", action: "ask" },
];

/**
 * Builds OpenCode's session permission ruleset.
 *
 * OpenCode has no OS-level filesystem sandbox, so mutating tools (`edit`,
 * `write`, `bash`, `external_directory`) are always routed through `"ask"`
 * so Zeke's runner enforces `fileWritePolicy`, `protectedRoots`, and
 * `readOnlyRoots` consistently across every permission tier (auto-allowing
 * safe workspace edits in `allow_edits`/`full_access` in < 1ms via `"once"`).
 */
export const buildOpenCodePermissionRuleset = (
  /** This run's own tools (`openCodeStudioToolNames`), by exact name, never a prefix. */
  studioToolNames: ReadonlyArray<string>,
  readOnly = false,
): ReadonlyArray<OpenCodePermissionRule> => {
  if (readOnly) {
    return readOnlyOpenCodeRules(studioToolNames);
  }
  const rules: Array<OpenCodePermissionRule> = [
    { permission: "*", pattern: "*", action: "ask" },
    { permission: "read", pattern: "*", action: "allow" },
    { permission: "glob", pattern: "*", action: "allow" },
    { permission: "grep", pattern: "*", action: "allow" },
    { permission: "list", pattern: "*", action: "allow" },
    { permission: "todowrite", pattern: "*", action: "allow" },
    { permission: "todoread", pattern: "*", action: "allow" },
    { permission: "read", pattern: "*.env", action: "ask" },
    { permission: "read", pattern: "*.env.*", action: "ask" },
    { permission: "read", pattern: "*.env.example", action: "allow" },
    { permission: "edit", pattern: "*", action: "ask" },
    { permission: "write", pattern: "*", action: "ask" },
    { permission: "bash", pattern: "*", action: "ask" },
    { permission: "external_directory", pattern: "*", action: "ask" },
  ];
  for (const permission of studioToolNames) {
    rules.push({ permission, pattern: "*", action: "allow" });
  }
  return rules;
};

/** Builds the `OPENCODE_CONFIG_CONTENT` JSON string for a run (wiring loopback Studio MCP & permission defaults). */
export const buildOpenCodeConfigContent = (options: {
  readonly docMcpServer?: StudioDocumentMcpHttpServerHandle;
  readonly studioToolNames?: ReadonlyArray<string>;
  readonly readOnly?: boolean;
  readonly withoutOwnSetup?: boolean;
}): string => {
  const config: Record<string, unknown> = {
    ...(options.readOnly === true
      ? readOnlyOpenCodeConfig
      : options.withoutOwnSetup === true
        ? openCodeConfigWithoutOwnSetup
        : {}),
    permission:
      options.readOnly === true
        ? Object.fromEntries(
            ["*", "read", "glob", "grep", "list", ...(options.studioToolNames ?? [])].map(
              (name) => [name, name === "*" ? "deny" : "allow"],
            ),
          )
        : {
            "*": "ask",
            read: "allow",
            glob: "allow",
            grep: "allow",
            list: "allow",
            todowrite: "allow",
            todoread: "allow",
            edit: "ask",
            write: "ask",
            bash: "ask",
            external_directory: "ask",
            ...Object.fromEntries((options.studioToolNames ?? []).map((name) => [name, "allow"])),
          },
  };
  if (options.docMcpServer !== undefined) {
    config.mcp = {
      [studioDocumentMcpServerName]: {
        type: "remote",
        url: options.docMcpServer.url,
        headers: {
          Authorization: `Bearer ${options.docMcpServer.token}`,
        },
        enabled: true,
      },
    };
  }
  return JSON.stringify(config);
};

export interface ParsedOpenCodeModelSlug {
  readonly providerID: string;
  readonly modelID: string;
}

export const parseOpenCodeModelSlug = (slug: string): ParsedOpenCodeModelSlug | null => {
  const trimmed = slug.trim();
  if (trimmed.length === 0 || trimmed === "default") {
    return null;
  }
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    return null;
  }
  return {
    providerID: trimmed.slice(0, slash),
    modelID: trimmed.slice(slash + 1),
  };
};

export interface OpenCodeDiscoveredInventory {
  readonly models: ReadonlyArray<RunnerModelInfo>;
  readonly variantsByModel: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly connectedProviders: ReadonlyArray<string>;
  readonly authenticated: boolean;
}

const mapVariantsToStudioEfforts = (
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

/** Builds `RunnerModelInfo.options` for an OpenCode model (`variant` from raw catalog variants). */
export const buildOpenCodeModelOptions = (
  rawVariants: ReadonlyArray<string>,
  entry: Record<string, unknown>,
): ReadonlyArray<RunnerModelOptionDescriptor> | undefined => {
  const options: Array<RunnerModelOptionDescriptor> = [];
  if (rawVariants.length > 0) {
    const values = rawVariants.map((variant) => ({ id: variant }));
    const experimentalDefault =
      isRecord(entry.experimental) && typeof entry.experimental.defaultVariant === "string"
        ? entry.experimental.defaultVariant.trim()
        : null;
    const rawDefault =
      typeof entry.defaultVariant === "string" ? entry.defaultVariant.trim() : experimentalDefault;
    const defaultValue =
      rawDefault !== null && rawVariants.some((v) => v.toLowerCase() === rawDefault.toLowerCase())
        ? rawDefault
        : (rawVariants.find((v) => v.toLowerCase() === "medium") ?? rawVariants[0] ?? null);
    const variantOpt = buildModelOptionDescriptor({
      id: "variant",
      label: "Reasoning",
      values,
      defaultValue,
    });
    if (variantOpt !== null) {
      options.push(variantOpt);
    }
  }
  return options.length > 0 ? options : undefined;
};

/** Maps Studio's `reasoningEffort` to the wire variant name advertised by an OpenCode model. */
export const resolveOpenCodeVariant = (
  effort: StudioReasoningEffort,
  advertisedVariants: ReadonlyArray<string> | undefined,
): string | undefined => {
  if (advertisedVariants === undefined || advertisedVariants.length === 0) {
    return undefined;
  }
  const byLower = new Map(advertisedVariants.map((v) => [v.toLowerCase(), v] as const));
  const exact = byLower.get(effort);
  if (exact !== undefined) {
    return exact;
  }
  if (effort === "max") {
    for (const alias of [...studioMaxEffortWireAliases, "high"]) {
      const matched = byLower.get(alias);
      if (matched !== undefined) {
        return matched;
      }
    }
  }
  return undefined;
};

/**
 * Resolves a turn's OpenCode `variant` from native `extra.variant` (validated
 * against the model's advertised variants) with fallback to legacy `reasoningEffort`.
 */
export const resolveOpenCodeTurnVariant = (options: {
  readonly requestedExtra?: Readonly<Record<string, unknown>> | undefined;
  readonly requestedEffort: StudioReasoningEffort | undefined;
  readonly advertisedVariants: ReadonlyArray<string> | undefined;
}): string | undefined => {
  const { requestedExtra, requestedEffort, advertisedVariants } = options;
  const rawNative = requestedExtra?.variant;
  if (typeof rawNative === "string" && rawNative.trim().length > 0) {
    if (advertisedVariants === undefined || advertisedVariants.length === 0) {
      return undefined;
    }
    const trimmed = rawNative.trim();
    const byLower = new Map(advertisedVariants.map((v) => [v.toLowerCase(), v] as const));
    const exact = byLower.get(trimmed.toLowerCase());
    if (exact !== undefined) {
      return exact;
    }
    const normalized = normalizeDiscoveredEffort(trimmed);
    return normalized !== null ? resolveOpenCodeVariant(normalized, advertisedVariants) : undefined;
  }
  return requestedEffort !== undefined
    ? resolveOpenCodeVariant(requestedEffort, advertisedVariants)
    : undefined;
};

const readExactModelToken = (raw: unknown): string | null => {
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

/** Parses OpenCode 1.x `GET /provider` payload into connected models & variant maps. */
export const parseOpenCodeProvidersResponse = (payload: unknown): OpenCodeDiscoveredInventory => {
  if (!isRecord(payload)) {
    return {
      models: [],
      variantsByModel: new Map(),
      connectedProviders: [],
      authenticated: false,
    };
  }
  const connected = Array.isArray(payload.connected)
    ? payload.connected.filter(
        (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
      )
    : [];
  const connectedSet = new Set(connected);
  const defaultsRecord = isRecord(payload.default) ? payload.default : {};
  const allProviders = Array.isArray(payload.all) ? payload.all : [];

  const parsed: Array<RunnerModelInfo> = [];
  const variantsByModel = new Map<string, ReadonlyArray<string>>();
  let primaryDefaultId: string | null = null;

  for (const provider of allProviders) {
    if (!isRecord(provider)) {
      continue;
    }
    const providerId = readExactModelToken(provider.id);
    if (providerId === null || !connectedSet.has(providerId)) {
      continue;
    }
    const providerLabel = sanitizeModelText(provider.name, 120) ?? providerId.slice(0, 120);
    const providerDefaultModel =
      typeof defaultsRecord[providerId] === "string" ? defaultsRecord[providerId] : null;
    const modelsRecord = isRecord(provider.models) ? provider.models : null;
    if (modelsRecord === null) {
      continue;
    }

    for (const [modelKey, rawModel] of Object.entries(modelsRecord)) {
      if (!isRecord(rawModel)) {
        continue;
      }
      const modelId = readExactModelToken(rawModel.id) ?? readExactModelToken(modelKey);
      if (modelId === null) {
        continue;
      }
      const slug = `${providerId}/${modelId}`;
      if (slug.length > 200) {
        continue;
      }
      const label = sanitizeModelText(rawModel.name, 200) ?? slug.slice(0, 200);
      const rawVariants = isRecord(rawModel.variants) ? Object.keys(rawModel.variants) : [];
      if (rawVariants.length > 0) {
        variantsByModel.set(slug, rawVariants);
      }
      const efforts = mapVariantsToStudioEfforts(rawVariants);
      const modelOptions = buildOpenCodeModelOptions(rawVariants, rawModel);
      const isProviderDefault = providerDefaultModel !== null && modelId === providerDefaultModel;
      if (isProviderDefault && primaryDefaultId === null) {
        primaryDefaultId = slug;
      }
      parsed.push({
        id: slug,
        label,
        description: providerLabel,
        ...(isProviderDefault && slug === primaryDefaultId ? { isDefault: true } : {}),
        supportsEffort: efforts.length > 0,
        ...(efforts.length > 0 ? { supportedEfforts: efforts } : {}),
        ...(modelOptions !== undefined ? { options: modelOptions } : {}),
      });
    }
  }

  if (primaryDefaultId !== null) {
    const idx = parsed.findIndex((entry) => entry.id === primaryDefaultId);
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
    connectedProviders: connected,
    authenticated: connected.length > 0 && finalized.length > 0,
  };
};

export interface OpenCodeSseEvent {
  readonly type: string;
  readonly properties: Record<string, unknown>;
}

/**
 * Consumes an OpenCode SSE stream (`GET /event`) with a strict per-event byte
 * ceiling, invoking `onEvent` for each decoded JSON event payload.
 */
export const consumeOpenCodeSseStream = async (options: {
  readonly body: ReadableStream<Uint8Array>;
  readonly signal: AbortSignal;
  readonly onEvent: (event: OpenCodeSseEvent) => void;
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
    if (!isRecord(parsed)) {
      return;
    }
    // Support both flat `{ type, properties }` and `{ payload: { type, properties } }` global envelopes.
    const inner =
      isRecord(parsed.payload) && typeof parsed.payload.type === "string" ? parsed.payload : parsed;
    if (typeof inner.type === "string") {
      options.onEvent({
        type: inner.type,
        properties: isRecord(inner.properties) ? inner.properties : {},
      });
    }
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
      throw new Error("opencode_sse_stream_failed");
    }
  } finally {
    options.signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
};

export interface TrackedOpenCodeTool {
  readonly kind: StudioActivityItem["kind"];
  readonly title: string;
  readonly detail: string | null;
  readonly startedAt: string;
}

export interface OpenCodeStreamState {
  readonly sessionId: string;
  readonly userMessageIds: Set<string>;
  readonly textLengthsByPartId: Map<string, number>;
  readonly trackedTools: Map<string, TrackedOpenCodeTool>;
  turnErrorMessage: string | null;
  turnLimit: RunProviderLimit | null;
}

export const createOpenCodeStreamState = (sessionId: string): OpenCodeStreamState => ({
  sessionId,
  userMessageIds: new Set(),
  textLengthsByPartId: new Map(),
  trackedTools: new Map(),
  turnErrorMessage: null,
  turnLimit: null,
});

const openCodeToolKind = (toolName: string): StudioActivityItem["kind"] => {
  const lower = toolName.trim().toLowerCase();
  if (lower === "bash" || lower === "shell" || lower === "powershell") {
    return "command";
  }
  if (
    lower === "read" ||
    lower === "edit" ||
    lower === "write" ||
    lower === "patch" ||
    lower === "multiedit" ||
    lower === "list"
  ) {
    return "file";
  }
  if (lower === "grep" || lower === "glob" || lower === "codesearch" || lower === "websearch") {
    return "search";
  }
  if (lower === "webfetch") {
    return "web";
  }
  return "tool";
};

const extractOpenCodeToolDetail = (input: unknown): string | null => {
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

const formatOpenCodeToolTitle = (toolName: string, stateTitle: unknown, input: unknown): string => {
  if (typeof stateTitle === "string" && stateTitle.trim().length > 0) {
    return clampStudioTitle(stateTitle, toolName);
  }
  const detail = extractOpenCodeToolDetail(input);
  const lower = toolName.trim().toLowerCase();
  if (lower === "bash" || lower === "shell") {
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

/** An error's own words: OpenCode sends some with their stack trace, and one as a bare class name. */
const withoutStackTrace = (message: string): string => {
  const words = message.split(/\n\s+at /)[0]?.trim() ?? "";
  return words.startsWith("ProviderModelNotFoundError")
    ? "OpenCode doesn't have this model. Pick another one."
    : words;
};

const extractOpenCodeSessionErrorMessage = (error: unknown): string => {
  if (typeof error === "string" && error.trim().length > 0) {
    return withoutStackTrace(error);
  }
  if (isRecord(error)) {
    const data = isRecord(error.data) ? error.data : null;
    if (data !== null && typeof data.message === "string" && data.message.trim().length > 0) {
      return withoutStackTrace(data.message);
    }
    if (typeof error.message === "string" && error.message.trim().length > 0) {
      return withoutStackTrace(error.message);
    }
    if (typeof error.name === "string" && error.name.trim().length > 0) {
      return error.name.trim();
    }
  }
  return "OpenCode reported a session error.";
};

/**
 * Translates OpenCode 1.x SSE events for the active `sessionId` into Studio
 * text deltas, activity items, and plan updates.
 */
export const handleOpenCodeSseEvent = (
  emitter: AdapterRunInput["emitter"],
  event: OpenCodeSseEvent,
  state: OpenCodeStreamState,
): { readonly turnEnded: boolean } => {
  const props = event.properties;

  if (event.type === "message.updated") {
    const info = isRecord(props.info) ? props.info : null;
    if (info !== null && info.sessionID === state.sessionId) {
      if (info.role === "user" && typeof info.id === "string") {
        state.userMessageIds.add(info.id);
      }
      if (
        info.role === "assistant" &&
        info.error !== undefined &&
        state.turnErrorMessage === null
      ) {
        state.turnErrorMessage = extractOpenCodeSessionErrorMessage(info.error);
        state.turnLimit = openCodeLimitOf(info.error);
      }
    }
    return { turnEnded: false };
  }

  if (event.type === "message.part.delta") {
    if (props.sessionID !== state.sessionId) {
      return { turnEnded: false };
    }
    const messageId = typeof props.messageID === "string" ? props.messageID : "";
    if (state.userMessageIds.has(messageId)) {
      return { turnEnded: false };
    }
    if (props.field === "text" && typeof props.delta === "string" && props.delta.length > 0) {
      const partId = typeof props.partID === "string" ? props.partID : "";
      if (partId.length > 0) {
        state.textLengthsByPartId.set(
          partId,
          (state.textLengthsByPartId.get(partId) ?? 0) + props.delta.length,
        );
      }
      emitter.emitTextDelta(props.delta);
    }
    return { turnEnded: false };
  }

  if (event.type === "message.part.updated") {
    const part = isRecord(props.part) ? props.part : null;
    if (part === null || part.sessionID !== state.sessionId) {
      return { turnEnded: false };
    }
    const messageId = typeof part.messageID === "string" ? part.messageID : "";
    if (state.userMessageIds.has(messageId)) {
      return { turnEnded: false };
    }

    if (part.type === "text" && part.ignored !== true) {
      const partId = typeof part.id === "string" ? part.id : "";
      if (typeof props.delta === "string" && props.delta.length > 0) {
        if (partId.length > 0) {
          state.textLengthsByPartId.set(
            partId,
            (state.textLengthsByPartId.get(partId) ?? 0) + props.delta.length,
          );
        }
        emitter.emitTextDelta(props.delta);
      } else if (typeof part.text === "string" && partId.length > 0) {
        const prevLen = state.textLengthsByPartId.get(partId) ?? 0;
        if (part.text.length > prevLen) {
          const suffix = part.text.slice(prevLen);
          state.textLengthsByPartId.set(partId, part.text.length);
          emitter.emitTextDelta(suffix);
        }
      }
      return { turnEnded: false };
    }

    if (part.type === "tool") {
      const id = clampStudioId(part.callID ?? part.id);
      const toolName =
        typeof part.tool === "string" && part.tool.trim().length > 0 ? part.tool.trim() : "Tool";
      const toolState = isRecord(part.state) ? part.state : {};
      const rawStatus = typeof toolState.status === "string" ? toolState.status : "running";
      const existing = state.trackedTools.get(id);
      const kind = existing?.kind ?? openCodeToolKind(toolName);
      const detail = extractOpenCodeToolDetail(toolState.input) ?? existing?.detail ?? null;
      const title =
        existing?.title ?? formatOpenCodeToolTitle(toolName, toolState.title, toolState.input);
      const startedAt = existing?.startedAt ?? new Date().toISOString();
      const isDone = rawStatus === "completed" || rawStatus === "error";
      const status: StudioActivityItem["status"] =
        rawStatus === "completed" ? "completed" : rawStatus === "error" ? "failed" : "running";
      state.trackedTools.set(id, { kind, title, detail, startedAt });
      emitter.emitActivity(
        {
          id,
          kind,
          title,
          detail,
          status,
          startedAt,
          finishedAt: isDone ? new Date().toISOString() : null,
        },
        { name: toolName, input: toolState.input },
      );
    }
    return { turnEnded: false };
  }

  if (event.type === "todo.updated" && props.sessionID === state.sessionId) {
    if (Array.isArray(props.todos)) {
      const steps: Array<StudioPlanStep> = [];
      for (let i = 0; i < props.todos.length; i += 1) {
        const todo: unknown = props.todos[i];
        if (!isRecord(todo)) continue;
        const content = typeof todo.content === "string" ? todo.content.trim() : "";
        if (content.length === 0) continue;
        steps.push({
          id: clampStudioId(todo.id, `oc-step-${i + 1}`),
          label: clampStudioTitle(content, `Step ${i + 1}`),
          status: normalizePlanStepStatus(todo.status),
        });
      }
      if (steps.length > 0) {
        const plan: StudioPlan = { updatedAt: new Date().toISOString(), steps };
        emitter.emitPlan(plan);
      }
    }
    return { turnEnded: false };
  }

  if (event.type === "session.error" && props.sessionID === state.sessionId) {
    state.turnErrorMessage = extractOpenCodeSessionErrorMessage(props.error);
    state.turnLimit = openCodeLimitOf(props.error);
    return { turnEnded: true };
  }

  if (event.type === "session.idle" && props.sessionID === state.sessionId) {
    return { turnEnded: true };
  }

  if (event.type === "session.status" && props.sessionID === state.sessionId) {
    const statusObj = isRecord(props.status) ? props.status : null;
    if (statusObj?.type === "idle") {
      return { turnEnded: true };
    }
    // It would retry for as long as the limit lasts. Ending the turn stops its server too.
    const waitedFor = statusObj?.type === "retry" ? openCodeRetryLimitOf(statusObj) : null;
    if (waitedFor !== null) {
      state.turnErrorMessage = waitedFor.message || "The model's usage limit was reached.";
      state.turnLimit = waitedFor.limit;
      return { turnEnded: true };
    }
  }

  return { turnEnded: false };
};

export interface OpenCodePermissionRequestPayload {
  readonly id: string;
  readonly sessionID: string;
  readonly permission: string;
  readonly patterns: ReadonlyArray<string>;
  readonly metadata: Record<string, unknown>;
}

export const parseOpenCodePermissionRequest = (
  props: Record<string, unknown>,
): OpenCodePermissionRequestPayload | null => {
  const id = typeof props.id === "string" ? props.id.trim() : "";
  const sessionID = typeof props.sessionID === "string" ? props.sessionID.trim() : "";
  const permission = typeof props.permission === "string" ? props.permission.trim() : "";
  if (id.length === 0 || sessionID.length === 0 || permission.length === 0) {
    return null;
  }
  const patterns = Array.isArray(props.patterns)
    ? props.patterns.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];
  const metadata = isRecord(props.metadata) ? props.metadata : {};
  return { id, sessionID, permission, patterns, metadata };
};

const extractPermissionPaths = (req: OpenCodePermissionRequestPayload): ReadonlyArray<string> => {
  const paths: Array<string> = [];
  for (const key of ["filepath", "filePath", "file_path", "path", "dir", "directory", "cwd"]) {
    paths.push(...pathReadings(req.metadata[key]));
  }
  // A patch names where it moves a file only here, not in its patterns.
  const files = Array.isArray(req.metadata.files) ? req.metadata.files : [];
  for (const file of files) {
    if (isRecord(file)) {
      paths.push(...pathReadings(file.filePath), ...pathReadings(file.movePath));
    }
  }
  const lowerPerm = req.permission.toLowerCase();
  if (
    lowerPerm === "edit" ||
    lowerPerm === "write" ||
    lowerPerm === "multiedit" ||
    lowerPerm === "apply_patch" ||
    lowerPerm === "read" ||
    lowerPerm === "glob" ||
    lowerPerm === "grep" ||
    lowerPerm === "list" ||
    lowerPerm === "external_directory" ||
    lowerPerm === "patch"
  ) {
    for (const pattern of req.patterns) {
      for (const reading of pathReadings(pattern)) {
        const folder = reading.replace(/\/\*+$/, "");
        if (folder.trim() !== "*") {
          paths.push(...pathReadings(folder));
        }
      }
    }
  }
  return Array.from(new Set(paths));
};

const isStudioToolPermission = (
  input: AdapterRunInput,
  permission: string,
  studioMcpActive: boolean,
): boolean => {
  if (!studioMcpActive) {
    return false;
  }
  const prefix = `${studioDocumentMcpServerName}_`;
  return permission.startsWith(prefix) && isStudioToolOf(input, permission.slice(prefix.length));
};

const mapOpenCodeApprovalKind = (permission: string): StudioApprovalKind => {
  const lower = permission.toLowerCase();
  if (lower === "bash" || lower === "shell" || lower === "powershell") {
    return "command";
  }
  if (
    lower === "edit" ||
    lower === "write" ||
    lower === "patch" ||
    lower === "multiedit" ||
    lower === "apply_patch"
  ) {
    return "file_write";
  }
  if (lower === "webfetch" || lower === "websearch") {
    return "network";
  }
  return "tool";
};

/**
 * Evaluates an OpenCode `permission.asked` event against Zeke's authoritative
 * `fileWritePolicy`, `protectedRoots`, `readOnlyRoots`, and one-shot approval flow.
 * Always returns strictly `"once"` or `"reject"` (never persistent `"always"`).
 */
export const evaluateOpenCodePermissionRequest = async (options: {
  readonly input: AdapterRunInput;
  readonly signal: AbortSignal;
  readonly request: OpenCodePermissionRequestPayload;
  readonly studioMcpActive: boolean;
}): Promise<"once" | "reject"> => {
  const { input, signal, request, studioMcpActive } = options;
  if (signal.aborted || input.abortSignal.aborted) {
    return "reject";
  }

  if (isStudioToolPermission(input, request.permission, studioMcpActive)) {
    return "once";
  }

  const mode = clampPermissionModeToSupported(
    input.target.options.permissionMode,
    studioProviderPermissionModes.opencode,
  );
  const lowerPerm = request.permission.toLowerCase();
  const targetPaths = extractPermissionPaths(request);
  const primaryPath = targetPaths[0] ?? null;
  // Where Zeke can't tell that a path stays out of its protected folders.
  let mayReachProtected = false;

  // Read-only permissions (`read`, `glob`, `grep`, `list`):
  if (
    lowerPerm === "read" ||
    lowerPerm === "glob" ||
    lowerPerm === "grep" ||
    lowerPerm === "list"
  ) {
    const isDirectorySearch = lowerPerm === "glob" || lowerPerm === "grep" || lowerPerm === "list";
    const hasTraversalPattern =
      (lowerPerm === "glob" || lowerPerm === "grep") &&
      request.patterns.some((pattern) => isTraversalOrAbsoluteGlobPattern(pattern));
    let enclosesProtectedRoot = false;
    for (const candidate of targetPaths) {
      if (!isReadableStudioPath(input, candidate)) {
        if (
          isProtectedStudioWritePath(
            input.workDir,
            candidate,
            input.protectedRoots,
            input.extraWritableRoots,
            input.readOnlyRoots,
          )
        ) {
          return "reject";
        }
        if (
          isDirectorySearch &&
          doesDirectoryGrantEncloseProtectedRoot(candidate, input.workDir, input.protectedRoots)
        ) {
          enclosesProtectedRoot = true;
        }
      }
    }
    if (
      !hasTraversalPattern &&
      !enclosesProtectedRoot &&
      targetPaths.length > 0 &&
      targetPaths.every((candidate) => isReadableStudioPath(input, candidate))
    ) {
      return "once";
    }
    if (
      mode === "full_access" &&
      !hasTraversalPattern &&
      !enclosesProtectedRoot &&
      (targetPaths.length > 0 || request.patterns.length === 0)
    ) {
      return "once";
    }
    mayReachProtected = hasTraversalPattern || enclosesProtectedRoot;
  }

  // External directory grants: hard-deny protected/enclosing roots while allowing readable roots (e.g. `inputsDir`).
  if (lowerPerm === "external_directory") {
    for (const candidate of targetPaths) {
      if (
        (!isReadableStudioPath(input, candidate) &&
          isProtectedStudioWritePath(
            input.workDir,
            candidate,
            input.protectedRoots,
            input.extraWritableRoots,
            input.readOnlyRoots,
          )) ||
        doesDirectoryGrantEncloseProtectedRoot(candidate, input.workDir, input.protectedRoots)
      ) {
        return "reject";
      }
    }
    if (
      targetPaths.length > 0 &&
      targetPaths.every((candidate) => isReadableStudioPath(input, candidate))
    ) {
      return "once";
    }
  }

  // File-write permissions (`edit`, `write`, `patch`, `multiedit`, `apply_patch`):
  const isFileWrite =
    lowerPerm === "edit" ||
    lowerPerm === "write" ||
    lowerPerm === "patch" ||
    lowerPerm === "multiedit" ||
    lowerPerm === "apply_patch";
  let gitPath: string | null = null;
  mayReachProtected ||= isFileWrite && targetPaths.length === 0;
  if (isFileWrite && targetPaths.length > 0) {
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
        return "reject";
      }
      if (policy.decision !== "allow") {
        allAllowed = false;
        if (policy.reason === "git_folder_requires_approval") {
          // The last one: the first path of a patch is all of its paths in one string.
          gitPath = policy.canonicalTarget;
        }
      }
    }
    if (allAllowed) {
      return "once";
    }
  }

  // Shell commands (`bash`, `shell`, `powershell`):
  if (lowerPerm === "bash" || lowerPerm === "shell" || lowerPerm === "powershell") {
    const { description: _description, ...execMetadata } = request.metadata;
    const nonWildcardPatterns = request.patterns.filter(
      (pattern) => pattern.trim() !== "*" && pattern.trim() !== "**",
    );
    const patternsCommand = nonWildcardPatterns.join(" ").trim();
    const commandStr =
      typeof request.metadata.command === "string" && request.metadata.command.trim().length > 0
        ? request.metadata.command.trim()
        : patternsCommand;
    const commandToolCall: Record<string, unknown> = {
      title: request.permission,
      rawInput: {
        ...execMetadata,
        ...(commandStr.length > 0 ? { command: commandStr } : {}),
        // Preserve any extra non-wildcard `patterns` alongside `metadata.command` so differing
        // pattern targets cannot bypass shell-command inspection.
        ...(nonWildcardPatterns.length > 0 && patternsCommand !== commandStr
          ? { patterns: nonWildcardPatterns }
          : {}),
      },
    };
    const shellPolicy = evaluateShellCommandPolicy({
      toolCall: commandToolCall,
      mode,
      workDir: input.workDir,
      inputsDir: input.inputsDir,
      ...writeRootsOf(input),
    });
    if (shellPolicy.decision === "deny") {
      return "reject";
    }
    if (shellPolicy.decision === "allow") {
      return "once";
    }
    const extractedCommand = shellPolicy.commandText;
    const title = clampStudioTitle(
      extractedCommand.length > 0
        ? `Run ${firstSingleLine(extractedCommand, 100)}`
        : "Run shell command",
      "Run shell command",
    );
    const plainSummary =
      extractedCommand.length > 0
        ? `OpenCode wants to run a shell command (unsandboxed — runs with your user permissions): ${extractedCommand.slice(0, 140)}`
        : "OpenCode wants to run a shell command (unsandboxed — runs with your user permissions).";
    const mediated = await requestMediatedApproval({
      input,
      signal,
      kind: "command",
      title,
      plainSummary,
      technicalDetails: {
        permission: request.permission,
        patterns: request.patterns,
        metadata: request.metadata,
      },
      targetPath: primaryPath,
      // The shell policy already answered in Full access.
      inFullAccess: "refuse",
    });
    return mediated.outcome === "approved" ? "once" : "reject";
  }

  // Network fetch/search auto-allow in `full_access`.
  if (mode === "full_access" && (lowerPerm === "webfetch" || lowerPerm === "websearch")) {
    return "once";
  }

  // Everything else routes through mediated one-shot user approval.
  const summaryTarget = primaryPath ?? request.patterns[0] ?? null;
  const title = clampStudioTitle(
    summaryTarget !== null
      ? `${request.permission}: ${firstSingleLine(summaryTarget, 80)}`
      : request.permission,
    "Approve OpenCode action",
  );
  const plainSummary =
    summaryTarget !== null
      ? `OpenCode wants permission for ${request.permission} (${summaryTarget}).`
      : `OpenCode wants permission for ${request.permission}.`;
  const mediated = await requestMediatedApproval({
    input,
    signal,
    kind: mapOpenCodeApprovalKind(request.permission),
    title,
    plainSummary,
    technicalDetails: {
      permission: request.permission,
      patterns: request.patterns,
      metadata: request.metadata,
    },
    targetPath: primaryPath,
    ...(gitPath !== null ? gitFolderQuestion("OpenCode", gitPath) : {}),
    inFullAccess: mayReachProtected ? "refuse" : "allow",
  });
  return mediated.outcome === "approved" ? "once" : "reject";
};
