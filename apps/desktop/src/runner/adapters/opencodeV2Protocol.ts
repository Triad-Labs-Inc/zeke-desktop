import { OpenCode, type OpenCodeClient, type Permission } from "@opencode/client/effect";
import { OpenCodeEvent } from "@opencode/protocol/groups/event";
import { Mcp } from "@opencode/schema/mcp";
import type {
  RunProviderLimit,
  RunnerModelInfo,
  StudioActivityItem,
  StudioReasoningEffort,
} from "@zeke/shared";
import { studioReasoningEfforts } from "@zeke/shared/studioState";
import { Cause, Duration, Effect, Exit, Predicate, Result, Schema } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { resolveConfigDir } from "../providerEnv.ts";
import {
  clampActivityDetail,
  clampStudioId,
  clampStudioTitle,
  firstSingleLine,
  isRecord,
} from "./adapterUtils.ts";
import { openCode2LimitOf, openCode2RetryLimitOf } from "./agentLimits.ts";
import {
  finalizeModels,
  normalizeDiscoveredEffort,
  type ProbeTracker,
  sanitizeModelText,
} from "./modelDiscovery.ts";
import {
  buildOpenCodeBasicAuth,
  buildOpenCodeModelOptions,
  maxOpenCodeSseEventBytes,
  type OpenCodeDiscoveredInventory,
  type OpenCodePermissionRequestPayload,
  parseLoopbackOpenCodeServerUrl,
} from "./opencodeProtocol.ts";
import type { AcpHttpMcpServerConfig } from "./studioDocumentMcpHttp.ts";

/**
 * OpenCode 2.x Effect SDK client, schema-validated SSE stream parser,
 * catalog loader, permission ruleset builder, and dynamic MCP wiring.
 *
 * Security invariants:
 * - Supplies a fresh 256-bit `OPENCODE_PASSWORD` and explicitly strips any
 *   inherited 1.x `OPENCODE_SERVER_PASSWORD`.
 * - Refuses non-loopback server URLs before attaching HTTP Basic auth.
 * - Verifies `GET /api/info` via `@opencode/client`'s typed `server.info()`
 *   (rejecting 1.x's `text/html` SPA fallback).
 * - Routes all mutating/command/external actions through `"ask"` using the
 *   v2 `{ action, resource, effect }` schema (`shell`, `edit`, `external_directory`)
 *   and mediates `permission.asked` events via Zeke's shared
 *   `evaluateOpenCodePermissionRequest`, replying strictly `"once"` or `"reject"`
 *   (always with a non-empty rejection message so OpenCode lets the turn recover).
 * - Enforces a strict 4 MiB per-event SSE cap and a heartbeat silence timeout.
 */

const maxStartupOutputChars = 64 * 1024;
const loopbackHostnames = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** OpenCode 2 sends `: heartbeat` every 10–15s; longer silence indicates a wedged stream. */
export const defaultOpenCode2SilentStreamTimeoutMillis = 45_000;

export class OpenCode2SilentStreamError extends Error {
  constructor() {
    super("OpenCode 2.x event stream stopped responding.");
    this.name = "OpenCode2SilentStreamError";
  }
}

export class OpenCode2TimeoutError extends Schema.TaggedError<OpenCode2TimeoutError>()(
  "OpenCode2TimeoutError",
  {
    message: Schema.String,
  },
) {}

export interface OpenCode2Info {
  readonly version: string;
  readonly pid: number;
}

/** Ensures a URL targets loopback before sending HTTP Basic credentials. */
export const assertLoopbackOpenCode2Url = (rawUrl: string): string => {
  const parsed = new URL(rawUrl);
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !loopbackHostnames.has(parsed.hostname.toLowerCase())
  ) {
    throw new Error("Refused non-loopback OpenCode 2.x server URL.");
  }
  return parsed.origin;
};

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

/**
 * Builds OpenCode 2.x's session permission ruleset (`{ action, resource, effect }`).
 *
 * OpenCode 2 renames `bash` -> `shell` and uses `{ action, resource, effect }`
 * instead of 1.x's `{ permission, pattern, action }`. Both `shell`/`bash` and
 * `edit`/`write` are included as `"ask"` so Zeke's runner mediates all writes
 * and shell commands fail-closed across OpenCode 2 minor versions.
 */
