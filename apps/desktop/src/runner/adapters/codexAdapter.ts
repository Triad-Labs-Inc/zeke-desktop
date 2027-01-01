import type { RunnerProviderCapability } from "@zeke/shared";
import { canonicalJsonStringify } from "@zeke/shared/studioState";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { AdapterRunHandle, AdapterRunInput, HarnessAdapter } from "../HarnessAdapter.ts";
import { resolveConfigDir } from "../providerEnv.ts";
import { refuseUnheldRun, unheldCodeOf } from "../readOnlyRun.ts";
import {
  clampStudioId,
  clampStudioTitle,
  raceWithAbort,
  raceWithTimeout,
  resolveEffectivePrompt,
  type SpawnedStdioTransport,
  studioClientVersion,
} from "./adapterUtils.ts";
import {
  type CliDiscoveryDeps,
  createCapabilityProber,
  makeCodexCliSpec,
  type ProviderAuthProber,
  type ProviderCliAuthStatus,
} from "./cliDiscovery.ts";
import { sharedAgentServerId } from "../../studio/sharedAgentServers.ts";
import {
  type CodexConnectionGateway,
  readCodexConnectionOffer,
  serveCodexConnections,
} from "./codexConnectionGateway.ts";
import {
  codexAccountProbeTimeoutMillis,
  codexDidNotAnswer,
  probeCodexAccount,
  readCodexAccount,
} from "./codexAccount.ts";
import {
  buildCodexMcpServerConfig,
  codexDescriptor,
  codexServerKeyOf,
  defaultSpawnCodexServer,
  isCodexAuthError,
  mapCodexPermissionPolicy,
  openOrResumeCodexThread,
  resolveCodexTurnOptions,
} from "./codexProtocol.ts";
import { signInToCodex, signOutOfCodex } from "./codexSignIn.ts";
import {
  type ActiveTurnController,
  codexToolCallRefusal,
  type CodexTurnRouter,
  createCodexTurnRouter,
  extractTurnId,
  type TurnTerminalResult,
} from "./codexRouting.ts";
import {
  canonicalizeConfigDir,
  type CredentialLockService,
  makeAccountSessionTracker,
  makeCredentialLock,
} from "./credentialLock.ts";
import {
  codexConfigWithoutOwnSetup,
  readOnlyCodexPolicy,
  withCodexConfig,
} from "./codexReadOnly.ts";
import { hasStudioTools, studioDocumentMcpServerName } from "./documentOpsTools.ts";
import {
  startStudioDocumentMcpHttpServer,
  type StudioCallRefusal,
  type StudioDocumentMcpHttpServerHandle,
} from "./studioDocumentMcpHttp.ts";
import {
  createJsonRpcTransport,
  isJsonRpcTransportFailure,
  type JsonRpcTransport,
} from "./jsonRpcTransport.ts";
import { type CodexModelCatalog, createProbeTracker } from "./modelDiscovery.ts";
import { withParagraphBreaks } from "./paragraphBreaks.ts";
import { installVendorCli, updateVendorCli } from "./vendorCliInstall.ts";

/**
 * Codex harness adapter backed by user-installed `codex app-server --stdio`.
 *
 * Security & lifecycle invariants:
 * - Shares one persistent `codex app-server --stdio` daemon per
 *   `(canonicalBinaryPath, canonicalCodexHome, credentialGeneration)` spawned
 *   with `cwd: tmpdir()` and `sharedDaemon: true` so no chat directory leaks
 *   across chats/workspaces/accounts and single-turn cancellation never kills
 *   sibling chats, while `retireSessions` (generation-gated), `dispose(graceMillis)`,
 *   shutdown, and runner crashes cleanly reap its detached PGID.
 * - Every pooled daemon answers `account/read` once, right after `initialize`, and
 *   joins the pool only if someone is signed in. After that it answers from memory:
 *   it still names an account the user has since signed out of (seen on 0.179), so
 *   only a fresh process can tell. Turns therefore reuse a `"ready"` answer for its
 *   short cache TTL and then ask a throwaway process. Inside the TTL a turn still
 *   runs as the account that owns its thread, never as another one.
 * - Maps Zeke's 4 permission tiers fail-closed onto Codex v2 `approvalPolicy`
 *   and `sandboxPolicy`: `full_access` always runs in
 *   `danger-full-access` (see `mapCodexPermissionPolicy`).
 * - Holds `CredentialLock` read lock during setup and re-checks generation
 *   before emitting `ProviderSessionBound`.
 */

export { codexDescriptor };

export interface CodexAdapterOptions {
  readonly discoveryDeps?: CliDiscoveryDeps;
  readonly credentialLock?: CredentialLockService;
  readonly configDir?: string | null;
  readonly rpcTimeoutMillis?: number;
  /** How long a `"ready"` answer spares follow-up turns the account probe. */
  readonly readyTtlMillis?: number;
  readonly cancelConfirmTimeoutMillis?: number;
  readonly spawnServer?: (options: {
    readonly runId: string;
    readonly binaryPath: string;
    readonly cwd: string;
    readonly codexHome: string | null;
    readonly processHost: AdapterRunInput["processHost"];
  }) => Promise<SpawnedStdioTransport>;
}

/** A daemon that started but has nobody signed in, so it never joins the pool. */
class CodexSignedOutError extends Error {
  readonly status: ProviderCliAuthStatus;

  constructor(status: ProviderCliAuthStatus) {
    super(status.detail);
    this.name = "CodexSignedOutError";
    this.status = status;
  }
}

/** The daemon runs as someone other than the account this turn was checked against. */
class CodexAccountChangedError extends Error {
  constructor() {
    super("Codex account changed before the turn could start.");
    this.name = "CodexAccountChangedError";
  }
}

