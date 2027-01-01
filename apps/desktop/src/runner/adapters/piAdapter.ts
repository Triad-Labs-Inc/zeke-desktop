import type { RunnerModelInfo, RunnerProviderCapability, RunProviderLimit } from "@zeke/shared";
import { studioProviderPermissionModes } from "@zeke/shared/studioState";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import semver from "semver";
import type {
  AdapterRunHandle,
  AdapterRunInput,
  HarnessAdapter,
  HarnessAdapterDescriptor,
} from "../HarnessAdapter.ts";
import { connectionGatewayServerName } from "../connections/connectionGateway.ts";
import { canPiUseConnectedApps } from "../../studio/agentsWithApps.ts";
import { piInstallCommand } from "../../studio/providerSetup.ts";
import { resolveFinderSafePathAsync } from "../pathResolver.ts";
import { resolveConfigDir } from "../providerEnv.ts";
import { refuseUnheldRun } from "../readOnlyRun.ts";
import {
  buildProviderChildEnv,
  clampStudioTitle,
  isRecord,
  raceWithAbort,
  requestMediatedApproval,
  resolveEffectivePrompt,
  type SpawnedStdioTransport,
  spawnTrackedStdioChild,
} from "./adapterUtils.ts";
import {
  type CliDiscoveryDeps,
  defaultExecProbe,
  findCliBinary,
  parseCliVersion,
} from "./cliDiscovery.ts";
import {
  canonicalizeConfigDir,
  type CredentialLockService,
  makeAccountSessionTracker,
  makeCredentialLock,
} from "./credentialLock.ts";
import { hasStudioTools, listStudioTools } from "./documentOpsTools.ts";
import { createProbeTracker, type ProbeTracker } from "./modelDiscovery.ts";
import { limitFromText } from "./providerLimit.ts";
import { withParagraphBreaks } from "./paragraphBreaks.ts";
import {
  type MaterializedPiExtension,
  materializeZekePiExtension,
  piMinimumVersionForApps,
  zekeGatewayTokenEnv,
  zekeGatewayUrlEnv,
  zekePiGateNonceEnv,
  zekeStudioMcpTokenEnv,
  zekeStudioMcpUrlEnv,
} from "./piExtension.ts";
import {
  createPiEventHandlerState,
  createPiRpcTransport,
  evaluatePiToolGate,
  handlePiRpcStreamEvent,
  isPiRpcTransportFailure,
  parsePiDiscoveredInventory,
  parsePiToolGateRequest,
  piDiscoveryTimeoutMillis,
  piMinimumVersion,
  type PiDiscoveredInventory,
  type PiRpcRecord,
  type PiRpcTransport,
  probePiInventory,
  resolvePiModelSlug,
  resolvePiTurnThinkingLevel,
} from "./piProtocol.ts";
import { makeTurnClock, type RunGateway, startRunGateway, withPlainGateway } from "./runGateway.ts";
import {
  startStudioDocumentMcpHttpServer,
  type StudioDocumentMcpHttpServerHandle,
} from "./studioDocumentMcpHttp.ts";

/**
 * Pi harness adapter speaking Pi's `--mode rpc` JSONL protocol over stdio to
 * the user's unmodified local `pi` binary (`>= 0.50.0`).
 *
 * Security & lifecycle invariants:
 * - Never auto-installs or signs into Pi; surfaces explicit vendor commands.
 * - Materializes a private `0700` per-run extension (`--extension`) carrying a
 *   128-bit `gateNonce` and loopback `StudioDocumentMcpHttpServer` credentials
 *   (cleared from `process.env` immediately upon extension load) and cleans it
 *   up deterministically in `finally`.
 * - Routes every non-document Pi `tool_call` through Zeke's authoritative runner
 *   permission gate, which answers by the permission mode.
 * - Sends best-effort `clear_queue` + `abort` over RPC on cancellation before
 *   OS process-group teardown through `ProcessHost`.
 */

/**
 * A Pi run without its own setup (`AdapterRunInput.withoutOwnSetup`), beside Zeke's gate.
 * Checked against Pi 1.0.4 and 1.11.0 (`readOnlyAgents.ts`); an older one doesn't know
 * `--no-mcp`. An extension runs as it loads, and one can put a tool of its own in the place
 * of `read`, which the gate lets through by that name. Pi starts the servers in `mcp.json` by
 * itself, and installs the packages in its settings that are missing unless it is `--offline`.
 * Its providers, models and sign-ins are in other files, which stay.
 */
