import {
  defaultProviderInstanceId,
  type ProviderSetupStep,
  type RunnerModelInfo,
  type RunnerProviderCapability,
  sameStudioScope,
  type StudioProvider,
  studioProviderPermissionModes,
  type StudioScope,
} from "@zeke/shared";
import { Effect, type Semaphore } from "effect";
import type {
  StudioAnswer,
  StudioProviderActionRequest,
  StudioProviderActionResult,
} from "../../studioIpc.ts";
import {
  hasGuidedSetupStep,
  piInstallCommand,
  piUpdateCommand,
  vendorInstallCommands,
} from "../../studio/providerSetup.ts";
import type { SystemBrowser } from "../accounts/Accounts.ts";
import type { Clipboard } from "../members/Members.ts";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { makeStudioCapabilities } from "./studioCapabilities.ts";
import type { makeStudioDispatcher, PreparedRunCancellation } from "./studioDispatch.ts";
import { normalizeCapabilityIdentity } from "./studioCapabilitySanitize.ts";
import { scopeKeyOf, studioDisabledAnswer } from "./studioProjection.ts";

/**
 * Trusted static provider setup constants, capability merge/overlay rules, and
 * provider setup actions, each started by a click.
 *
 * Security & privacy invariants:
 * - Nothing installs or signs in without a click. `install` and `sign_in` run
 *   only for `hasGuidedSetupStep` providers, through the vendor's own installer
 *   and sign-in; everyone else copies trusted vendor text or opens a static
 *   allowlisted vendor page.
 * - `disconnect` disables a provider inside Zeke Studio and retires active
 *   Studio sessions without ever signing out the user's local CLI.
 * - `mergeProviderCapabilities` never attaches cached models across a changed
 *   CLI identity (`binaryPath`, `version`, `configDir`) or status change.
 */

export const allowedProviderInstallUrls: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "https://claude.ai/code",
  codex: "https://developers.openai.com/codex",
  antigravity: "https://antigravity.google/download",
  opencode: "https://opencode.ai",
  pi: "https://pi.dev",
};

export const fallbackInstallCommands: Readonly<Record<StudioProvider, string>> = {
  "claude-code": vendorInstallCommands["claude-code"],
  codex: vendorInstallCommands.codex,
  antigravity: vendorInstallCommands.antigravity,
  opencode: vendorInstallCommands.opencode,
  pi: piInstallCommand,
};

/** What installs a missing CLI, or updates one that is too old. */
export const installCommandFor = (
  provider: StudioProvider,
  status: RunnerProviderCapability["status"] | undefined,
): string =>
  provider === "pi" && status === "unsupported_version"
    ? piUpdateCommand
    : fallbackInstallCommands[provider];

export const fallbackAuthCommands: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "claude auth login",
  codex: "codex login",
  antigravity: "agy login",
  opencode: "opencode auth login",
  pi: "pi",
};

export const fallbackLogoutCommands: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "claude auth logout",
  codex: "codex logout",
  antigravity: "agy logout",
  opencode: "opencode auth logout",
  pi: "pi",
};

export const disconnectedProviderDetail =
  "Disconnected in Studio. Your local CLI sign-in is unchanged.";

export const makeDisconnectedCapability = (provider: StudioProvider): RunnerProviderCapability => ({
  provider,
  driverKind: provider,
  providerInstanceId: defaultProviderInstanceId(provider),
  status: "disconnected",
  binaryPath: null,
  version: null,
  minimumVersion: null,
  configDir: null,
  models: [],
  supportedPermissionModes: studioProviderPermissionModes[provider],
  authCommand: fallbackAuthCommands[provider],
  installCommand: fallbackInstallCommands[provider],
  detail: disconnectedProviderDetail,
});

/** Hydrates commands from static constants and bounds runner-reported identity fields. */
const normalizeTrustedCommands = (cap: RunnerProviderCapability): RunnerProviderCapability => ({
  ...normalizeCapabilityIdentity(cap),
  authCommand: fallbackAuthCommands[cap.provider],
  installCommand: installCommandFor(cap.provider, cap.status),
});

export const isMissingLiveModels = (cap: RunnerProviderCapability): boolean =>
  cap.status === "ready" && (cap.modelInfos === undefined || cap.modelInfos.length === 0);

export const hasLiveModels = (
  cap: RunnerProviderCapability,
): cap is RunnerProviderCapability & { readonly modelInfos: ReadonlyArray<RunnerModelInfo> } =>
  cap.status === "ready" && cap.modelInfos !== undefined && cap.modelInfos.length > 0;

export const sameReadyCliIdentity = (
  prev: RunnerProviderCapability,
  next: RunnerProviderCapability,
): boolean =>
  prev.binaryPath === next.binaryPath &&
  prev.version === next.version &&
  prev.configDir === next.configDir &&
  prev.accountFingerprint === next.accountFingerprint;

