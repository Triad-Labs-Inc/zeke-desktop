import type { RunnerProviderCapability, StudioApprovalKind } from "@zeke/shared";
import { randomUUID } from "node:crypto";
import {
  doesDirectoryGrantEncloseProtectedRoot,
  evaluateStudioFileWritePolicy,
} from "../../studio/fileWritePolicy.ts";
import type {
  AdapterRunHandle,
  AdapterRunInput,
  HarnessAdapter,
  HarnessAdapterDescriptor,
} from "../HarnessAdapter.ts";
import {
  clampStudioTitle,
  isRecord,
  raceWithAbort,
  requestMediatedApproval,
  resolveEffectivePrompt,
  type SpawnedStdioTransport,
  spawnTrackedStdioChild,
  studioClientVersion,
} from "./adapterUtils.ts";
import {
  agentDisallowsHttpMcp,
  antigravityColdStartGraceMillis,
  extractAcpConfigInfo,
  extractAcpModeInfo,
  extractAcpTargetPaths,
  handleAcpNotification,
  isAntigravityAuthError,
  isAntigravityNonRetryableResumeError,
  parseAcpModelDiscovery,
  pickAcpOptionId,
  resolveAcpEffortValue,
  resolveLoadedAcpSessionId,
  type TrackedAcpToolCall,
  validateGoogleAuthUrl,
} from "./antigravityProtocol.ts";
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
  type JsonRpcServerRequest,
  type JsonRpcTransport,
} from "./jsonRpcTransport.ts";
import { createProbeTracker } from "./modelDiscovery.ts";
import {
  getStudioDocumentToolSchemas,
  tryHandleStudioDocumentRpcRequest,
} from "./documentOpsTools.ts";
import {
  type AcpHttpMcpServerConfig,
  startStudioDocumentMcpHttpServer,
  type StudioDocumentMcpHttpServerHandle,
} from "./studioDocumentMcpHttp.ts";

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
 *   and `toolCall.rawInput`) with fail-closed `evaluateStudioFileWritePolicy` and
 *   `doesDirectoryGrantEncloseProtectedRoot` across all permission tiers.
 * - Rejects persistent-only (`allow_always` / `reject_always`) permission choices
 *   for one-shot approvals so commands, fetches, and edits never mint persistent grants.
 * - Suppresses historical ACP `session/update` replays during `session/load` until
 *   `session/prompt` begins.
 */

export const antigravityDescriptor: HarnessAdapterDescriptor = {
  provider: "antigravity",
  displayName: "Antigravity",
  supportsResume: true,
  supportsReasoningEffort: true,
  canEnforceNewFileOnly: false,
  supportsAllowOnce: true,
  supportsModelDiscovery: true,
  installHint: "Download Antigravity (>= 1.5.1) from https://antigravity.google/download",
  authHint: "agy login",
};

export interface AntigravityAdapterOptions {
  readonly discoveryDeps?: CliDiscoveryDeps;
  readonly credentialLock?: CredentialLockService;
  readonly configDir?: string | null;
  readonly initTimeoutMillis?: number;
  readonly rpcTimeoutMillis?: number;
  readonly promptTimeoutMillis?: number;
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
    configDirEnvKey: "ANTIGRAVITY_HOME",
    runId: options.runId,
    binaryPath: options.binaryPath,
    args: ["acp"],
    cwd: options.cwd,
    configDir: options.antigravityHome,
    processHost: options.processHost,
    killGraceMillis: 1_500,
  });

const mapAcpApprovalKind = (toolKind: string, isFileWrite: boolean): StudioApprovalKind => {
  if (toolKind === "execute") {
    return "command";
  }
  if (toolKind === "delete") {
    return "file_delete";
  }
  if (isFileWrite) {
    return "file_write";
  }
  if (toolKind === "fetch") {
    return "network";
  }
  if (toolKind === "read" || toolKind === "search" || toolKind === "think" || toolKind === "tool") {
    return "tool";
  }
  return "other";
};