interface PooledCodexServer {
  readonly key: string;
  readonly canonicalCodexHome: string;
  readonly credentialGeneration: number;
  readonly transport: JsonRpcTransport;
  readonly terminate: (graceMillis?: number) => Promise<void>;
  readonly router: CodexTurnRouter;
  /** Who this daemon runs as, for as long as it lives. */
  account: ProviderCliAuthStatus;
  poolEntry: PoolEntry | undefined;
  retirePromise: Promise<void> | undefined;
  /**
   * The tools' server for each thread this daemon resumed. Codex reads a thread's
   * MCP config only as it loads the thread, and keeps it loaded between turns, so
   * the address must outlive the turn. Unloading it with `thread/unsubscribe`
   * instead would stop what the thread left running, and older versions refuse to
   * resume it until that is done, or have no such method. The thread's sub-agents get
   * the address too, so each call is checked to be from the turn at work
   * (`codexToolCallRefusal`), and between runs the server answers nobody. An idle
   * thread's server stays open, for Codex will only ever call this same address.
   */
  readonly toolServers: Map<string, StudioDocumentMcpHttpServerHandle>;
  /** The same for the gateway to the person's connected apps, from a thread's first turn on. */
  readonly connectionGateways: Map<string, CodexConnectionGateway>;
  /** The config each thread this daemon loaded was opened with (`threadConfigKeyOf`). */
  readonly threadConfigs: Map<string, string>;
}

const threadConfigKeyOf = (
  config: Readonly<Record<string, unknown>> | undefined,
  connectionsKey: string | undefined,
): string => canonicalJsonStringify([config ?? null, connectionsKey ?? null]);

/** Of a thread that Codex may or may not have loaded: no config has this key, so it is forked. */
const unknownThreadConfig = "unknown";

interface PoolEntry {
  readonly canonicalCodexHome: string;
  readonly credentialGeneration: number;
  readonly promise: Promise<PooledCodexServer>;
  /** Whether `promise` has resolved: its account answer is no longer fresh. */
  started: boolean;
}