const reconcileProviderCapability = (
  prev: RunnerProviderCapability | undefined,
  rawNext: RunnerProviderCapability,
): RunnerProviderCapability => {
  const next = normalizeTrustedCommands(rawNext);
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
 *   reconciling against `previous` and evicting any provider absent from
 *   `incoming` (so stale disk-seeded providers cannot survive a removed adapter).
 * - Partial retries (`partial === true`): update only targeted providers in
 *   place while preserving unaffected providers.
 * - Never downgrades a `"ready"` provider with discovered live `modelInfos`
 *   back to static fallback models on a transient timeout, while always
 *   replacing cached models on status changes or CLI identity (`binaryPath`,
 *   `version`, `configDir`) changes.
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
      merged.push(normalizeTrustedCommands(next));
    }
  }
  return merged;
};

/**
 * Projects raw runner-probed capabilities through Studio's local
 * `disconnectedProviders` preference set:
 * - Uninstalled or outdated CLIs keep their install/update status so the user
 *   always sees the true prerequisite.
 * - Installed CLIs disconnected in Studio report `status: "disconnected"` with
 *   no live models attached, while leaving the user's local CLI login intact.
 */
export const applyDisconnectedOverlay = (
  capabilities: ReadonlyArray<RunnerProviderCapability>,
  disconnectedProviders: ReadonlySet<StudioProvider>,
): ReadonlyArray<RunnerProviderCapability> => {
  if (disconnectedProviders.size === 0) {
    return capabilities;
  }
  return capabilities.map((cap) => {
    if (
      !disconnectedProviders.has(cap.provider) ||
      cap.status === "not_installed" ||
      cap.status === "unsupported_version"
    ) {
      return cap;
    }
    const { modelInfos: _dropped, ...rest } = cap;
    return {
      ...rest,
      status: "disconnected" as const,
      models: [],
      detail: disconnectedProviderDetail,
    };
  });
};