const piArgsWithoutOwnSetup: ReadonlyArray<string> = [
  "--no-approve",
  "--no-extensions",
  "--no-mcp",
  "--no-skills",
  "--no-prompt-templates",
  "--offline",
];

/** What keeps a Pi run that may only read to it. */
const readOnlyPiArgs = (input: AdapterRunInput): ReadonlyArray<string> => [
  ...piArgsWithoutOwnSetup,
  "--tools",
  ["read", "grep", "find", "ls", ...listStudioTools(input).map(({ name }) => name)].join(","),
];

export const piDescriptor: HarnessAdapterDescriptor = {
  provider: "pi",
  driverKind: "pi",
  defaultProviderInstanceId: "pi:default",
  displayName: "Pi",
  supportsResume: true,
  supportsReasoningEffort: true,
  canEnforceNewFileOnly: false,
  supportsAllowOnce: true,
  supportsModelDiscovery: true,
  installHint: piInstallCommand,
  authHint: "pi",
  supportedPermissionModes: studioProviderPermissionModes.pi,
};

export interface PiAdapterOptions {
  /** `canPiUseConnectedApps` unless a test says otherwise. */
  readonly canUseConnectedApps?: boolean;
  readonly discoveryDeps?: CliDiscoveryDeps;
  readonly probeInventory?: (options: {
    readonly binaryPath: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMillis: number;
    readonly tracker: ProbeTracker;
  }) => Promise<PiDiscoveredInventory | null>;
  readonly credentialLock?: CredentialLockService;
  readonly configDir?: string | null;
  readonly rpcTimeoutMillis?: number;
  readonly promptTimeoutMillis?: number;
  readonly spawnPi?: (options: {
    readonly runId: string;
    readonly binaryPath: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly configDir: string | null;
    readonly extraEnv: Readonly<Record<string, string | undefined>>;
    readonly processHost: AdapterRunInput["processHost"];
  }) => Promise<SpawnedStdioTransport>;
}

interface ActivePiRun {
  readonly canonicalConfigDir: string;
  readonly credentialGeneration: number;
  readonly retire: () => Promise<void>;
  readonly dispose: (graceMillis?: number) => void;
}

const piConfigDirEnvKey = "PI_CODING_AGENT_DIR";
const piFallbackModels: ReadonlyArray<string> = ["default"];
const defaultReadyCacheTtlMillis = 15_000;
const defaultPromptTimeoutMillis = 30 * 60 * 1_000;

const piExtraBinaryCandidates = (home: string): ReadonlyArray<string> => [
  path.join(home, ".local", "bin", "pi"),
  "/opt/homebrew/bin/pi",
  "/usr/local/bin/pi",
];

const isExistingSessionFile = (candidate: string | null): candidate is string => {
  if (candidate === null || candidate.trim().length === 0) {
    return false;
  }
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
};

const defaultSpawnPi = (options: {
  readonly runId: string;
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly configDir: string | null;
  readonly extraEnv: Readonly<Record<string, string | undefined>>;
  readonly processHost: AdapterRunInput["processHost"];
}): Promise<SpawnedStdioTransport> =>
  spawnTrackedStdioChild({
    provider: "pi",
    configDirEnvKey: piConfigDirEnvKey,
    runId: options.runId,
    binaryPath: options.binaryPath,
    args: options.args,
    cwd: options.cwd,
    configDir: options.configDir,
    extraEnv: options.extraEnv,
    processHost: options.processHost,
    killGraceMillis: 1_500,
  });

const buildPiCapability = (overrides: {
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
    provider: "pi",
    status: overrides.status,
    binaryPath: overrides.binaryPath,
    version: overrides.version,
    minimumVersion: piMinimumVersion,
    configDir: overrides.configDir,
    models: discovered !== undefined ? discovered.map((m) => m.id) : piFallbackModels,
    ...(discovered !== undefined ? { modelInfos: discovered } : {}),
    authCommand: "pi",
    installCommand: piInstallCommand,
    detail: overrides.detail,
  };
};

