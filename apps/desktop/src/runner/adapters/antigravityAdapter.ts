import type { RunnerProviderCapability, RunProviderLimit } from "@zeke/shared";
import { type StudioPermissionMode, studioProviderPermissionModes } from "@zeke/shared/studioState";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type {
  AdapterRunHandle,
  AdapterRunInput,
  HarnessAdapter,
  HarnessAdapterDescriptor,
} from "../HarnessAdapter.ts";
import { antigravityInstallCommand } from "../../studio/providerSetup.ts";
import { resolveConfigDir } from "../providerEnv.ts";
import { refuseUnheldRun } from "../readOnlyRun.ts";
import {
  clampStudioId,
  isRecord,
  raceWithAbort,
  resolveEffectivePrompt,
  type SpawnedStdioTransport,
  spawnTrackedStdioChild,
  studioClientVersion,
} from "./adapterUtils.ts";
import { handleAcpPermissionRequest } from "./antigravityPermissions.ts";
import {
  antigravityAutoModeId,
  agentDisallowsHttpMcp,
  antigravityColdStartGraceMillis,
  extractAcpConfigInfo,
  extractAcpModeInfo,
  handleAcpNotification,
  isAntigravityAuthError,
  isAntigravityNonRetryableResumeError,
  parseAcpModelDiscovery,
  resolveAcpThoughtLevelValue,
  resolveLoadedAcpSessionId,
  type TrackedAcpToolCall,
  validateGoogleAuthUrl,
} from "./antigravityProtocol.ts";
import {
  installAntigravityCli,
  signInToAntigravity,
  updateAntigravityCli,
} from "./antigravitySetup.ts";
import {
  findAntigravityTurnFailure,
  isAntigravityWork,
  readAntigravityNotice,
  readLastAntigravityStep,
} from "./antigravityTurnOutcome.ts";
import {
  type CliDiscoveryDeps,
  createCapabilityProber,
  makeAntigravityCliSpec,
} from "./cliDiscovery.ts";
import {
  canonicalizeConfigDir,
  type CredentialLockService,
  makeAccountSessionTracker,
  makeCredentialLock,
} from "./credentialLock.ts";
import {
  createJsonRpcTransport,
  isJsonRpcTransportFailure,
  type JsonRpcTransport,
} from "./jsonRpcTransport.ts";
import { createProbeTracker } from "./modelDiscovery.ts";
import {
  hasStudioTools,
  studioDocumentMcpServerName,
  tryHandleStudioToolRpcRequest,
} from "./documentOpsTools.ts";
import {
  type AcpHttpMcpServerConfig,
  startStudioDocumentMcpHttpServer,
  type StudioDocumentMcpHttpServerHandle,
  uniqueMcpServerName,
} from "./studioDocumentMcpHttp.ts";
import { withParagraphBreaks } from "./paragraphBreaks.ts";
import {
  longestTimerMillis,
  makeTurnClock,
  newGatewayName,
  type RunGateway,
  startRunGateway,
  withPlainGateway,
} from "./runGateway.ts";
import { unsupportedSetupStep } from "./vendorCliInstall.ts";

/**
 * Antigravity harness adapter speaking standard ACP over stdio to the user's
 * unmodified official `agy acp` binary (`>= 1.5.1`).
 *
 * Security & lifecycle invariants:
 * - Runs unmodified official `agy acp` (zero spoofed User-Agents or custom endpoints).
 * - Enforces minimum CLI version `>= 1.5.1` and applies a 90s cold-start unpack
 *   grace timeout on `initialize`, without blocking `CredentialLock` writers.
 * - Strictly validates any surfaced Google login URL to `https://accounts.google.com`.
 * - Inspects ALL paths in ACP `session/request_permission` (`toolCall.locations`
 *   and `toolCall.rawInput`), so none can hide an edit in a read-only folder.
 * - Rejects persistent-only (`allow_always` / `reject_always`) permission choices
 *   for one-shot approvals so commands, fetches, and edits never mint persistent grants.
 * - Suppresses historical ACP `session/update` replays during `session/load` until
 *   `session/prompt` begins.
 */

export const antigravityDescriptor: HarnessAdapterDescriptor = {
  provider: "antigravity",
  driverKind: "antigravity",
  defaultProviderInstanceId: "antigravity:default",
  displayName: "Antigravity",
  supportsResume: true,
  supportsReasoningEffort: true,
  canEnforceNewFileOnly: false,
  supportsAllowOnce: true,
  supportsModelDiscovery: true,
  installHint: antigravityInstallCommand,
  authHint: "agy login",
  supportedPermissionModes: studioProviderPermissionModes.antigravity,
};