export const makeCodexAdapter = (options: CodexAdapterOptions = {}): HarnessAdapter => {
  const credentialLock = options.credentialLock ?? makeCredentialLock();
  const rpcTimeoutMillis = options.rpcTimeoutMillis ?? 30_000;
  // Fits comfortably inside ProcessHost's cancel grace budget alongside `cancelRetireGraceMillis`
  // so verified interruption or pooled-daemon termination finishes before RunTerminal(cancelled).
  const cancelConfirmTimeoutMillis = options.cancelConfirmTimeoutMillis ?? 400;
  const cancelRetireGraceMillis = 250;
  const spawnServer = options.spawnServer ?? defaultSpawnCodexServer;
  const probeTracker = createProbeTracker();
  const rawWireEffortsByModel = new Map<string, ReadonlyArray<string>>();
  const fastServiceTierWireByModel = new Map<string, string>();
  const accountTracker = makeAccountSessionTracker();
  const pool = new Map<string, PoolEntry>();
  const liveServers = new Set<PooledCodexServer>();
  let disposeEpoch = 0;
  let catalogEpoch = 0;

  // An injected account check speaks for the pooled daemon too.
  const injectedProbeAuth = options.discoveryDeps?.probeAuth;

  const beginCatalogRead = () => {
    const startCatalogEpoch = catalogEpoch;
    return (catalog: CodexModelCatalog) => {
      if (startCatalogEpoch !== catalogEpoch) {
        return;
      }
      rawWireEffortsByModel.clear();
      for (const [modelId, efforts] of catalog.rawWireEffortsByModel) {
        rawWireEffortsByModel.set(modelId, efforts);
      }
      fastServiceTierWireByModel.clear();
      for (const [modelId, tier] of catalog.fastServiceTierWireByModel) {
        fastServiceTierWireByModel.set(modelId, tier);
      }
    };
  };

  const prober = createCapabilityProber({
    spec: makeCodexCliSpec(probeTracker, beginCatalogRead),
    configDir: options.configDir ?? null,
    ...(options.readyTtlMillis !== undefined ? { readyTtlMillis: options.readyTtlMillis } : {}),
    ...(options.discoveryDeps !== undefined ? { deps: options.discoveryDeps } : {}),
  });

  const retireServer = async (
    key: string,
    server: PooledCodexServer | undefined,
    poolEntry: PoolEntry | undefined,
    reason = "server_retired",
    graceMillis?: number,
  ) => {
    const effectiveEntry = poolEntry ?? server?.poolEntry;
    if (effectiveEntry !== undefined && pool.get(key) === effectiveEntry) {
      pool.delete(key);
    }
    if (server === undefined) {
      return;
    }
    if (server.retirePromise !== undefined) {
      await server.retirePromise;
      return;
    }
    liveServers.delete(server);
    let resolveRetire!: () => void;
    server.retirePromise = new Promise<void>((resolve) => {
      resolveRetire = resolve;
    });
    try {
      server.transport.close(reason);
      // Finish OS reaping BEFORE failing turns so RunTerminal never outruns daemon termination.
      await server.terminate(graceMillis).catch(() => undefined);
      server.router.failAllTurns(reason);
    } finally {
      for (const toolServer of server.toolServers.values()) {
        void toolServer.close().catch(() => undefined);
      }
      server.toolServers.clear();
      for (const gateway of server.connectionGateways.values()) {
        void gateway.handle.close().catch(() => undefined);
      }
      server.connectionGateways.clear();
      resolveRetire();
    }
  };

  /** The tools' server for a thread `server` is about to resume, answering for this run. */
  const serveThreadTools = async (
    server: PooledCodexServer,
    threadId: string,
    input: AdapterRunInput,
    signal: AbortSignal,
    refusalFor: StudioCallRefusal,
  ): Promise<StudioDocumentMcpHttpServerHandle> => {
    const existing = server.toolServers.get(threadId);
    if (existing !== undefined) {
      existing.serveRun(input, signal, refusalFor);
      return existing;
    }
    const started = await startStudioDocumentMcpHttpServer(input, signal, refusalFor);
    if (server.retirePromise === undefined) {
      server.toolServers.set(threadId, started);
    } else {
      await started.close().catch(() => undefined);
    }
    return started;
  };

  const getOrCreateServer = (
    input: AdapterRunInput,
    binaryPath: string,
    codexHome: string | null,
    credentialGeneration: number,
    /** The account to take as given; `null` asks the daemon itself. */
    knownAccount: ProviderCliAuthStatus | null,
  ): PoolEntry => {
    const key = codexServerKeyOf(binaryPath, codexHome, credentialGeneration);
    const existing = pool.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const startDisposeEpoch = disposeEpoch;
    const canonicalCodexHome = canonicalizeConfigDir(codexHome);
    let entryRef: PoolEntry | undefined;

    const promise: Promise<PooledCodexServer> = (async (): Promise<PooledCodexServer> => {
      // Always spawn the shared daemon in `tmpdir()` — never Chat 1's `workDir` —
      // so no chat's workspace leaks across sibling chats/accounts or blocks deletion.
      const proc = await spawnServer({
        runId: sharedAgentServerId("codex", randomUUID()),
        binaryPath,
        cwd: tmpdir(),
        codexHome,
        processHost: input.processHost,
      });

      if (startDisposeEpoch !== disposeEpoch) {
        await proc.terminate().catch(() => undefined);
        throw new Error("codex_adapter_disposed");
      }

      const router = createCodexTurnRouter();
      let serverInstance: PooledCodexServer | undefined;
      const transport = createJsonRpcTransport({
        stdin: proc.stdin,
        stdout: proc.stdout,
        onNotification: (notification) => router.handleNotification(notification),
        onServerRequest: (request) => router.handleServerRequest(request),
        onClose: (reason) => {
          void retireServer(key, serverInstance, entryRef, reason);
        },
      });

      const server: PooledCodexServer = {
        key,
        canonicalCodexHome,
        credentialGeneration,
        transport,
        terminate: proc.terminate,
        router,
        account: knownAccount ?? codexDidNotAnswer,
        poolEntry: entryRef,
        retirePromise: undefined,
        toolServers: new Map(),
        connectionGateways: new Map(),
        threadConfigs: new Map(),
      };
      serverInstance = server;
      liveServers.add(server);

      try {
        await transport.request(
          "initialize",
          {
            clientInfo: { name: "zeke-desktop", version: studioClientVersion },
            capabilities: { experimentalApi: true },
          },
          rpcTimeoutMillis,
        );
        transport.notify("initialized", {});
      } catch (error) {
        await retireServer(key, server, entryRef, "initialize_failed");
        throw error;
      }

      if (knownAccount === null) {
        server.account = await readCodexAccount(
          transport,
          Math.min(rpcTimeoutMillis, codexAccountProbeTimeoutMillis),
        ).catch(() => codexDidNotAnswer);
        if (!server.account.signedIn) {
          await retireServer(key, server, entryRef, "account_signed_out");
          throw new CodexSignedOutError(server.account);
        }
      }

      if (startDisposeEpoch !== disposeEpoch) {
        await retireServer(key, server, entryRef, "adapter_disposed");
        throw new Error("codex_adapter_disposed");
      }

      return server;
    })();

    const entry: PoolEntry = {
      canonicalCodexHome,
      credentialGeneration,
      promise,
      started: false,
    };
    entryRef = entry;
    pool.set(key, entry);
    void promise.then(
      (resolvedServer) => {
        resolvedServer.poolEntry = entry;
        entry.started = true;
      },
      () => {
        if (pool.get(key) === entry) {
          pool.delete(key);
        }
      },
    );
    return entry;
  };

  /**
   * The account check for one run. With no daemon yet, the one this turn needs
   * anyway starts here and answers for itself, so a first turn spawns once.
   */
  const probeAccountForRun =
    (
      input: AdapterRunInput,
      codexHome: string | null,
      startGeneration: number,
      startDisposeEpoch: number,
    ): ProviderAuthProber =>
    async (probe) => {
      const key = codexServerKeyOf(probe.binaryPath, codexHome, startGeneration);
      if (startDisposeEpoch !== disposeEpoch || input.abortSignal.aborted) {
        return codexDidNotAnswer;
      }
      const plan =
        pool.get(key)?.started === true
          ? ({ kind: "throwaway" } as const)
          : await credentialLock.withReadLock(
              { provider: "codex", configDir: codexHome },
              async (gen) => {
                if (
                  gen !== startGeneration ||
                  startDisposeEpoch !== disposeEpoch ||
                  input.abortSignal.aborted
                ) {
                  return { kind: "abort" } as const;
                }
                if (pool.get(key)?.started === true) {
                  return { kind: "throwaway" } as const;
                }
                return {
                  kind: "pooled" as const,
                  entry: getOrCreateServer(input, probe.binaryPath, codexHome, gen, null),
                };
              },
            );
      if (plan.kind === "abort") {
        return codexDidNotAnswer;
      }
      if (plan.kind === "throwaway") {
        if (startDisposeEpoch !== disposeEpoch || input.abortSignal.aborted) {
          return codexDidNotAnswer;
        }
        const { catalog: _catalog, ...status } = await probeCodexAccount(probe, probeTracker);
        return status;
      }
      try {
        // A cancelled turn stops waiting; the daemon finishes starting for the next one.
        const started = await raceWithAbort(plan.entry.promise, input.abortSignal);
        return started.aborted ? codexDidNotAnswer : started.value.account;
      } catch (error) {
        return error instanceof CodexSignedOutError ? error.status : codexDidNotAnswer;
      }
    };

  /** The daemon for `account`, replacing one left behind by an earlier account. */
  const serverForAccount = async (
    input: AdapterRunInput,
    binaryPath: string,
    codexHome: string | null,
    credentialGeneration: number,
    startDisposeEpoch: number,
    account: ProviderCliAuthStatus,
  ): Promise<PooledCodexServer> => {
    const start = () =>
      getOrCreateServer(
        input,
        binaryPath,
        codexHome,
        credentialGeneration,
        injectedProbeAuth !== undefined ? account : null,
      );
    const runsAsAccount = (server: PooledCodexServer): boolean =>
      (server.account.accountFingerprint ?? null) === (account.accountFingerprint ?? null);

    const entry = start();
    const reused = entry.started;
    const server = await entry.promise;
    if (runsAsAccount(server)) {
      return server;
    }
    await retireServer(server.key, server, entry, "account_fingerprint_changed");
    // The caller's read lock may be gone by now, so a retirement or dispose can have overtaken this turn.
    const stillCurrent =
      startDisposeEpoch === disposeEpoch &&
      !input.abortSignal.aborted &&
      credentialLock.generationOf({ provider: "codex", configDir: codexHome }) ===
        credentialGeneration;
    if (reused && stillCurrent) {
      const fresh = await start().promise;
      if (runsAsAccount(fresh)) {
        return fresh;
      }
      await retireServer(fresh.key, fresh, fresh.poolEntry, "account_fingerprint_changed");
    }
    throw new CodexAccountChangedError();
  };

  const bindCodexSessionIfValid = (params: {
    readonly input: AdapterRunInput;
    readonly server: PooledCodexServer;
    readonly codexHome: string | null;
    readonly expectedGen: number;
    readonly observedFingerprint: string | null;
    readonly threadId: string;
    readonly fellBackToFreshSession: boolean;
    readonly isCancelled: () => boolean;
  }): Promise<boolean> =>
    credentialLock.withReadLock({ provider: "codex", configDir: params.codexHome }, async (gen) => {
      if (
        gen !== params.expectedGen ||
        params.server.retirePromise !== undefined ||
        params.isCancelled()
      ) {
        return false;
      }
      const providerSessionId =
        params.fellBackToFreshSession || params.input.providerSessionId === null
          ? randomUUID()
          : params.input.providerSessionId;
      params.input.emitter.emitProviderSessionBound({
        providerSessionId,
        nativeSessionRef: params.threadId,
        configDir: params.codexHome,
        accountFingerprint: params.observedFingerprint,
        credentialGeneration: params.expectedGen,
      });
      accountTracker.recordBoundSession({
        canonicalConfigDir: canonicalizeConfigDir(params.codexHome),
        nativeSessionRef: params.threadId,
        credentialGeneration: params.expectedGen,
        accountFingerprint: params.observedFingerprint,
      });
      return true;
    });

  const retireMatchingServers = async (
    targetCanonical: string,
    nextGeneration: number,
    reason: string,
  ) => {
    const matchingEntries = Array.from(pool.entries()).filter(
      ([, entry]) =>
        entry.canonicalCodexHome === targetCanonical && entry.credentialGeneration < nextGeneration,
    );
    const matchingLiveServers = Array.from(liveServers).filter(
      (server) =>
        server.canonicalCodexHome === targetCanonical &&
        server.credentialGeneration < nextGeneration,
    );
    await Promise.all([
      ...matchingEntries.map(async ([key, entry]) => {
        const server = await entry.promise.catch(() => undefined);
        if (server === undefined) {
          if (pool.get(key) === entry) {
            pool.delete(key);
          }
          return;
        }
        await retireServer(key, server, entry, reason);
      }),
      ...matchingLiveServers.map((server) =>
        retireServer(server.key, server, server.poolEntry, reason),
      ),
    ]);
  };

  const interruptOrRetireTurn = async (params: {
    readonly server: PooledCodexServer;
    readonly controller: ActiveTurnController;
    readonly turnFinished: Promise<TurnTerminalResult>;
    readonly turnId: string;
    readonly unconfirmedReason: string;
    readonly rejectedReason: string;
    readonly deadlineMs?: number;
  }) => {
    const { server, controller, turnFinished, turnId, unconfirmedReason, rejectedReason } = params;
    if (controller.settled) {
      return;
    }
    if (server.retirePromise !== undefined) {
      await server.retirePromise;
      return;
    }
    if (server.transport.isClosed()) {
      await retireServer(
        server.key,
        server,
        server.poolEntry,
        rejectedReason,
        cancelRetireGraceMillis,
      );
      return;
    }
    const deadlineMs = params.deadlineMs ?? Date.now() + cancelConfirmTimeoutMillis;
    const rpcBudgetMillis = deadlineMs - Date.now();
    let interruptAccepted = false;
    if (rpcBudgetMillis > 0) {
      try {
        await server.transport.request(
          "turn/interrupt",
          { threadId: controller.threadId, turnId },
          rpcBudgetMillis,
        );
        interruptAccepted = true;
      } catch {
        interruptAccepted = false;
      }
    }
    const confirmBudgetMillis = deadlineMs - Date.now();
    if (interruptAccepted && !controller.settled && confirmBudgetMillis > 0) {
      await raceWithTimeout(turnFinished, confirmBudgetMillis).catch(() => undefined);
    }
    if (!controller.settled) {
      await retireServer(
        server.key,
        server,
        server.poolEntry,
        interruptAccepted ? unconfirmedReason : rejectedReason,
        cancelRetireGraceMillis,
      );
    }
  };

  return {
    kind: "local_cli",
    provider: "codex",
    descriptor: codexDescriptor,

    probeCapability: (): Promise<RunnerProviderCapability> => prober.probeFresh(),

    runSetupStep: (step, abortSignal, browser, update) => {
      const deps = {
        configDir: options.configDir ?? null,
        probe: (signal: AbortSignal) => prober.probeForRun({ bypassCache: true, signal }),
        tracker: probeTracker,
        ...(options.discoveryDeps !== undefined ? { discoveryDeps: options.discoveryDeps } : {}),
      };
      const cli = {
        ...deps,
        provider: "codex" as const,
        cliLabel: "Codex CLI",
        installerLabel: "OpenAI's installer",
        configDirEnvKey: "CODEX_HOME",
      };
      switch (step) {
        case "install":
          return installVendorCli(cli, abortSignal);
        case "update":
          return updateVendorCli(
            {
              ...cli,
              // Codex looks for the install to update under CODEX_HOME, which may be another's.
              envFor: (realBinaryPath) => {
                const home = /^(.+)\/packages\/standalone\//.exec(realBinaryPath)?.[1];
                return home !== undefined ? { CODEX_HOME: home } : {};
              },
            },
            update,
            abortSignal,
          );
        case "sign_in":
          return signInToCodex(deps, abortSignal, browser);
        case "sign_out":
          return signOutOfCodex(deps, abortSignal);
      }
      return step satisfies never;
    },

    retireSessions: async ({ configDir, credentialGeneration }) => {
      await credentialLock.withWriteLock(
        { provider: "codex", configDir },
        async (nextGeneration) => {
          catalogEpoch += 1;
          prober.invalidate();
          rawWireEffortsByModel.clear();
          fastServiceTierWireByModel.clear();
          const targetCanonical = canonicalizeConfigDir(configDir);
          accountTracker.markRetired(targetCanonical, nextGeneration);
          await retireMatchingServers(targetCanonical, nextGeneration, "sessions_retired");
        },
        credentialGeneration,
      );
    },

    dispose: (graceMillis) => {
      disposeEpoch += 1;
      catalogEpoch += 1;
      probeTracker.terminateAll();
      prober.invalidate();
      rawWireEffortsByModel.clear();
      fastServiceTierWireByModel.clear();
      const serversToRetire = Array.from(liveServers);
      pool.clear();
      for (const server of serversToRetire) {
        void retireServer(server.key, server, undefined, "adapter_disposed", graceMillis);
      }
    },

    startRun: async (input: AdapterRunInput): Promise<AdapterRunHandle> => {
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const baseEnv = options.discoveryDeps?.baseEnv ?? process.env;
      const initialConfigDir = resolveConfigDir(options.configDir, baseEnv.CODEX_HOME);
      const initialCanonicalConfigDir = canonicalizeConfigDir(initialConfigDir);
      const startGeneration = credentialLock.generationOf({
        provider: "codex",
        configDir: initialConfigDir,
      });
      const startDisposeEpoch = disposeEpoch;

      let capability = await prober.probeForRun({
        signal: input.abortSignal,
        ...(injectedProbeAuth === undefined
          ? {
              probeAuth: probeAccountForRun(
                input,
                initialConfigDir,
                startGeneration,
                startDisposeEpoch,
              ),
            }
          : {}),
      });
      if (input.abortSignal.aborted) {
        input.emitter.emitTerminal({ status: "cancelled" });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      // If a cold runner has not discovered models yet and this turn carries native
      // option overrides (`reasoning_effort`, `service_tier`), refresh models once so
      // effort clamping/support and fast-mode eligibility resolve against the live catalog.
      const extra = input.target.options.extra;
      const rawServiceTier =
        typeof extra?.service_tier === "string"
          ? extra.service_tier.trim().toLowerCase()
          : undefined;
      const hasNativeEffort =
        (typeof extra?.reasoning_effort === "string" && extra.reasoning_effort.trim().length > 0) ||
        (typeof extra?.reasoningEffort === "string" && extra.reasoningEffort.trim().length > 0);
      if (
        capability.status === "ready" &&
        capability.modelInfos === undefined &&
        (hasNativeEffort ||
          rawServiceTier === "fast" ||
          (rawServiceTier === "standard" && input.nativeSessionRef !== null))
      ) {
        const fresh = await prober.probeFresh(input.abortSignal);
        if (input.abortSignal.aborted) {
          input.emitter.emitTerminal({ status: "cancelled" });
          return { cancel: async () => {}, done: Promise.resolve() };
        }
        if (fresh.status === "ready") {
          capability = fresh;
        }
      }

      if (startDisposeEpoch !== disposeEpoch) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "codex_adapter_disposed",
          errorMessage: "Codex runner stopped.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const retiredWhileProbing =
        credentialLock.generationOf({ provider: "codex", configDir: initialConfigDir }) !==
        startGeneration;
      if (
        !retiredWhileProbing &&
        (capability.status !== "ready" || capability.binaryPath === null)
      ) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: `provider_${capability.status}`,
          errorMessage:
            capability.detail ??
            "Codex CLI is not ready. Check that it is installed and signed in.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      if (refuseUnheldRun(input, capability)) {
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      if (
        retiredWhileProbing ||
        capability.binaryPath === null ||
        canonicalizeConfigDir(capability.configDir) !== initialCanonicalConfigDir
      ) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "codex_session_retired",
          errorMessage: "Codex credentials changed before the turn could start.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }

      const binaryPath = capability.binaryPath;
      const codexHome = capability.configDir;
      const canonicalCodexHome = canonicalizeConfigDir(codexHome);
      const observedFingerprint = capability.accountFingerprint ?? null;
      const reconciled = await accountTracker.reconcileRun({
        credentialLock,
        provider: "codex",
        configDir: codexHome,
        canonicalConfigDir: canonicalCodexHome,
        startGeneration,
        observedFingerprint,
        nativeSessionRef: input.nativeSessionRef,
        sessionCredentialGeneration: input.sessionCredentialGeneration ?? null,
        ...(input.expectedAccountFingerprint !== undefined
          ? { expectedAccountFingerprint: input.expectedAccountFingerprint }
          : {}),
        onAccountSwitch: async (nextGeneration) => {
          catalogEpoch += 1;
          rawWireEffortsByModel.clear();
          fastServiceTierWireByModel.clear();
          await retireMatchingServers(
            canonicalCodexHome,
            nextGeneration,
            "account_fingerprint_changed",
          );
        },
      });
      if (reconciled.retired) {
        input.emitter.emitTerminal({
          status: "failed",
          errorCode: "codex_session_retired",
          errorMessage: "Codex account changed before the session could resume.",
        });
        return { cancel: async () => {}, done: Promise.resolve() };
      }
      const runCredentialGeneration = reconciled.runCredentialGeneration;

      const cancelController = new AbortController();
      let userCancelled = false;
      const isCancelled = () => userCancelled || input.abortSignal.aborted;
      let activeServer: PooledCodexServer | undefined;
      let activeController: ActiveTurnController | undefined;
      let activeTurnFinished: Promise<TurnTerminalResult> | undefined;
      let turnStartGatePromise: Promise<void> | undefined;
      /** Resolves once this run's turn ID is known, or never will be. */
      let resolveTurnStartSettled!: () => void;
      const turnStartSettled = new Promise<void>((resolve) => {
        resolveTurnStartSettled = resolve;
      });
      let docMcpServer: StudioDocumentMcpHttpServerHandle | undefined;
      let connectionGateway: CodexConnectionGateway | undefined;
      const endConnections = () => {
        if (input.connectionTools !== undefined) {
          connectionGateway?.handle.endRun(input.connectionTools);
        }
      };
      let cancelPromise: Promise<void> | undefined;
      let terminalEmitted = false;

      const emitTerminalOnce = (info: TurnTerminalResult) => {
        if (terminalEmitted) {
          return;
        }
        terminalEmitted = true;
        if (info.status === "failed") {
          prober.invalidate();
        }
        input.emitter.emitTerminal(info);
      };

      const cancel = (): Promise<void> => {
        if (cancelPromise !== undefined) {
          return cancelPromise;
        }
        userCancelled = true;
        if (!cancelController.signal.aborted) {
          cancelController.abort("cancelled");
        }
        docMcpServer?.endRun(input);
        endConnections();
        cancelPromise = (async () => {
          // Await any in-flight `turn/start` gate first so either `done` completes the
          // pre-ack interrupt/retire path OR `confirmTurnId` populates `activeController.turnId`
          // before we evaluate post-ack interruption.
          if (turnStartGatePromise !== undefined) {
            await turnStartGatePromise;
          }
          if (
            activeServer !== undefined &&
            activeController !== undefined &&
            activeTurnFinished !== undefined &&
            !activeController.settled &&
            activeController.turnId !== undefined
          ) {
            await interruptOrRetireTurn({
              server: activeServer,
              controller: activeController,
              turnFinished: activeTurnFinished,
              turnId: activeController.turnId,
              unconfirmedReason: "cancel_unconfirmed",
              rejectedReason: "cancel_interrupt_rejected",
            });
          } else if (activeServer?.retirePromise !== undefined) {
            await activeServer.retirePromise;
          }
          activeController?.settle({ status: "cancelled" });
        })();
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
        try {
          const policy =
            input.readOnly === true
              ? readOnlyCodexPolicy
              : mapCodexPermissionPolicy(input.target.options.permissionMode, input.workDir, {
                  extraWritableRoots: input.extraWritableRoots ?? [],
                  readOnlyRoots: input.readOnlyRoots ?? [],
                });

          const setup = await credentialLock.withReadLock(
            { provider: "codex", configDir: codexHome },
            async (gen) => {
              if (isCancelled()) {
                return { kind: "cancelled" as const };
              }
              if (startDisposeEpoch !== disposeEpoch) {
                return { kind: "disposed" as const };
              }
              if (gen !== runCredentialGeneration) {
                return { kind: "retired" as const };
              }
              input.emitter.emitStarted();
              const serverPromise = serverForAccount(
                input,
                binaryPath,
                codexHome,
                gen,
                startDisposeEpoch,
                {
                  signedIn: true,
                  detail: capability.detail ?? "",
                  accountFingerprint: observedFingerprint,
                },
              );
              // A turn cancelled right here never awaits it.
              void serverPromise.catch(() => undefined);
              return { kind: "ready" as const, gen, serverPromise };
            },
          );

          if (setup.kind === "disposed") {
            emitTerminalOnce({
              status: "failed",
              errorCode: "codex_adapter_disposed",
              errorMessage: "Codex runner stopped.",
            });
            return;
          }
          if (setup.kind === "retired") {
            emitTerminalOnce({
              status: "failed",
              errorCode: "codex_session_retired",
              errorMessage: "Codex credentials changed before the turn could start.",
            });
            return;
          }
          if (setup.kind === "cancelled" || isCancelled()) {
            emitTerminalOnce({ status: "cancelled" });
            return;
          }

          const racedServer = await raceWithAbort(setup.serverPromise, cancelController.signal);
          if (racedServer.aborted || isCancelled()) {
            emitTerminalOnce({ status: "cancelled" });
            return;
          }
          const server = racedServer.value;
          activeServer = server;

          let threadConfig: Readonly<Record<string, unknown>> | undefined;
          if (input.readOnly === true || input.withoutOwnSetup === true) {
            const held = await raceWithAbort(
              codexConfigWithoutOwnSetup(server.transport, input, rpcTimeoutMillis),
              cancelController.signal,
            );
            if (held.aborted || isCancelled()) {
              emitTerminalOnce({ status: "cancelled" });
              return;
            }
            if (!held.value.ok) {
              emitTerminalOnce({
                status: "failed",
                errorCode: unheldCodeOf(input),
                errorMessage: held.value.message,
              });
              return;
            }
            threadConfig = held.value.config;
          }

          const resumedGateway =
            input.nativeSessionRef === null
              ? undefined
              : server.connectionGateways.get(input.nativeSessionRef);
          const racedOffer = await raceWithAbort(
            readCodexConnectionOffer(server.transport, input, rpcTimeoutMillis, resumedGateway),
            cancelController.signal,
          );
          if (racedOffer.aborted || isCancelled()) {
            emitTerminalOnce({ status: "cancelled" });
            return;
          }
          const offer = racedOffer.value;

          const loadedConfig =
            input.nativeSessionRef === null
              ? undefined
              : server.threadConfigs.get(input.nativeSessionRef);
          const threadConfigKey = threadConfigKeyOf(threadConfig, offer?.key);
          const reopen =
            loadedConfig !== undefined &&
            (loadedConfig !== threadConfigKey ||
              // Closed when the thread was forked; Codex still has the old address.
              (offer !== undefined && resumedGateway === undefined));

          if (offer !== undefined) {
            connectionGateway = await serveCodexConnections(
              offer,
              reopen ? undefined : resumedGateway,
              {
                signal: cancelController.signal,
                refusalFor: async (meta) => {
                  await turnStartSettled;
                  return codexToolCallRefusal(
                    meta,
                    activeController?.threadId ?? "",
                    activeController?.turnId,
                  );
                },
              },
            );
            threadConfig = withCodexConfig(threadConfig ?? {}, connectionGateway.config);
          }

          if (hasStudioTools(input) && input.nativeSessionRef !== null) {
            const resumedId = input.nativeSessionRef;
            const refusalFor: StudioCallRefusal = async (meta) => {
              // Codex can call before its answer to `turn/start` has been read here.
              await turnStartSettled;
              return codexToolCallRefusal(
                meta,
                (reopen ? activeController?.threadId : undefined) ?? resumedId,
                activeController?.turnId,
              );
            };
            docMcpServer = reopen
              ? await startStudioDocumentMcpHttpServer(input, cancelController.signal, refusalFor)
              : await serveThreadTools(
                  server,
                  resumedId,
                  input,
                  cancelController.signal,
                  refusalFor,
                );
          }
          const resumeConfig =
            docMcpServer !== undefined
              ? buildCodexMcpServerConfig(
                  studioDocumentMcpServerName,
                  docMcpServer.url,
                  docMcpServer.token,
                )
              : undefined;
          if (input.nativeSessionRef !== null && loadedConfig === undefined) {
            // A run that is stopped while Codex loads the thread may leave it with that run's config
            // all the same. A gateway that came with it is closed by then, at an address Codex keeps.
            server.threadConfigs.set(
              input.nativeSessionRef,
              offer === undefined ? threadConfigKey : unknownThreadConfig,
            );
          }
          const opened = await openOrResumeCodexThread({
            transport: server.transport,
            input,
            policy,
            abortSignal: cancelController.signal,
            rpcTimeoutMillis,
            ...(resumeConfig !== undefined ? { resumeConfig } : {}),
            ...(threadConfig !== undefined ? { threadConfig } : {}),
            reopen,
          });
          if (opened !== null) {
            server.threadConfigs.set(opened.threadId, threadConfigKey);
          }
          if (opened === null || isCancelled()) {
            if (server.retirePromise !== undefined) await server.retirePromise;
            emitTerminalOnce({ status: "cancelled" });
            return;
          }
          if (
            opened.fellBackToFreshSession &&
            docMcpServer !== undefined &&
            input.nativeSessionRef !== null
          ) {
            if (!reopen) server.toolServers.delete(input.nativeSessionRef);
            await docMcpServer.close().catch(() => undefined);
            docMcpServer = undefined;
          } else if (reopen && docMcpServer !== undefined && server.retirePromise === undefined) {
            server.toolServers.set(opened.threadId, docMcpServer);
          }

          const sessionStillValid = await bindCodexSessionIfValid({
            input,
            server,
            codexHome,
            expectedGen: setup.gen,
            observedFingerprint,
            threadId: opened.threadId,
            fellBackToFreshSession: opened.fellBackToFreshSession,
            isCancelled,
          });
          if (!sessionStillValid) {
            if (server.retirePromise !== undefined) {
              await server.retirePromise;
            }
            emitTerminalOnce(
              isCancelled()
                ? { status: "cancelled" }
                : {
                    status: "failed",
                    errorCode: "codex_session_retired",
                    errorMessage: "Codex credentials changed before the turn could start.",
                  },
            );
            return;
          }

          // Only now is the thread the one in use: a run that ends before leaves the old one its
          // gateway, and its own is closed below.
          if (connectionGateway !== undefined && server.retirePromise === undefined) {
            server.connectionGateways.set(opened.threadId, connectionGateway);
          }
          if (resumedGateway !== undefined && opened.threadId !== input.nativeSessionRef) {
            // Nobody goes on with the old thread, whose sub-agents were refused anyway.
            server.connectionGateways.delete(input.nativeSessionRef ?? "");
            if (resumedGateway !== connectionGateway) {
              await resumedGateway.handle.close().catch(() => undefined);
            }
          }

          const effectivePrompt = resolveEffectivePrompt(input, opened.fellBackToFreshSession);
          const resolvedOptions = resolveCodexTurnOptions({
            modelId: input.target.model,
            requestedEffort: input.target.options.reasoningEffort,
            requestedExtra: input.target.options.extra,
            modelInfos: capability.modelInfos,
            rawWireEffortsByModel,
            fastServiceTierWireByModel,
          });
          for (let noteIndex = 0; noteIndex < resolvedOptions.notes.length; noteIndex += 1) {
            const note = resolvedOptions.notes[noteIndex];
            if (note === undefined) {
              continue;
            }
            const now = new Date().toISOString();
            input.emitter.emitActivity({
              id: clampStudioId(
                noteIndex === 0
                  ? `codex-effort-${input.runId}`
                  : `codex-option-${input.runId}-${noteIndex}`,
              ),
              kind: "note",
              title: clampStudioTitle(note.title, "Option adjusted"),
              detail: note.detail,
              status: "completed",
              startedAt: now,
              finishedAt: now,
            });
          }

          let resolveTurnFinished!: (result: TurnTerminalResult) => void;
          const turnFinished = new Promise<TurnTerminalResult>((resolve) => {
            resolveTurnFinished = resolve;
          });
          activeTurnFinished = turnFinished;
          const controller: ActiveTurnController = {
            input: { ...input, emitter: withParagraphBreaks(input.emitter) },
            threadId: opened.threadId,
            cancelController,
            isUserCancelled: isCancelled,
            fileChangePathsByItemId: new Map(),
            streamedAgentMessageIds: new Set(),
            connections: connectionGateway,
            hasUnkeyedAgentDelta: false,
            turnId: undefined,
            settled: false,
            settle: (result) => {
              if (controller.settled) {
                return;
              }
              controller.settled = true;
              server.router.unregisterTurn(controller);
              resolveTurnFinished(result);
            },
          };
          activeController = controller;

          const releaseTurnStart = await server.router.beginTurnStart(
            opened.threadId,
            controller,
            cancelController.signal,
          );
          if (releaseTurnStart === null || isCancelled()) {
            releaseTurnStart?.();
            if (server.retirePromise !== undefined) {
              await server.retirePromise;
            }
            controller.settle({ status: "cancelled" });
            emitTerminalOnce({ status: "cancelled" });
            return;
          }

          let resolveTurnStartGate!: () => void;
          turnStartGatePromise = new Promise<void>((resolve) => {
            resolveTurnStartGate = resolve;
          });

          input.emitter.emitPromptHandedOver();
          const startRpcPromise = server.transport.request(
            "turn/start",
            {
              threadId: opened.threadId,
              input: [{ type: "text", text: effectivePrompt, text_elements: [] }],
              cwd: input.workDir,
              model: input.target.model,
              approvalPolicy: policy.approvalPolicy,
              approvalsReviewer: policy.approvalsReviewer,
              sandboxPolicy: policy.sandboxPolicy,
              ...(resolvedOptions.wireEffort !== undefined
                ? { effort: resolvedOptions.wireEffort }
                : {}),
              ...(resolvedOptions.hasServiceTierOverride
                ? { serviceTier: resolvedOptions.serviceTier }
                : {}),
            },
            rpcTimeoutMillis,
          );

          try {
            const racedStart = await raceWithAbort(startRpcPromise, cancelController.signal);
            if (racedStart.aborted) {
              // Keep the per-thread start gate held and await bounded interrupt +
              // completion confirmation (retiring the pooled daemon if unconfirmed)
              // before settling cancellation so no live untracked turn outlives cancel.
              const cancelDeadlineMs = Date.now() + cancelConfirmTimeoutMillis;
              const startWaitMillis = Math.max(1, Math.floor(cancelConfirmTimeoutMillis / 2));
              try {
                const lateResp = await raceWithTimeout(startRpcPromise, startWaitMillis);
                if (controller.settled) {
                  // Already settled cleanly before pre-ack teardown ran.
                } else if (lateResp.timedOut) {
                  if (controller.turnId !== undefined) {
                    await interruptOrRetireTurn({
                      server,
                      controller,
                      turnFinished,
                      turnId: controller.turnId,
                      deadlineMs: cancelDeadlineMs,
                      unconfirmedReason: "cancelled_turn_unconfirmed",
                      rejectedReason: "cancelled_turn_interrupt_failed",
                    });
                    server.router.unregisterTurn(controller);
                  } else {
                    await retireServer(
                      server.key,
                      server,
                      server.poolEntry,
                      "cancelled_turn_start_timeout",
                      cancelRetireGraceMillis,
                    );
                  }
                } else {
                  const lateTurnId = extractTurnId(lateResp.value) ?? controller.turnId;
                  if (lateTurnId === undefined) {
                    await retireServer(
                      server.key,
                      server,
                      server.poolEntry,
                      "cancelled_turn_start_missing_id",
                      cancelRetireGraceMillis,
                    );
                  } else {
                    // Bind temporarily so `turn/completed` can confirm interruption before retiring.
                    server.router.confirmTurnId(opened.threadId, controller, lateTurnId);
                    await interruptOrRetireTurn({
                      server,
                      controller,
                      turnFinished,
                      turnId: lateTurnId,
                      deadlineMs: cancelDeadlineMs,
                      unconfirmedReason: "cancelled_turn_unconfirmed",
                      rejectedReason: "cancelled_turn_interrupt_failed",
                    });
                    server.router.unregisterTurn(controller);
                  }
                }
              } catch (startError) {
                if (!controller.settled && controller.turnId !== undefined) {
                  await interruptOrRetireTurn({
                    server,
                    controller,
                    turnFinished,
                    turnId: controller.turnId,
                    deadlineMs: cancelDeadlineMs,
                    unconfirmedReason: "cancelled_turn_unconfirmed",
                    rejectedReason: "cancelled_turn_interrupt_failed",
                  });
                  server.router.unregisterTurn(controller);
                } else if (isJsonRpcTransportFailure(server.transport, startError)) {
                  await retireServer(
                    server.key,
                    server,
                    server.poolEntry,
                    "cancelled_turn_start_failed",
                    cancelRetireGraceMillis,
                  );
                }
              } finally {
                releaseTurnStart();
              }

              if (server.retirePromise !== undefined) {
                await server.retirePromise;
              }
              if (isCancelled()) {
                controller.settle({ status: "cancelled" });
                emitTerminalOnce({ status: "cancelled" });
              } else {
                const terminal = await turnFinished;
                emitTerminalOnce(terminal);
              }
              return;
            }

            const turnId = extractTurnId(racedStart.value);
            if (turnId !== undefined) {
              server.router.confirmTurnId(opened.threadId, controller, turnId);
            } else if (!controller.settled && controller.turnId === undefined) {
              throw new Error("codex_turn_id_missing");
            }
            releaseTurnStart();
          } catch (error) {
            if (!controller.settled && controller.turnId !== undefined) {
              await interruptOrRetireTurn({
                server,
                controller,
                turnFinished,
                turnId: controller.turnId,
                unconfirmedReason: "failed_turn_start_unconfirmed",
                rejectedReason: "failed_turn_start_interrupt_failed",
              });
              server.router.unregisterTurn(controller);
            }
            releaseTurnStart();
            if (!controller.settled) {
              controller.settle({ status: isCancelled() ? "cancelled" : "failed" });
            }
            throw error;
          } finally {
            turnStartGatePromise = undefined;
            resolveTurnStartGate();
            resolveTurnStartSettled();
          }

          const finalResult = await turnFinished;
          emitTerminalOnce(finalResult);
        } catch (error) {
          const transportFailed =
            activeServer !== undefined && isJsonRpcTransportFailure(activeServer.transport, error);
          if (activeServer?.retirePromise !== undefined) {
            await activeServer.retirePromise;
          } else if (transportFailed && activeServer !== undefined) {
            await retireServer(
              activeServer.key,
              activeServer,
              activeServer.poolEntry,
              "rpc_timeout_or_closed",
            );
          }
          if (isCancelled()) {
            emitTerminalOnce({ status: "cancelled" });
          } else {
            const errMessage = error instanceof Error ? error.message : "Codex execution failed.";
            const accountChanged =
              error instanceof CodexAccountChangedError ||
              (error instanceof CodexSignedOutError &&
                credentialLock.generationOf({ provider: "codex", configDir: codexHome }) !==
                  runCredentialGeneration);
            const authExpired =
              error instanceof CodexSignedOutError || isCodexAuthError(undefined, errMessage);
            emitTerminalOnce({
              status: "failed",
              errorCode: accountChanged
                ? "codex_session_retired"
                : authExpired
                  ? "provider_signed_out"
                  : transportFailed
                    ? "codex_server_exited"
                    : "codex_adapter_error",
              errorMessage: errMessage,
            });
          }
        } finally {
          input.abortSignal.removeEventListener("abort", onOuterAbort);
          docMcpServer?.endRun(input);
          endConnections();
          if (
            connectionGateway !== undefined &&
            ![...(activeServer?.connectionGateways.values() ?? [])].includes(connectionGateway)
          ) {
            await connectionGateway.handle.close().catch(() => undefined);
          }
          if (
            docMcpServer !== undefined &&
            ![...(activeServer?.toolServers.values() ?? [])].includes(docMcpServer)
          ) {
            // Made for a thread that never opened, so nobody has its address.
            await docMcpServer.close().catch(() => undefined);
          }
          resolveTurnStartSettled();
        }
      })();

      return { cancel, done };
    },
  };
};