const handleExtensionUiRequest = async (options: {
  readonly transport: PiRpcTransport;
  readonly event: PiRpcRecord;
  readonly gateNonce: string;
  readonly input: AdapterRunInput;
  readonly signal: AbortSignal;
}): Promise<void> => {
  const { transport, event, gateNonce, input, signal } = options;
  const id = typeof event.id === "string" ? event.id : null;
  const method = typeof event.method === "string" ? event.method : "";
  if (id === null) {
    return;
  }

  // Fire-and-forget Pi UI notifications need no RPC response.
  if (
    method === "notify" ||
    method === "setStatus" ||
    method === "setWidget" ||
    method === "setTitle" ||
    method === "set_editor_text"
  ) {
    return;
  }

  // Verified Zeke Studio tool permission gate from our ephemeral extension.
  const gate = parsePiToolGateRequest(event, gateNonce);
  if (gate !== null) {
    const allowed = await evaluatePiToolGate({ input, signal, gate }).catch(() => false);
    transport.send({
      type: "extension_ui_response",
      id,
      confirmed: allowed,
    });
    return;
  }

  // Non-gate confirmation dialogs from user-installed Pi extensions route to mediated approval.
  if (method === "confirm") {
    const title = clampStudioTitle(event.title, "Approve Pi action");
    const message =
      typeof event.message === "string" && event.message.trim().length > 0
        ? event.message.trim().slice(0, 240)
        : title;
    const mediated = await requestMediatedApproval({
      input,
      signal,
      kind: "other",
      title,
      plainSummary: `Pi extension asks: ${message}`,
      technicalDetails: event,
      targetPath: null,
      // The extension's own question, not one of Zeke's permissions.
      inFullAccess: "ask",
    });
    if (mediated.outcome === "cancelled") {
      transport.send({ type: "extension_ui_response", id, cancelled: true });
    } else {
      transport.send({
        type: "extension_ui_response",
        id,
        confirmed: mediated.outcome === "approved",
      });
    }
    return;
  }

  // Unsupported interactive dialogs (`select`, `input`, `editor`) cancel cleanly so Pi never hangs.
  transport.send({ type: "extension_ui_response", id, cancelled: true });
};