const handleAcpPermissionRequest = async (
  input: AdapterRunInput,
  signal: AbortSignal,
  request: JsonRpcServerRequest,
): Promise<unknown> => {
  const params = isRecord(request.params) ? request.params : {};
  const acpOptions = Array.isArray(params.options) ? params.options : [];
  const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
  const toolKind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "other";
  const title = clampStudioTitle(toolCall.title, "Approve action");
  const targetPaths = extractAcpTargetPaths(params);
  const primaryPath = targetPaths[0] ?? null;
  const isFileWrite =
    toolKind === "edit" || toolKind === "write" || toolKind === "delete" || toolKind === "move";

  const rejectResult = () => {
    const denyId = pickAcpOptionId(acpOptions, "denied");
    return denyId !== null
      ? { outcome: { outcome: "selected", optionId: denyId } }
      : { outcome: { outcome: "cancelled" } };
  };
  const allowResult = () => {
    // Strictly one-shot (`allow_once` / `allow`); NEVER falls back to `allow_always`.
    const allowId = pickAcpOptionId(acpOptions, "approved");
    return allowId !== null
      ? { outcome: { outcome: "selected", optionId: allowId } }
      : { outcome: { outcome: "cancelled" } };
  };

  if (signal.aborted || input.abortSignal.aborted) {
    return { outcome: { outcome: "cancelled" } };
  }

  // Never allow the agent to switch out of supervised mode (e.g. into `yolo`/`auto`).
  if (toolKind === "switch_mode") {
    return rejectResult();
  }

  const mode = input.target.options.permissionMode;
  const isReadOnlyOrNetwork =
    toolKind === "read" || toolKind === "search" || toolKind === "think" || toolKind === "fetch";
  const hasProtectedRoots = input.protectedRoots.some((root) => root.trim().length > 0);

  // Enforce protected-root & directory-grant containment on EVERY non-read-only tool
  // that exposes target paths (`edit`, `write`, `delete`, `move`, `execute`, `other`, etc.).
  if (!isReadOnlyOrNetwork && targetPaths.length > 0) {
    let allAllowed = true;
    for (const candidate of targetPaths) {
      const policy = evaluateStudioFileWritePolicy({
        workDir: input.workDir,
        targetPath: candidate,
        mode,
        protectedRoots: input.protectedRoots,
        allowCreateInSupervised: false,
        canEnforceNewFileOnly: false,
      });
      if (
        policy.decision === "deny" ||
        doesDirectoryGrantEncloseProtectedRoot(candidate, input.workDir, input.protectedRoots)
      ) {
        return rejectResult();
      }
      if (policy.decision !== "allow") {
        allAllowed = false;
      }
    }
    if (isFileWrite && allAllowed) {
      return allowResult();
    }
  }

  // Because `agy acp` has no OS-level write sandbox to lock `library/`, `imports/`,
  // `studio.sqlite`, or other accounts' scopes, reject unsandboxed `execute` commands
  // whenever `protectedRoots` are active so containment can never be bypassed.
  if (toolKind === "execute" && hasProtectedRoots) {
    return rejectResult();
  }

  // In `full_access`:
  // - Auto-approve read-only / network tools (`read`, `search`, `think`, `fetch`).
  // - Only auto-approve `execute` commands when NO protected roots are active.
  // - Never auto-approve pathless writes or unclassified `"other"`/unknown tools.
  // Still cancels if only `allow_always` exists.
  if (
    mode === "full_access" &&
    (isReadOnlyOrNetwork || (toolKind === "execute" && !hasProtectedRoots))
  ) {
    return allowResult();
  }

  // Reject persistent-only permission requests before prompting so a one-shot
  // "Allow once" button can never fail closed silently or mint an `allow_always` grant.
  if (pickAcpOptionId(acpOptions, "approved") === null) {
    return { outcome: { outcome: "cancelled" } };
  }

  const mediated = await requestMediatedApproval({
    input,
    signal,
    kind: mapAcpApprovalKind(toolKind, isFileWrite),
    title,
    plainSummary:
      primaryPath !== null
        ? `Antigravity wants permission to ${title.toLowerCase()} (${primaryPath}).`
        : `Antigravity wants permission: ${title}.`,
    technicalDetails: params,
    targetPath: primaryPath,
  });

  if (mediated.outcome === "approved") {
    return allowResult();
  }
  if (mediated.outcome === "denied") {
    return rejectResult();
  }
  return { outcome: { outcome: "cancelled" } };
};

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

