import type {
  RunnerProviderCapability,
  StudioProvider,
  StudioProviderHealthStatus,
  StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { scopeKeyOf, type StudioProjection } from "./studioProjection.ts";
import type { ProviderSessionPolicy } from "./studioSessionHandoff.ts";

/**
 * Capability probing, monotonic probe fencing, and credential-change session
 * retirement for Studio's Main process.
 *
 * Security invariants:
 * - Any observed change in a provider's `configDir` or readiness (`ready` <->
 *   not-ready) bumps `generation`, stamps `credentialChangedAt`, unconditionally
 *   retires all non-retired SQLite sessions for the affected `(provider, configDir)`
 *   across every open scope (so sessions persisted in prior app launches with
 *   higher generation numbers can never survive sign-out + re-login), and notifies
 *   the runner.
 * - Tracks the runner `epoch` synced per provider so after a runner crash/respawn,
 *   Main re-synchronizes non-zero credential generations before any new run binds
 *   a session on the fresh runner process.
 */

interface TrackedProviderCredential {
  readonly configDir: string | null;
  readonly status: StudioProviderHealthStatus;
  readonly generation: number;
  readonly credentialChangedAt: string | null;
}

export interface StudioCapabilitiesDeps {
  readonly enabled: boolean;
  readonly store: StudioStoreService;
  readonly supervisor: Pick<
    RunnerSupervisorService,
    "start" | "state" | "probeCapabilities" | "retireSessions"
  >;
  readonly projection: Pick<StudioProjection, "emitScopePatches">;
  readonly knownOpenScopes: ReadonlyMap<string, StudioScope>;
  readonly getCurrentScope: () => StudioScope | null;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
}

export interface StudioCapabilitiesController {
  readonly cached: () => ReadonlyArray<RunnerProviderCapability>;
  readonly getCapabilities: (
    refresh?: boolean,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  readonly getPolicy: (provider: StudioProvider) => ProviderSessionPolicy;
  readonly ensureRunnerSynced: (provider: StudioProvider) => Effect.Effect<void>;
  readonly resyncAllToRunner: () => Effect.Effect<void>;
}

export const makeStudioCapabilities = (
  deps: StudioCapabilitiesDeps,
): StudioCapabilitiesController => {
  const providerCredentials = new Map<StudioProvider, TrackedProviderCredential>();
  const syncedRunnerEpochs = new Map<StudioProvider, number>();

  let cachedCapabilities: ReadonlyArray<RunnerProviderCapability> = [];
  let capabilitiesInFlight: Promise<ReadonlyArray<RunnerProviderCapability>> | undefined;
  let capabilityProbeSeq = 0;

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
      yield* deps.supervisor.retireSessions({
        provider,
        configDir: tracked.configDir,
        credentialGeneration: tracked.generation,
      });
      syncedRunnerEpochs.set(provider, state.epoch);
    });

  const reconcileProviderCredentials = (
    caps: ReadonlyArray<RunnerProviderCapability>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const runnerState = deps.supervisor.state();
      for (const cap of caps) {
        const prev = providerCredentials.get(cap.provider);
        if (prev === undefined) {
          providerCredentials.set(cap.provider, {
            configDir: cap.configDir,
            status: cap.status,
            generation: 0,
            credentialChangedAt: null,
          });
          continue;
        }
        const configChanged = prev.configDir !== cap.configDir;
        const readinessChanged = (prev.status === "ready") !== (cap.status === "ready");
        if (!configChanged && !readinessChanged) {
          continue;
        }
        const nextGeneration = prev.generation + 1;
        const changedAt = new Date().toISOString();
        providerCredentials.set(cap.provider, {
          configDir: cap.configDir,
          status: cap.status,
          generation: nextGeneration,
          credentialChangedAt: changedAt,
        });
        const dirsToRetire = configChanged ? [prev.configDir, cap.configDir] : [prev.configDir];
        for (const configDir of dirsToRetire) {
          yield* deps.supervisor.retireSessions({
            provider: cap.provider,
            configDir,
            credentialGeneration: nextGeneration,
          });
          for (const openScope of Array.from(deps.knownOpenScopes.values())) {
            // Omit `belowCredentialGeneration` so persisted sessions from earlier app
            // runs with higher SQLite generations are unconditionally retired too.
            yield* deps.store
              .retireProviderSessions(openScope, {
                provider: cap.provider,
                configDir,
              })
              .pipe(Effect.orElseSucceed(() => 0));
          }
        }
        if (runnerState.phase === "ready") {
          syncedRunnerEpochs.set(cap.provider, runnerState.epoch);
        }
      }
    });

  return {
    cached: () => cachedCapabilities,

    getPolicy: (provider): ProviderSessionPolicy => {
      const tracked = providerCredentials.get(provider);
      if (tracked === undefined) {
        return { minCredentialGeneration: 0 };
      }
      return {
        expectedConfigDir: tracked.configDir,
        minCredentialGeneration: tracked.generation,
        ...(tracked.credentialChangedAt !== null
          ? { minSessionUpdatedAt: tracked.credentialChangedAt }
          : {}),
      };
    },

    ensureRunnerSynced,

    resyncAllToRunner: () =>
      Effect.gen(function* () {
        for (const provider of Array.from(providerCredentials.keys())) {
          yield* ensureRunnerSynced(provider);
        }
      }),

    getCapabilities: (refresh = false) =>
      Effect.gen(function* () {
        if (!deps.enabled) {
          return [];
        }
        if (!refresh && cachedCapabilities.length > 0) {
          return cachedCapabilities;
        }
        const existingInFlight = capabilitiesInFlight;
        if (!refresh && existingInFlight !== undefined) {
          return yield* Effect.promise(() => existingInFlight);
        }
        // Fence every probe with a monotonic generation so an older slow background
        // probe can never overwrite a newer forced refresh.
        const probeSeq = ++capabilityProbeSeq;
        const nextInFlight = deps
          .runPromise(
            Effect.gen(function* () {
              yield* deps.supervisor.start;
              // Worst-case sequential Antigravity budget: 5s `--version` + 5s `login --status`
              // + 20s `agy acp` model discovery + 5s headroom so healthy Claude/Codex results
              // are never dropped by a premature Main IPC timeout.
              const caps = yield* deps.supervisor.probeCapabilities(undefined, 35_000);
              if (probeSeq !== capabilityProbeSeq) {
                return cachedCapabilities;
              }
              if (caps.length > 0) {
                yield* reconcileProviderCredentials(caps);
                cachedCapabilities = caps;
                const currentScope = deps.getCurrentScope();
                if (currentScope !== null && deps.knownOpenScopes.has(scopeKeyOf(currentScope))) {
                  yield* deps.projection.emitScopePatches(currentScope, [
                    { kind: "capabilities_updated", capabilities: caps },
                  ]);
                }
              }
              return cachedCapabilities;
            }).pipe(Effect.orElseSucceed(() => cachedCapabilities)),
          )
          .finally(() => {
            if (capabilitiesInFlight === nextInFlight) {
              capabilitiesInFlight = undefined;
            }
          });
        capabilitiesInFlight = nextInFlight;
        return yield* Effect.promise(() => nextInFlight);
      }),
  };
};
