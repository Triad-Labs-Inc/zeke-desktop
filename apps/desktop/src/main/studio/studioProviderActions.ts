import type {
  RunnerModelInfo,
  RunnerProviderCapability,
  StudioProvider,
  StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import type {
  StudioAnswer,
  StudioProviderActionRequest,
  StudioProviderActionResult,
} from "../../studioIpc.ts";
import { validateGoogleAuthUrl } from "../../runner/adapters/pathContainment.ts";
import type { SystemBrowser } from "../accounts/Accounts.ts";
import type { Clipboard } from "../members/Members.ts";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioModelCacheStore } from "./studioCapabilityCache.ts";
import {
  allowedProviderInstallUrls,
  fallbackAuthCommands,
  fallbackInstallCommands,
} from "./studioProjection.ts";

/**
 * Consent-guided provider setup actions (`copy_install`, `copy_login`,
 * `open_install_url`, `open_auth_url`, `recheck`) separated from `Studio.ts`.
 *
 * Security & privacy invariants:
 * - Never executes install/login commands silently; only copies vendor text or
 *   opens static allowlisted vendor pages / verified `https://accounts.google.com`
 *   Antigravity OAuth URLs.
 * - On `recheck`, retires persisted provider sessions across all open scopes in
 *   SQLite and advances `credentialGeneration` strictly above any persisted value
 *   before retiring pooled runner sessions and re-probing CLI capabilities.
 */