export const buildOpenCode2PermissionRuleset = (
  /** This run's own tools (`openCodeStudioToolNames`), by exact name, never a prefix. */
  studioToolNames: ReadonlyArray<string>,
): Permission.Ruleset => {
  const rules: Array<Permission.Rule> = [
    { action: "*", resource: "*", effect: "ask" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "list", resource: "*", effect: "allow" },
    { action: "todowrite", resource: "*", effect: "allow" },
    { action: "todoread", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "ask" },
    { action: "read", resource: "*.env.*", effect: "ask" },
    { action: "read", resource: "*.env.example", effect: "allow" },
    { action: "edit", resource: "*", effect: "ask" },
    { action: "write", resource: "*", effect: "ask" },
    { action: "shell", resource: "*", effect: "ask" },
    { action: "bash", resource: "*", effect: "ask" },
    { action: "external_directory", resource: "*", effect: "ask" },
  ];
  for (const action of studioToolNames) {
    rules.push({ action, resource: "*", effect: "allow" });
  }
  return rules;
};

/** Creates a typed `@opencode/client/effect` client bound to a verified loopback server. */
export const createOpenCode2Client = async (options: {
  readonly baseUrl: string;
  readonly password: string;
  readonly requestTimeoutMillis?: number;
}): Promise<OpenCodeClient> => {
  const safeBaseUrl = assertLoopbackOpenCode2Url(options.baseUrl);
  const authorization = buildOpenCodeBasicAuth(options.password);
  const timeoutMillis = options.requestTimeoutMillis ?? 20_000;

  return await Effect.runPromise(
    Effect.gen(function* () {
      const baseClient = yield* HttpClient.HttpClient;
      const configured = HttpClient.mapRequest(baseClient, (request) =>
        HttpClientRequest.setHeader(request, "authorization", authorization),
      ).pipe(HttpClient.timeout(Duration.millis(timeoutMillis)));
      return yield* OpenCode.make({ baseUrl: safeBaseUrl }).pipe(
        Effect.provideService(HttpClient.HttpClient, configured),
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
};

/** Runs an Effect from `@opencode/client` with an `AbortSignal` and bounded timeout. */
export const runOpenCode2Effect = async <A, E>(
  effect: Effect.Effect<A, E>,
  options?: { readonly signal?: AbortSignal; readonly timeoutMillis?: number },
): Promise<A> => {
  const bounded =
    options?.timeoutMillis !== undefined
      ? effect.pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(options.timeoutMillis),
            orElse: () =>
              Effect.fail(
                new OpenCode2TimeoutError({ message: "OpenCode 2.x request timed out." }),
              ),
          }),
        )
      : effect;
  const exit = await Effect.runPromiseExit(
    bounded,
    options?.signal !== undefined ? { signal: options.signal } : undefined,
  );
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    throw new Error("opencode_aborted");
  }
  const failure = Cause.squash(exit.cause);
  throw failure instanceof Error ? failure : new Error(formatOpenCode2Error(failure));
};

const extractHttpClientError = (error: unknown): HttpClientError.HttpClientError | undefined => {
  if (HttpClientError.isHttpClientError(error)) {
    return error;
  }
  if (isRecord(error) && Predicate.isTagged(error, "ClientError")) {
    const innerCause: unknown = Reflect.get(error, "cause");
    if (HttpClientError.isHttpClientError(innerCause)) {
      return innerCause;
    }
  }
  return undefined;
};

const readTaggedErrorName = (error: unknown): string | null => {
  if (!isRecord(error)) {
    return null;
  }
  const tag: unknown = Reflect.get(error, "_tag");
  return typeof tag === "string" && tag.trim().length > 0 ? tag.trim() : null;
};

/** Extracts safe, actionable detail from `@opencode/client` / `@opencode/protocol` errors. */
export const formatOpenCode2Error = (
  error: unknown,
  fallback = "OpenCode 2.x request failed.",
): string => {
  const httpErr = extractHttpClientError(error);
  if (httpErr !== undefined) {
    if (Predicate.isTagged(httpErr.reason, "TransportError")) {
      return "Could not reach the OpenCode 2.x server.";
    }
    const status = httpErr.response?.status;
    if (status === 401) {
      return "OpenCode 2.x server rejected authentication (401).";
    }
    if (status !== undefined) {
      return `OpenCode 2.x server returned HTTP ${status}.`;
    }
  }
  if (isRecord(error)) {
    const tag = readTaggedErrorName(error);
    if (tag === "ClientError" && error.cause !== undefined && error.cause !== error) {
      return formatOpenCode2Error(error.cause, fallback);
    }
    const rawMessage = error.message;
    if (typeof rawMessage === "string" && rawMessage.trim().length > 0) {
      const cleaned = sanitizeModelText(rawMessage, 320);
      if (cleaned !== null) {
        return cleaned;
      }
    }
    if (tag !== null) {
      return `OpenCode 2.x error (${tag}).`;
    }
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return sanitizeModelText(error.message, 320) ?? fallback;
  }
  return fallback;
};