export interface AntigravityAdapterOptions {
  readonly discoveryDeps?: CliDiscoveryDeps;
  readonly credentialLock?: CredentialLockService;
  readonly configDir?: string | null;
  readonly initTimeoutMillis?: number;
  readonly rpcTimeoutMillis?: number;
  readonly promptTimeoutMillis?: number;
  /** Where `agy` keeps its session records. */
  readonly sessionRecordsDir?: string;
  /** Where `agy` keeps what it learned of each tool server, a folder by the server's name. */
  readonly toolServersDir?: string;
  readonly spawnAcp?: (options: {
    readonly runId: string;
    readonly binaryPath: string;
    readonly cwd: string;
    readonly antigravityHome: string | null;
    readonly processHost: AdapterRunInput["processHost"];
  }) => Promise<SpawnedStdioTransport>;
}

interface ActiveAcpRun {
  readonly canonicalConfigDir: string;
  readonly credentialGeneration: number;
  readonly retire: () => Promise<void>;
  readonly dispose: (graceMillis?: number) => void;
}

const defaultPromptTimeoutMillis = 30 * 60 * 1_000;

const defaultSpawnAcp = (options: {
  readonly runId: string;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly antigravityHome: string | null;
  readonly processHost: AdapterRunInput["processHost"];
}): Promise<SpawnedStdioTransport> =>
  spawnTrackedStdioChild({
    provider: "antigravity",
    configDirEnvKey: "ANTIGRAVITY_HOME",
    runId: options.runId,
    binaryPath: options.binaryPath,
    args: ["acp"],
    cwd: options.cwd,
    configDir: options.antigravityHome,
    processHost: options.processHost,
    killGraceMillis: 1_500,
  });

interface OpenedAcpSession {
  readonly sessionId: string;
  readonly sessionMeta: unknown;
  readonly fellBackToFreshSession: boolean;
}

const openOrResumeAcpSession = async (params: {
  readonly rpc: JsonRpcTransport;
  readonly input: AdapterRunInput;
  readonly signal: AbortSignal;
  readonly rpcTimeoutMillis: number;
  readonly mcpServers: ReadonlyArray<AcpHttpMcpServerConfig>;
}): Promise<OpenedAcpSession | null> => {
  const { rpc, input, signal, rpcTimeoutMillis, mcpServers } = params;
  let acpSessionId: string | undefined;
  let sessionMeta: unknown;
  let fellBackToFreshSession = false;

  if (input.nativeSessionRef !== null) {
    // Prefer `session/resume` over `session/load` so `agy` avoids replaying
    // historical turns; fail fast on transport close/timeout/auth errors.
    for (const method of ["session/resume", "session/load"] as const) {
      if (signal.aborted) {
        return null;
      }
      try {
        const racedResume = await raceWithAbort(
          rpc.request(
            method,
            { sessionId: input.nativeSessionRef, cwd: input.workDir, mcpServers },
            rpcTimeoutMillis,
          ),
          signal,
        );
        if (racedResume.aborted) {
          return null;
        }
        sessionMeta = racedResume.value;
        acpSessionId = resolveLoadedAcpSessionId(sessionMeta, input.nativeSessionRef);
        break;
      } catch (resumeError) {
        if (
          signal.aborted ||
          isJsonRpcTransportFailure(rpc, resumeError) ||
          isAntigravityNonRetryableResumeError(resumeError)
        ) {
          throw resumeError;
        }
        acpSessionId = undefined;
      }
    }
    if (signal.aborted) {
      return null;
    }
    if (acpSessionId === undefined) {
      fellBackToFreshSession = true;
    }
  }

  if (acpSessionId === undefined) {
    const racedNew = await raceWithAbort(
      rpc.request("session/new", { cwd: input.workDir, mcpServers }, rpcTimeoutMillis),
      signal,
    );
    if (racedNew.aborted) {
      return null;
    }
    sessionMeta = racedNew.value;
    if (isRecord(sessionMeta) && typeof sessionMeta.sessionId === "string") {
      const trimmed = sessionMeta.sessionId.trim();
      if (trimmed.length > 0) {
        acpSessionId = trimmed;
      }
    }
  }

  if (acpSessionId === undefined) {
    throw new Error("antigravity_session_id_missing");
  }
  return { sessionId: acpSessionId, sessionMeta, fellBackToFreshSession };
};

const withPermissionMode = (
  input: AdapterRunInput,
  permissionMode: StudioPermissionMode,
): AdapterRunInput => ({
  ...input,
  target: { ...input.target, options: { ...input.target.options, permissionMode } },
});

interface CachedAcpModeCapabilities {
  readonly offersAuto: boolean | null;
  readonly matchedSupervisedModeId: string | null;
  readonly modeConfigId: string | null;
  readonly prefersConfigOption: boolean;
}

