import type { RunnerModelInfo, RunnerProviderCapability } from "@zeke/shared";
import { studioProviderPermissionModes } from "@zeke/shared/studioState";
import { Effect } from "effect";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type {
  AdapterRunHandle,
  AdapterRunInput,
  HarnessAdapter,
  HarnessAdapterDescriptor,
} from "../HarnessAdapter.ts";
import { resolveFinderSafePathAsync } from "../pathResolver.ts";
import { pickProviderEnv, resolveConfigDir } from "../providerEnv.ts";
import {
  buildProviderChildEnv,
  isRecord,
  raceWithAbort,
  resolveEffectivePrompt,
} from "./adapterUtils.ts";
import { type CliDiscoveryDeps, defaultExecProbe, findCliBinary } from "./cliDiscovery.ts";
import {
  canonicalizeConfigDir,
  type CredentialLockService,
  makeAccountSessionTracker,
  makeCredentialLock,
} from "./credentialLock.ts";
import { getStudioDocumentToolSchemas } from "./documentOpsTools.ts";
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
  opencodeDiscoveryTimeoutMillis,
  opencodeMinimumVersion,
  type OpenCodeDiscoveredInventory,
  parseLoopbackOpenCodeServerUrl,
  parseOpenCodeModelSlug,
  parseOpenCodePermissionRequest,
  parseOpenCodeProvidersResponse,
  resolveOpenCodeVariant,
} from "./opencodeProtocol.ts";
import {
  buildOpenCode2Env,
  consumeOpenCode2SseStream,
  createOpenCode2StreamState,
  fetchOpenCode2Json,
  handleOpenCode2SseEvent,
  parseOpenCode2PermissionRequest,
  probeOpenCode2Inventory,
  verifyOpenCode2Info,
} from "./opencodeV2Protocol.ts";
import { withParagraphBreaks } from "./paragraphBreaks.ts";
import {
  startStudioDocumentMcpHttpServer,
  type StudioDocumentMcpHttpServerHandle,
} from "./studioDocumentMcpHttp.ts";