/** Checks whether an OpenCode 2.x error is a cold-start plugin activation 503. */
export const isOpenCode2ActivatingPluginsError = (error: unknown): boolean =>
  readTaggedErrorName(error) === "ServiceUnavailableError" &&
  isRecord(error) &&
  error.service === "plugin";

/** Verifies `/api/info` returns a valid OpenCode 2.x `ServerInfo` payload (rejecting 1.x HTML). */
export const verifyOpenCode2Info = async (options: {
  readonly baseUrl: string;
  readonly password: string;
  readonly client?: OpenCodeClient;
  readonly signal?: AbortSignal;
  readonly timeoutMillis?: number;
}): Promise<OpenCode2Info | null> => {
  try {
    const client =
      options.client ??
      (await createOpenCode2Client({
        baseUrl: options.baseUrl,
        password: options.password,
        ...(options.timeoutMillis !== undefined
          ? { requestTimeoutMillis: options.timeoutMillis }
          : {}),
      }));
    const info = await runOpenCode2Effect(client.server.info(), {
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.timeoutMillis !== undefined ? { timeoutMillis: options.timeoutMillis } : {}),
    });
    const version = info.version.trim();
    if (version.length === 0 || !Number.isInteger(info.pid) || info.pid < 0) {
      return null;
    }
    return { version, pid: info.pid };
  } catch {
    return null;
  }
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
    const modelOptions = buildOpenCodeModelOptions(rawVariants, entry);
    const label = sanitizeModelText(entry.name, 200) ?? slug.slice(0, 200);
    const providerLabel = providerNames.get(providerId) ?? providerId.slice(0, 120);

    parsed.push({
      id: slug,
      label,
      description: providerLabel,
      ...(defaultSlug !== null && slug === defaultSlug ? { isDefault: true } : {}),
      supportsEffort: efforts.length > 0,
      ...(efforts.length > 0 ? { supportedEfforts: efforts } : {}),
      ...(modelOptions !== undefined ? { options: modelOptions } : {}),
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

const sleepWithAbort = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("opencode_aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("opencode_aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const catalogPollMillis = 100;
const defaultCatalogSettleMillis = 500;
const defaultEmptyCatalogWaitMillis = 5_000;

/**
 * Loads the OpenCode 2.x model/provider/default catalog via `@opencode/client`,
 * retrying cold-start `ServiceUnavailableError` (plugin activation) within the budget.
 *
 * A server that just started answers 200 with no models, then adds each provider's as it loads,
 * and nothing in the answer says it is done. So a list only counts once it has stayed the same for
 * `catalogSettleMillis`, or for `emptyCatalogWaitMillis` when empty: that reads as signed out.
 */
export const loadOpenCode2Inventory = async (
  client: OpenCodeClient,
  options: {
    readonly directory?: string;
    readonly timeoutMillis: number;
    readonly catalogSettleMillis?: number;
    readonly emptyCatalogWaitMillis?: number;
    readonly signal?: AbortSignal;
  },
): Promise<OpenCodeDiscoveredInventory | null> => {
  const deadline = Date.now() + options.timeoutMillis;
  const settleMillis = options.catalogSettleMillis ?? defaultCatalogSettleMillis;
  const emptyWaitMillis = options.emptyCatalogWaitMillis ?? defaultEmptyCatalogWaitMillis;
  const remaining = () => Math.max(250, deadline - Date.now());
  const locationQuery =
    options.directory !== undefined ? { location: { directory: options.directory } } : undefined;

  let modelsPayload: unknown = null;
  let lastModelIds: string | null = null;
  let unchangedSince = Date.now();
  for (;;) {
    try {
      const models = await runOpenCode2Effect(client.model.list(locationQuery), {
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        timeoutMillis: remaining(),
      });
      modelsPayload = models;
      const modelIds = models.data.map((model) => `${model.providerID}/${model.id}`).join("\n");
      const now = Date.now();
      if (modelIds !== lastModelIds) {
        lastModelIds = modelIds;
        unchangedSince = now;
      }
      const waitMillis = models.data.length > 0 ? settleMillis : emptyWaitMillis;
      if (now - unchangedSince >= waitMillis || now + catalogPollMillis >= deadline) {
        break;
      }
      await sleepWithAbort(catalogPollMillis, options.signal);
    } catch (error) {
      if (options.signal?.aborted) {
        return null;
      }
      if (!isOpenCode2ActivatingPluginsError(error) || Date.now() + 500 >= deadline) {
        // Models it already listed prove it is set up, whatever a later request ran into.
        if (lastModelIds !== null && lastModelIds.length > 0) {
          break;
        }
        return null;
      }
      await sleepWithAbort(500, options.signal).catch(() => undefined);
    }
  }

  const [providersPayload, defaultPayload] = await Promise.all([
    runOpenCode2Effect(client.provider.list(locationQuery), {
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      timeoutMillis: Math.min(3_000, remaining()),
    }).catch(() => undefined),
    runOpenCode2Effect(client.model.default(locationQuery), {
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      timeoutMillis: Math.min(1_500, remaining()),
    }).catch(() => undefined),
  ]);

  return parseOpenCode2Catalog(modelsPayload, providersPayload, defaultPayload);
};

/** Probes a short-lived loopback OpenCode 2.x server via `@opencode/client`. */
export const probeOpenCode2Inventory = async (options: {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMillis: number;
  readonly tracker: ProbeTracker;
  readonly signal?: AbortSignal;
}): Promise<OpenCodeDiscoveredInventory | null> => {
  if (options.signal?.aborted) {
    return null;
  }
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
  const onAbort = () => {
    options.tracker.terminateProbeHandle(handle);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const baseUrl = await new Promise<string | null>((resolve) => {
      let output = "";
      let settled = false;
      const finish = (url: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onStartupAbort);
        handle.child.stdout.off("data", onChunk);
        handle.child.stderr.off("data", onChunk);
        resolve(url);
      };
      const onStartupAbort = () => finish(null);
      const onChunk = (chunk: Buffer) => {
        if (output.length < maxStartupOutputChars) {
          output += chunk.toString("utf8");
        }
        const found = parseLoopbackOpenCodeServerUrl(output);
        if (found !== null) {
          finish(found);
        }
      };
      if (options.signal?.aborted) {
        finish(null);
        return;
      }
      const timer = setTimeout(() => finish(null), remaining());
      timer.unref();
      options.signal?.addEventListener("abort", onStartupAbort, { once: true });
      handle.child.stdout.on("data", onChunk);
      handle.child.stderr.on("data", onChunk);
      handle.child.once("exit", () => finish(null));
      handle.child.once("error", () => finish(null));
    });

    if (baseUrl === null || options.signal?.aborted) {
      return null;
    }

    const client = await createOpenCode2Client({
      baseUrl,
      password,
      requestTimeoutMillis: remaining(),
    });
    const info = await verifyOpenCode2Info({
      baseUrl,
      password,
      client,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      timeoutMillis: remaining(),
    });
    if (info === null || options.signal?.aborted) {
      return null;
    }

    return await loadOpenCode2Inventory(client, {
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      timeoutMillis: remaining(),
    });
  } catch {
    return null;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    options.tracker.terminateProbeHandle(handle);
  }
};

/** What takes a run's MCP server from a shared OpenCode again; `false` when it may still be there. */
export type RemoveOpenCode2Mcp = () => Promise<boolean>;

/**
 * Registers and connects one of the run's loopback MCP servers for a directory on an
 * OpenCode 2.x server via `mcp.add` + `mcp.connect` (`oauth: false`). Throws when it can't be
 * connected or the run is aborted, after removing it again.
 */
export const attachOpenCode2Mcp = async (options: {
  readonly client: OpenCodeClient;
  readonly directory: string;
  readonly server: AcpHttpMcpServerConfig;
  /** What it is, for the error. */
  readonly label: string;
  /** Hears how to remove it before it is added, as OpenCode may add it and the answer get lost. */
  readonly onAdding: (remove: RemoveOpenCode2Mcp) => void;
  readonly executionTimeoutMillis?: number;
  readonly signal: AbortSignal;
  readonly timeoutMillis: number;
}): Promise<void> => {
  const location = { directory: path.resolve(options.directory) };
  const server = options.server.name;
  const config = new Mcp.RemoteConfig({
    type: "remote",
    url: options.server.url,
    headers: Object.fromEntries(options.server.headers.map(({ name, value }) => [name, value])),
    oauth: false,
    disabled: true,
    ...(options.executionTimeoutMillis === undefined
      ? {}
      : { timeout: new Mcp.TimeoutConfig({ execution: options.executionTimeoutMillis }) }),
  });

  let removed: Promise<boolean> | undefined;
  const remove: RemoveOpenCode2Mcp = () =>
    (removed ??= runOpenCode2Effect(options.client.mcp.remove({ server, location }), {
      timeoutMillis: 3_000,
    }).then(
      () => true,
      () => false,
    ));

  const deadline = Date.now() + options.timeoutMillis;
  const remaining = () => Math.max(250, deadline - Date.now());

  if (options.signal.aborted) throw new Error("opencode_aborted");
  options.onAdding(remove);
  await runOpenCode2Effect(options.client.mcp.add({ server, location, config }), {
    signal: options.signal,
    timeoutMillis: remaining(),
  });

  let lastConnectError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (options.signal.aborted) {
      await remove();
      throw new Error("opencode_aborted");
    }
    try {
      await runOpenCode2Effect(options.client.mcp.connect({ server, location }), {
        signal: options.signal,
        timeoutMillis: Math.min(10_000, remaining()),
      });
      return;
    } catch (error) {
      lastConnectError = error;
      if (options.signal.aborted || attempt === 1 || Date.now() + 250 >= deadline) {
        break;
      }
      await sleepWithAbort(200, options.signal).catch(() => undefined);
    }
  }

  // Never leave a disabled/stale registration behind on connect failure.
  await remove();
  if (options.signal.aborted) {
    throw new Error("opencode_aborted", { cause: lastConnectError });
  }
  throw new Error(
    `OpenCode 2.x could not connect ${options.label}: ${formatOpenCode2Error(lastConnectError)}`,
    { cause: lastConnectError },
  );
};

export interface OpenCode2SseEvent {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

const decodeProtocolEvent = Schema.decodeUnknownResult(Schema.fromJsonString(OpenCodeEvent));

const parseOpenCode2EventFrame = (payloadText: string): OpenCode2SseEvent | null => {
  const decoded = decodeProtocolEvent(payloadText);
  if (Result.isSuccess(decoded)) {
    const evt = decoded.success;
    const rawData: unknown = evt.data;
    return {
      type: evt.type,
      data: isRecord(rawData) ? rawData : {},
    };
  }
  // Forward-compatibility fallback: if a newer OpenCode 2 server adds fields or new
  // event variants that fail strict schema decoding, still decode the envelope so
  // lifecycle terminals (`session.execution.*`) and prompts never hang.
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") {
    return null;
  }
  const data = isRecord(parsed.data)
    ? parsed.data
    : isRecord(parsed.properties)
      ? parsed.properties
      : {};
  return { type: parsed.type, data };
};

/**
 * Consumes an OpenCode 2.x `/api/event` SSE stream with:
 * - `@opencode/protocol`'s `OpenCodeEvent` schema decoding + forward-compatible fallback
 * - A strict 4 MiB per-event cap (`maxOpenCodeSseEventBytes`)
 * - A heartbeat silence timeout (`silentTimeoutMillis`, default 45s)
 */
export const consumeOpenCode2SseStream = async (options: {
  readonly body: ReadableStream<Uint8Array>;
  readonly signal: AbortSignal;
  readonly onEvent: (event: OpenCode2SseEvent) => void;
  readonly maxEventBytes?: number;
  readonly silentTimeoutMillis?: number;
}): Promise<void> => {
  const maxBytes = options.maxEventBytes ?? maxOpenCodeSseEventBytes;
  const silentTimeoutMillis =
    options.silentTimeoutMillis ?? defaultOpenCode2SilentStreamTimeoutMillis;
  const reader = options.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let dataLines: Array<string> = [];
  let eventBytes = 0;
  let droppingEvent = false;
  let timedOutSilent = false;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;

  const clearSilenceTimer = () => {
    if (silenceTimer !== undefined) {
      clearTimeout(silenceTimer);
      silenceTimer = undefined;
    }
  };

  const resetSilenceTimer = () => {
    clearSilenceTimer();
    if (silentTimeoutMillis <= 0 || !Number.isFinite(silentTimeoutMillis)) {
      return;
    }
    silenceTimer = setTimeout(() => {
      timedOutSilent = true;
      void reader.cancel("silent_stream_timeout").catch(() => undefined);
    }, silentTimeoutMillis);
    silenceTimer.unref();
  };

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
    const event = parseOpenCode2EventFrame(payloadText);
    if (event !== null) {
      options.onEvent(event);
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
    clearSilenceTimer();
    void reader.cancel().catch(() => undefined);
  };
  options.signal.addEventListener("abort", onAbort, { once: true });

  try {
    resetSilenceTimer();
    for (;;) {
      if (options.signal.aborted) {
        break;
      }
      const { done, value } = await reader.read();
      if (timedOutSilent) {
        throw new OpenCode2SilentStreamError();
      }
      if (done) {
        break;
      }
      resetSilenceTimer();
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
    if (timedOutSilent) {
      throw new OpenCode2SilentStreamError();
    }
    const trailing = decoder.decode();
    if (trailing.length > 0) {
      buffer += trailing;
    }
    if (buffer.length > 0) {
      processLine(buffer);
    }
    flushEvent();
  } catch (error) {
    if (timedOutSilent || error instanceof OpenCode2SilentStreamError) {
      throw new OpenCode2SilentStreamError();
    }
    if (!options.signal.aborted) {
      throw new Error("opencode_v2_sse_stream_failed", { cause: error });
    }
  } finally {
    clearSilenceTimer();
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
  turnLimit: RunProviderLimit | null;
}

export const createOpenCode2StreamState = (sessionId: string): OpenCode2StreamState => ({
  sessionId,
  sawDeltaForTextId: new Set(),
  trackedTools: new Map(),
  turnErrorMessage: null,
  interrupted: false,
  turnLimit: null,
});

const readOpenCode2ErrorMessage = (error: unknown): string =>
  isRecord(error) && typeof error.message === "string" && error.message.trim().length > 0
    ? error.message.trim()
    : "OpenCode 2.x reported an execution error.";

const v2TextPartKey = (data: Record<string, unknown>): string => {
  const messageId =
    typeof data.assistantMessageID === "string" && data.assistantMessageID.length > 0
      ? data.assistantMessageID
      : null;
  const ordinal = typeof data.ordinal === "number" ? data.ordinal : null;
  if (messageId !== null && ordinal !== null) {
    return `${messageId}:${ordinal}`;
  }
  if (typeof data.id === "string" && data.id.length > 0) {
    return data.id;
  }
  return messageId ?? "default";
};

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

/** Normalizes an OpenCode 2.x `permission.asked` payload to Zeke's shared permission payload. */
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
): {
  readonly turnEnded: boolean;
  /** The turn is over for Studio, but the shared daemon still works on it. */
  readonly needsAbort?: boolean;
} => {
  const data = event.data;
  if (data.sessionID !== state.sessionId) {
    return { turnEnded: false };
  }

  if (event.type === "session.retry.scheduled" || event.type === "session.execution.started") {
    state.turnErrorMessage = null;
    const waitedFor = event.type === "session.retry.scheduled" ? openCode2RetryLimitOf(data) : null;
    if (waitedFor === null) return { turnEnded: false };
    state.turnErrorMessage = readOpenCode2ErrorMessage(data.error);
    state.turnLimit = waitedFor;
    return { turnEnded: true, needsAbort: true };
  }

  if (event.type === "session.text.delta") {
    const delta = typeof data.delta === "string" ? data.delta : "";
    if (delta.length > 0) {
      state.sawDeltaForTextId.add(v2TextPartKey(data));
      emitter.emitTextDelta(delta);
    }
    return { turnEnded: false };
  }

  if (event.type === "session.text.ended") {
    const textKey = v2TextPartKey(data);
    const text = typeof data.text === "string" ? data.text : "";
    if (!state.sawDeltaForTextId.has(textKey) && text.length > 0) {
      state.sawDeltaForTextId.add(textKey);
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
    emitter.emitActivity(
      {
        id,
        kind,
        title,
        detail,
        status: "running",
        startedAt,
        finishedAt: null,
      },
      { name, input: data.input },
    );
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
    state.turnErrorMessage = readOpenCode2ErrorMessage(data.error);
    state.turnLimit = openCode2LimitOf(data.error);
    return { turnEnded: true };
  }

  return { turnEnded: false };
};