export const makePiAdapter = (options: PiAdapterOptions = {}): HarnessAdapter => {
  const canUseConnectedApps = options.canUseConnectedApps ?? canPiUseConnectedApps;
  const credentialLock = options.credentialLock ?? makeCredentialLock();
  const rpcTimeoutMillis = options.rpcTimeoutMillis ?? 30_000;
  const promptTimeoutMillis = options.promptTimeoutMillis ?? defaultPromptTimeoutMillis;
  const spawnPi = options.spawnPi ?? defaultSpawnPi;
  const probeTracker = createProbeTracker();
  const accountTracker = makeAccountSessionTracker();
  const activeRuns = new Set<ActivePiRun>();
  let disposeEpoch = 0;

  let invalidationEpoch = 0;
  let cachedReady:
    { readonly capability: RunnerProviderCapability; readonly expiresAt: number } | undefined;

  const invalidateCache = () => {
    invalidationEpoch += 1;
    cachedReady = undefined;
  };

  const probePiCapability = async (probeOptions?: {
    readonly useCache?: boolean;
  }): Promise<RunnerProviderCapability> => {
    if (
      probeOptions?.useCache === true &&
      cachedReady !== undefined &&
      Date.now() < cachedReady.expiresAt
    ) {
      return cachedReady.capability;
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
      binaryName: "pi",
      extraCandidates: piExtraBinaryCandidates,
    };
    const binaryPath = deps.findBinary
      ? deps.findBinary(
          {
            provider: "pi",
            binaryName: "pi",
            minimumVersion: piMinimumVersion,
            installCommand: piInstallCommand,
            authCommand: "pi",
            configDirEnvKey: piConfigDirEnvKey,
            fallbackModels: piFallbackModels,
            extraCandidates: piExtraBinaryCandidates,
            probeAuth: async () => ({ signedIn: false, detail: "Configure Pi." }),
          },
          resolvedPath,
        )
      : findCliBinary(binarySpec, resolvedPath, explicitHome ?? homedir());

    const requestedConfigDir = resolveConfigDir(options.configDir, undefined);
    if (binaryPath === null) {
      return buildPiCapability({
        status: "not_installed",
        binaryPath: null,
        version: null,
        configDir: requestedConfigDir,
        detail: "pi CLI was not found on PATH.",
      });
    }

    const probeEnv = buildProviderChildEnv({
      provider: "pi",
      configDirEnvKey: piConfigDirEnvKey,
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
    const version =
      versionResult.timedOut || versionResult.exitCode !== 0
        ? null
        : parseCliVersion(`${versionResult.stdout}\n${versionResult.stderr}`);

    if (version === null || !semver.gte(version, piMinimumVersion)) {
      return buildPiCapability({
        status: "unsupported_version",
        binaryPath,
        version,
        configDir: requestedConfigDir,
        detail:
          version === null
            ? `Could not determine pi CLI version (requires >= ${piMinimumVersion}).`
            : `pi ${version} is below the required minimum ${piMinimumVersion}.`,
      });
    }

    const inventoryRunner = options.probeInventory ?? probePiInventory;
    const inventory = await inventoryRunner({
      binaryPath,
      env: probeEnv,
      timeoutMillis: deps.modelProbeTimeoutMillis ?? piDiscoveryTimeoutMillis,
      tracker: probeTracker,
    });
    const resolvedConfigDir = resolveConfigDir(requestedConfigDir, baseEnv[piConfigDirEnvKey]);

    if (inventory === null || !inventory.authenticated) {
      return buildPiCapability({
        status: "signed_out",
        binaryPath,
        version,
        configDir: resolvedConfigDir,
        detail: "Configure a model provider in Pi by running `pi`.",
      });
    }

    const capability = buildPiCapability({
      status: "ready",
      binaryPath,
      version,
      configDir: resolvedConfigDir,
      detail: "Pi is ready.",
      modelInfos: inventory.models,
    });

    if (startEpoch === invalidationEpoch) {
      cachedReady = {
        capability,
        expiresAt: Date.now() + defaultReadyCacheTtlMillis,
      };
    }
    return capability;
  };

  return {
    kind: "local_cli",
    provider: "pi",
    descriptor: piDescriptor,

    probeCapability: (): Promise<RunnerProviderCapability> =>
      probePiCapability({ useCache: false }),

    retireSessions: async ({ configDir, credentialGeneration }) => {
      await credentialLock.withWriteLock(
        { provider: "pi", configDir },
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

    startRun: async (givenInput: AdapterRunInput): Promise<AdapterRunHandle> => {
      let gateway: RunGateway | undefined;
      const turnClock = makeTurnClock(promptTimeoutMillis);
      const input: AdapterRunInput = {
        ...givenInput,
        emitter: withPlainGateway(
          givenInput.emitter,
          connectionGatewayServerName,
          () => gateway?.token,
        ),
      };
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const startDisposeEpoch = disposeEpoch;
      const baseEnv = options.discoveryDeps?.baseEnv ?? process.env;
      const initialConfigDir = resolveConfigDir(options.configDir, baseEnv[piConfigDirEnvKey]);
      const initialCanonicalConfigDir = canonicalizeConfigDir(initialConfigDir);
      const startGeneration = credentialLock.generationOf({
        provider: "pi",
        configDir: initialConfigDir,
      });

      const capability = await probePiCapability({ useCache: true });
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (startDisposeEpoch !== disposeEpoch) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "pi_adapter_disposed",
          errorMessage: "Pi runner stopped.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (capability.status !== "ready" || capability.binaryPath === null) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: `provider_${capability.status}`,
          errorMessage:
            capability.detail ??
            "Pi CLI is not ready. Check that `pi` is installed and configured.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (refuseUnheldRun(input, capability)) {
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (
        canonicalizeConfigDir(capability.configDir) !== initialCanonicalConfigDir ||
        credentialLock.generationOf({ provider: "pi", configDir: capability.configDir }) !==
          startGeneration
      ) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "pi_session_retired",
          errorMessage: "Pi configuration changed before the turn could start.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const binaryPath = capability.binaryPath;
      const piConfigDir = capability.configDir;
      const canonicalConfigDir = canonicalizeConfigDir(piConfigDir);
      const reconciled = await accountTracker.reconcileRun({
        credentialLock,
        provider: "pi",
        configDir: piConfigDir,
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
          errorCode: "pi_session_retired",
          errorMessage: "Pi session was retired before the turn could start.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const runCredentialGeneration = reconciled.runCredentialGeneration;
      const cancelController = new AbortController();
      let userCancelled = false;
      let retiredByCredentials = false;
      let disposedByAdapter = false;
      let disposeGraceMillis: number | undefined;
      let transport: PiRpcTransport | undefined;
      let terminateProc: ((graceMillis?: number) => Promise<void>) | undefined;
      let docMcpServer: StudioDocumentMcpHttpServerHandle | undefined;
      let materializedExt: MaterializedPiExtension | undefined;
      let cancelPromise: Promise<void> | undefined;
      let terminalEmitted = false;
      let abortRpcSent = false;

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
                  errorCode: "pi_session_retired",
                  errorMessage: retiredDetail,
                }
              : {
                  status: "failed",
                  errorCode: "pi_adapter_disposed",
                  errorMessage: "Pi runner stopped.",
                },
        );
      };

      const sendBestEffortAbort = async () => {
        if (abortRpcSent || transport === undefined || transport.isClosed()) {
          return;
        }
        abortRpcSent = true;
        await Promise.allSettled([
          transport.request({ type: "clear_queue" }, 500),
          transport.request({ type: "abort" }, 800),
        ]);
      };

      const shutdownProcess = async (reason: string, graceMillis?: number) => {
        await sendBestEffortAbort();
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
        let activeRunEntry: ActivePiRun | undefined;
        try {
          const setup = await credentialLock.withReadLock(
            { provider: "pi", configDir: piConfigDir },
            async (gen) => {
              if (isUserCancelled() || startDisposeEpoch !== disposeEpoch) {
                return null;
              }
              if (gen !== runCredentialGeneration) {
                retiredByCredentials = true;
                return null;
              }
              input.emitter.emitStarted();
              const entry: ActivePiRun = {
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
            emitAbortedTerminal("Pi credentials changed before the turn could start.");
            return;
          }

          materializedExt = await materializeZekePiExtension();
          if (hasStudioTools(input)) {
            docMcpServer = await startStudioDocumentMcpHttpServer(input, cancelController.signal);
          }
          if (
            canUseConnectedApps &&
            capability.version !== null &&
            semver.gte(capability.version, piMinimumVersionForApps)
          ) {
            gateway = await startRunGateway(
              input,
              connectionGatewayServerName,
              turnClock,
              cancelController.signal,
            );
          }

          const extraEnv: Record<string, string | undefined> = {
            [zekePiGateNonceEnv]: materializedExt.gateNonce,
            ...(docMcpServer !== undefined
              ? {
                  [zekeStudioMcpUrlEnv]: docMcpServer.url,
                  [zekeStudioMcpTokenEnv]: docMcpServer.token,
                }
              : {}),
            ...(gateway !== undefined
              ? { [zekeGatewayUrlEnv]: gateway.url, [zekeGatewayTokenEnv]: gateway.token }
              : {}),
          };

          const launchPiProcess = async (sessionFile: string | null) => {
            const args = [
              "--mode",
              "rpc",
              ...(sessionFile !== null ? ["--session", sessionFile] : []),
              "--extension",
              materializedExt!.extensionPath,
              ...(input.readOnly === true
                ? readOnlyPiArgs(input)
                : input.withoutOwnSetup === true
                  ? piArgsWithoutOwnSetup
                  : []),
            ];
            const spawnPromise = spawnPi({
              runId: input.runId,
              binaryPath,
              args,
              cwd: input.workDir,
              configDir: piConfigDir,
              extraEnv,
              processHost: input.processHost,
            });
            const racedSpawn = await raceWithAbort(spawnPromise, cancelController.signal);
            if (racedSpawn.aborted) {
              void spawnPromise
                .then((lateProc) => lateProc.terminate(disposeGraceMillis))
                .catch(() => undefined);
              return null;
            }
            return racedSpawn.value;
          };

          const wantedResumePath =
            input.nativeSessionRef !== null && isExistingSessionFile(input.nativeSessionRef)
              ? input.nativeSessionRef
              : null;
          let fellBackToFreshSession = input.nativeSessionRef !== null && wantedResumePath === null;

          const proseEmitter = withParagraphBreaks(input.emitter);
          const eventState = createPiEventHandlerState();
          let acceptingTurnEvents = false;
          let resolveTurnEnd: ((outcome: "ended" | "closed") => void) | undefined;
          const turnEndedPromise = new Promise<"ended" | "closed">((resolve) => {
            resolveTurnEnd = resolve;
          });

          const wireTransport = (proc: SpawnedStdioTransport): PiRpcTransport => {
            const rpc = createPiRpcTransport({
              stdin: proc.stdin,
              stdout: proc.stdout,
              onClose: () => {
                if (acceptingTurnEvents) {
                  resolveTurnEnd?.("closed");
                }
              },
              onEvent: (event) => {
                if (event.type === "extension_ui_request") {
                  void handleExtensionUiRequest({
                    transport: rpc,
                    event,
                    gateNonce: materializedExt!.gateNonce,
                    input,
                    signal: cancelController.signal,
                  });
                  return;
                }
                if (!acceptingTurnEvents || cancelController.signal.aborted || isUserCancelled()) {
                  return;
                }
                const { turnEnded } = handlePiRpcStreamEvent(proseEmitter, event, eventState);
                if (turnEnded) {
                  resolveTurnEnd?.("ended");
                }
              },
            });
            return rpc;
          };

          const openSession = async (sessionFile: string | null) => {
            const proc = await launchPiProcess(sessionFile);
            if (proc === null) {
              return null;
            }
            terminateProc = proc.terminate;
            if (cancelController.signal.aborted || startDisposeEpoch !== disposeEpoch) {
              await proc.terminate(disposeGraceMillis).catch(() => undefined);
              return null;
            }
            const rpc = wireTransport(proc);
            transport = rpc;
            const racedState = await raceWithAbort(
              rpc.request({ type: "get_state" }, rpcTimeoutMillis),
              cancelController.signal,
            );
            if (racedState.aborted) {
              return null;
            }
            return { rpc, stateData: racedState.value };
          };

          let opened: { readonly rpc: PiRpcTransport; readonly stateData: unknown } | null = null;
          if (wantedResumePath !== null) {
            try {
              opened = await openSession(wantedResumePath);
            } catch {
              transport?.close("resume_fallback");
              await terminateProc?.(500).catch(() => undefined);
              terminateProc = undefined;
              transport = undefined;
              fellBackToFreshSession = true;
            }
          }
          if (opened === null && !cancelController.signal.aborted) {
            opened = await openSession(null);
          }
          if (opened === null || cancelController.signal.aborted) {
            emitAbortedTerminal("Pi session stopped before starting.");
            return;
          }

          const { rpc, stateData } = opened;
          const sessionFile =
            isRecord(stateData) &&
            typeof stateData.sessionFile === "string" &&
            stateData.sessionFile.trim().length > 0
              ? stateData.sessionFile.trim()
              : isRecord(stateData) &&
                  typeof stateData.sessionId === "string" &&
                  stateData.sessionId.trim().length > 0
                ? stateData.sessionId.trim()
                : null;

          if (sessionFile !== null) {
            const boundValid = await credentialLock.withReadLock(
              { provider: "pi", configDir: piConfigDir },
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
                  nativeSessionRef: sessionFile,
                  configDir: piConfigDir,
                  accountFingerprint: null,
                  credentialGeneration: setup.expectedGen,
                });
                accountTracker.recordBoundSession({
                  canonicalConfigDir,
                  nativeSessionRef: sessionFile,
                  credentialGeneration: setup.expectedGen,
                  accountFingerprint: null,
                });
                return true;
              },
            );
            if (!boundValid) {
              emitAbortedTerminal("Pi credentials changed before the turn could start.");
              return;
            }
          }

          // Select model & reasoning effort when requested.
          const requestedModel = input.target.model.trim();
          let selectedModelRecord = null;
          if (requestedModel.length > 0 && requestedModel !== "default") {
            let reportedRawModels: PiDiscoveredInventory["rawModels"] = [];
            try {
              const racedModels = await raceWithAbort(
                rpc.request({ type: "get_available_models" }, rpcTimeoutMillis),
                cancelController.signal,
              );
              if (racedModels.aborted) {
                emitAbortedTerminal("Pi stopped before selecting model.");
                return;
              }
              reportedRawModels = parsePiDiscoveredInventory(
                racedModels.value,
                stateData,
              ).rawModels;
            } catch (err) {
              if (cancelController.signal.aborted || isPiRpcTransportFailure(rpc, err)) {
                throw err;
              }
            }
            const resolved = resolvePiModelSlug(requestedModel, reportedRawModels);
            if (resolved !== null) {
              selectedModelRecord = resolved.model;
              const racedSetModel = await raceWithAbort(
                rpc.request(
                  { type: "set_model", provider: resolved.provider, modelId: resolved.modelId },
                  rpcTimeoutMillis,
                ),
                cancelController.signal,
              );
              if (racedSetModel.aborted) {
                emitAbortedTerminal("Pi stopped while setting model.");
                return;
              }
            }
          }

          const requestedEffort = input.target.options.reasoningEffort;
          const requestedExtra = input.target.options.extra;
          if (
            (requestedEffort !== undefined || requestedExtra?.thinking_level !== undefined) &&
            !cancelController.signal.aborted
          ) {
            const level = resolvePiTurnThinkingLevel({
              requestedExtra,
              requestedEffort,
              model: selectedModelRecord,
            });
            if (level !== null) {
              try {
                const racedThinking = await raceWithAbort(
                  rpc.request({ type: "set_thinking_level", level }, rpcTimeoutMillis),
                  cancelController.signal,
                );
                if (racedThinking.aborted) {
                  emitAbortedTerminal("Pi stopped while setting thinking level.");
                  return;
                }
              } catch (err) {
                if (cancelController.signal.aborted || isPiRpcTransportFailure(rpc, err)) {
                  throw err;
                }
                // Models without thinking support reject `set_thinking_level`; continue cleanly.
              }
            }
          }

          if (cancelController.signal.aborted) {
            emitAbortedTerminal("Pi stopped before sending prompt.");
            return;
          }

          const effectivePrompt = resolveEffectivePrompt(input, fellBackToFreshSession);
          acceptingTurnEvents = true;
          try {
            input.emitter.emitPromptHandedOver();
            const racedPromptAck = await raceWithAbort(
              rpc.request({ type: "prompt", message: effectivePrompt }, rpcTimeoutMillis),
              cancelController.signal,
            );
            if (racedPromptAck.aborted) {
              emitAbortedTerminal("Pi stopped while submitting prompt.");
              return;
            }

            // Wait for `agent_end` / `agent_settled`, transport close, abort, or prompt deadline.
            const turnOutcome = await Promise.race([
              turnEndedPromise,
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

            if (turnOutcome === "aborted" || cancelController.signal.aborted) {
              emitAbortedTerminal("Pi stopped before completing the turn.");
              return;
            }
            if (turnOutcome === "closed") {
              emitTerminalOnce({
                status: "failed",
                errorCode: "pi_unexpected_exit",
                errorMessage: "Pi exited unexpectedly before completing the turn.",
              });
              return;
            }
            if (turnOutcome === "timeout") {
              emitTerminalOnce({
                status: "failed",
                errorCode: "pi_timeout",
                errorMessage: "Pi timed out before finishing the turn.",
              });
              return;
            }
            if (eventState.turnErrorMessage !== null) {
              emitTerminalOnce({
                status: "failed",
                errorCode: "pi_provider_error",
                errorMessage: eventState.turnErrorMessage,
                limit: limitFromText(eventState.turnErrorMessage),
              });
              return;
            }
            emitTerminalOnce({ status: "completed" });
          } finally {
            acceptingTurnEvents = false;
          }
        } catch (error) {
          if (cancelController.signal.aborted || isUserCancelled()) {
            emitAbortedTerminal("Pi stopped before completing the turn.");
            return;
          }
          const message =
            error instanceof Error && error.message.trim().length > 0
              ? error.message.trim()
              : "Pi run failed unexpectedly.";
          emitTerminalOnce({
            status: "failed",
            errorCode: "pi_runtime_error",
            errorMessage: message,
          });
        } finally {
          input.abortSignal.removeEventListener("abort", onOuterAbort);
          if (activeRunEntry !== undefined) {
            activeRuns.delete(activeRunEntry);
          }
          transport?.close("run_finished");
          await docMcpServer?.close().catch(() => undefined);
          await gateway?.close().catch(() => undefined);
          await terminateProc?.(disposeGraceMillis).catch(() => undefined);
          await materializedExt?.cleanup();
          emitTerminalOnce({
            status: isUserCancelled() ? "cancelled" : "failed",
            ...(isUserCancelled()
              ? {}
              : { errorCode: "pi_unexpected_exit", errorMessage: "Pi exited unexpectedly." }),
          });
        }
      })();

      return { cancel, done };
    },
  };
};