const configureAcpSession = async (params: {
  readonly rpc: JsonRpcTransport;
  readonly sessionId: string;
  readonly sessionMeta: unknown;
  readonly cachedModeCapabilities: CachedAcpModeCapabilities | null;
  readonly input: AdapterRunInput;
  readonly signal: AbortSignal;
  readonly rpcTimeoutMillis: number;
}): Promise<{
  readonly isInAuto: boolean;
  readonly effectiveModeCapabilities: CachedAcpModeCapabilities;
}> => {
  const { rpc, sessionId, sessionMeta, cachedModeCapabilities, input, signal, rpcTimeoutMillis } =
    params;
  const modeInfo = extractAcpModeInfo(sessionMeta);
  const supervisedModeId = modeInfo.advertisesModes
    ? (modeInfo.matchedSupervisedModeId ?? "default")
    : (cachedModeCapabilities?.matchedSupervisedModeId ?? "default");
  const effectiveOffersAuto = modeInfo.offersAuto ?? cachedModeCapabilities?.offersAuto ?? null;
  const effectiveModeConfigId =
    modeInfo.modeConfigId ??
    (modeInfo.advertisesLegacyModes ? null : (cachedModeCapabilities?.modeConfigId ?? null));
  const prefersConfigOption = modeInfo.advertisesModes
    ? !modeInfo.advertisesLegacyModes && modeInfo.modeConfigId !== null
    : (cachedModeCapabilities?.prefersConfigOption ?? false);
  const effectiveModeCapabilities: CachedAcpModeCapabilities = {
    offersAuto: effectiveOffersAuto,
    matchedSupervisedModeId:
      modeInfo.matchedSupervisedModeId ?? cachedModeCapabilities?.matchedSupervisedModeId ?? null,
    modeConfigId: effectiveModeConfigId,
    prefersConfigOption,
  };
  const setModeByConfigOption = async (configId: string, modeId: string): Promise<void> => {
    const raced = await raceWithAbort(
      rpc.request(
        "session/set_config_option",
        { sessionId, configId, value: modeId },
        rpcTimeoutMillis,
      ),
      signal,
    );
    if (raced.aborted) {
      throw new Error("run_aborted");
    }
  };
  const setMode = async (modeId: string): Promise<void> => {
    if (prefersConfigOption && effectiveModeConfigId !== null) {
      await setModeByConfigOption(effectiveModeConfigId, modeId);
      return;
    }
    try {
      const raced = await raceWithAbort(
        rpc.request("session/set_mode", { sessionId, modeId }, rpcTimeoutMillis),
        signal,
      );
      if (raced.aborted) {
        throw new Error("run_aborted");
      }
    } catch (modeError) {
      if (
        effectiveModeConfigId === null ||
        signal.aborted ||
        isJsonRpcTransportFailure(rpc, modeError)
      ) {
        throw modeError;
      }
      await setModeByConfigOption(effectiveModeConfigId, modeId);
    }
  };
  const wantsAuto = input.target.options.permissionMode === "auto";
  let isInAuto = false;
  if (wantsAuto && effectiveOffersAuto === true) {
    try {
      await setMode(antigravityAutoModeId);
      isInAuto = true;
    } catch (modeError) {
      if (signal.aborted || isJsonRpcTransportFailure(rpc, modeError)) {
        throw modeError;
      }
    }
  }
  if (wantsAuto && !isInAuto) {
    const now = new Date().toISOString();
    const detail =
      effectiveOffersAuto === true
        ? "Antigravity couldn't switch to Auto for this run, so it asks as in Supervised."
        : effectiveOffersAuto === false
          ? "Antigravity doesn't offer Auto to this account, so it asks as in Supervised."
          : "Antigravity couldn't confirm whether Auto is available for this session, so it asks as in Supervised.";
    input.emitter.emitActivity({
      id: clampStudioId(`antigravity-mode-${input.runId}`),
      kind: "note",
      title: "Antigravity asks more than this mode does",
      detail,
      status: "completed",
      startedAt: now,
      finishedAt: now,
    });
  }
  if (!isInAuto) {
    if (modeInfo.advertisesModes && modeInfo.matchedSupervisedModeId === null) {
      // Server advertised modes (e.g. `yolo`) without any supervised/ask mode.
      throw new Error("antigravity_supervised_mode_unavailable");
    }
    try {
      await setMode(supervisedModeId);
    } catch (modeError) {
      if (signal.aborted || isJsonRpcTransportFailure(rpc, modeError)) {
        throw modeError;
      }
      // Fail closed whenever supervision cannot be verified — including when ACP omits
      // `modes` metadata and rejects `session/set_mode` — unless the server explicitly
      // advertised modes and is already in the verified supervised mode.
      const alreadySupervised =
        modeInfo.advertisesModes &&
        modeInfo.currentModeId !== null &&
        modeInfo.currentModeId.toLowerCase() === supervisedModeId.toLowerCase();
      if (!alreadySupervised) {
        throw new Error("antigravity_supervised_mode_unavailable", { cause: modeError });
      }
    }
  }

  // Best-effort ACP config option selection when advertised by `session/new` or `session/load`.
  let { modelConfigId, thoughtLevelConfigId, thoughtLevelValues, otherConfigOptions } =
    extractAcpConfigInfo(sessionMeta);
  if (modelConfigId !== null && input.target.model.length > 0 && !signal.aborted) {
    try {
      const racedModel = await raceWithAbort(
        rpc.request(
          "session/set_config_option",
          { sessionId, configId: modelConfigId, value: input.target.model },
          rpcTimeoutMillis,
        ),
        signal,
      );
      if (racedModel.aborted) {
        throw new Error("run_aborted");
      }
      if (isRecord(racedModel.value) && Array.isArray(racedModel.value.configOptions)) {
        const refreshed = extractAcpConfigInfo(racedModel.value);
        thoughtLevelConfigId = refreshed.thoughtLevelConfigId;
        thoughtLevelValues = refreshed.thoughtLevelValues;
        otherConfigOptions = refreshed.otherConfigOptions;
      }
    } catch (modelError) {
      if (signal.aborted || isJsonRpcTransportFailure(rpc, modelError)) {
        throw modelError;
      }
      // Older ACP builds rely on `model` in `session/prompt`.
    }
  }

  const extra = input.target.options.extra;
  const rawThoughtLevel =
    typeof extra?.thought_level === "string"
      ? extra.thought_level
      : typeof extra?.reasoningEffort === "string"
        ? extra.reasoningEffort
        : undefined;
  const resolvedThoughtLevel = resolveAcpThoughtLevelValue(
    rawThoughtLevel,
    input.target.options.reasoningEffort,
    thoughtLevelValues,
  );
  if (thoughtLevelConfigId !== null && resolvedThoughtLevel !== null && !signal.aborted) {
    try {
      const racedEffort = await raceWithAbort(
        rpc.request(
          "session/set_config_option",
          {
            sessionId,
            configId: thoughtLevelConfigId,
            value: resolvedThoughtLevel,
          },
          rpcTimeoutMillis,
        ),
        signal,
      );
      if (racedEffort.aborted) {
        throw new Error("run_aborted");
      }
    } catch (effortError) {
      if (signal.aborted || isJsonRpcTransportFailure(rpc, effortError)) {
        throw effortError;
      }
      // Orchestrator models or older ACP builds ignore thought_level.
    }
  }

  // Apply any other advertised ACP select config options explicitly selected in `extra`.
  if (extra !== undefined && otherConfigOptions.length > 0 && !signal.aborted) {
    for (const opt of otherConfigOptions) {
      if (signal.aborted) {
        break;
      }
      const requested = extra[opt.id];
      if (typeof requested !== "string" || requested.trim().length === 0) {
        continue;
      }
      const matchedValue = opt.values.find(
        (candidate) => candidate.toLowerCase() === requested.trim().toLowerCase(),
      );
      if (matchedValue === undefined) {
        continue;
      }
      try {
        const racedOpt = await raceWithAbort(
          rpc.request(
            "session/set_config_option",
            { sessionId, configId: opt.id, value: matchedValue },
            rpcTimeoutMillis,
          ),
          signal,
        );
        if (racedOpt.aborted) {
          throw new Error("run_aborted");
        }
      } catch (optError) {
        if (signal.aborted || isJsonRpcTransportFailure(rpc, optError)) {
          throw optError;
        }
      }
    }
  }
  return { isInAuto, effectiveModeCapabilities };
};

