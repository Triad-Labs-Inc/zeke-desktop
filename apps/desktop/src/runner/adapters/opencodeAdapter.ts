import { AbsolutePath, Form, Model, Permission, Session } from "@opencode/client/effect";
import type { RunnerModelInfo, RunnerProviderCapability, RunProviderLimit } from "@zeke/shared";
import { studioProviderPermissionModes } from "@zeke/shared/studioState";
import { Effect, Option, Schema } from "effect";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type {
  AdapterRunHandle,
  AdapterRunInput,
  HarnessAdapter,
  HarnessAdapterDescriptor,
} from "../HarnessAdapter.ts";
import { vendorInstallCommands } from "../../studio/providerSetup.ts";
import { resolveFinderSafePathAsync } from "../pathResolver.ts";
import { awaitWithDeadline, defaultKillGraceMillis, shareForInterrupts } from "../ProcessHost.ts";
import { pickProviderEnv, resolveConfigDir } from "../providerEnv.ts";
import { refuseUnheldRun, unheldCodeOf } from "../readOnlyRun.ts";
import {
  buildProviderChildEnv,
  isRecord,
  raceWithAbort,
  readOnlyFolderNote,
  resolveEffectivePrompt,
} from "./adapterUtils.ts";
import { type CliDiscoveryDeps, defaultExecProbe, findCliBinaries } from "./cliDiscovery.ts";
import {
  canonicalizeConfigDir,
  type CredentialLockService,
  makeAccountSessionTracker,
  makeCredentialLock,
} from "./credentialLock.ts";
import { hasStudioTools, openCodeStudioToolNames } from "./documentOpsTools.ts";
import { createProbeTracker, type ProbeTracker } from "./modelDiscovery.ts";
import {
  buildOpenCodeBasicAuth,
  buildOpenCodeConfigContent,
  buildOpenCodePermissionRuleset,
  classifyOpenCodeCliVersion,
  consumeOpenCodeSseStream,
  createOpenCodeStreamState,
  evaluateOpenCodePermissionRequest,
  handleOpenCodeSseEvent,
  namesOpenCodeGateway,
  opencodeDiscoveryTimeoutMillis,
  opencodeMinimumVersion,
  type OpenCodeDiscoveredInventory,
  parseLoopbackOpenCodeServerUrl,
  parseOpenCodeModelSlug,
  parseOpenCodePermissionRequest,
  parseOpenCodeProvidersResponse,
  resolveOpenCodeTurnVariant,
} from "./opencodeProtocol.ts";
import {
  allowedByOpenCode,
  materializeOpenCodeWithoutOwnSetup,
  type OpenCodeWithoutOwnSetup,
  startedByOpenCode,
} from "./opencodeOwnSetup.ts";
import {
  attachOpenCode2Mcp,
  buildOpenCode2Env,
  buildOpenCode2PermissionRuleset,
  consumeOpenCode2SseStream,
  createOpenCode2StreamState,
  defaultOpenCode2SilentStreamTimeoutMillis,
  formatOpenCode2Error,
  handleOpenCode2SseEvent,
  loadOpenCode2Inventory,
  OpenCode2SilentStreamError,
  parseOpenCode2PermissionRequest,
  probeOpenCode2Inventory,
  type RemoveOpenCode2Mcp,
  runOpenCode2Effect,
} from "./opencodeV2Protocol.ts";
import {
  type BorrowedOpenCode2Server,
  canonicalizeOpenCode2Path,
  createOpenCode2ServerPool,
} from "./opencodeV2Server.ts";
import { withParagraphBreaks } from "./paragraphBreaks.ts";
import {
  longestTimerMillis,
  makeTurnClock,
  newGatewayName,
  type RunGateway,
  startRunGateway,
  tellAppsUnavailable,
  withPlainGateway,
} from "./runGateway.ts";
import {
  startStudioDocumentMcpHttpServer,
  type StudioDocumentMcpHttpServerHandle,
} from "./studioDocumentMcpHttp.ts";
import { installVendorCli, unsupportedSetupStep, updateVendorCli } from "./vendorCliInstall.ts";

/**
 * OpenCode harness adapter supporting both OpenCode 1.x (REST/SSE) and
 * OpenCode 2.x (`@opencode/client` Effect SDK + shared pooled loopback server),
 * routed dynamically via `classifyOpenCodeCliVersion`.
 *
 * Security & lifecycle invariants:
 * - Binds strictly to `127.0.0.1:0` with a fresh 256-bit per-server password
 *   (`OPENCODE_SERVER_PASSWORD` for 1.x; `OPENCODE_PASSWORD` with stripped 1.x
 *   env for 2.x) and refuses non-loopback URLs.
 * - Shares one pooled OpenCode 2.x daemon per `(binaryPath, configDir, credentialGeneration)`
 *   with `cwd: tmpdir()`, `sharedDaemon: true`, and idle teardown, while keeping
 *   concurrent Document MCP runs isolated per directory.
 * - Answers every permission request by the permission mode, via
 *   runner-mediated `"once"` / `"reject"` replies (with rejection message on 2.x).
 * - Sends best-effort abort/interrupt on cancel before teardown or borrow release.
 */

export const opencodeDescriptor: HarnessAdapterDescriptor = {
  provider: "opencode",
  driverKind: "opencode",
  defaultProviderInstanceId: "opencode:default",
  displayName: "OpenCode",
  supportsResume: true,
  supportsReasoningEffort: true,
  canEnforceNewFileOnly: false,
  supportsAllowOnce: true,
  supportsModelDiscovery: true,
  installHint: vendorInstallCommands.opencode,
  authHint: "opencode auth login",
  supportedPermissionModes: studioProviderPermissionModes.opencode,
};

export interface SpawnedOpenCodeServer {
  readonly baseUrl: string;
  readonly password: string;
  readonly terminate: (graceMillis?: number) => Promise<void>;
}

export interface OpenCodeAdapterOptions {
  readonly discoveryDeps?: CliDiscoveryDeps;
  readonly probeV1Inventory?: (options: {
    readonly binaryPath: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMillis: number;
    readonly tracker: ProbeTracker;
    readonly signal?: AbortSignal;
  }) => Promise<OpenCodeDiscoveredInventory | null>;
  readonly probeV2Inventory?: (options: {
    readonly binaryPath: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMillis: number;
    readonly tracker: ProbeTracker;
    readonly signal?: AbortSignal;
  }) => Promise<OpenCodeDiscoveredInventory | null>;
  readonly spawnServer?: (options: {
    readonly runId: string;
    readonly binaryPath: string;
    readonly generation: "v1" | "v2";
    readonly cwd: string;
    readonly configDir: string | null;
    readonly password: string;
    readonly configContent: string;
    /** Set for a run without the person's own setup, whose `configDir` must not be used then. */
    readonly envWithoutOwnSetup?: Readonly<Record<string, string>>;
    readonly processHost: AdapterRunInput["processHost"];
    readonly signal: AbortSignal;
  }) => Promise<SpawnedOpenCodeServer>;
  readonly credentialLock?: CredentialLockService;
  readonly configDir?: string | null;
  readonly requestTimeoutMillis?: number;
  readonly promptTimeoutMillis?: number;
  /** Idle TTL before a shared OpenCode 2.x daemon closes with zero active runs. */
  readonly v2IdleCloseMillis?: number;
  /** Maximum silence on OpenCode 2.x `/api/event` before treating the stream as wedged. */
  readonly v2SilentStreamTimeoutMillis?: number;
}

interface ActiveOpenCodeRun {
  readonly canonicalConfigDir: string;
  readonly credentialGeneration: number;
  /** Asks OpenCode to end the turn, once, and settles when it has or doesn't answer in time. */
  readonly endTurn: () => Promise<void>;
  readonly retire: () => Promise<void>;
  readonly dispose: (graceMillis?: number) => void;
}

const allTurnsEnded = async (runs: ReadonlyArray<ActiveOpenCodeRun>): Promise<void> => {
  await Promise.all(runs.map((run) => run.endTurn()));
};

const decodeV2AbsolutePath = Schema.decodeUnknownSync(AbsolutePath);
const decodeV2SessionId = Schema.decodeUnknownSync(Session.ID);
const decodeV2PermissionIdOption = Schema.decodeUnknownOption(Permission.ID);
const decodeV2FormIdOption = Schema.decodeUnknownOption(Form.ID);
const decodeV2ModelRef = Schema.decodeUnknownSync(Model.Ref);