const configureAcpSession = async (params: {
  readonly rpc: JsonRpcTransport;
  readonly sessionId: string;
  readonly sessionMeta: unknown;
  readonly input: AdapterRunInput;
  readonly signal: AbortSignal;
  readonly rpcTimeoutMillis: number;
}): Promise<void> => {
  const { rpc, sessionId, sessionMeta, input, signal, rpcTimeoutMillis } = params;
  const modeInfo = extractAcpModeInfo(sessionMeta);
  if (modeInfo.advertisesModes && modeInfo.matchedSupervisedModeId === null) {
    // Server advertised modes (e.g. `yolo`/`auto`) without any supervised/ask mode.
    throw new Error("antigravity_supervised_mode_unavailable");
  }
  const targetModeId = modeInfo.matchedSupervisedModeId ?? "default";
  try {
    const racedMode = await raceWithAbort(
      rpc.request("session/set_mode", { sessionId, modeId: targetModeId }, rpcTimeoutMillis),
      signal,
    );
    if (racedMode.aborted) {
      throw new Error("run_aborted");
    }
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
      modeInfo.currentModeId.toLowerCase() === targetModeId.toLowerCase();
    if (!alreadySupervised) {
      throw new Error("antigravity_supervised_mode_unavailable", { cause: modeError });
    }
  }

  // Best-effort ACP config option selection when advertised by `session/new` or `session/load`.
  let { modelConfigId, thoughtLevelConfigId, thoughtLevelValues } =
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
      }
    } catch (modelError) {
      if (signal.aborted || isJsonRpcTransportFailure(rpc, modelError)) {
        throw modelError;
      }
      // Older ACP builds rely on `model` in `session/prompt`.
    }
  }

  const effort = input.target.options.reasoningEffort;
  if (thoughtLevelConfigId !== null && effort !== undefined && !signal.aborted) {
    try {
      const racedEffort = await raceWithAbort(
        rpc.request(
          "session/set_config_option",
          {
            sessionId,
            configId: thoughtLevelConfigId,
            value: resolveAcpEffortValue(effort, thoughtLevelValues),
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
};

export const makeAntigravityAdapter = (options: AntigravityAdapterOptions = {}): HarnessAdapter => {
  const credentialLock = options.credentialLock ?? makeCredentialLock();
  const initTimeoutMillis = options.initTimeoutMillis ?? antigravityColdStartGraceMillis;
  const rpcTimeoutMillis = options.rpcTimeoutMillis ?? 30_000;
  const promptTimeoutMillis = options.promptTimeoutMillis ?? defaultPromptTimeoutMillis;
  const spawnAcp = options.spawnAcp ?? defaultSpawnAcp;
  const probeTracker = createProbeTracker();
  const accountTracker = makeAccountSessionTracker();
  const activeRuns = new Set<ActiveAcpRun>();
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

    retireSessions: async ({ configDir, credentialGeneration }) => {
      await credentialLock.withWriteLock(
        { provider: "antigravity", configDir },
        async (nextGeneration) => {
          prober.invalidate();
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
      prober.invalidate();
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
      const initialConfigDir = options.configDir ?? baseEnv.ANTIGRAVITY_HOME ?? null;
      const initialCanonicalConfigDir = canonicalizeConfigDir(initialConfigDir);
      const startGeneration = credentialLock.generationOf({
        provider: "antigravity",
        configDir: initialConfigDir,
      });
      const probeEpoch = prober.currentEpoch();
      const capability = await prober.probeForRun({ bypassCache: true });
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
      let cancelPromise: Promise<void> | undefined;
      let terminalEmitted = false;
      let cancelNotifySent = false;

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
              handleAcpNotification(input, notification, trackedTools);
            },
            onServerRequest: (request) => {
              if (request.method === "session/request_permission") {
                if (!isTurnActiveForParams(request.params)) {
                  return { outcome: { outcome: "cancelled" } };
                }
                return handleAcpPermissionRequest(input, cancelController.signal, request);
              }
              if (isTurnActiveForParams(request.params)) {
                const docOp = tryHandleStudioDocumentRpcRequest(input, request);
                if (docOp !== undefined) return docOp;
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

          if (input.documentOps !== undefined && !agentDisallowsHttpMcp(initResp)) {
            docMcpServer = await startStudioDocumentMcpHttpServer(
              input.documentOps,
              getStudioDocumentToolSchemas(input),
              cancelController.signal,
            );
          }
          const opened = await openOrResumeAcpSession({
            rpc,
            input,
            signal: cancelController.signal,
            rpcTimeoutMillis,
            mcpServers: docMcpServer !== undefined ? [docMcpServer.mcpServerConfig] : [],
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

          await configureAcpSession({
            rpc,
            sessionId: boundSessionId,
            sessionMeta,
            input,
            signal: cancelController.signal,
            rpcTimeoutMillis,
          });

          if (cancelController.signal.aborted) {
            emitAbortedTerminal("Antigravity credentials changed before the turn could start.");
            return;
          }

          const effectivePrompt = resolveEffectivePrompt(input, fellBackToFreshSession);
          // ACP replays prior conversation chunks/tools during `session/load`; only forward
          // `session/update` notifications while `session/prompt` is active for this turn.
          acceptingTurnUpdates = true;
          let racedPrompt:
            { readonly aborted: true } | { readonly aborted: false; readonly value: unknown };
          try {
            racedPrompt = await raceWithAbort(
              rpc.request(
                "session/prompt",
                {
                  sessionId: boundSessionId,
                  prompt: [{ type: "text", text: effectivePrompt }],
                  ...(input.target.model.length > 0 ? { model: input.target.model } : {}),
                },
                promptTimeoutMillis,
              ),
              cancelController.signal,
            );
          } finally {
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
            emitTerminalOnce({ status: "completed" });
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
          await terminateProc?.(disposeGraceMillis).catch(() => undefined);
        }
      })();

      return { cancel, done };
    },
  };
};