const modeCacheKey = (
  canonicalConfigDir: string,
  credentialGeneration: number,
  sessionId: string,
): string => `${canonicalConfigDir}\0${credentialGeneration}\0${sessionId}`;

export const makeAntigravityAdapter = (options: AntigravityAdapterOptions = {}): HarnessAdapter => {
  const credentialLock = options.credentialLock ?? makeCredentialLock();
  const initTimeoutMillis = options.initTimeoutMillis ?? antigravityColdStartGraceMillis;
  const rpcTimeoutMillis = options.rpcTimeoutMillis ?? 30_000;
  const promptTimeoutMillis = options.promptTimeoutMillis ?? defaultPromptTimeoutMillis;
  const spawnAcp = options.spawnAcp ?? defaultSpawnAcp;
  const probeTracker = createProbeTracker();
  const accountTracker = makeAccountSessionTracker();
  const activeRuns = new Set<ActiveAcpRun>();
  // Remember mode metadata advertised on `session/new` or `session/load` so follow-up
  // `session/resume` calls that omit `modes` keep Auto working instead of downgrading.
  const sessionModeCapabilities = new Map<string, CachedAcpModeCapabilities>();
  const evictModeCacheForConfigDir = (canonicalConfigDir: string): void => {
    const prefix = `${canonicalConfigDir}\0`;
    for (const key of sessionModeCapabilities.keys()) {
      if (key.startsWith(prefix)) {
        sessionModeCapabilities.delete(key);
      }
    }
  };
  const rememberModeCapabilities = (key: string, capabilities: CachedAcpModeCapabilities): void => {
    if (
      capabilities.offersAuto === null &&
      capabilities.matchedSupervisedModeId === null &&
      capabilities.modeConfigId === null
    ) {
      return;
    }
    sessionModeCapabilities.delete(key);
    if (sessionModeCapabilities.size >= 256) {
      const oldest = sessionModeCapabilities.keys().next().value;
      if (oldest !== undefined) {
        sessionModeCapabilities.delete(oldest);
      }
    }
    sessionModeCapabilities.set(key, capabilities);
  };
  let disposeEpoch = 0;

  const prober = createCapabilityProber({
    spec: makeAntigravityCliSpec(probeTracker),
    configDir: options.configDir ?? null,
    ...(options.discoveryDeps !== undefined ? { deps: options.discoveryDeps } : {}),
  });

  return {
    kind: "local_cli",
    provider: "antigravity",
    descriptor: antigravityDescriptor,

    probeCapability: (): Promise<RunnerProviderCapability> => prober.probeFresh(),

    runSetupStep: (step, abortSignal, _browser, update) => {
      const deps = {
        probe: (signal: AbortSignal) => prober.probeForRun({ bypassCache: true, signal }),
        tracker: probeTracker,
        configDir: options.configDir ?? null,
        ...(options.discoveryDeps !== undefined ? { discoveryDeps: options.discoveryDeps } : {}),
      };
      switch (step) {
        case "install":
          return installAntigravityCli(deps, abortSignal);
        case "update":
          return updateAntigravityCli(deps, update, abortSignal);
        case "sign_in":
          return signInToAntigravity(deps, abortSignal);
        case "sign_out":
          return Promise.resolve(unsupportedSetupStep("agy logout"));
      }
      return step satisfies never;
    },

    retireSessions: async ({ configDir, credentialGeneration }) => {
      await credentialLock.withWriteLock(
        { provider: "antigravity", configDir },
        async (nextGeneration) => {
          prober.invalidate();
          const targetCanonical = canonicalizeConfigDir(configDir);
          evictModeCacheForConfigDir(targetCanonical);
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
      prober.invalidate();
      sessionModeCapabilities.clear();
      const runsToStop = Array.from(activeRuns);
      activeRuns.clear();
      for (const run of runsToStop) {
        run.dispose(graceMillis);
      }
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
      const initialConfigDir = resolveConfigDir(options.configDir, baseEnv.ANTIGRAVITY_HOME);
      if (
        refuseUnheldRun(input, {
          provider: "antigravity",
          version: null,
          configDir: initialConfigDir,
        })
      ) {
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      const initialCanonicalConfigDir = canonicalizeConfigDir(initialConfigDir);
      const startGeneration = credentialLock.generationOf({
        provider: "antigravity",
        configDir: initialConfigDir,
      });
      const probeEpoch = prober.currentEpoch();
      const capability = await prober.probeForRun({
        bypassCache: true,
        signal: input.abortSignal,
      });
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (startDisposeEpoch !== disposeEpoch) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "antigravity_adapter_disposed",
          errorMessage: "Antigravity runner stopped.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (capability.status !== "ready" || capability.binaryPath === null) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: `provider_${capability.status}`,
          errorMessage:
            capability.detail ??
            "Antigravity CLI is not ready. Check that `agy` is installed and signed in.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (
        canonicalizeConfigDir(capability.configDir) !== initialCanonicalConfigDir ||
        credentialLock.generationOf({
          provider: "antigravity",
          configDir: capability.configDir,
        }) !== startGeneration
      ) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "antigravity_session_retired",
          errorMessage: "Antigravity credentials changed before the turn could start.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const binaryPath = capability.binaryPath;
      const antigravityHome = capability.configDir;
      const canonicalConfigDir = canonicalizeConfigDir(antigravityHome);
      const observedFingerprint = capability.accountFingerprint ?? null;
      const reconciled = await accountTracker.reconcileRun({
        credentialLock,
        provider: "antigravity",
        configDir: antigravityHome,
        canonicalConfigDir,
        startGeneration,
        observedFingerprint,
        nativeSessionRef: input.nativeSessionRef,
        sessionCredentialGeneration: input.sessionCredentialGeneration ?? null,
        ...(input.expectedAccountFingerprint !== undefined
          ? { expectedAccountFingerprint: input.expectedAccountFingerprint }
          : {}),
        onAccountSwitch: async (nextGeneration) => {
          evictModeCacheForConfigDir(canonicalConfigDir);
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
          errorCode: "antigravity_session_retired",
          errorMessage: "Antigravity account changed before the session could resume.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      const runCredentialGeneration = reconciled.runCredentialGeneration;
      const cancelController = new AbortController();
      let userCancelled = false;
      let retiredByCredentials = false;
      let disposedByAdapter = false;
      let disposeGraceMillis: number | undefined;
      let transport: JsonRpcTransport | undefined;
      let acpSessionId: string | undefined;
      let terminateProc: ((graceMillis?: number) => Promise<void>) | undefined;
      let docMcpServer: StudioDocumentMcpHttpServerHandle | undefined;
      // `agy` caches a server's tools by its name, across sessions too, so under one shared
      // name a run could be shown another run's tools.
      const docMcpServerName = uniqueMcpServerName(studioDocumentMcpServerName);
      let cancelPromise: Promise<void> | undefined;
      let terminalEmitted = false;
      let cancelNotifySent = false;

      const isUserCancelled = () => userCancelled || input.abortSignal.aborted;

      const emitTerminalOnce = (info: {
        readonly status: "completed" | "cancelled" | "failed";
        readonly errorCode?: string;
        readonly errorMessage?: string;
        readonly limit?: RunProviderLimit;
      }) => {
        if (terminalEmitted) {
          return;
        }
        terminalEmitted = true;
        if (info.status === "failed") {
          prober.invalidate();
        }
        input.emitter.emitTerminal(info);
      };

      const emitAbortedTerminal = (retiredDetail: string, preferRetired = false) => {
        emitTerminalOnce(
          isUserCancelled()
            ? { status: "cancelled" }
            : retiredByCredentials || (preferRetired && !disposedByAdapter)
              ? {
                  status: "failed",
                  errorCode: "antigravity_session_retired",
                  errorMessage: retiredDetail,
                }
              : {
                  status: "failed",
                  errorCode: "antigravity_adapter_disposed",
                  errorMessage: "Antigravity runner stopped.",
                },
        );
      };

      const sendSessionCancelOnce = () => {
        if (
          !cancelNotifySent &&
          transport !== undefined &&
          acpSessionId !== undefined &&
          !transport.isClosed()
        ) {
          cancelNotifySent = true;
          transport.notify("session/cancel", { sessionId: acpSessionId });
        }
      };

      const shutdownProcess = async (reason: string, graceMillis?: number) => {
        sendSessionCancelOnce();
        transport?.close(reason);
        void docMcpServer?.close().catch(() => undefined);
        void gateway?.close().catch(() => undefined);
        await terminateProc?.(graceMillis).catch(() => undefined);
      };

      const cancel = (): Promise<void> => {
        if (cancelPromise !== undefined) {
          return cancelPromise;
        }
        userCancelled = true;
        if (!cancelController.signal.aborted) {
          cancelController.abort("cancelled");
        }
        cancelPromise = shutdownProcess("cancelled");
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
        let acceptingTurnUpdates = false;
        let lastNotice: string | null = null;
        let activeRunEntry: ActiveAcpRun | undefined;
        try {
          const setup = await credentialLock.withReadLock(
            { provider: "antigravity", configDir: antigravityHome },
            async (gen) => {
              if (isUserCancelled() || startDisposeEpoch !== disposeEpoch) {
                return null;
              }
              if (gen !== runCredentialGeneration) {
                retiredByCredentials = true;
                return null;
              }
              input.emitter.emitStarted();
              const entry: ActiveAcpRun = {
                canonicalConfigDir,
                credentialGeneration: gen,
                retire: async () => {
                  retiredByCredentials = true;
                  if (!cancelController.signal.aborted) {
                    cancelController.abort("sessions_retired");
                  }
                  await shutdownProcess("sessions_retired");
                },
                dispose: (graceMillis) => {
                  disposedByAdapter = true;
                  disposeGraceMillis = graceMillis;
                  if (!cancelController.signal.aborted) {
                    cancelController.abort("adapter_disposed");
                  }
                  void shutdownProcess("adapter_disposed", graceMillis);
                },
              };
              activeRunEntry = entry;
              activeRuns.add(entry);
              return { expectedGen: gen };
            },
          );

          if (setup === null || isUserCancelled() || cancelController.signal.aborted) {
            emitAbortedTerminal("Antigravity credentials changed before the turn could start.");
            return;
          }

          const spawnPromise = spawnAcp({
            runId: input.runId,
            binaryPath,
            cwd: input.workDir,
            antigravityHome,
            processHost: input.processHost,
          });
          const racedSpawn = await raceWithAbort(spawnPromise, cancelController.signal);
          if (racedSpawn.aborted) {
            // Reap a late-resolving child if cancel/retire/dispose won the race before spawn acked.
            void spawnPromise
              .then((lateProc) => lateProc.terminate(disposeGraceMillis))
              .catch(() => undefined);
            emitAbortedTerminal("Antigravity credentials changed before the run started.");
            return;
          }

          const proc = racedSpawn.value;
          terminateProc = proc.terminate;
          if (cancelController.signal.aborted || startDisposeEpoch !== disposeEpoch) {
            await proc.terminate(disposeGraceMillis).catch(() => undefined);
            emitAbortedTerminal("Antigravity credentials changed before the run started.");
            return;
          }

          const trackedTools = new Map<string, TrackedAcpToolCall>();
          let unansweredRequests = 0;
          let permissionInput = input;
          const proseInput = { emitter: withParagraphBreaks(input.emitter) };
          const isTurnActiveForParams = (params: unknown): boolean =>
            acceptingTurnUpdates &&
            !cancelController.signal.aborted &&
            !isUserCancelled() &&
            !(
              acpSessionId !== undefined &&
              isRecord(params) &&
              typeof params.sessionId === "string" &&
              params.sessionId !== acpSessionId
            );
          const rpc = createJsonRpcTransport({
            stdin: proc.stdin,
            stdout: proc.stdout,
            onNotification: (notification) => {
              if (!isTurnActiveForParams(notification.params)) return;
              const notice = readAntigravityNotice(
                notification,
                acpSessionId ?? "",
                options.sessionRecordsDir,
              );
              if (notice !== null) {
                lastNotice = notice;
                return;
              }
              if (isAntigravityWork(notification)) lastNotice = null;
              handleAcpNotification(proseInput, notification, trackedTools, docMcpServerName);
            },
            onServerRequest: (request) => {
              if (request.method === "session/request_permission") {
                if (!isTurnActiveForParams(request.params)) {
                  return { outcome: { outcome: "cancelled" } };
                }
                unansweredRequests += 1;
                return handleAcpPermissionRequest(
                  permissionInput,
                  cancelController.signal,
                  request,
                  {
                    studioMcpActive: docMcpServer !== undefined,
                    registeredMcpServerName: docMcpServer?.mcpServerConfig.name ?? null,
                    ...(gateway === undefined ? {} : { gateway }),
                  },
                ).finally(() => {
                  unansweredRequests -= 1;
                });
              }
              if (isTurnActiveForParams(request.params)) {
                const toolCall = tryHandleStudioToolRpcRequest(input, request);
                if (toolCall !== undefined) return toolCall;
              }
              // Fail closed with a JSON-RPC error on unadvertised client methods (`fs/*`, `terminal/*`).
              throw new Error(`Unsupported ACP client method: ${request.method}`);
            },
          });
          transport = rpc;

          // 90s cold-start unpack grace for official `agy acp` startup.
          const racedInit = await raceWithAbort(
            rpc.request(
              "initialize",
              {
                protocolVersion: 1,
                clientInfo: { name: "zeke-desktop", version: studioClientVersion },
                clientCapabilities: {},
              },
              initTimeoutMillis,
            ),
            cancelController.signal,
          );
          if (racedInit.aborted) {
            emitAbortedTerminal("Antigravity credentials changed during initialization.");
            return;
          }

          const initResp = racedInit.value;
          if (isRecord(initResp) && initResp.authRequired === true) {
            const authUrl =
              typeof initResp.authUrl === "string" ? validateGoogleAuthUrl(initResp.authUrl) : null;
            emitTerminalOnce({
              status: "failed",
              errorCode: "provider_signed_out",
              errorMessage:
                authUrl !== null
                  ? `Sign in to Antigravity (${authUrl}) or run \`agy login\`.`
                  : "Sign in to Antigravity with `agy login`.",
            });
            return;
          }

          if (!agentDisallowsHttpMcp(initResp)) {
            if (hasStudioTools(input)) {
              docMcpServer = await startStudioDocumentMcpHttpServer(
                input,
                cancelController.signal,
                undefined,
                docMcpServerName,
              );
            }
            gateway = await startRunGateway(input, gatewayName, turnClock, cancelController.signal);
          }
          const opened = await openOrResumeAcpSession({
            rpc,
            input,
            signal: cancelController.signal,
            rpcTimeoutMillis,
            mcpServers: [docMcpServer, gateway].flatMap((server) =>
              server === undefined ? [] : [server.mcpServerConfig],
            ),
          });
          if (opened === null) {
            emitAbortedTerminal("Antigravity credentials changed before the session could open.");
            return;
          }
          acpSessionId = opened.sessionId;
          const { sessionMeta, fellBackToFreshSession } = opened;

          const discoveredFromSession = parseAcpModelDiscovery(initResp, sessionMeta);
          if (discoveredFromSession.length > 0) {
            prober.recordDiscoveredModels(
              discoveredFromSession,
              {
                binaryPath,
                version: capability.version,
                configDir: antigravityHome,
                ...(capability.accountFingerprint !== undefined
                  ? { accountFingerprint: capability.accountFingerprint }
                  : {}),
              },
              probeEpoch,
            );
          }

          const boundSessionId = acpSessionId;
          const sessionStillValid = await credentialLock.withReadLock(
            { provider: "antigravity", configDir: antigravityHome },
            async (currentGen) => {
              if (
                currentGen !== setup.expectedGen ||
                retiredByCredentials ||
                disposedByAdapter ||
                isUserCancelled()
              ) {
                return false;
              }
              // Mint a fresh `providerSessionId` on `session/new` fallback so a failed/cancelled
              // fallback turn never overwrites the old session row with an empty native session.
              const providerSessionId =
                fellBackToFreshSession || input.providerSessionId === null
                  ? randomUUID()
                  : input.providerSessionId;
              input.emitter.emitProviderSessionBound({
                providerSessionId,
                nativeSessionRef: boundSessionId,
                configDir: antigravityHome,
                accountFingerprint: observedFingerprint,
                credentialGeneration: setup.expectedGen,
              });
              accountTracker.recordBoundSession({
                canonicalConfigDir,
                nativeSessionRef: boundSessionId,
                credentialGeneration: setup.expectedGen,
                accountFingerprint: observedFingerprint,
              });
              return true;
            },
          );
          if (!sessionStillValid) {
            emitAbortedTerminal(
              "Antigravity credentials changed before the turn could start.",
              true,
            );
            return;
          }

          const cacheKey = modeCacheKey(canonicalConfigDir, setup.expectedGen, boundSessionId);
          const cachedModeCapabilities = fellBackToFreshSession
            ? null
            : (sessionModeCapabilities.get(cacheKey) ?? null);
          const { isInAuto, effectiveModeCapabilities } = await configureAcpSession({
            rpc,
            sessionId: boundSessionId,
            sessionMeta,
            cachedModeCapabilities,
            input,
            signal: cancelController.signal,
            rpcTimeoutMillis,
          });
          rememberModeCapabilities(cacheKey, effectiveModeCapabilities);
          if (input.target.options.permissionMode === "auto" && !isInAuto) {
            permissionInput = withPermissionMode(input, "supervised");
          }

          if (cancelController.signal.aborted) {
            emitAbortedTerminal("Antigravity credentials changed before the turn could start.");
            return;
          }

          const effectivePrompt = resolveEffectivePrompt(input, fellBackToFreshSession);
          // ACP replays prior conversation chunks/tools during `session/load`; only forward
          // `session/update` notifications while `session/prompt` is active for this turn.
          const lastStepBefore = readLastAntigravityStep(boundSessionId, options.sessionRecordsDir);
          acceptingTurnUpdates = true;
          let racedPrompt:
            { readonly aborted: true } | { readonly aborted: false; readonly value: unknown };
          try {
            input.emitter.emitPromptHandedOver();
            racedPrompt = await raceWithAbort(
              Promise.race([
                rpc.request(
                  "session/prompt",
                  {
                    sessionId: boundSessionId,
                    prompt: [{ type: "text", text: effectivePrompt }],
                    ...(input.target.model.length > 0 ? { model: input.target.model } : {}),
                  },
                  longestTimerMillis,
                ),
                turnClock.start().then(() => {
                  throw new Error("JSON-RPC request timed out: session/prompt");
                }),
              ]),
              cancelController.signal,
            );
          } finally {
            turnClock.stop();
            acceptingTurnUpdates = false;
          }

          if (racedPrompt.aborted) {
            emitAbortedTerminal("Antigravity credentials changed during the turn.");
            return;
          }

          const stopReason =
            isRecord(racedPrompt.value) && typeof racedPrompt.value.stopReason === "string"
              ? racedPrompt.value.stopReason
              : "end_turn";
          if (stopReason === "cancelled" || isUserCancelled()) {
            emitTerminalOnce({ status: "cancelled" });
          } else {
            const failure = findAntigravityTurnFailure({
              stopReason,
              hasUnansweredRequest: unansweredRequests > 0,
              sessionId: boundSessionId,
              lastStepBefore,
              notice: lastNotice,
              ...(options.sessionRecordsDir !== undefined
                ? { recordsDir: options.sessionRecordsDir }
                : {}),
            });
            emitTerminalOnce(
              failure === null ? { status: "completed" } : { status: "failed", ...failure },
            );
          }
        } catch (error) {
          if (isUserCancelled()) {
            emitTerminalOnce({ status: "cancelled" });
          } else if (retiredByCredentials) {
            emitTerminalOnce({
              status: "failed",
              errorCode: "antigravity_session_retired",
              errorMessage: "Antigravity credentials changed before the run completed.",
            });
          } else if (disposedByAdapter) {
            emitTerminalOnce({
              status: "failed",
              errorCode: "antigravity_adapter_disposed",
              errorMessage: "Antigravity runner stopped.",
            });
          } else {
            const errMessage =
              error instanceof Error ? error.message : "Antigravity execution failed.";
            const authExpired = isAntigravityAuthError(errMessage);
            emitTerminalOnce({
              status: "failed",
              errorCode: authExpired
                ? "provider_signed_out"
                : errMessage === "antigravity_supervised_mode_unavailable"
                  ? "antigravity_supervised_mode_unavailable"
                  : "antigravity_acp_error",
              errorMessage: errMessage,
            });
          }
        } finally {
          input.abortSignal.removeEventListener("abort", onOuterAbort);
          if (activeRunEntry !== undefined) {
            activeRuns.delete(activeRunEntry);
          }
          transport?.close("run_finished");
          await docMcpServer?.close().catch(() => undefined);
          await gateway?.close().catch(() => undefined);
          await terminateProc?.(disposeGraceMillis).catch(() => undefined);
          // `agy` never removes these, and no other run will use these names.
          const serversDir =
            options.toolServersDir ?? path.join(homedir(), ".gemini", "antigravity-cli", "mcp");
          for (const server of [docMcpServer, gateway]) {
            if (server === undefined) continue;
            await rm(path.join(serversDir, server.mcpServerConfig.name), {
              recursive: true,
              force: true,
            }).catch(() => undefined);
          }
        }
      })();

      return { cancel, done };
    },
  };
};
