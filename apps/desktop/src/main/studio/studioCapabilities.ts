import type {
  RunnerProviderCapability,
  StudioProvider,
  StudioProviderHealthStatus,
  StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import {
  disconnectedAccountPrefix,
  disconnectedScopeKeyOf,
  type StudioModelCacheStore,
} from "./studioCapabilityCache.ts";
import { scopeKeyOf, type StudioProjection } from "./studioProjection.ts";
import {
  applyDisconnectedOverlay,
  hasLiveModels as capabilityHasLiveModels,
  isMissingLiveModels,
  makeDisconnectedCapability,
  mergeProviderCapabilities,
  sameReadyCliIdentity,
} from "./studioProviderActions.ts";
import type { ProviderSessionPolicy } from "./studioSessionHandoff.ts";

/**
 * Capability probing, persisted model cache hydration, Studio-level provider
 * connection state (`disconnect` vs `connect`), monotonic probe fencing, and
 * credential/identity-change session retirement for Studio's Main process.
 *
 * Security invariants:
 * - Any observed change in a provider's `configDir`, `binaryPath`, `version`,
 *   or readiness (`ready` <-> not-ready) bumps `generation` strictly above any
 *   persisted SQLite generation, stamps `credentialChangedAt`, unconditionally
 *   retires all non-retired SQLite sessions for the affected `(provider,
 *   configDir)` across every open scope, and notifies the runner.
 * - `disconnectProvider` disables a provider inside Zeke Studio and retires
 *   active Studio sessions without ever signing out the user's local CLI.
 * - Tracks the runner `epoch` synced per provider so after a runner crash /
 *   respawn, Main re-synchronizes non-zero credential generations before any
 *   new run binds a session on the fresh runner process.
 */

interface TrackedProviderCredential {
  readonly binaryPath: string | null;
  readonly version: string | null;
  readonly configDir: string | null | undefined;
  readonly accountFingerprint: string | null | undefined;
  readonly status: StudioProviderHealthStatus;
  readonly generation: number;
  readonly credentialChangedAt: string | null;
  readonly retiredConfigDirs?: ReadonlyArray<string | null>;
}

export interface StudioCapabilitiesDeps {
  readonly enabled: boolean;
  readonly store: StudioStoreService;
  readonly supervisor: Pick<
    RunnerSupervisorService,
    "start" | "waitUntilReady" | "state" | "probeCapabilities" | "retireSessions"
  >;
  readonly projection: Pick<StudioProjection, "emitScopePatches">;
  readonly knownOpenScopes: ReadonlyMap<string, StudioScope>;
  readonly getCurrentScope: () => StudioScope | null;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  readonly modelCache?: StudioModelCacheStore;
  readonly probeTimeoutMillis?: number;
  readonly missingModelRetryCooldownMillis?: number;
  readonly now?: () => number;
}

export interface StudioCapabilitiesController {
  readonly cached: (scope?: StudioScope | null) => ReadonlyArray<RunnerProviderCapability>;
  /**
   * True only when `provider`'s current `modelInfos` were discovered by a live
   * probe in this process for the active CLI/account identity (never disk-seeded).
   */
  readonly hasLiveModels: (provider: StudioProvider) => boolean;
  readonly isDisconnected: (provider: StudioProvider, scope?: StudioScope | null) => boolean;
  readonly getCapabilities: (
    refresh?: boolean,
    scope?: StudioScope | null,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  readonly disconnectProvider: (
    provider: StudioProvider,
    scope?: StudioScope | null,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  readonly prepareConnectProvider: (
    provider: StudioProvider,
    scope?: StudioScope | null,
  ) => Effect.Effect<void>;
  readonly connectProvider: (
    provider: StudioProvider,
    scope?: StudioScope | null,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  readonly prepareRecheckProvider: (provider: StudioProvider) => Effect.Effect<void>;
  readonly recheckProvider: (
    provider: StudioProvider,
    scope?: StudioScope | null,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  /** Who is signed in to a provider's tool now, hashed; `null` when it does not say. */
  readonly accountOf: (provider: StudioProvider) => string | null;
  readonly clearAccountState: (accountId: string) => Effect.Effect<void>;
  readonly getPolicy: (provider: StudioProvider) => ProviderSessionPolicy;
  readonly ensureRunnerSynced: (provider: StudioProvider) => Effect.Effect<void>;
  readonly resyncAllToRunner: Effect.Effect<void>;
  readonly retireProviderOnSessionRetired: (provider: StudioProvider) => Effect.Effect<void>;
}

const emptyProviderSet: ReadonlySet<StudioProvider> = new Set();

const stripPrivateFields = (cap: RunnerProviderCapability): RunnerProviderCapability => {
  if (!("accountFingerprint" in cap)) {
    return cap;
  }
  const { accountFingerprint: _omitted, ...publicCap } = cap;
  return publicCap;
};

export const makeStudioCapabilities = (
  deps: StudioCapabilitiesDeps,
): StudioCapabilitiesController => {
  // Worst-case sequential Antigravity budget: 5s `--version` + 5s `login --status`
  // + 20s `agy acp` model discovery + 5s headroom so healthy Claude/Codex results
  // are never dropped by a premature Main IPC timeout.
  const probeTimeoutMillis = deps.probeTimeoutMillis ?? 35_000;
  const missingModelRetryCooldownMillis = deps.missingModelRetryCooldownMillis ?? 15_000;
  const now = deps.now ?? Date.now;

  const providerCredentials = new Map<StudioProvider, TrackedProviderCredential>();
  const syncedRunnerEpochs = new Map<StudioProvider, number>();
  // Tracks providers whose current `modelInfos` came from a live probe in this process
  // for the current CLI/account identity (never from disk cache).
  const liveModelProviders = new Set<StudioProvider>();

  const seeded =
    deps.enabled && deps.modelCache !== undefined
      ? deps.modelCache.load()
      : {
          capabilities: [] as ReadonlyArray<RunnerProviderCapability>,
          disconnectedByScope: {} as Readonly<Record<string, ReadonlyArray<StudioProvider>>>,
        };

  let rawCapabilities: ReadonlyArray<RunnerProviderCapability> = seeded.capabilities;
  // Seed tracked CLI identities from persisted cache so upgrades/moves across app
  // restart trigger identity-change retirement on the first live probe.
  for (const cap of seeded.capabilities) {
    if (cap.status === "ready") {
      providerCredentials.set(cap.provider, {
        binaryPath: cap.binaryPath,
        version: cap.version,
        configDir: cap.configDir,
        accountFingerprint: cap.accountFingerprint,
        status: "ready",
        generation: 0,
        credentialChangedAt: null,
      });
    }
  }
  const disconnectedByScope = new Map<string, Set<StudioProvider>>();
  for (const [sKey, providers] of Object.entries(seeded.disconnectedByScope)) {
    if (providers.length > 0) {
      disconnectedByScope.set(sKey, new Set(providers));
    }
  }
  let probedOnce = false;
  let capabilitiesInFlight: Promise<ReadonlyArray<RunnerProviderCapability>> | undefined;
  let capabilityProbeSeq = 0;
  let lastMissingRetryAt: number | null = null;

  const resolveScope = (scope?: StudioScope | null): StudioScope | null =>
    scope !== undefined ? scope : deps.getCurrentScope();

  const disconnectedSetFor = (scope?: StudioScope | null): ReadonlySet<StudioProvider> => {
    const resolved = resolveScope(scope);
    if (resolved === null) {
      return emptyProviderSet;
    }
    return disconnectedByScope.get(disconnectedScopeKeyOf(resolved)) ?? emptyProviderSet;
  };

  const projectedCapabilities = (
    scope?: StudioScope | null,
  ): ReadonlyArray<RunnerProviderCapability> => {
    const disconnectedSet = disconnectedSetFor(scope);
    const overlaid = applyDisconnectedOverlay(rawCapabilities, disconnectedSet).map(
      stripPrivateFields,
    );
    if (disconnectedSet.size === 0) {
      return overlaid;
    }
    const existing = new Set(overlaid.map((cap) => cap.provider));
    const missing: Array<RunnerProviderCapability> = [];
    for (const provider of disconnectedSet) {
      if (!existing.has(provider)) {
        missing.push(makeDisconnectedCapability(provider));
      }
    }
    return missing.length > 0 ? [...overlaid, ...missing] : overlaid;
  };

  const serializeDisconnectedByScope = (): Readonly<
    Record<string, ReadonlyArray<StudioProvider>>
  > => {
    const out: Record<string, ReadonlyArray<StudioProvider>> = {};
    for (const [sKey, set] of disconnectedByScope) {
      if (set.size > 0) {
        out[sKey] = Array.from(set);
      }
    }
    return out;
  };

  const persistCache: Effect.Effect<void> =
    deps.modelCache === undefined
      ? Effect.void
      : deps.modelCache.save(() => ({
          capabilities: rawCapabilities,
          disconnectedByScope: serializeDisconnectedByScope(),
        }));

  const emitCapabilitiesUpdated = (
    caps: ReadonlyArray<RunnerProviderCapability>,
    targetScope?: StudioScope | null,
  ) =>
    Effect.gen(function* () {
      const scope = resolveScope(targetScope);
      if (scope !== null && deps.knownOpenScopes.has(scopeKeyOf(scope))) {
        yield* deps.projection.emitScopePatches(scope, [
          { kind: "capabilities_updated", capabilities: caps },
        ]);
      }
    });

  const scanPersistedSessions = (
    provider: StudioProvider,
    scopes: ReadonlyArray<StudioScope>,
  ): Effect.Effect<{
    readonly maxGen: number;
    readonly configDirs: ReadonlyArray<string | null>;
  }> =>
    Effect.gen(function* () {
      let maxGen = providerCredentials.get(provider)?.generation ?? 0;
      const dirs = new Set<string | null>();
      for (const openScope of scopes) {
        const chats = yield* deps.store
          .listChats(openScope)
          .pipe(Effect.orElseSucceed(() => [] as const));
        for (const chat of chats) {
          const sessions = yield* deps.store
            .listProviderSessionsForChat(openScope, chat.chatId)
            .pipe(Effect.orElseSucceed(() => [] as const));
          for (const session of sessions) {
            if (session.provider === provider) {
              dirs.add(session.configDir);
              if (session.credentialGeneration > maxGen) {
                maxGen = session.credentialGeneration;
              }
            }
          }
        }
      }
      return { maxGen, configDirs: Array.from(dirs) };
    });

  const retireProviderAcrossScopes = (
    provider: StudioProvider,
    configDirs: ReadonlyArray<string | null>,
    nextGeneration: number,
    options?: {
      readonly scopes?: ReadonlyArray<StudioScope>;
      readonly retireAllProfilesInSql?: boolean;
    },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const runnerState = deps.supervisor.state();
      const uniqueDirs = Array.from(new Set(configDirs));
      const scopes = options?.scopes ?? Array.from(deps.knownOpenScopes.values());
      for (const configDir of uniqueDirs) {
        yield* deps.supervisor.retireSessions({
          provider,
          configDir,
          credentialGeneration: nextGeneration,
        });
      }
      for (const openScope of scopes) {
        if (options?.retireAllProfilesInSql === true) {
          // Omit `configDir` so SQLite retires every profile's non-retired session for `provider`.
          yield* deps.store
            .retireProviderSessions(openScope, { provider })
            .pipe(Effect.orElseSucceed(() => 0));
        } else {
          for (const configDir of uniqueDirs) {
            yield* deps.store
              .retireProviderSessions(openScope, { provider, configDir })
              .pipe(Effect.orElseSucceed(() => 0));
          }
        }
      }
      if (runnerState.phase === "ready") {
        syncedRunnerEpochs.set(provider, runnerState.epoch);
      }
    });

  const retireProviderUnconditionally = (provider: StudioProvider): Effect.Effect<void> =>
    Effect.gen(function* () {
      liveModelProviders.delete(provider);
      const openScopes = Array.from(deps.knownOpenScopes.values());
      const prev = providerCredentials.get(provider);
      const currentCap = rawCapabilities.find((cap) => cap.provider === provider);
      const scanned = yield* scanPersistedSessions(provider, openScopes);
      const nextGeneration = scanned.maxGen + 1;
      const changedAt = new Date().toISOString();
      const allConfigDirs = new Set<string | null>([
        null,
        ...(prev?.configDir !== undefined ? [prev.configDir] : []),
        ...(currentCap !== undefined ? [currentCap.configDir] : []),
        ...(prev?.retiredConfigDirs ?? []),
        ...scanned.configDirs,
      ]);
      const knownConfigDir = prev?.configDir !== undefined ? prev.configDir : currentCap?.configDir;
      providerCredentials.set(provider, {
        binaryPath: prev?.binaryPath ?? currentCap?.binaryPath ?? null,
        version: prev?.version ?? currentCap?.version ?? null,
        configDir: knownConfigDir,
        accountFingerprint: undefined,
        status: prev?.status ?? currentCap?.status ?? "disconnected",
        generation: nextGeneration,
        credentialChangedAt: changedAt,
        retiredConfigDirs: Array.from(allConfigDirs),
      });
      yield* retireProviderAcrossScopes(provider, Array.from(allConfigDirs), nextGeneration, {
        scopes: openScopes,
        retireAllProfilesInSql: true,
      });
    });

  const ensureRunnerSynced = (provider: StudioProvider): Effect.Effect<void> =>
    Effect.gen(function* () {
      const tracked = providerCredentials.get(provider);
      if (tracked === undefined || tracked.generation === 0) {
        return;
      }
      const state = deps.supervisor.state();
      if (state.phase !== "ready" || syncedRunnerEpochs.get(provider) === state.epoch) {
        return;
      }
      const dirsToSync =
        tracked.retiredConfigDirs !== undefined && tracked.retiredConfigDirs.length > 0
          ? tracked.retiredConfigDirs
          : tracked.configDir !== undefined
            ? [tracked.configDir]
            : [null];
      for (const configDir of dirsToSync) {
        yield* deps.supervisor.retireSessions({
          provider,
          configDir,
          credentialGeneration: tracked.generation,
        });
      }
      syncedRunnerEpochs.set(provider, state.epoch);
    });

  const reconcileProviderCredentials = (
    caps: ReadonlyArray<RunnerProviderCapability>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const cap of caps) {
        const prev = providerCredentials.get(cap.provider);
        if (prev === undefined) {
          providerCredentials.set(cap.provider, {
            binaryPath: cap.binaryPath,
            version: cap.version,
            configDir: cap.configDir,
            accountFingerprint: cap.accountFingerprint,
            status: cap.status,
            generation: 0,
            credentialChangedAt: null,
          });
          continue;
        }
        const configChanged = prev.configDir !== undefined && prev.configDir !== cap.configDir;
        const binaryChanged = prev.binaryPath !== cap.binaryPath;
        const versionChanged = prev.version !== cap.version;
        const readinessChanged = (prev.status === "ready") !== (cap.status === "ready");
        // Detect same-profile CLI account switches: retire whenever the hashed
        // account fingerprint changes OR a live ready probe explicitly reports
        // `accountFingerprint: null` (identity continuity could not be verified).
        const fingerprintChanged =
          prev.status === "ready" &&
          cap.status === "ready" &&
          (prev.accountFingerprint !== cap.accountFingerprint || cap.accountFingerprint === null);
        if (
          !configChanged &&
          !binaryChanged &&
          !versionChanged &&
          !readinessChanged &&
          !fingerprintChanged
        ) {
          if (prev.configDir === undefined) {
            providerCredentials.set(cap.provider, {
              ...prev,
              configDir: cap.configDir,
              accountFingerprint: cap.accountFingerprint,
            });
          }
          continue;
        }
        const scanned = yield* scanPersistedSessions(
          cap.provider,
          Array.from(deps.knownOpenScopes.values()),
        );
        const nextGeneration = scanned.maxGen + 1;
        const changedAt = new Date().toISOString();
        const dirsToRetire = Array.from(
          new Set<string | null>([
            ...(prev.configDir !== undefined ? [prev.configDir] : []),
            ...(prev.retiredConfigDirs ?? []),
            cap.configDir,
          ]),
        );
        providerCredentials.set(cap.provider, {
          binaryPath: cap.binaryPath,
          version: cap.version,
          configDir: cap.configDir,
          accountFingerprint: cap.accountFingerprint,
          status: cap.status,
          generation: nextGeneration,
          credentialChangedAt: changedAt,
          retiredConfigDirs: dirsToRetire,
        });
        yield* retireProviderAcrossScopes(cap.provider, dirsToRetire, nextGeneration);
      }
    });

  const missingLiveModelProviders = (scope?: StudioScope | null): ReadonlyArray<StudioProvider> => {
    const disconnectedSet = disconnectedSetFor(scope);
    return rawCapabilities
      .filter((cap) => !disconnectedSet.has(cap.provider) && isMissingLiveModels(cap))
      .map((cap) => cap.provider);
  };

  const isCooldownElapsed = (): boolean =>
    lastMissingRetryAt === null || now() - lastMissingRetryAt >= missingModelRetryCooldownMillis;

  const getCapabilities = (
    refresh = false,
    scope?: StudioScope | null,
  ): Effect.Effect<ReadonlyArray<RunnerProviderCapability>> =>
    Effect.gen(function* () {
      if (!deps.enabled) {
        return [];
      }

      let providersToProbe: ReadonlyArray<StudioProvider> | undefined;
      let isTargetedMissingRetry = false;

      if (!refresh) {
        const existingInFlight = capabilitiesInFlight;
        if (existingInFlight !== undefined) {
          yield* Effect.promise(() => existingInFlight);
          return projectedCapabilities(scope);
        }
        if (probedOnce && rawCapabilities.length > 0) {
          const missing = missingLiveModelProviders(scope);
          if (missing.length === 0 || !isCooldownElapsed()) {
            return projectedCapabilities(scope);
          }
          providersToProbe = missing;
          isTargetedMissingRetry = true;
        }
      }

      // Fence every probe with a monotonic generation so an older slow background
      // probe can never overwrite a newer forced refresh, connect, or disconnect.
      const probeSeq = ++capabilityProbeSeq;
      const nextInFlight = deps
        .runPromise(
          Effect.gen(function* () {
            yield* deps.supervisor.start;
            const ready = yield* deps.supervisor.waitUntilReady(5_000);
            if (!ready || probeSeq !== capabilityProbeSeq) {
              return projectedCapabilities(scope);
            }
            const probed = yield* deps.supervisor.probeCapabilities(
              providersToProbe,
              probeTimeoutMillis,
            );
            if (probeSeq !== capabilityProbeSeq) {
              return projectedCapabilities(scope);
            }
            if (probed.length > 0) {
              const previousByProvider = new Map(
                rawCapabilities.map((cap) => [cap.provider, cap] as const),
              );
              rawCapabilities = mergeProviderCapabilities(rawCapabilities, probed, {
                partial: isTargetedMissingRetry,
              });
              if (!isTargetedMissingRetry) {
                probedOnce = true;
                const probedSet = new Set(probed.map((cap) => cap.provider));
                for (const provider of Array.from(liveModelProviders)) {
                  if (!probedSet.has(provider)) {
                    liveModelProviders.delete(provider);
                  }
                }
              }
              for (const next of probed) {
                if (capabilityHasLiveModels(next)) {
                  liveModelProviders.add(next.provider);
                } else if (next.status !== "ready") {
                  liveModelProviders.delete(next.provider);
                } else {
                  const prev = previousByProvider.get(next.provider);
                  if (prev === undefined || !sameReadyCliIdentity(prev, next)) {
                    liveModelProviders.delete(next.provider);
                  }
                }
              }
              if (missingLiveModelProviders(scope).length === 0) {
                lastMissingRetryAt = null;
              } else if (refresh || isTargetedMissingRetry) {
                lastMissingRetryAt = now();
              }
              yield* reconcileProviderCredentials(probed);
              yield* persistCache;
              const projected = projectedCapabilities(scope);
              if (probeSeq === capabilityProbeSeq) {
                yield* emitCapabilitiesUpdated(projected, scope);
              }
              return projected;
            }
            if (refresh || isTargetedMissingRetry) {
              lastMissingRetryAt = now();
            }
            return projectedCapabilities(scope);
          }).pipe(Effect.orElseSucceed(() => projectedCapabilities(scope))),
        )
        .finally(() => {
          if (capabilitiesInFlight === nextInFlight) {
            capabilitiesInFlight = undefined;
          }
        });
      capabilitiesInFlight = nextInFlight;
      yield* Effect.promise(() => nextInFlight);
      return projectedCapabilities(scope);
    });

  return {
    cached: projectedCapabilities,
    accountOf: (provider) => providerCredentials.get(provider)?.accountFingerprint ?? null,

    hasLiveModels: (provider) => liveModelProviders.has(provider),

    isDisconnected: (provider, scope) => disconnectedSetFor(scope).has(provider),

    getPolicy: (provider): ProviderSessionPolicy => {
      const tracked = providerCredentials.get(provider);
      if (tracked === undefined) {
        return { minCredentialGeneration: 0 };
      }
      return {
        ...(tracked.configDir !== undefined ? { expectedConfigDir: tracked.configDir } : {}),
        minCredentialGeneration: tracked.generation,
        ...(tracked.credentialChangedAt !== null
          ? { minSessionUpdatedAt: tracked.credentialChangedAt }
          : {}),
      };
    },

    ensureRunnerSynced,

    resyncAllToRunner: Effect.gen(function* () {
      for (const provider of Array.from(providerCredentials.keys())) {
        yield* ensureRunnerSynced(provider);
      }
    }),

    retireProviderOnSessionRetired: (provider) =>
      Effect.gen(function* () {
        if (!deps.enabled) {
          return;
        }
        yield* retireProviderUnconditionally(provider);
      }),

    getCapabilities,

    disconnectProvider: (provider, scope) =>
      Effect.gen(function* () {
        if (!deps.enabled) {
          return [];
        }
        const resolvedScope = resolveScope(scope);
        // Advance probe sequence so any older in-flight probe cannot overwrite disconnect.
        capabilityProbeSeq += 1;
        liveModelProviders.delete(provider);
        if (resolvedScope !== null) {
          const sKey = disconnectedScopeKeyOf(resolvedScope);
          let set = disconnectedByScope.get(sKey);
          if (set === undefined) {
            set = new Set();
            disconnectedByScope.set(sKey, set);
          }
          set.add(provider);
          // Retire all persisted SQLite sessions (all configDirs) for this scope only.
          yield* deps.store
            .retireProviderSessions(resolvedScope, { provider })
            .pipe(Effect.orElseSucceed(() => 0));
        }
        yield* persistCache;
        const projected = projectedCapabilities(resolvedScope);
        yield* emitCapabilitiesUpdated(projected, resolvedScope);
        return projected;
      }),

    prepareConnectProvider: (provider, scope) =>
      Effect.gen(function* () {
        if (!deps.enabled) {
          return;
        }
        const resolvedScope = resolveScope(scope);
        // Advance probe sequence so any older in-flight probe cannot overwrite connect.
        capabilityProbeSeq += 1;
        if (resolvedScope !== null) {
          const sKey = disconnectedScopeKeyOf(resolvedScope);
          const set = disconnectedByScope.get(sKey);
          if (set !== undefined) {
            set.delete(provider);
            if (set.size === 0) {
              disconnectedByScope.delete(sKey);
            }
          }
        }
        yield* persistCache;
      }),

    connectProvider: (provider, scope) =>
      Effect.gen(function* () {
        if (!deps.enabled) {
          return [];
        }
        const resolvedScope = resolveScope(scope);
        capabilityProbeSeq += 1;
        if (resolvedScope !== null) {
          const sKey = disconnectedScopeKeyOf(resolvedScope);
          const set = disconnectedByScope.get(sKey);
          if (set !== undefined) {
            set.delete(provider);
            if (set.size === 0) {
              disconnectedByScope.delete(sKey);
            }
          }
        }
        yield* persistCache;
        return yield* getCapabilities(true, resolvedScope);
      }),

    prepareRecheckProvider: (provider) =>
      Effect.gen(function* () {
        if (!deps.enabled) {
          return;
        }
        capabilityProbeSeq += 1;
        yield* retireProviderUnconditionally(provider);
      }),

    recheckProvider: (provider, scope) =>
      Effect.gen(function* () {
        if (!deps.enabled) {
          return [];
        }
        capabilityProbeSeq += 1;
        yield* retireProviderUnconditionally(provider);
        return yield* getCapabilities(true, scope);
      }),

    clearAccountState: (accountId) =>
      Effect.gen(function* () {
        const prefix = disconnectedAccountPrefix(accountId);
        let changed = false;
        for (const sKey of Array.from(disconnectedByScope.keys())) {
          if (sKey.startsWith(prefix)) {
            disconnectedByScope.delete(sKey);
            changed = true;
          }
        }
        if (changed) {
          yield* persistCache;
        }
      }),
  };
};