/**
 * OpenCode harness adapter speaking OpenCode 1.x's loopback HTTP + SSE API
 * (`opencode serve --hostname 127.0.0.1 --port 0`), with an explicit
 * `classifyOpenCodeCliVersion` generation seam (`v1` vs `v2`).
 *
 * Security & lifecycle invariants:
 * - Binds strictly to `127.0.0.1:0` with a fresh 256-bit per-instance
 *   `OPENCODE_SERVER_PASSWORD` (HTTP Basic Auth) and refuses non-loopback URLs.
 * - Injects Studio's loopback `StudioDocumentMcpHttpServer` via
 *   `OPENCODE_CONFIG_CONTENT` and enforces `protectedRoots` / `readOnlyRoots`
 *   in every permission mode via runner-mediated `"once"` / `"reject"` replies.
 * - Sends best-effort `POST /session/:id/abort` on cancel before full
 *   `ProcessHost` process-group teardown.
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
  installHint: "curl -fsSL https://opencode.ai/install | bash",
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
  }) => Promise<OpenCodeDiscoveredInventory | null>;
  readonly probeV2Inventory?: (options: {
    readonly binaryPath: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMillis: number;
    readonly tracker: ProbeTracker;
  }) => Promise<OpenCodeDiscoveredInventory | null>;
  readonly spawnServer?: (options: {
    readonly runId: string;
    readonly binaryPath: string;
    readonly generation: "v1" | "v2";
    readonly cwd: string;
    readonly configDir: string | null;
    readonly password: string;
    readonly configContent: string;
    readonly processHost: AdapterRunInput["processHost"];
    readonly signal: AbortSignal;
  }) => Promise<SpawnedOpenCodeServer>;
  readonly credentialLock?: CredentialLockService;
  readonly configDir?: string | null;
  readonly requestTimeoutMillis?: number;
  readonly promptTimeoutMillis?: number;
}

interface ActiveOpenCodeRun {
  readonly canonicalConfigDir: string;
  readonly credentialGeneration: number;
  readonly retire: () => Promise<void>;
  readonly dispose: (graceMillis?: number) => void;
}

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
    installCommand: "curl -fsSL https://opencode.ai/install | bash",
    detail: overrides.detail,
  };
};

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
}): Promise<OpenCodeDiscoveredInventory | null> => {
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

    const health = await fetchOpenCodeJson({
      baseUrl,
      pathname: "/global/health",
      password,
      timeoutMillis: remaining(),
    });
    if (!health.ok || !isRecord(health.data) || health.data.healthy !== true) {
      return null;
    }

    const providers = await fetchOpenCodeJson({
      baseUrl,
      pathname: "/provider",
      password,
      timeoutMillis: remaining(),
    });
    if (!providers.ok) {
      return null;
    }
    return parseOpenCodeProvidersResponse(providers.data);
  } catch {
    return null;
  } finally {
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
  const spawnServer = options.spawnServer ?? defaultSpawnOpenCodeServer;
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
    const binaryPath = deps.findBinary
      ? deps.findBinary(
          {
            provider: "opencode",
            binaryName: "opencode",
            minimumVersion: opencodeMinimumVersion,
            installCommand: "curl -fsSL https://opencode.ai/install | bash",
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
        )
      : findCliBinary(binarySpec, resolvedPath, explicitHome ?? homedir());

    const requestedConfigDir = resolveConfigDir(options.configDir, undefined);
    if (binaryPath === null) {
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
    const versionResult = await execProbe(binaryPath, ["--version"], {
      env: probeEnv,
      timeoutMillis: deps.probeTimeoutMillis ?? 5_000,
      tracker: probeTracker,
    });
    const classified =
      versionResult.timedOut || versionResult.exitCode !== 0
        ? null
        : classifyOpenCodeCliVersion(`${versionResult.stdout}\n${versionResult.stderr}`);

    if (classified === null) {
      return {
        capability: buildOpenCodeCapability({
          status: "unsupported_version",
          binaryPath,
          version: null,
          configDir: requestedConfigDir,
          detail: `Could not determine opencode CLI version (requires >= ${opencodeMinimumVersion}).`,
        }),
        generation: null,
        variantsByModel: new Map(),
      };
    }

    const inventoryRunner =
      classified.generation === "v2"
        ? (options.probeV2Inventory ?? probeOpenCode2Inventory)
        : (options.probeV1Inventory ?? defaultProbeV1Inventory);
    const inventory = await inventoryRunner({
      binaryPath,
      env: probeEnv,
      timeoutMillis: deps.modelProbeTimeoutMillis ?? opencodeDiscoveryTimeoutMillis,
      tracker: probeTracker,
    });
    const resolvedConfigDir = resolveConfigDir(
      requestedConfigDir,
      baseEnv[opencodeConfigDirEnvKey],
    );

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
          await Promise.all(matchingRuns.map((run) => run.retire()));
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
    },

    startRun: async (input: AdapterRunInput): Promise<AdapterRunHandle> => {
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

      const probed = await probeOpenCodeCapability({ useCache: true });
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
      let activeSessionId: string | undefined;
      let docMcpServer: StudioDocumentMcpHttpServerHandle | undefined;
      let cancelPromise: Promise<void> | undefined;
      let terminalEmitted = false;
      let abortRequestSent = false;

      const isUserCancelled = () => userCancelled || input.abortSignal.aborted;

      const emitTerminalOnce = (info: {
        readonly status: "completed" | "cancelled" | "failed";
        readonly errorCode?: string;
        readonly errorMessage?: string;
      }) => {
        if (terminalEmitted) {
          return;
        }
        terminalEmitted = true;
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

      const sendBestEffortAbort = async () => {
        if (abortRequestSent || serverHandle === undefined || activeSessionId === undefined) {
          return;
        }
        abortRequestSent = true;
        if (runGeneration === "v2") {
          await fetchOpenCode2Json({
            baseUrl: serverHandle.baseUrl,
            pathname: `/api/session/${encodeURIComponent(activeSessionId)}/interrupt`,
            method: "POST",
            password: serverHandle.password,
            timeoutMillis: 1_500,
          }).catch(() => undefined);
          return;
        }
        await fetchOpenCodeJson({
          baseUrl: serverHandle.baseUrl,
          pathname: `/session/${encodeURIComponent(activeSessionId)}/abort`,
          method: "POST",
          password: serverHandle.password,
          directory: input.workDir,
          timeoutMillis: 1_500,
        }).catch(() => undefined);
      };

      const shutdownRun = async (graceMillis?: number) => {
        await sendBestEffortAbort();
        if (!sseController.signal.aborted) {
          sseController.abort("shutdown");
        }
        void docMcpServer?.close().catch(() => undefined);
        await serverHandle?.terminate(graceMillis).catch(() => undefined);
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

          if (input.documentOps !== undefined) {
            docMcpServer = await startStudioDocumentMcpHttpServer(
              input.documentOps,
              getStudioDocumentToolSchemas(input),
              cancelController.signal,
            );
          }

          const password = randomBytes(32).toString("hex");
          const configContent = buildOpenCodeConfigContent(
            docMcpServer !== undefined ? { docMcpServer } : {},
          );

          serverHandle = await spawnServer({
            runId: input.runId,
            binaryPath,
            generation: runGeneration,
            cwd: input.workDir,
            configDir: opencodeConfigDir,
            password,
            configContent,
            processHost: input.processHost,
            signal: cancelController.signal,
          });

          if (cancelController.signal.aborted || startDisposeEpoch !== disposeEpoch) {
            emitAbortedTerminal("OpenCode stopped before server health check.");
            return;
          }

          const permissionRules = buildOpenCodePermissionRuleset({
            studioDocumentMcpActive: docMcpServer !== undefined && input.documentOps !== undefined,
          });
          const parsedModel = parseOpenCodeModelSlug(input.target.model);
          const requestedEffort = input.target.options.reasoningEffort;
          const resolvedVariant =
            parsedModel !== null && requestedEffort !== undefined
              ? resolveOpenCodeVariant(
                  requestedEffort,
                  variantsByModel.get(`${parsedModel.providerID}/${parsedModel.modelID}`),
                )
              : undefined;

          if (runGeneration === "v2") {
            const v2Info = await verifyOpenCode2Info({
              baseUrl: serverHandle.baseUrl,
              password: serverHandle.password,
              signal: cancelController.signal,
              timeoutMillis: requestTimeoutMillis,
            });
            if (v2Info === null) {
              throw new Error("OpenCode 2.x server `/api/info` verification failed.");
            }

            let sessionId: string | undefined;
            let resumedExisting = false;
            let fellBackToFreshSession = false;

            if (input.nativeSessionRef !== null && input.nativeSessionRef.trim().length > 0) {
              const candidateId = input.nativeSessionRef.trim();
              try {
                const existing = await fetchOpenCode2Json({
                  baseUrl: serverHandle.baseUrl,
                  pathname: `/api/session/${encodeURIComponent(candidateId)}`,
                  password: serverHandle.password,
                  signal: cancelController.signal,
                  timeoutMillis: requestTimeoutMillis,
                });
                const existingRecord =
                  isRecord(existing.data) && isRecord(existing.data.data)
                    ? existing.data.data
                    : existing.data;
                if (
                  existing.ok &&
                  isRecord(existingRecord) &&
                  typeof existingRecord.id === "string"
                ) {
                  sessionId = existingRecord.id;
                  resumedExisting = true;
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
              const created = await fetchOpenCode2Json({
                baseUrl: serverHandle.baseUrl,
                pathname: "/api/session",
                method: "POST",
                password: serverHandle.password,
                body: {
                  location: { directory: input.workDir },
                  ...(parsedModel !== null
                    ? {
                        model: {
                          providerID: parsedModel.providerID,
                          id: parsedModel.modelID,
                          ...(resolvedVariant !== undefined ? { variant: resolvedVariant } : {}),
                        },
                      }
                    : {}),
                  permissions: permissionRules,
                },
                signal: cancelController.signal,
                timeoutMillis: requestTimeoutMillis,
              });
              const createdRecord =
                isRecord(created.data) && isRecord(created.data.data)
                  ? created.data.data
                  : created.data;
              if (
                !created.ok ||
                !isRecord(createdRecord) ||
                typeof createdRecord.id !== "string" ||
                createdRecord.id.trim().length === 0
              ) {
                throw new Error(`OpenCode 2.x could not create session (${created.status}).`);
              }
              sessionId = createdRecord.id.trim();
            } else if (resumedExisting && parsedModel !== null) {
              // Apply current model & reasoning variant on resumed sessions so mid-chat changes take effect.
              const switched = await fetchOpenCode2Json({
                baseUrl: serverHandle.baseUrl,
                pathname: `/api/session/${encodeURIComponent(sessionId)}/model`,
                method: "POST",
                password: serverHandle.password,
                body: {
                  model: {
                    providerID: parsedModel.providerID,
                    id: parsedModel.modelID,
                    ...(resolvedVariant !== undefined ? { variant: resolvedVariant } : {}),
                  },
                },
                signal: cancelController.signal,
                timeoutMillis: requestTimeoutMillis,
              });
              if (!switched.ok) {
                throw new Error(
                  `OpenCode 2.x could not apply model selection (${switched.status}).`,
                );
              }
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

            const v2StreamSignal = AbortSignal.any([cancelController.signal, sseController.signal]);
            const sseResponse = await openBoundedSseStream({
              url: `${serverHandle.baseUrl}/api/event`,
              headers: {
                Authorization: buildOpenCodeBasicAuth(serverHandle.password),
                Accept: "text/event-stream",
              },
              connectTimeoutMillis: requestTimeoutMillis,
              streamSignal: v2StreamSignal,
            });
            if (!sseResponse.ok || sseResponse.body === null) {
              throw new Error(`OpenCode 2.x SSE stream failed (${sseResponse.status}).`);
            }

            const proseEmitter = withParagraphBreaks(input.emitter);
            const streamState = createOpenCode2StreamState(sessionId);
            const handledPermissions = new Set<string>();
            let acceptingTurnEvents = false;
            let resolveTurn: ((outcome: "ended" | "stream_closed") => void) | undefined;
            const turnOutcomePromise = new Promise<"ended" | "stream_closed">((resolve) => {
              resolveTurn = resolve;
            });

            const sseTask = consumeOpenCode2SseStream({
              body: sseResponse.body,
              signal: v2StreamSignal,
              onEvent: (event) => {
                if (!acceptingTurnEvents || cancelController.signal.aborted || isUserCancelled()) {
                  return;
                }
                if (
                  event.type === "permission.requested" ||
                  event.type === "session.permission.requested"
                ) {
                  const permReq = parseOpenCode2PermissionRequest(event.data);
                  if (
                    permReq !== null &&
                    permReq.sessionID === sessionId &&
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
                          studioDocumentMcpActive:
                            docMcpServer !== undefined && input.documentOps !== undefined,
                        }).catch((): "reject" => "reject");
                        const sendReply = () =>
                          fetchOpenCode2Json({
                            baseUrl: srv.baseUrl,
                            pathname: `/api/session/${encodeURIComponent(sessionId)}/permission/request/${encodeURIComponent(permReq.id)}/reply`,
                            method: "POST",
                            password: srv.password,
                            body: { reply },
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
                            "Failed to deliver permission reply to OpenCode 2.x.";
                          resolveTurn?.("ended");
                        }
                      })();
                    }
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
                  if (
                    formId.length > 0 &&
                    formSession === sessionId &&
                    serverHandle !== undefined
                  ) {
                    void fetchOpenCode2Json({
                      baseUrl: serverHandle.baseUrl,
                      pathname: `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/cancel`,
                      method: "POST",
                      password: serverHandle.password,
                      signal: cancelController.signal,
                      timeoutMillis: requestTimeoutMillis,
                    }).catch(() => undefined);
                  }
                  return;
                }
                const { turnEnded } = handleOpenCode2SseEvent(proseEmitter, event, streamState);
                if (turnEnded) {
                  resolveTurn?.("ended");
                }
              },
            })
              .then(() => resolveTurn?.("stream_closed"))
              .catch(() => resolveTurn?.("stream_closed"));
            void sseTask;

            const effectivePrompt = resolveEffectivePrompt(input, fellBackToFreshSession);
            acceptingTurnEvents = true;
            const promptResp = await fetchOpenCode2Json({
              baseUrl: serverHandle.baseUrl,
              pathname: `/api/session/${encodeURIComponent(sessionId)}/prompt`,
              method: "POST",
              password: serverHandle.password,
              body: {
                prompt: [{ type: "text", text: effectivePrompt }],
              },
              signal: cancelController.signal,
              timeoutMillis: requestTimeoutMillis,
            });
            if (!promptResp.ok) {
              throw new Error(`OpenCode 2.x prompt submission failed (${promptResp.status}).`);
            }

            let promptTimer: ReturnType<typeof setTimeout> | undefined;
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
              new Promise<"timeout">((resolve) => {
                promptTimer = setTimeout(() => resolve("timeout"), promptTimeoutMillis);
                promptTimer.unref();
              }),
            ]).finally(() => {
              if (promptTimer !== undefined) {
                clearTimeout(promptTimer);
              }
            });

            if (
              outcome === "aborted" ||
              cancelController.signal.aborted ||
              streamState.interrupted
            ) {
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
                  permReq.sessionID === sessionId &&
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
                        studioDocumentMcpActive:
                          docMcpServer !== undefined && input.documentOps !== undefined,
                      }).catch((): "reject" => "reject");
                      const sendReply = () =>
                        fetchOpenCodeJson({
                          baseUrl: srv.baseUrl,
                          pathname: `/permission/${encodeURIComponent(permReq.id)}/reply`,
                          method: "POST",
                          password: srv.password,
                          directory: input.workDir,
                          body: { reply },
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

          let promptTimer: ReturnType<typeof setTimeout> | undefined;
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
            new Promise<"timeout">((resolve) => {
              promptTimer = setTimeout(() => resolve("timeout"), promptTimeoutMillis);
              promptTimer.unref();
            }),
          ]).finally(() => {
            if (promptTimer !== undefined) {
              clearTimeout(promptTimer);
            }
          });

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
            error instanceof Error && error.message.trim().length > 0
              ? error.message.trim()
              : "OpenCode run failed unexpectedly.";
          emitTerminalOnce({
            status: "failed",
            errorCode: "opencode_runtime_error",
            errorMessage: message,
          });
        } finally {
          input.abortSignal.removeEventListener("abort", onOuterAbort);
          if (activeRunEntry !== undefined) {
            activeRuns.delete(activeRunEntry);
          }
          if (!sseController.signal.aborted) {
            sseController.abort("run_finished");
          }
          await docMcpServer?.close().catch(() => undefined);
          await serverHandle?.terminate(disposeGraceMillis).catch(() => undefined);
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