export const executeStudioProviderAction = (deps: {
  readonly request: StudioProviderActionRequest;
  readonly cachedCapabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly knownOpenScopes: ReadonlyArray<StudioScope>;
  readonly providerGenerations: Map<StudioProvider, number>;
  readonly store: StudioStoreService;
  readonly supervisor: RunnerSupervisorService;
  readonly browser: typeof SystemBrowser.Service;
  readonly clipboard: typeof Clipboard.Service;
  readonly refreshCapabilities: (
    force: boolean,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
}): Effect.Effect<StudioAnswer<StudioProviderActionResult>> =>
  Effect.gen(function* () {
    const {
      request,
      cachedCapabilities,
      knownOpenScopes,
      providerGenerations,
      store,
      supervisor,
      browser,
      clipboard,
      refreshCapabilities,
    } = deps;
    const cap = cachedCapabilities.find((c) => c.provider === request.provider);

    if (request.action === "copy_install" || request.action === "copy_login") {
      const text =
        request.action === "copy_install"
          ? (cap?.installCommand ?? fallbackInstallCommands[request.provider])
          : (cap?.authCommand ?? fallbackAuthCommands[request.provider]);
      return yield* clipboard.writeText(text).pipe(
        Effect.as({ ok: true as const, data: { copiedText: text } }),
        Effect.catch(() =>
          Effect.succeed({
            ok: false as const,
            error: "internal_error" as const,
            message: "Zeke could not copy that command to the clipboard.",
          }),
        ),
      );
    }

    if (request.action === "open_install_url") {
      const url = allowedProviderInstallUrls[request.provider];
      return yield* browser.open(url).pipe(
        Effect.as({ ok: true as const, data: { openedUrl: url } }),
        Effect.catch(() =>
          Effect.succeed({
            ok: false as const,
            error: "internal_error" as const,
            message: "Zeke could not open your browser.",
          }),
        ),
      );
    }

    if (request.action === "open_auth_url") {
      const validated =
        request.provider === "antigravity" &&
        typeof request.authUrl === "string" &&
        request.authUrl.length > 0
          ? validateGoogleAuthUrl(request.authUrl)
          : null;
      if (validated === null) {
        return {
          ok: false as const,
          error: "invalid_request" as const,
          message: "Only verified Google sign-in links can be opened directly.",
        };
      }
      return yield* browser.open(validated).pipe(
        Effect.as({ ok: true as const, data: { openedUrl: validated } }),
        Effect.catch(() =>
          Effect.succeed({
            ok: false as const,
            error: "internal_error" as const,
            message: "Zeke could not open the sign-in link in your browser.",
          }),
        ),
      );
    }

    let maxExistingGen = providerGenerations.get(request.provider) ?? 0;
    for (const openScope of knownOpenScopes) {
      const chats = yield* store.listChats(openScope).pipe(Effect.orElseSucceed(() => [] as const));
      for (const chat of chats) {
        const sessions = yield* store
          .listProviderSessionsForChat(openScope, chat.chatId)
          .pipe(Effect.orElseSucceed(() => [] as const));
        for (const s of sessions) {
          if (s.provider === request.provider && s.credentialGeneration > maxExistingGen) {
            maxExistingGen = s.credentialGeneration;
          }
        }
      }
      yield* store
        .retireProviderSessions(openScope, {
          provider: request.provider,
          configDir: null,
        })
        .pipe(Effect.ignore);
    }
    const nextGen = maxExistingGen + 1;
    providerGenerations.set(request.provider, nextGen);
    yield* supervisor.retireSessions({
      provider: request.provider,
      configDir: null,
      credentialGeneration: nextGen,
    });
    const capabilities = yield* refreshCapabilities(true);
    return { ok: true as const, data: { capabilities } };
  });

const isMissingLiveModels = (cap: RunnerProviderCapability): boolean =>
  cap.status === "ready" && (cap.modelInfos === undefined || cap.modelInfos.length === 0);

const hasLiveModels = (
  cap: RunnerProviderCapability,
): cap is RunnerProviderCapability & { readonly modelInfos: ReadonlyArray<RunnerModelInfo> } =>
  cap.status === "ready" && cap.modelInfos !== undefined && cap.modelInfos.length > 0;

const sameReadyCliIdentity = (
  prev: RunnerProviderCapability,
  next: RunnerProviderCapability,
): boolean =>
  prev.binaryPath === next.binaryPath &&
  prev.version === next.version &&
  prev.configDir === next.configDir;

const reconcileProviderCapability = (
  prev: RunnerProviderCapability | undefined,
  next: RunnerProviderCapability,
): RunnerProviderCapability => {
  if (
    prev !== undefined &&
    hasLiveModels(prev) &&
    isMissingLiveModels(next) &&
    sameReadyCliIdentity(prev, next)
  ) {
    return {
      ...next,
      models: prev.models,
      modelInfos: prev.modelInfos,
    };
  }
  return next;
};

/**
 * Merges full or partial `CapabilitiesReport` snapshots into the cached list:
 * - Full probes (`partial !== true`): emit `incoming` in canonical order,
 *   reconciling against `previous` and evicting any provider absent from `incoming`
 *   (so stale disk-seeded providers cannot survive a failed/removed adapter).
 * - Partial retries (`partial === true`): update only targeted providers in place
 *   while preserving unaffected providers.
 * - Never downgrades a `"ready"` provider with discovered live `modelInfos`
 *   back to static fallback models on a transient timeout, while always
 *   applying status changes, new live models, or CLI/config updates.
 */
export const mergeProviderCapabilities = (
  previous: ReadonlyArray<RunnerProviderCapability>,
  incoming: ReadonlyArray<RunnerProviderCapability>,
  options?: { readonly partial?: boolean },
): ReadonlyArray<RunnerProviderCapability> => {
  if (incoming.length === 0) {
    return previous;
  }
  const incomingByProvider = new Map(incoming.map((c) => [c.provider, c] as const));
  if (options?.partial !== true) {
    const previousByProvider = new Map(previous.map((c) => [c.provider, c] as const));
    const merged: Array<RunnerProviderCapability> = [];
    for (const next of incomingByProvider.values()) {
      merged.push(reconcileProviderCapability(previousByProvider.get(next.provider), next));
    }
    return merged;
  }

  const merged: Array<RunnerProviderCapability> = [];
  const seen = new Set<StudioProvider>();
  for (const prev of previous) {
    seen.add(prev.provider);
    const next = incomingByProvider.get(prev.provider);
    merged.push(next !== undefined ? reconcileProviderCapability(prev, next) : prev);
  }
  for (const next of incomingByProvider.values()) {
    if (!seen.has(next.provider)) {
      seen.add(next.provider);
      merged.push(next);
    }
  }
  return merged;
};

/**
 * Generation-fenced capability probe controller:
 * - Prevents earlier startup probes from overwriting newer forced `recheck` or
 *   manual refresh results, and prevents non-forced background/picker probes
 *   from cancelling an in-flight forced probe.
 * - Tracks `"ready"` providers still missing live `modelInfos` and retries only
 *   those providers (subject to post-completion cooldown) instead of locking
 *   fallback models for the entire app session.
 */
export const createCapabilityProbeController = (deps: {
  readonly enabled: boolean;
  readonly supervisor: Pick<
    RunnerSupervisorService,
    "start" | "waitUntilReady" | "probeCapabilities"
  >;
  readonly publishCapabilities: (
    capabilities: ReadonlyArray<RunnerProviderCapability>,
  ) => Effect.Effect<void>;
  readonly probeTimeoutMillis?: number;
  readonly missingModelRetryCooldownMillis?: number;
  readonly modelCache?: StudioModelCacheStore;
  readonly now?: () => number;
}) => {
  // Worst-case sequential Antigravity budget: 5s `--version` + 5s `login --status`
  // + 20s `agy acp` model discovery + 5s headroom so healthy Claude/Codex results
  // are never dropped by a premature Main IPC timeout.
  const probeTimeoutMillis = deps.probeTimeoutMillis ?? 35_000;
  const missingModelRetryCooldownMillis = deps.missingModelRetryCooldownMillis ?? 15_000;
  const now = deps.now ?? Date.now;

  // Seed with last-known-good discovered models from disk (when enabled) so cold
  // startup displays real models immediately while `probedOnce = false` still
  // triggers a live CLI auth + model verification probe in the background.
  let cached: ReadonlyArray<RunnerProviderCapability> =
    deps.enabled && deps.modelCache !== undefined ? deps.modelCache.load() : [];
  let probedOnce = false;
  let probeGeneration = 0;
  const activeGenerations = new Set<number>();
  let lastMissingRetryAt: number | null = null;

  const missingLiveModelProviders = (): ReadonlyArray<StudioProvider> =>
    cached.filter(isMissingLiveModels).map((c) => c.provider);

  const isCooldownElapsed = (): boolean =>
    lastMissingRetryAt === null || now() - lastMissingRetryAt >= missingModelRetryCooldownMillis;

  const refresh = (
    force: boolean,
    options?: { readonly publish?: boolean },
  ): Effect.Effect<ReadonlyArray<RunnerProviderCapability>> =>
    Effect.gen(function* () {
      if (!deps.enabled) {
        return [] as const;
      }

      let providersToProbe: ReadonlyArray<StudioProvider> | undefined;
      let isTargetedMissingRetry = false;

      if (!force) {
        if (activeGenerations.has(probeGeneration)) {
          return cached;
        }
        if (probedOnce && cached.length > 0) {
          const missing = missingLiveModelProviders();
          if (missing.length === 0 || !isCooldownElapsed()) {
            return cached;
          }
          providersToProbe = missing;
          isTargetedMissingRetry = true;
        }
      }

      const myGen = ++probeGeneration;
      activeGenerations.add(myGen);
      return yield* Effect.gen(function* () {
        yield* deps.supervisor.start;
        const ready = yield* deps.supervisor.waitUntilReady(5_000);
        if (!ready || myGen !== probeGeneration) {
          return cached;
        }
        const probed = yield* deps.supervisor.probeCapabilities(
          providersToProbe,
          probeTimeoutMillis,
        );
        if (myGen !== probeGeneration) {
          return cached;
        }
        if (probed.length > 0) {
          cached = mergeProviderCapabilities(cached, probed, {
            partial: isTargetedMissingRetry,
          });
          if (!isTargetedMissingRetry) {
            probedOnce = true;
          }
          if (!cached.some(isMissingLiveModels)) {
            lastMissingRetryAt = null;
          } else if (force || isTargetedMissingRetry) {
            lastMissingRetryAt = now();
          }
          if (options?.publish === true && myGen === probeGeneration) {
            yield* deps.publishCapabilities(cached);
          }
          if (deps.modelCache !== undefined) {
            // Read latest monotonic `cached` inside the serialized write chain so
            // overlapping generations can never overwrite newer state on disk.
            yield* deps.modelCache.save(() => cached);
          }
        } else if (force || isTargetedMissingRetry) {
          // Supervisor-level timeout: engage cooldown so reopening the picker backs off.
          lastMissingRetryAt = now();
        }
        return cached;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            activeGenerations.delete(myGen);
          }),
        ),
      );
    });

  const runBackgroundProbe: Effect.Effect<void> = refresh(false, { publish: true }).pipe(
    Effect.asVoid,
  );

  return {
    getCached: (): ReadonlyArray<RunnerProviderCapability> => cached,
    refresh,
    runBackgroundProbe,
  };
};