const opencodeConfigDirEnvKey = "OPENCODE_CONFIG_DIR";
const opencodeFallbackModels: ReadonlyArray<string> = ["default"];
const defaultReadyCacheTtlMillis = 15_000;
const defaultPromptTimeoutMillis = 30 * 60 * 1_000;
const serverStartupTimeoutMillis = 20_000;
const maxStartupOutputChars = 64 * 1024;

const opencodeExtraBinaryCandidates = (home: string): ReadonlyArray<string> => [
  path.join(home, ".opencode", "bin", "opencode"),
  path.join(home, ".local", "bin", "opencode"),
  "/opt/homebrew/bin/opencode",
  "/usr/local/bin/opencode",
];

const buildOpenCodeCapability = (overrides: {
  readonly status: RunnerProviderCapability["status"];
  readonly binaryPath: string | null;
  readonly version: string | null;
  readonly configDir: string | null;
  readonly detail: string;
  readonly modelInfos?: ReadonlyArray<RunnerModelInfo> | null;
}): RunnerProviderCapability => {
  const discovered =
    overrides.modelInfos !== undefined &&
    overrides.modelInfos !== null &&
    overrides.modelInfos.length > 0
      ? overrides.modelInfos
      : undefined;
  return {
    provider: "opencode",
    status: overrides.status,
    binaryPath: overrides.binaryPath,
    version: overrides.version,
    minimumVersion: opencodeMinimumVersion,
    configDir: overrides.configDir,
    models: discovered !== undefined ? discovered.map((m) => m.id) : opencodeFallbackModels,
    ...(discovered !== undefined ? { modelInfos: discovered } : {}),
    authCommand: "opencode auth login",
    installCommand: vendorInstallCommands.opencode,
    detail: overrides.detail,
  };
};

const ignoreAnswer = () => undefined;

const fetchOpenCodeJson = async (options: {
  readonly baseUrl: string;
  readonly pathname: string;
  readonly method?: "GET" | "POST";
  readonly password: string;
  readonly directory?: string;
  readonly body?: unknown;
  readonly signal?: AbortSignal;
  readonly timeoutMillis?: number;
}): Promise<{ readonly ok: boolean; readonly status: number; readonly data: unknown }> => {
  const headers: Record<string, string> = {
    Authorization: buildOpenCodeBasicAuth(options.password),
    Accept: "application/json",
  };
  if (options.directory !== undefined) {
    headers["x-opencode-directory"] = encodeURIComponent(options.directory);
  }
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
  const text = await response.text();
  let data: unknown = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { ok: response.ok, status: response.status, data };
};

const openBoundedSseStream = async (options: {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly connectTimeoutMillis: number;
  readonly streamSignal: AbortSignal;
}): Promise<Response> => {
  const connectTimeout = new AbortController();
  const timer = setTimeout(
    () => connectTimeout.abort("sse_connect_timeout"),
    options.connectTimeoutMillis,
  );
  timer.unref();
  try {
    return await fetch(options.url, {
      method: "GET",
      headers: options.headers,
      signal: AbortSignal.any([options.streamSignal, connectTimeout.signal]),
    });
  } finally {
    clearTimeout(timer);
  }
};

const defaultProbeV1Inventory = async (options: {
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
  const handle = options.tracker.spawnTrackedProbeChild(
    options.binaryPath,
    ["serve", "--hostname", "127.0.0.1", "--port", "0"],
    {
      ...options.env,
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: "{}",
    },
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

    const health = await fetchOpenCodeJson({
      baseUrl,
      pathname: "/global/health",
      password,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      timeoutMillis: remaining(),
    });
    if (!health.ok || !isRecord(health.data) || health.data.healthy !== true) {
      return null;
    }

    const providers = await fetchOpenCodeJson({
      baseUrl,
      pathname: "/provider",
      password,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      timeoutMillis: remaining(),
    });
    if (!providers.ok) {
      return null;
    }
    return parseOpenCodeProvidersResponse(providers.data);
  } catch {
    return null;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    options.tracker.terminateProbeHandle(handle);
  }
};

const defaultSpawnOpenCodeServer = async (options: {
  readonly runId: string;
  readonly binaryPath: string;
  readonly generation: "v1" | "v2";
  readonly cwd: string;
  readonly configDir: string | null;
  readonly password: string;
  readonly configContent: string;
  readonly envWithoutOwnSetup?: Readonly<Record<string, string>>;
  readonly processHost: AdapterRunInput["processHost"];
  readonly signal: AbortSignal;
}): Promise<SpawnedOpenCodeServer> => {
  const serverEnv: Record<string, string | undefined> =
    options.generation === "v2"
      ? buildOpenCode2Env({
          baseEnv: process.env,
          password: options.password,
          configContent: options.configContent,
          configDirEnvKey: opencodeConfigDirEnvKey,
          configDir: options.configDir,
        })
      : (() => {
          const env: Record<string, string | undefined> = {
            OPENCODE_SERVER_PASSWORD: options.password,
            OPENCODE_CONFIG_CONTENT: options.configContent,
          };
          if (options.envWithoutOwnSetup !== undefined) {
            return { ...env, ...options.envWithoutOwnSetup };
          }
          const dir = resolveConfigDir(options.configDir, process.env[opencodeConfigDirEnvKey]);
          if (dir !== null) {
            env[opencodeConfigDirEnvKey] = dir;
          }
          return env;
        })();

  let output = "";
  let exited = false;
  let resolveUrl: ((url: string | null) => void) | undefined;
  const urlPromise = new Promise<string | null>((resolve) => {
    resolveUrl = resolve;
  });

  const onStartupChunk = (chunk: Buffer) => {
    if (output.length < maxStartupOutputChars) {
      output += chunk.toString("utf8");
    }
    const found = parseLoopbackOpenCodeServerUrl(output);
    if (found !== null) {
      resolveUrl?.(found);
    }
  };

  const spawned = await Effect.runPromise(
    options.processHost.spawnTracked({
      runId: options.runId,
      command: options.binaryPath,
      args: ["serve", "--hostname", "127.0.0.1", "--port", "0"],
      cwd: options.cwd,
      env: { ...pickProviderEnv("opencode"), ...serverEnv },
      stdio: ["ignore", "pipe", "pipe"],
      onSpawned: (child) => {
        child.stdout?.on("error", () => undefined);
        child.stderr?.on("error", () => undefined);
        child.stdout?.on("data", onStartupChunk);
        child.stderr?.on("data", onStartupChunk);
      },
      onExit: () => {
        exited = true;
        resolveUrl?.(null);
      },
    }),
  );

  const terminate = async (graceMillis = 1_500) => {
    if (exited) {
      return;
    }
    await Effect.runPromise(options.processHost.terminateChild(spawned.pgid, graceMillis));
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const raced = await raceWithAbort(
    Promise.race([
      urlPromise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), serverStartupTimeoutMillis);
        timer.unref();
      }),
    ]),
    options.signal,
  ).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });

  if (raced.aborted || raced.value === null) {
    await terminate(500).catch(() => undefined);
    throw new Error(raced.aborted ? "opencode_aborted" : "opencode_server_startup_failed");
  }

  return {
    baseUrl: raced.value,
    password: options.password,
    terminate,
  };
};