export interface ExecuteStudioProviderActionDeps {
  readonly request: StudioProviderActionRequest;
  readonly browser: SystemBrowser["Service"];
  readonly clipboard: Clipboard["Service"];
  /** The provider's state as Studio last saw it. */
  readonly status: RunnerProviderCapability["status"] | undefined;
  readonly disconnectProvider: (
    provider: StudioProvider,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  readonly connectProvider: (
    provider: StudioProvider,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  readonly recheckProvider: (
    provider: StudioProvider,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
}

export const executeStudioProviderAction = (
  deps: ExecuteStudioProviderActionDeps,
): Effect.Effect<StudioAnswer<StudioProviderActionResult>> =>
  Effect.gen(function* () {
    const { request, browser, clipboard, disconnectProvider, connectProvider, recheckProvider } =
      deps;

    if (
      request.action === "copy_install" ||
      request.action === "copy_login" ||
      request.action === "copy_logout"
    ) {
      // Always copy static trusted vendor commands — never runner/cache-supplied strings.
      const text =
        request.action === "copy_install"
          ? installCommandFor(request.provider, deps.status)
          : request.action === "copy_login"
            ? fallbackAuthCommands[request.provider]
            : fallbackLogoutCommands[request.provider];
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

    if (request.action === "disconnect") {
      const capabilities = yield* disconnectProvider(request.provider);
      return { ok: true as const, data: { capabilities } };
    }

    if (request.action === "connect") {
      const capabilities = yield* connectProvider(request.provider);
      return { ok: true as const, data: { capabilities } };
    }

    const capabilities = yield* recheckProvider(request.provider);
    return { ok: true as const, data: { capabilities } };
  });

/**
 * Orchestrates a scoped provider setup action, holding `scopeSyncMutex` only
 * for auth/scope checks and fast state mutations while running slow run
 * cancellations, CLI probes, and browser/clipboard operations outside the lock.
 */
export const runScopedStudioProviderAction = (deps: {
  readonly request: StudioProviderActionRequest;
  readonly enabled: boolean;
  readonly scopeSyncMutex: Semaphore.Semaphore;
  readonly resolveActiveScope: Effect.Effect<StudioScope | null>;
  readonly ensureScopeOpenLocked: (scope: StudioScope) => Effect.Effect<boolean>;
  readonly knownOpenScopes: ReadonlyMap<string, StudioScope>;
  readonly store: StudioStoreService;
  readonly capabilities: ReturnType<typeof makeStudioCapabilities>;
  readonly dispatcher: ReturnType<typeof makeStudioDispatcher>;
  readonly supervisor: Pick<
    RunnerSupervisorService,
    "start" | "runProviderSetup" | "cancelProviderSetup"
  >;
  readonly browser: typeof SystemBrowser.Service;
  readonly clipboard: typeof Clipboard.Service;
}): Effect.Effect<StudioAnswer<StudioProviderActionResult>> =>
  Effect.gen(function* () {
    const {
      request,
      enabled,
      scopeSyncMutex,
      resolveActiveScope,
      ensureScopeOpenLocked,
      knownOpenScopes,
      store,
      capabilities,
      dispatcher,
      supervisor,
      browser,
      clipboard,
    } = deps;

    type ActionPhase =
      | { readonly kind: "answer"; readonly answer: StudioAnswer<StudioProviderActionResult> }
      | {
          readonly kind: "disconnect";
          readonly activeScope: StudioScope;
          readonly updated: ReadonlyArray<RunnerProviderCapability>;
          readonly preparedCancel: PreparedRunCancellation;
        }
      | {
          readonly kind: "local";
          readonly cachedCapabilities: ReadonlyArray<RunnerProviderCapability>;
        }
      | { readonly kind: "probe"; readonly activeScope: StudioScope }
      | {
          readonly kind: "setup";
          readonly step: ProviderSetupStep;
          readonly activeScope: StudioScope;
        };

    const phase: ActionPhase = yield* scopeSyncMutex.withPermits(1)(
      Effect.gen(function* () {
        if (!enabled) {
          return { kind: "answer" as const, answer: studioDisabledAnswer() };
        }
        // Before the workspace check: leaving a workspace is itself a reason to cancel,
        // and by then Main has usually moved to the next one.
        if (request.action === "cancel_setup") {
          yield* supervisor.cancelProviderSetup(request.provider);
          return { kind: "answer" as const, answer: { ok: true as const, data: {} } };
        }
        const activeScope = yield* resolveActiveScope;
        if (activeScope === null) {
          return {
            kind: "answer" as const,
            answer: {
              ok: false as const,
              error: "not_signed_in" as const,
              message: "Sign in and select a workspace to manage Studio tools.",
            },
          };
        }
        if (
          request.expectedScope !== undefined &&
          !sameStudioScope(activeScope, request.expectedScope)
        ) {
          return {
            kind: "answer" as const,
            answer: {
              ok: false as const,
              error: "scope_mismatch" as const,
              message: "Active workspace changed. Please try again.",
            },
          };
        }
        if (
          (request.action === "disconnect" ||
            request.action === "connect" ||
            request.action === "recheck") &&
          !knownOpenScopes.has(scopeKeyOf(activeScope))
        ) {
          yield* ensureScopeOpenLocked(activeScope);
        }
        if (request.action === "disconnect") {
          const sKey = scopeKeyOf(activeScope);
          const preparedCancel = dispatcher.prepareCancelMatchingRuns(
            (entry) => entry.provider === request.provider && entry.scopeKey === sKey,
            "provider_disconnected",
            true,
          );
          const updated = yield* capabilities.disconnectProvider(request.provider, activeScope);
          return {
            kind: "disconnect" as const,
            activeScope,
            updated,
            preparedCancel,
          };
        }
        if (request.action === "connect") {
          yield* capabilities.prepareConnectProvider(request.provider, activeScope);
          return { kind: "probe" as const, activeScope };
        }
        if (request.action === "recheck") {
          yield* capabilities.prepareRecheckProvider(request.provider);
          return { kind: "probe" as const, activeScope };
        }
        if (request.action === "install" || request.action === "sign_in") {
          if (!hasGuidedSetupStep(request.provider, request.action)) {
            return {
              kind: "answer" as const,
              answer: {
                ok: false as const,
                error: "invalid_request" as const,
                message: "Studio can't set this one up for you. Use its own app or Terminal.",
              },
            };
          }
          return { kind: "setup" as const, step: request.action, activeScope };
        }
        return {
          kind: "local" as const,
          cachedCapabilities: capabilities.cached(activeScope),
        };
      }),
    );

    if (phase.kind === "answer") {
      return phase.answer;
    }
    if (phase.kind === "disconnect") {
      yield* dispatcher.completeCancelMatchingRuns(phase.preparedCancel);
      if (
        phase.preparedCancel.dispatchedToForget.length > 0 ||
        phase.preparedCancel.dispatchingToAwait.length > 0
      ) {
        yield* scopeSyncMutex.withPermits(1)(
          Effect.gen(function* () {
            if (
              knownOpenScopes.has(scopeKeyOf(phase.activeScope)) &&
              capabilities.isDisconnected(request.provider, phase.activeScope)
            ) {
              yield* store
                .retireProviderSessions(phase.activeScope, { provider: request.provider })
                .pipe(Effect.orElseSucceed(() => 0));
            }
          }),
        );
      }
      return { ok: true as const, data: { capabilities: phase.updated } };
    }
    if (phase.kind === "setup") {
      yield* supervisor.start;
      const setup = yield* supervisor.runProviderSetup(request.provider, phase.step);
      if (setup.outcome !== "done") {
        return { ok: true as const, data: { setup } };
      }
      // A new install or sign-in may be another account, so earlier sessions must not resume.
      yield* scopeSyncMutex.withPermits(1)(capabilities.prepareRecheckProvider(request.provider));
      const fresh = yield* capabilities.getCapabilities(true, phase.activeScope);
      return { ok: true as const, data: { setup, capabilities: fresh } };
    }
    if (phase.kind === "probe") {
      const fresh = yield* capabilities.getCapabilities(true, phase.activeScope);
      return { ok: true as const, data: { capabilities: fresh } };
    }
    return yield* executeStudioProviderAction({
      request,
      browser,
      clipboard,
      status: phase.cachedCapabilities.find((cap) => cap.provider === request.provider)?.status,
      disconnectProvider: () => Effect.succeed(phase.cachedCapabilities),
      connectProvider: () => Effect.succeed(phase.cachedCapabilities),
      recheckProvider: () => Effect.succeed(phase.cachedCapabilities),
    });
  });