export const makeOpenCodeAdapter = (options: OpenCodeAdapterOptions = {}): HarnessAdapter => {
  const credentialLock = options.credentialLock ?? makeCredentialLock();
  const requestTimeoutMillis = options.requestTimeoutMillis ?? 20_000;
  const promptTimeoutMillis = options.promptTimeoutMillis ?? defaultPromptTimeoutMillis;
  const v2SilentStreamTimeoutMillis =
    options.v2SilentStreamTimeoutMillis ?? defaultOpenCode2SilentStreamTimeoutMillis;
  const spawnServer = options.spawnServer ?? defaultSpawnOpenCodeServer;
  const v2Pool = createOpenCode2ServerPool({
    ...(options.spawnServer !== undefined
      ? {
          spawnProcess: (spawnOpts) =>
            options.spawnServer!({
              runId: spawnOpts.runId,
              binaryPath: spawnOpts.binaryPath,
              generation: "v2",
              cwd: spawnOpts.cwd,
              configDir: spawnOpts.configDir,
              password: spawnOpts.password,
              configContent: spawnOpts.configContent,
              processHost: spawnOpts.processHost,
              signal: spawnOpts.signal,
            }),
        }
      : {}),
    ...(options.v2IdleCloseMillis !== undefined
      ? { idleCloseMillis: options.v2IdleCloseMillis }
      : {}),
  });
  const probeTracker = createProbeTracker();
  const accountTracker = makeAccountSessionTracker();
  const activeRuns = new Set<ActiveOpenCodeRun>();
  let disposeEpoch = 0;

  let invalidationEpoch = 0;
  let cachedReady:
    | {
        readonly capability: RunnerProviderCapability;
        readonly generation: "v1" | "v2";
        readonly variantsByModel: ReadonlyMap<string, ReadonlyArray<string>>;
        readonly expiresAt: number;
      }
    | undefined;

  const invalidateCache = () => {
    invalidationEpoch += 1;
    cachedReady = undefined;
  };

  const probeOpenCodeCapability = async (probeOptions?: {
    readonly useCache?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly capability: RunnerProviderCapability;
    readonly generation: "v1" | "v2" | null;
    readonly variantsByModel: ReadonlyMap<string, ReadonlyArray<string>>;
  }> => {
    if (
      probeOptions?.useCache === true &&
      cachedReady !== undefined &&
      Date.now() < cachedReady.expiresAt
    ) {
      return {
        capability: cachedReady.capability,
        generation: cachedReady.generation,
        variantsByModel: cachedReady.variantsByModel,
      };
    }

    const startEpoch = invalidationEpoch;
    const deps = options.discoveryDeps ?? {};
    const baseEnv = deps.baseEnv ?? process.env;
    const explicitHome =
      typeof baseEnv.HOME === "string" && baseEnv.HOME.trim().length > 0 ? baseEnv.HOME : undefined;
    const resolvedPath = deps.resolvedPath
      ? deps.resolvedPath()
      : await resolveFinderSafePathAsync({
          ...(baseEnv.PATH !== undefined ? { currentPath: baseEnv.PATH } : {}),
          ...(explicitHome !== undefined ? { home: explicitHome } : {}),
          ...(baseEnv.SHELL !== undefined ? { shell: baseEnv.SHELL } : {}),
        });
    const binarySpec = {
      binaryName: "opencode",
      extraCandidates: opencodeExtraBinaryCandidates,
    };
    const candidates = deps.findBinary
      ? (() => {
          const found = deps.findBinary(
            {
              provider: "opencode",
              binaryName: "opencode",
              minimumVersion: opencodeMinimumVersion,
              installCommand: vendorInstallCommands.opencode,
              authCommand: "opencode auth login",
              configDirEnvKey: opencodeConfigDirEnvKey,
              fallbackModels: opencodeFallbackModels,
              extraCandidates: opencodeExtraBinaryCandidates,
              probeAuth: async () => ({
                signedIn: false,
                detail: "Configure a provider with `opencode auth login`.",
              }),
            },
            resolvedPath,
          );
          return found !== null ? [found] : [];
        })()
      : findCliBinaries(binarySpec, resolvedPath, explicitHome ?? homedir());

    const requestedConfigDir = resolveConfigDir(options.configDir, undefined);
    if (candidates.length === 0) {
      return {
        capability: buildOpenCodeCapability({
          status: "not_installed",
          binaryPath: null,
          version: null,
          configDir: requestedConfigDir,
          detail: "opencode CLI was not found on PATH.",
        }),
        generation: null,
        variantsByModel: new Map(),
      };
    }

    const probeEnv = buildProviderChildEnv({
      provider: "opencode",
      configDirEnvKey: opencodeConfigDirEnvKey,
      configDir: requestedConfigDir,
      baseEnv,
      resolvedPath,
    });
    const execProbe = deps.execProbe ?? defaultExecProbe;
    // Prefer the first candidate on PATH that meets `opencodeMinimumVersion`;
    // fall through to later PATH entries / `~/.opencode/bin` when shadowed by
    // an outdated install.
    let selectedBinaryPath: string | null = null;
    let classified: ReturnType<typeof classifyOpenCodeCliVersion> = null;
    for (const candidate of candidates) {
      if (probeOptions?.signal?.aborted === true) {
        break;
      }
      const versionResult = await execProbe(candidate, ["--version"], {
        env: probeEnv,
        timeoutMillis: deps.probeTimeoutMillis ?? 5_000,
        ...(probeOptions?.signal !== undefined ? { signal: probeOptions.signal } : {}),
        tracker: probeTracker,
      });
      const candidateClassified =
        versionResult.timedOut || versionResult.exitCode !== 0
          ? null
          : classifyOpenCodeCliVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
      if (candidateClassified !== null) {
        selectedBinaryPath = candidate;
        classified = candidateClassified;
        break;
      }
    }

    if (selectedBinaryPath === null || classified === null) {
      return {
        capability: buildOpenCodeCapability({
          status: "unsupported_version",
          binaryPath: candidates[0] ?? null,
          version: null,
          configDir: requestedConfigDir,
          detail: `Could not determine opencode CLI version (requires >= ${opencodeMinimumVersion}).`,
        }),
        generation: null,
        variantsByModel: new Map(),
      };
    }
    const binaryPath = selectedBinaryPath;

    const resolvedConfigDir = resolveConfigDir(
      requestedConfigDir,
      baseEnv[opencodeConfigDirEnvKey],
    );
    const probeTimeoutMillis = deps.modelProbeTimeoutMillis ?? opencodeDiscoveryTimeoutMillis;
    const signalOption = probeOptions?.signal !== undefined ? { signal: probeOptions.signal } : {};
    let inventory: OpenCodeDiscoveredInventory | null = null;
    if (classified.generation === "v2") {
      if (options.probeV2Inventory !== undefined) {
        inventory = await options.probeV2Inventory({
          binaryPath,
          env: probeEnv,
          timeoutMillis: probeTimeoutMillis,
          tracker: probeTracker,
          ...signalOption,
        });
      } else {
        const currentGen = credentialLock.generationOf({
          provider: "opencode",
          configDir: resolvedConfigDir,
        });
        const warmClient = v2Pool.peekClient({
          binaryPath,
          configDir: resolvedConfigDir,
          credentialGeneration: currentGen,
        });
        if (warmClient !== null) {
          inventory = await loadOpenCode2Inventory(warmClient, {
            timeoutMillis: probeTimeoutMillis,
            ...signalOption,
          });
        }
        if (inventory === null && !probeOptions?.signal?.aborted) {
          inventory = await probeOpenCode2Inventory({
            binaryPath,
            env: probeEnv,
            timeoutMillis: probeTimeoutMillis,
            tracker: probeTracker,
            ...signalOption,
          });
        }
      }
    } else {
      const v1Runner = options.probeV1Inventory ?? defaultProbeV1Inventory;
      inventory = await v1Runner({
        binaryPath,
        env: probeEnv,
        timeoutMillis: probeTimeoutMillis,
        tracker: probeTracker,
        ...signalOption,
      });
    }

    if (inventory === null || !inventory.authenticated) {
      return {
        capability: buildOpenCodeCapability({
          status: "signed_out",
          binaryPath,
          version: classified.version,
          configDir: resolvedConfigDir,
          detail: "Configure a provider in OpenCode with `opencode auth login`.",
        }),
        generation: classified.generation,
        variantsByModel: new Map(),
      };
    }

    const capability = buildOpenCodeCapability({
      status: "ready",
      binaryPath,
      version: classified.version,
      configDir: resolvedConfigDir,
      detail: "OpenCode is ready.",
      modelInfos: inventory.models,
    });

    if (startEpoch === invalidationEpoch) {
      cachedReady = {
        capability,
        generation: classified.generation,
        variantsByModel: inventory.variantsByModel,
        expiresAt: Date.now() + defaultReadyCacheTtlMillis,
      };
    }

    return {
      capability,
      generation: classified.generation,
      variantsByModel: inventory.variantsByModel,
    };
  };

  return {
    kind: "local_cli",
    provider: "opencode",
    descriptor: opencodeDescriptor,

    probeCapability: async (): Promise<RunnerProviderCapability> =>
      (await probeOpenCodeCapability({ useCache: false })).capability,

    runSetupStep: (step, abortSignal, _browser, update) => {
      const cli = {
        provider: "opencode" as const,
        cliLabel: "OpenCode CLI",
        installerLabel: "OpenCode's installer",
        configDirEnvKey: opencodeConfigDirEnvKey,
        configDir: options.configDir ?? null,
        probe: async (signal: AbortSignal) => {
          invalidateCache();
          return (await probeOpenCodeCapability({ useCache: false, signal })).capability;
        },
        tracker: probeTracker,
        ...(options.discoveryDeps !== undefined ? { discoveryDeps: options.discoveryDeps } : {}),
      };
      switch (step) {
        case "install":
          return installVendorCli(cli, abortSignal);
        case "update":
          return updateVendorCli(cli, update, abortSignal);
        case "sign_in":
          return Promise.resolve(unsupportedSetupStep("opencode auth login"));
        case "sign_out":
          return Promise.resolve(unsupportedSetupStep("opencode auth logout"));
      }
      return step satisfies never;
    },

    retireSessions: async ({ configDir, credentialGeneration }) => {
      await credentialLock.withWriteLock(
        { provider: "opencode", configDir },
        async (nextGeneration) => {
          invalidateCache();
          const targetCanonical = canonicalizeConfigDir(configDir);
          accountTracker.markRetired(targetCanonical, nextGeneration);
          const matchingRuns = Array.from(activeRuns).filter(
            (run) =>
              run.canonicalConfigDir === targetCanonical &&
              run.credentialGeneration < nextGeneration,
          );
          await Promise.all([
            ...matchingRuns.map((run) => run.retire()),
            v2Pool.retireMatching({
              canonicalConfigDir: targetCanonical,
              beforeGeneration: nextGeneration,
              turnsEnded: allTurnsEnded(matchingRuns),
            }),
          ]);
        },
        credentialGeneration,
      );
    },

    dispose: (graceMillis) => {
      disposeEpoch += 1;
      probeTracker.terminateAll();
      invalidateCache();
      const runsToStop = Array.from(activeRuns);
      activeRuns.clear();
      for (const run of runsToStop) {
        run.dispose(graceMillis);
      }
      // A server that doesn't answer must not hold up a quit, so it keeps part of the time to end.
      const wholeGrace = graceMillis ?? defaultKillGraceMillis;
      const forTurns = Math.floor(wholeGrace * shareForInterrupts);
      void v2Pool.dispose(
        wholeGrace - forTurns,
        awaitWithDeadline(allTurnsEnded(runsToStop), forTurns),
      );
    },

    startRun: async (givenInput: AdapterRunInput): Promise<AdapterRunHandle> => {
      let gateway: RunGateway | undefined;
      const gatewayName = newGatewayName();
      const turnClock = makeTurnClock(promptTimeoutMillis);
      const input: AdapterRunInput = {
        ...givenInput,
        emitter: withPlainGateway(givenInput.emitter, gatewayName, () => gateway?.token),
      };
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const startDisposeEpoch = disposeEpoch;
      const baseEnv = options.discoveryDeps?.baseEnv ?? process.env;
      const initialConfigDir = resolveConfigDir(
        options.configDir,
        baseEnv[opencodeConfigDirEnvKey],
      );
      const initialCanonicalConfigDir = canonicalizeConfigDir(initialConfigDir);
      const startGeneration = credentialLock.generationOf({
        provider: "opencode",
        configDir: initialConfigDir,
      });

      const probed = await probeOpenCodeCapability({ useCache: true, signal: input.abortSignal });
      const { capability, variantsByModel } = probed;
      const runGeneration: "v1" | "v2" = probed.generation === "v2" ? "v2" : "v1";
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (startDisposeEpoch !== disposeEpoch) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "opencode_adapter_disposed",
          errorMessage: "OpenCode runner stopped.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (capability.status !== "ready" || capability.binaryPath === null) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: `provider_${capability.status}`,
          errorMessage:
            capability.detail ??
            "OpenCode CLI is not ready. Check that `opencode` is installed and configured.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (refuseUnheldRun(input, capability)) {
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (
        canonicalizeConfigDir(capability.configDir) !== initialCanonicalConfigDir ||
        credentialLock.generationOf({ provider: "opencode", configDir: capability.configDir }) !==
          startGeneration
      ) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "opencode_session_retired",
          errorMessage: "OpenCode configuration changed before the turn could start.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const binaryPath = capability.binaryPath;
      const opencodeConfigDir = capability.configDir;
      const canonicalConfigDir = canonicalizeConfigDir(opencodeConfigDir);
      const reconciled = await accountTracker.reconcileRun({
        credentialLock,
        provider: "opencode",
        configDir: opencodeConfigDir,
        canonicalConfigDir,
        startGeneration,
        observedFingerprint: null,
        nativeSessionRef: input.nativeSessionRef,
        sessionCredentialGeneration: input.sessionCredentialGeneration ?? null,
        onAccountSwitch: async (nextGeneration) => {
          const matchingRuns = Array.from(activeRuns).filter(
            (run) =>
              run.canonicalConfigDir === canonicalConfigDir &&
              run.credentialGeneration < nextGeneration,
          );
          await Promise.all(matchingRuns.map((run) => run.retire()));
        },
      });
      if (reconciled.retired) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "opencode_session_retired",
          errorMessage: "OpenCode session was retired before the turn could start.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const runCredentialGeneration = reconciled.runCredentialGeneration;
      const cancelController = new AbortController();
      const sseController = new AbortController();
      let userCancelled = false;
      let retiredByCredentials = false;
      let disposedByAdapter = false;
      let disposeGraceMillis: number | undefined;
      let serverHandle: SpawnedOpenCodeServer | undefined;
      let borrowedV2Server: BorrowedOpenCode2Server | undefined;
      let v2McpSetupPromise: Promise<void> | undefined;
      const v2McpRemovals: Array<RemoveOpenCode2Mcp> = [];
      let v2ResourcesCleanupPromise: Promise<void> | undefined;
      let v2TurnReachedTerminalEvent = false;
      let activeSessionId: string | undefined;
      let docMcpServer: StudioDocumentMcpHttpServerHandle | undefined;
      let withoutOwnSetup: OpenCodeWithoutOwnSetup | undefined;
      let cancelPromise: Promise<void> | undefined;
      let terminalEmitted = false;
      let abortRequest: Promise<void> | undefined;
      let turnCompleted = false;

      const isUserCancelled = () => userCancelled || input.abortSignal.aborted;

      const emitTerminalOnce = (info: {
        readonly status: "completed" | "cancelled" | "failed";
        readonly errorCode?: string;
        readonly errorMessage?: string;
        readonly limit?: RunProviderLimit | null;
      }) => {
        if (terminalEmitted) {
          return;
        }
        terminalEmitted = true;
        turnCompleted = info.status === "completed";
        if (info.status === "failed") {
          invalidateCache();
        }
        input.emitter.emitTerminal(info);
      };

      const emitAbortedTerminal = (retiredDetail: string) => {
        emitTerminalOnce(
          isUserCancelled()
            ? { status: "cancelled" }
            : retiredByCredentials
              ? {
                  status: "failed",
                  errorCode: "opencode_session_retired",
                  errorMessage: retiredDetail,
                }
              : {
                  status: "failed",
                  errorCode: "opencode_adapter_disposed",
                  errorMessage: "OpenCode runner stopped.",
                },
        );
      };

      /**
       * Asks OpenCode once to end the turn. Whoever is about to end the server waits for that
       * one request: a command runs in a process group of its own, which only OpenCode ends, so
       * it would go on for good once the server is gone.
       */
      const sendBestEffortAbort = (): Promise<void> => {
        if (abortRequest !== undefined || activeSessionId === undefined) {
          return abortRequest ?? Promise.resolve();
        }
        if (runGeneration === "v2") {
          if (borrowedV2Server === undefined) {
            return Promise.resolve();
          }
          abortRequest = runOpenCode2Effect(
            borrowedV2Server.client.session.interrupt({
              sessionID: decodeV2SessionId(activeSessionId),
            }),
            { timeoutMillis: 1_500 },
          ).then(ignoreAnswer, ignoreAnswer);
          return abortRequest;
        }
        if (serverHandle === undefined) {
          return Promise.resolve();
        }
        abortRequest = fetchOpenCodeJson({
          baseUrl: serverHandle.baseUrl,
          pathname: `/session/${encodeURIComponent(activeSessionId)}/abort`,
          method: "POST",
          password: serverHandle.password,
          directory: input.workDir,
          timeoutMillis: 1_500,
        }).then(ignoreAnswer, ignoreAnswer);
        return abortRequest;
      };

      const closeMcpServers = async (): Promise<void> => {
        await Promise.allSettled([docMcpServer?.close(), gateway?.close()]);
      };

      const goOnWithoutApps = async (): Promise<void> => {
        const unreachable = gateway;
        gateway = undefined;
        tellAppsUnavailable(input, "OpenCode");
        await unreachable?.close().catch(() => undefined);
      };

      /**
       * Serialized, once-only teardown for OpenCode 2.x resources: waits for any
       * in-flight MCP setup to settle, then strictly removes the run's MCP servers BEFORE
       * releasing the shared server borrow so
       * a subsequent run in the same directory can never inherit a stale registration or
       * have its MCP deleted by a late `mcp.remove`.
       */
      const cleanupV2Resources = (): Promise<void> => {
        if (v2ResourcesCleanupPromise !== undefined) {
          return v2ResourcesCleanupPromise;
        }
        // If neither a server borrow nor MCP setup has started yet, close the local
        // MCP HTTP servers if present without caching an empty cleanup promise
        // so `done`'s `finally` still releases any borrow that resolves later.
        if (
          borrowedV2Server === undefined &&
          v2McpSetupPromise === undefined &&
          v2McpRemovals.length === 0
        ) {
          return closeMcpServers();
        }
        v2ResourcesCleanupPromise = (async () => {
          const setupInFlight = v2McpSetupPromise;
          if (setupInFlight !== undefined) {
            await setupInFlight.catch(() => undefined);
          }
          const borrowed = borrowedV2Server;
          borrowedV2Server = undefined;
          const removed = await Promise.all(v2McpRemovals.map((remove) => remove()));
          await closeMcpServers();
          await borrowed?.release({ isClean: !removed.includes(false) }).catch(() => undefined);
        })();
        return v2ResourcesCleanupPromise;
      };

      const shutdownRun = async (graceMillis?: number) => {
        await sendBestEffortAbort();
        if (!sseController.signal.aborted) {
          sseController.abort("shutdown");
        }
        if (runGeneration === "v2") {
          await cleanupV2Resources();
        } else {
          void closeMcpServers();
          await serverHandle?.terminate(graceMillis).catch(() => undefined);
        }
      };

      const cancel = (): Promise<void> => {
        if (cancelPromise !== undefined) {
          return cancelPromise;
        }
        userCancelled = true;
        if (!cancelController.signal.aborted) {
          cancelController.abort("cancelled");
        }
        cancelPromise = shutdownRun();
        return cancelPromise;
      };

      const onOuterAbort = () => {
        void cancel();
      };
      if (input.abortSignal.aborted) {
        onOuterAbort();
      } else {
        input.abortSignal.addEventListener("abort", onOuterAbort, { once: true });
      }

      const done = (async () => {
        let activeRunEntry: ActiveOpenCodeRun | undefined;
        try {
          const setup = await credentialLock.withReadLock(
            { provider: "opencode", configDir: opencodeConfigDir },
            async (gen) => {
              if (isUserCancelled() || startDisposeEpoch !== disposeEpoch) {
                return null;
              }
              if (gen !== runCredentialGeneration) {
                retiredByCredentials = true;
                return null;
              }
              input.emitter.emitStarted();
              const entry: ActiveOpenCodeRun = {
                canonicalConfigDir,
                credentialGeneration: gen,
                endTurn: sendBestEffortAbort,
                retire: async () => {
                  retiredByCredentials = true;
                  if (!cancelController.signal.aborted) {
                    cancelController.abort("sessions_retired");
                  }
                  await shutdownRun();
                },
                dispose: (graceMillis) => {
                  disposedByAdapter = true;
                  disposeGraceMillis = graceMillis;
                  if (!cancelController.signal.aborted) {
                    cancelController.abort("adapter_disposed");
                  }
                  void shutdownRun(graceMillis);
                },
              };
              activeRunEntry = entry;
              activeRuns.add(entry);
              return { expectedGen: gen };
            },
          );

          if (setup === null || isUserCancelled() || cancelController.signal.aborted) {
            emitAbortedTerminal("OpenCode credentials changed before the turn could start.");
            return;
          }

          if (hasStudioTools(input)) {
            docMcpServer = await startStudioDocumentMcpHttpServer(input, cancelController.signal);
          }
          gateway = await startRunGateway(input, gatewayName, turnClock, cancelController.signal);

          const parsedModel = parseOpenCodeModelSlug(input.target.model);
          const modelSlug =
            parsedModel !== null ? `${parsedModel.providerID}/${parsedModel.modelID}` : null;
          const advertisedVariants =
            modelSlug !== null
              ? (variantsByModel.get(modelSlug) ??
                capability.modelInfos
                  ?.find((m) => m.id === modelSlug)
                  ?.options?.find((o) => o.id === "variant")
                  ?.values.map((v) => v.id))
              : undefined;
          const resolvedVariant =
            modelSlug !== null
              ? resolveOpenCodeTurnVariant({
                  requestedExtra: input.target.options.extra,
                  requestedEffort: input.target.options.reasoningEffort,
                  advertisedVariants,
                })
              : undefined;

          if (runGeneration === "v2") {
            const studioMcpActive = docMcpServer !== undefined;
            const v2Server = await v2Pool.borrow({
              runId: input.runId,
              binaryPath,
              configDir: opencodeConfigDir,
              credentialGeneration: runCredentialGeneration,
              workDir: input.workDir,
              needsOwnMcp: studioMcpActive || gateway !== undefined,
              processHost: input.processHost,
              signal: cancelController.signal,
              requestTimeoutMillis,
            });
            borrowedV2Server = v2Server;

            if (cancelController.signal.aborted || startDisposeEpoch !== disposeEpoch) {
              emitAbortedTerminal("OpenCode stopped before server health check.");
              return;
            }

            if (docMcpServer !== undefined || gateway !== undefined) {
              const attach = {
                client: v2Server.client,
                directory: path.resolve(input.workDir),
                onAdding: (remove: RemoveOpenCode2Mcp) => {
                  v2McpRemovals.push(remove);
                },
                signal: cancelController.signal,
                timeoutMillis: requestTimeoutMillis,
              };
              const setupPromise = (async () => {
                if (docMcpServer !== undefined) {
                  await attachOpenCode2Mcp({
                    ...attach,
                    server: docMcpServer.mcpServerConfig,
                    label: "Studio Document MCP",
                  });
                }
                if (gateway !== undefined) {
                  await attachOpenCode2Mcp({
                    ...attach,
                    server: gateway.mcpServerConfig,
                    label: "connected apps",
                    executionTimeoutMillis: longestTimerMillis,
                  }).catch(async (error: unknown) => {
                    if (cancelController.signal.aborted) throw error;
                    await goOnWithoutApps();
                  });
                }
              })();
              v2McpSetupPromise = setupPromise;
              try {
                await setupPromise;
              } finally {
                if (v2McpSetupPromise === setupPromise) {
                  v2McpSetupPromise = undefined;
                }
              }
            }

            const v2PermissionRules = buildOpenCode2PermissionRuleset(
              studioMcpActive ? openCodeStudioToolNames(input) : [],
            );
            const v2ModelRef =
              parsedModel !== null
                ? decodeV2ModelRef({
                    providerID: parsedModel.providerID,
                    id: parsedModel.modelID,
                    ...(resolvedVariant !== undefined ? { variant: resolvedVariant } : {}),
                  })
                : undefined;

            let sessionId: Session.ID | undefined;
            let resumedExisting = false;
            let existingModel:
              | { readonly providerID: string; readonly id: string; readonly variant?: string }
              | undefined;
            let fellBackToFreshSession = false;

            if (input.nativeSessionRef !== null && input.nativeSessionRef.trim().length > 0) {
              const candidateId = input.nativeSessionRef.trim();
              try {
                const existing = await runOpenCode2Effect(
                  v2Server.client.session.get({ sessionID: decodeV2SessionId(candidateId) }),
                  { signal: cancelController.signal, timeoutMillis: requestTimeoutMillis },
                );
                // OpenCode 2 sessions are global across directories; only resume if the
                // session's bound directory still matches this run's canonical `workDir`.
                if (
                  canonicalizeOpenCode2Path(existing.location.directory) ===
                  canonicalizeOpenCode2Path(input.workDir)
                ) {
                  sessionId = existing.id;
                  resumedExisting = true;
                  if (existing.model !== undefined) {
                    existingModel = {
                      providerID: existing.model.providerID,
                      id: existing.model.id,
                      ...(existing.model.variant !== undefined
                        ? { variant: existing.model.variant }
                        : {}),
                    };
                  }
                } else {
                  fellBackToFreshSession = true;
                }
              } catch {
                if (cancelController.signal.aborted) {
                  emitAbortedTerminal("OpenCode stopped while resuming session.");
                  return;
                }
                fellBackToFreshSession = true;
              }
            }

            if (sessionId === undefined) {
              const created = await runOpenCode2Effect(
                v2Server.client.session.create({
                  location: { directory: decodeV2AbsolutePath(path.resolve(input.workDir)) },
                  ...(v2ModelRef !== undefined ? { model: v2ModelRef } : {}),
                  permissions: v2PermissionRules,
                }),
                { signal: cancelController.signal, timeoutMillis: requestTimeoutMillis },
              );
              sessionId = created.id;
            } else if (resumedExisting) {
              await runOpenCode2Effect(
                v2Server.client.session.update({
                  sessionID: sessionId,
                  permissions: v2PermissionRules,
                }),
                { signal: cancelController.signal, timeoutMillis: requestTimeoutMillis },
              );
              if (
                v2ModelRef !== undefined &&
                (existingModel === undefined ||
                  existingModel.providerID !== v2ModelRef.providerID ||
                  existingModel.id !== v2ModelRef.id ||
                  existingModel.variant !== v2ModelRef.variant)
              ) {
                await runOpenCode2Effect(
                  v2Server.client.session.switchModel({
                    sessionID: sessionId,
                    model: v2ModelRef,
                  }),
                  { signal: cancelController.signal, timeoutMillis: requestTimeoutMillis },
                );
              }
            }

            const boundSessionId = sessionId;
            activeSessionId = boundSessionId;

            const boundValid = await credentialLock.withReadLock(
              { provider: "opencode", configDir: opencodeConfigDir },
              async (currentGen) => {
                if (
                  currentGen !== setup.expectedGen ||
                  retiredByCredentials ||
                  disposedByAdapter ||
                  isUserCancelled()
                ) {
                  return false;
                }
                const providerSessionId =
                  fellBackToFreshSession || input.providerSessionId === null
                    ? randomUUID()
                    : input.providerSessionId;
                input.emitter.emitProviderSessionBound({
                  providerSessionId,
                  nativeSessionRef: boundSessionId,
                  configDir: opencodeConfigDir,
                  accountFingerprint: null,
                  credentialGeneration: setup.expectedGen,
                });
                accountTracker.recordBoundSession({
                  canonicalConfigDir,
                  nativeSessionRef: boundSessionId,
                  credentialGeneration: setup.expectedGen,
                  accountFingerprint: null,
                });
                return true;
              },
            );
            if (!boundValid) {
              emitAbortedTerminal("OpenCode credentials changed before the turn could start.");
              return;
            }

            const v2StreamSignal = AbortSignal.any([cancelController.signal, sseController.signal]);
            const sseResponse = await openBoundedSseStream({
              url: `${v2Server.baseUrl}/api/event`,
              headers: {
                Authorization: buildOpenCodeBasicAuth(v2Server.password),
                Accept: "text/event-stream",
              },
              connectTimeoutMillis: requestTimeoutMillis,
              streamSignal: v2StreamSignal,
            });
            if (!sseResponse.ok || sseResponse.body === null) {
              throw new Error(`OpenCode 2.x SSE stream failed (${sseResponse.status}).`);
            }

            const proseEmitter = withParagraphBreaks(input.emitter);
            const streamState = createOpenCode2StreamState(boundSessionId);
            const handledPermissions = new Set<string>();
            let acceptingTurnEvents = false;
            let resolveTurn: ((outcome: "ended" | "stream_closed") => void) | undefined;
            const turnOutcomePromise = new Promise<"ended" | "stream_closed">((resolve) => {
              resolveTurn = resolve;
            });

            const sseTask = consumeOpenCode2SseStream({
              body: sseResponse.body,
              signal: v2StreamSignal,
              silentTimeoutMillis: v2SilentStreamTimeoutMillis,
              onEvent: (event) => {
                if (!acceptingTurnEvents || cancelController.signal.aborted || isUserCancelled()) {
                  return;
                }
                if (event.type === "permission.asked") {
                  const permReq = parseOpenCode2PermissionRequest(event.data);
                  if (
                    permReq !== null &&
                    (permReq.sessionID === boundSessionId ||
                      namesOpenCodeGateway(permReq, gateway)) &&
                    !handledPermissions.has(permReq.id)
                  ) {
                    handledPermissions.add(permReq.id);
                    void (async () => {
                      const decision = await evaluateOpenCodePermissionRequest({
                        input,
                        signal: cancelController.signal,
                        request: permReq,
                        studioMcpActive,
                        gateway,
                      }).catch((): "reject" => "reject");
                      // Passing a message on reject lets OpenCode recover instead of
                      // aborting the entire turn.
                      const parsedPermId = decodeV2PermissionIdOption(permReq.id);
                      if (Option.isNone(parsedPermId)) {
                        streamState.turnErrorMessage =
                          "Received an invalid permission request ID from OpenCode 2.x.";
                        resolveTurn?.("ended");
                        return;
                      }
                      const sendReply = () =>
                        runOpenCode2Effect(
                          v2Server.client.permission.reply({
                            sessionID: decodeV2SessionId(permReq.sessionID),
                            requestID: parsedPermId.value,
                            decision,
                            ...(decision === "reject"
                              ? {
                                  message:
                                    input.target.options.permissionMode === "full_access"
                                      ? readOnlyFolderNote
                                      : "Denied by Zeke Studio policy or user.",
                                }
                              : {}),
                          }),
                          {
                            signal: cancelController.signal,
                            timeoutMillis: requestTimeoutMillis,
                          },
                        );
                      let delivered = false;
                      for (let attempt = 0; attempt < 2; attempt += 1) {
                        try {
                          await sendReply();
                          delivered = true;
                          break;
                        } catch {
                          // Retry once on transient transport failure.
                        }
                        if (cancelController.signal.aborted) {
                          return;
                        }
                      }
                      if (!delivered && !cancelController.signal.aborted) {
                        streamState.turnErrorMessage =
                          "Failed to deliver permission reply to OpenCode 2.x.";
                        resolveTurn?.("ended");
                      }
                    })();
                  }
                  return;
                }
                if (event.type === "form.created") {
                  const form = isRecord(event.data.form) ? event.data.form : null;
                  const formId = form !== null && typeof form.id === "string" ? form.id.trim() : "";
                  const formSession =
                    form !== null && typeof form.sessionID === "string"
                      ? form.sessionID.trim()
                      : "";
                  const parsedFormId =
                    formId.length > 0 ? decodeV2FormIdOption(formId) : Option.none();
                  if (Option.isSome(parsedFormId) && formSession === boundSessionId) {
                    void runOpenCode2Effect(
                      v2Server.client.session.form.cancel({
                        sessionID: boundSessionId,
                        formID: parsedFormId.value,
                        message:
                          "Interactive forms are not supported in Studio; please ask the user directly in your message instead.",
                      }),
                      { signal: cancelController.signal, timeoutMillis: requestTimeoutMillis },
                    ).catch(() => undefined);
                  }
                  return;
                }
                const { turnEnded, needsAbort } = handleOpenCode2SseEvent(
                  proseEmitter,
                  event,
                  streamState,
                );
                if (turnEnded) {
                  v2TurnReachedTerminalEvent = needsAbort !== true;
                  resolveTurn?.("ended");
                }
              },
            })
              .then(() => resolveTurn?.("stream_closed"))
              .catch((streamErr: unknown) => {
                if (streamErr instanceof OpenCode2SilentStreamError) {
                  streamState.turnErrorMessage = streamErr.message;
                  resolveTurn?.("ended");
                  return;
                }
                resolveTurn?.("stream_closed");
              });
            void sseTask;

            const effectivePrompt = resolveEffectivePrompt(input, fellBackToFreshSession);
            acceptingTurnEvents = true;
            input.emitter.emitPromptHandedOver();
            await runOpenCode2Effect(
              v2Server.client.session.prompt({
                sessionID: boundSessionId,
                text: effectivePrompt,
              }),
              { signal: cancelController.signal, timeoutMillis: requestTimeoutMillis },
            );

            const outcome = await Promise.race([
              turnOutcomePromise,
              new Promise<"aborted">((resolve) => {
                if (cancelController.signal.aborted) {
                  resolve("aborted");
                  return;
                }
                cancelController.signal.addEventListener("abort", () => resolve("aborted"), {
                  once: true,
                });
              }),
              turnClock.start(),
            ]).finally(turnClock.stop);

            if (outcome === "aborted" || cancelController.signal.aborted) {
              emitAbortedTerminal("OpenCode stopped before completing the turn.");
              return;
            }
            if (streamState.interrupted) {
              if (isUserCancelled() || retiredByCredentials || disposedByAdapter) {
                emitAbortedTerminal("OpenCode stopped before completing the turn.");
              } else {
                emitTerminalOnce({
                  status: "failed",
                  errorCode: "opencode_provider_error",
                  errorMessage: "OpenCode 2.x interrupted the turn.",
                });
              }
              return;
            }
            if (outcome === "timeout") {
              emitTerminalOnce({
                status: "failed",
                errorCode: "opencode_timeout",
                errorMessage: "OpenCode timed out before finishing the turn.",
              });
              return;
            }
            if (streamState.turnErrorMessage !== null) {
              emitTerminalOnce({
                status: "failed",
                errorCode: "opencode_provider_error",
                errorMessage: streamState.turnErrorMessage,
                limit: streamState.turnLimit,
              });
              return;
            }
            if (outcome === "stream_closed") {
              emitTerminalOnce({
                status: "failed",
                errorCode: "opencode_unexpected_exit",
                errorMessage: "OpenCode 2.x event stream closed before completing the turn.",
              });
              return;
            }
            emitTerminalOnce({ status: "completed" });
            return;
          }

          const password = randomBytes(32).toString("hex");
          const configContent = buildOpenCodeConfigContent({
            ...(docMcpServer !== undefined
              ? { docMcpServer, studioToolNames: openCodeStudioToolNames(input) }
              : {}),
            readOnly: input.readOnly === true,
            withoutOwnSetup: input.withoutOwnSetup === true,
          });

          if (input.readOnly === true || input.withoutOwnSetup === true) {
            withoutOwnSetup = await materializeOpenCodeWithoutOwnSetup({
              configDir: opencodeConfigDir,
              baseEnv,
            });
            const provider = parsedModel?.providerID;
            if (provider !== undefined && withoutOwnSetup.providersLeftOut.includes(provider)) {
              emitTerminalOnce({
                status: "failed",
                errorCode: unheldCodeOf(input),
                errorMessage: `The provider "${provider}" in OpenCode's settings runs code of its own, which this thread may not do.`,
              });
              return;
            }
          }

          serverHandle = await spawnServer({
            runId: input.runId,
            binaryPath,
            generation: runGeneration,
            cwd: input.workDir,
            configDir: opencodeConfigDir,
            password,
            configContent,
            ...(withoutOwnSetup !== undefined ? { envWithoutOwnSetup: withoutOwnSetup.env } : {}),
            processHost: input.processHost,
            signal: cancelController.signal,
          });

          if (cancelController.signal.aborted || startDisposeEpoch !== disposeEpoch) {
            emitAbortedTerminal("OpenCode stopped before server health check.");
            return;
          }

          const permissionRules = buildOpenCodePermissionRuleset(
            docMcpServer !== undefined ? openCodeStudioToolNames(input) : [],
            input.readOnly === true,
          );

          const health = await fetchOpenCodeJson({
            baseUrl: serverHandle.baseUrl,
            pathname: "/global/health",
            password: serverHandle.password,
            signal: cancelController.signal,
            timeoutMillis: requestTimeoutMillis,
          });
          if (!health.ok) {
            throw new Error(`OpenCode server health check failed (${health.status}).`);
          }

          if (withoutOwnSetup !== undefined) {
            const loaded = await fetchOpenCodeJson({
              baseUrl: serverHandle.baseUrl,
              pathname: "/config",
              password: serverHandle.password,
              directory: input.workDir,
              signal: cancelController.signal,
              timeoutMillis: requestTimeoutMillis,
            });
            const started = loaded.ok ? startedByOpenCode(loaded.data) : null;
            if (started === null || started.length > 0) {
              emitTerminalOnce({
                status: "failed",
                errorCode: unheldCodeOf(input),
                errorMessage:
                  started === null
                    ? "OpenCode didn't say which settings it uses, so Zeke can't keep it to what this thread may do."
                    : `OpenCode's settings from your company start things by themselves (${started.join(", ")}), which this thread may not do.`,
              });
              return;
            }
            const allowed =
              input.readOnly === true ? [] : allowedByOpenCode(loaded.data, configContent);
            if (allowed.length > 0) {
              emitTerminalOnce({
                status: "failed",
                errorCode: unheldCodeOf(input),
                errorMessage: `OpenCode's settings from your company let its agents do things without asking (${allowed.join(", ")}), which this thread may not do.`,
              });
              return;
            }
          }

          // Not in the config above: that is in OpenCode's environment, which the commands it
          // runs inherit, token and all.
          if (gateway !== undefined) {
            const { name, url, token } = gateway;
            const attached = await fetchOpenCodeJson({
              baseUrl: serverHandle.baseUrl,
              pathname: "/mcp",
              method: "POST",
              password: serverHandle.password,
              directory: input.workDir,
              body: {
                name,
                config: {
                  type: "remote",
                  url,
                  headers: { Authorization: `Bearer ${token}` },
                  oauth: false,
                  enabled: true,
                  timeout: longestTimerMillis,
                },
              },
              signal: cancelController.signal,
              timeoutMillis: requestTimeoutMillis,
            }).catch(() => null);
            if (cancelController.signal.aborted) {
              emitAbortedTerminal("OpenCode stopped before the turn could start.");
              return;
            }
            const status =
              attached?.ok === true && isRecord(attached.data) ? attached.data[name] : undefined;
            if (!isRecord(status) || status.status !== "connected") {
              await goOnWithoutApps();
            }
          }

          // Open or resume OpenCode 1.x session.
          let sessionId: string | undefined;
          let fellBackToFreshSession = false;

          if (input.nativeSessionRef !== null && input.nativeSessionRef.trim().length > 0) {
            const candidateId = input.nativeSessionRef.trim();
            try {
              const existing = await fetchOpenCodeJson({
                baseUrl: serverHandle.baseUrl,
                pathname: `/session/${encodeURIComponent(candidateId)}`,
                password: serverHandle.password,
                directory: input.workDir,
                signal: cancelController.signal,
                timeoutMillis: requestTimeoutMillis,
              });
              if (existing.ok && isRecord(existing.data) && typeof existing.data.id === "string") {
                sessionId = existing.data.id;
              } else {
                fellBackToFreshSession = true;
              }
            } catch {
              if (cancelController.signal.aborted) {
                emitAbortedTerminal("OpenCode stopped while resuming session.");
                return;
              }
              fellBackToFreshSession = true;
            }
          }

          if (sessionId === undefined) {
            const created = await fetchOpenCodeJson({
              baseUrl: serverHandle.baseUrl,
              pathname: "/session",
              method: "POST",
              password: serverHandle.password,
              directory: input.workDir,
              body: { permission: permissionRules },
              signal: cancelController.signal,
              timeoutMillis: requestTimeoutMillis,
            });
            if (
              !created.ok ||
              !isRecord(created.data) ||
              typeof created.data.id !== "string" ||
              created.data.id.trim().length === 0
            ) {
              throw new Error(`OpenCode could not create session (${created.status}).`);
            }
            sessionId = created.data.id.trim();
          }

          activeSessionId = sessionId;

          const boundValid = await credentialLock.withReadLock(
            { provider: "opencode", configDir: opencodeConfigDir },
            async (currentGen) => {
              if (
                currentGen !== setup.expectedGen ||
                retiredByCredentials ||
                disposedByAdapter ||
                isUserCancelled()
              ) {
                return false;
              }
              const providerSessionId =
                fellBackToFreshSession || input.providerSessionId === null
                  ? randomUUID()
                  : input.providerSessionId;
              input.emitter.emitProviderSessionBound({
                providerSessionId,
                nativeSessionRef: sessionId,
                configDir: opencodeConfigDir,
                accountFingerprint: null,
                credentialGeneration: setup.expectedGen,
              });
              accountTracker.recordBoundSession({
                canonicalConfigDir,
                nativeSessionRef: sessionId,
                credentialGeneration: setup.expectedGen,
                accountFingerprint: null,
              });
              return true;
            },
          );
          if (!boundValid) {
            emitAbortedTerminal("OpenCode credentials changed before the turn could start.");
            return;
          }

          // Connect SSE stream BEFORE submitting prompt_async so early deltas & permissions are never missed.
          const v1StreamSignal = AbortSignal.any([cancelController.signal, sseController.signal]);
          const sseResponse = await openBoundedSseStream({
            url: `${serverHandle.baseUrl}/event`,
            headers: {
              Authorization: buildOpenCodeBasicAuth(serverHandle.password),
              Accept: "text/event-stream",
              "x-opencode-directory": encodeURIComponent(input.workDir),
            },
            connectTimeoutMillis: requestTimeoutMillis,
            streamSignal: v1StreamSignal,
          });
          if (!sseResponse.ok || sseResponse.body === null) {
            throw new Error(`OpenCode SSE stream failed (${sseResponse.status}).`);
          }

          const proseEmitter = withParagraphBreaks(input.emitter);
          const streamState = createOpenCodeStreamState(sessionId);
          const handledPermissions = new Set<string>();
          let acceptingTurnEvents = false;
          let resolveTurn: ((outcome: "ended" | "stream_closed") => void) | undefined;
          const turnOutcomePromise = new Promise<"ended" | "stream_closed">((resolve) => {
            resolveTurn = resolve;
          });

          const sseTask = consumeOpenCodeSseStream({
            body: sseResponse.body,
            signal: v1StreamSignal,
            onEvent: (event) => {
              if (!acceptingTurnEvents || cancelController.signal.aborted || isUserCancelled()) {
                return;
              }
              if (event.type === "permission.asked") {
                const permReq = parseOpenCodePermissionRequest(event.properties);
                if (
                  permReq !== null &&
                  (permReq.sessionID === sessionId || namesOpenCodeGateway(permReq, gateway)) &&
                  !handledPermissions.has(permReq.id)
                ) {
                  handledPermissions.add(permReq.id);
                  const srv = serverHandle;
                  if (srv !== undefined) {
                    void (async () => {
                      const reply = await evaluateOpenCodePermissionRequest({
                        input,
                        signal: cancelController.signal,
                        request: permReq,
                        studioMcpActive: docMcpServer !== undefined,
                        gateway,
                      }).catch((): "reject" => "reject");
                      const sendReply = () =>
                        fetchOpenCodeJson({
                          baseUrl: srv.baseUrl,
                          pathname: `/permission/${encodeURIComponent(permReq.id)}/reply`,
                          method: "POST",
                          password: srv.password,
                          directory: input.workDir,
                          // Without a message, OpenCode ends the whole turn on a refusal. Only
                          // Full access refuses for Zeke alone, with nobody there to go on.
                          body:
                            reply === "reject" &&
                            input.target.options.permissionMode === "full_access"
                              ? { reply, message: readOnlyFolderNote }
                              : { reply },
                          signal: cancelController.signal,
                          timeoutMillis: requestTimeoutMillis,
                        });
                      let delivered = false;
                      for (let attempt = 0; attempt < 2; attempt += 1) {
                        try {
                          const res = await sendReply();
                          if (res.ok) {
                            delivered = true;
                            break;
                          }
                        } catch {
                          // Retry once on transient transport failure.
                        }
                        if (cancelController.signal.aborted) {
                          return;
                        }
                      }
                      if (!delivered && !cancelController.signal.aborted) {
                        streamState.turnErrorMessage =
                          "Failed to deliver permission reply to OpenCode.";
                        resolveTurn?.("ended");
                      }
                    })();
                  }
                }
                return;
              }
              if (event.type === "question.asked") {
                const questionId =
                  typeof event.properties.id === "string" ? event.properties.id.trim() : "";
                const qSessionId =
                  typeof event.properties.sessionID === "string"
                    ? event.properties.sessionID.trim()
                    : "";
                if (
                  questionId.length > 0 &&
                  qSessionId === sessionId &&
                  serverHandle !== undefined
                ) {
                  void fetchOpenCodeJson({
                    baseUrl: serverHandle.baseUrl,
                    pathname: `/question/${encodeURIComponent(questionId)}/reject`,
                    method: "POST",
                    password: serverHandle.password,
                    directory: input.workDir,
                    signal: cancelController.signal,
                    timeoutMillis: requestTimeoutMillis,
                  }).catch(() => undefined);
                }
                return;
              }
              const { turnEnded } = handleOpenCodeSseEvent(proseEmitter, event, streamState);
              if (turnEnded) {
                resolveTurn?.("ended");
              }
            },
          })
            .then(() => resolveTurn?.("stream_closed"))
            .catch(() => resolveTurn?.("stream_closed"));
          void sseTask;

          // Submit prompt_async with model and reasoning variant when specified.
          const effectivePrompt = resolveEffectivePrompt(input, fellBackToFreshSession);

          acceptingTurnEvents = true;
          input.emitter.emitPromptHandedOver();
          const promptResp = await fetchOpenCodeJson({
            baseUrl: serverHandle.baseUrl,
            pathname: `/session/${encodeURIComponent(sessionId)}/prompt_async`,
            method: "POST",
            password: serverHandle.password,
            directory: input.workDir,
            body: {
              ...(parsedModel !== null ? { model: parsedModel } : {}),
              ...(resolvedVariant !== undefined ? { variant: resolvedVariant } : {}),
              parts: [{ type: "text", text: effectivePrompt }],
            },
            signal: cancelController.signal,
            timeoutMillis: requestTimeoutMillis,
          });
          if (!promptResp.ok) {
            throw new Error(`OpenCode prompt submission failed (${promptResp.status}).`);
          }

          const outcome = await Promise.race([
            turnOutcomePromise,
            new Promise<"aborted">((resolve) => {
              if (cancelController.signal.aborted) {
                resolve("aborted");
                return;
              }
              cancelController.signal.addEventListener("abort", () => resolve("aborted"), {
                once: true,
              });
            }),
            turnClock.start(),
          ]).finally(turnClock.stop);

          if (outcome === "aborted" || cancelController.signal.aborted) {
            emitAbortedTerminal("OpenCode stopped before completing the turn.");
            return;
          }
          if (outcome === "timeout") {
            emitTerminalOnce({
              status: "failed",
              errorCode: "opencode_timeout",
              errorMessage: "OpenCode timed out before finishing the turn.",
            });
            return;
          }
          if (streamState.turnErrorMessage !== null) {
            emitTerminalOnce({
              status: "failed",
              errorCode: "opencode_provider_error",
              errorMessage: streamState.turnErrorMessage,
              limit: streamState.turnLimit,
            });
            return;
          }
          if (outcome === "stream_closed") {
            emitTerminalOnce({
              status: "failed",
              errorCode: "opencode_unexpected_exit",
              errorMessage: "OpenCode event stream closed before completing the turn.",
            });
            return;
          }
          emitTerminalOnce({ status: "completed" });
        } catch (error) {
          if (cancelController.signal.aborted || isUserCancelled()) {
            emitAbortedTerminal("OpenCode stopped before completing the turn.");
            return;
          }
          const message =
            runGeneration === "v2"
              ? formatOpenCode2Error(error, "OpenCode 2.x run failed unexpectedly.")
              : error instanceof Error && error.message.trim().length > 0
                ? error.message.trim()
                : "OpenCode run failed unexpectedly.";
          emitTerminalOnce({
            status: "failed",
            errorCode: "opencode_runtime_error",
            errorMessage: message,
          });
        } finally {
          input.abortSignal.removeEventListener("abort", onOuterAbort);
          if (!sseController.signal.aborted) {
            sseController.abort("run_finished");
          }
          if (runGeneration === "v2") {
            // If the turn failed abnormally (timeout, silent stream, stream closed, or throw),
            // interrupt the session on the shared daemon before releasing our borrow so it
            // cannot keep executing tools unmonitored in the background.
            if (!v2TurnReachedTerminalEvent) {
              await sendBestEffortAbort();
            }
            await cleanupV2Resources();
          } else {
            if (!turnCompleted) {
              await sendBestEffortAbort();
            }
            await closeMcpServers();
            await serverHandle?.terminate(disposeGraceMillis).catch(() => undefined);
            await withoutOwnSetup?.cleanup();
          }
          // Until here, whoever ends the shared server has to wait for this turn.
          if (activeRunEntry !== undefined) {
            activeRuns.delete(activeRunEntry);
          }
          emitTerminalOnce({
            status: isUserCancelled() ? "cancelled" : "failed",
            ...(isUserCancelled()
              ? {}
              : {
                  errorCode: "opencode_unexpected_exit",
                  errorMessage: "OpenCode exited unexpectedly.",
                }),
          });
        }
      })();

      return { cancel, done };
    },
  };
};
