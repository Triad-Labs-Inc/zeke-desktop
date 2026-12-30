import {
  type CliUpdateOffer,
  defaultProviderInstanceId,
  type ProviderSetupResult,
  type ProviderSetupStep,
  type RunnerModelInfo,
  type RunnerProviderCapability,
  sameStudioScope,
  type StudioProvider,
  studioProviderPermissionModes,
  type StudioScope,
} from "@zeke/shared";
import { Deferred, Effect, type Semaphore } from "effect";
import type {
  StudioAnswer,
  StudioProviderActionRequest,
  StudioProviderActionResult,
} from "../../studioIpc.ts";
import {
  hasGuidedSetupStep,
  piInstallCommand,
  piUpdateCommand,
  validateSignInUrl,
  vendorInstallCommands,
} from "../../studio/providerSetup.ts";
import type { SystemBrowser } from "../accounts/Accounts.ts";
import type { Clipboard } from "../members/Members.ts";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import type { SignInPage } from "./runnerSupervisorTypes.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { makeStudioCapabilities } from "./studioCapabilities.ts";
import type { makeStudioDispatcher, PreparedRunCancellation } from "./studioDispatch.ts";
import {
  type CheckedCliUpdate,
  checkCliUpdate,
  type FetchText,
  isSameInstall,
} from "./studioCliUpdates.ts";
import { normalizeCapabilityIdentity } from "./studioCapabilitySanitize.ts";
import { scopeKeyOf, studioDisabledAnswer } from "./studioProjection.ts";
import type { QueuedRunEntry } from "./studioScheduler.ts";

/**
 * Trusted static provider setup constants, capability merge/overlay rules, and
 * provider setup actions, each started by a click.
 *
 * Security & privacy invariants:
 * - Nothing installs, signs in or signs out without a click. Those steps run
 *   only for `hasGuidedSetupStep` providers, through the vendor's own installer
 *   and CLI; everyone else copies trusted vendor text or opens a static
 *   allowlisted vendor page.
 * - A sign-in page opens only when `validateSignInUrl` knows it as the vendor's.
 *   Its address holds one-time state, so it stays in Main and out of logs.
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

/** The pages of one running sign-in, once Main has checked them. */
interface RunningSignIn {
  /** Settles with the pages, or with `null` when the sign-in ends without any. */
  readonly ready: Deferred.Deferred<SignInPage | null>;
  page: SignInPage | null;
}

/** The sign-ins running now, for the person to open their pages again. */
export type RunningSignIns = Map<StudioProvider, RunningSignIn>;

/** What the last check found for each provider, so an update does only what was offered. */
export type CheckedCliUpdates = Map<StudioProvider, CheckedCliUpdate>;

const setupFailed = (message: string): ProviderSetupResult => ({ outcome: "failed", message });

/** Runs one setup step, opening the vendor's sign-in page when the CLI hands one over. */
const runSetupStep = (deps: {
  readonly provider: StudioProvider;
  readonly step: ProviderSetupStep;
  readonly supervisor: Pick<RunnerSupervisorService, "runProviderSetup" | "cancelProviderSetup">;
  readonly browser: SystemBrowser["Service"];
  readonly signIns: RunningSignIns;
  readonly update: CliUpdateOffer | null;
}): Effect.Effect<ProviderSetupResult> =>
  Effect.gen(function* () {
    const { provider, step, supervisor, browser, signIns, update } = deps;
    if (step !== "sign_in") {
      return yield* supervisor.runProviderSetup(provider, step, update !== null ? { update } : {});
    }
    const handedOver = yield* Deferred.make<SignInPage>();
    const signIn: RunningSignIn = { ready: yield* Deferred.make<SignInPage | null>(), page: null };
    signIns.set(provider, signIn);
    let problem: string | null = null;
    const openPage = Effect.gen(function* () {
      const page = yield* Deferred.await(handedOver);
      const url = validateSignInUrl(provider, page.url);
      if (url === null) {
        problem = `Studio didn't recognize that sign-in page, so it didn't open it. Run \`${fallbackAuthCommands[provider]}\` in Terminal instead.`;
      } else {
        const known: SignInPage = {
          url,
          codeUrl: page.codeUrl === null ? null : validateSignInUrl(provider, page.codeUrl),
        };
        signIn.page = known;
        yield* Deferred.succeed(signIn.ready, known);
        yield* browser.open(url).pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              problem = "Zeke could not open your browser. Try again.";
            }),
          ),
        );
      }
      if (problem !== null) {
        yield* supervisor.cancelProviderSetup(provider);
      }
    });
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.forkScoped(openPage);
        return yield* supervisor.runProviderSetup(provider, step, {
          onSignInPage: (page) => {
            Deferred.doneUnsafe(handedOver, Effect.succeed(page));
          },
        });
      }),
    ).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          yield* Deferred.succeed(signIn.ready, null);
          // A newer sign-in may have taken this one's place.
          if (signIns.get(provider) === signIn) {
            signIns.delete(provider);
          }
        }),
      ),
    );
    return problem !== null && result.outcome !== "done" ? setupFailed(problem) : result;
  });

/** `beginSignOut` closes the provider to runs until this action ends. */
const runProviderAction = (deps: {
  readonly request: StudioProviderActionRequest;
  readonly enabled: boolean;
  readonly scopeSyncMutex: Semaphore.Semaphore;
  /** Holds `scopeSyncMutex` too, with the runs that waited in every open scope in the scheduler. */
  readonly withWaitingRunsQueued: <A>(
    refuse: (activeScope: StudioScope | null) => A | null,
    work: Effect.Effect<A>,
  ) => Effect.Effect<A>;
  /** Adds those of a scope whose recovery failed. Only right before they are cancelled. */
  readonly queueHeldRunsOf: (
    provider: StudioProvider,
    isMeant: (scopeKey: string) => boolean,
  ) => Effect.Effect<void>;
  readonly resolveActiveScope: Effect.Effect<StudioScope | null>;
  readonly ensureScopeOpenLocked: (scope: StudioScope) => Effect.Effect<boolean>;
  readonly knownOpenScopes: ReadonlyMap<string, StudioScope>;
  readonly store: StudioStoreService;
  readonly capabilities: ReturnType<typeof makeStudioCapabilities>;
  readonly dispatcher: ReturnType<typeof makeStudioDispatcher>;
  readonly supervisor: Pick<
    RunnerSupervisorService,
    "start" | "runProviderSetup" | "cancelProviderSetup" | "submitSignInCode"
  >;
  readonly browser: typeof SystemBrowser.Service;
  readonly clipboard: typeof Clipboard.Service;
  readonly signIns: RunningSignIns;
  /** The tools being signed out; the dispatcher starts no run for one of them. */
  readonly signingOut: Set<StudioProvider>;
  readonly beginSignOut: () => void;
  readonly cliUpdates: CheckedCliUpdates;
  readonly fetchText: FetchText;
}): Effect.Effect<StudioAnswer<StudioProviderActionResult>> =>
  Effect.gen(function* () {
    const {
      request,
      enabled,
      scopeSyncMutex,
      withWaitingRunsQueued,
      queueHeldRunsOf,
      resolveActiveScope,
      ensureScopeOpenLocked,
      knownOpenScopes,
      store,
      capabilities,
      dispatcher,
      supervisor,
      browser,
      clipboard,
      signIns,
      signingOut,
      beginSignOut,
      cliUpdates,
      fetchText,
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
          readonly update: CliUpdateOffer | null;
          /** The runs a sign-out ends: the CLI is signed out for every workspace at once. */
          readonly preparedCancel: PreparedRunCancellation | null;
        }
      | {
          readonly kind: "open_sign_in";
          readonly signIn: RunningSignIn;
          /** The page that shows a code, instead of the one that comes back by itself. */
          readonly showsCode: boolean;
        }
      | { readonly kind: "sign_in_code"; readonly code: string }
      | {
          readonly kind: "check_update";
          readonly installed: Pick<RunnerProviderCapability, "binaryPath" | "version">;
        }
      | { readonly kind: "copy_update"; readonly command: string };

    const notSignedIn = {
      kind: "answer" as const,
      answer: {
        ok: false as const,
        error: "not_signed_in" as const,
        message: "Sign in and select a workspace to manage Studio tools.",
      },
    };
    const scopeChanged = {
      kind: "answer" as const,
      answer: {
        ok: false as const,
        error: "scope_mismatch" as const,
        message: "Active workspace changed. Please try again.",
      },
    };
    const waitsForRecovery = request.action === "disconnect" || request.action === "sign_out";
    // One that names no workspace is for the one open now, not one chosen while it waits.
    const meantFor =
      request.expectedScope ??
      (enabled && waitsForRecovery ? yield* resolveActiveScope : undefined);
    const isMeantFor = (scope: StudioScope): boolean =>
      meantFor === undefined || (meantFor !== null && sameStudioScope(scope, meantFor));
    const refuse = (activeScope: StudioScope | null) =>
      activeScope === null ? notSignedIn : isMeantFor(activeScope) ? null : scopeChanged;
    /** A tool is disconnected in one workspace, and signed out of in all of them. */
    const isToEnd = ({ target, scope }: QueuedRunEntry): boolean =>
      target.provider === request.provider && (request.action === "sign_out" || isMeantFor(scope));
    const withLock = waitsForRecovery
      ? (work: Effect.Effect<ActionPhase>) =>
          dispatcher.keepingBack(isToEnd, withWaitingRunsQueued<ActionPhase>(refuse, work))
      : scopeSyncMutex.withPermits(1);
    const phase: ActionPhase = yield* withLock(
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
        if (activeScope === null) return notSignedIn;
        if (!isMeantFor(activeScope)) return scopeChanged;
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
          yield* queueHeldRunsOf(request.provider, (scopeKey) => scopeKey === sKey);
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
        if (request.action === "check_update") {
          const installed = capabilities
            .cached(activeScope)
            .find((cap) => cap.provider === request.provider);
          return {
            kind: "check_update" as const,
            installed: {
              binaryPath: installed?.binaryPath ?? null,
              version: installed?.version ?? null,
            },
          };
        }
        if (request.action === "copy_update" || request.action === "update") {
          const offered = cliUpdates.get(request.provider);
          const installed = capabilities
            .cached(activeScope)
            .find((cap) => cap.provider === request.provider);
          const offer = offered?.offer ?? null;
          // The tool may have been replaced since, by one that is updated another way.
          const stands =
            offer !== null && installed !== undefined && (yield* isSameInstall(offer, installed));
          if (stands && request.action === "copy_update" && offered?.command != null) {
            return { kind: "copy_update" as const, command: offered.command };
          }
          if (!stands || request.action !== "update" || offered?.update.action !== "update") {
            return {
              kind: "answer" as const,
              answer: {
                ok: false as const,
                error: "invalid_state" as const,
                message: "Check for updates again first.",
              },
            };
          }
        }
        if (request.action === "submit_sign_in_code") {
          // Claude takes one line, so a code with a break in it would be read as two.
          const code = request.code?.trim() ?? "";
          return code.length === 0 || /\s/.test(code)
            ? {
                kind: "answer" as const,
                answer: {
                  ok: true as const,
                  data: { codeRefusal: "Paste the whole code, with no spaces in it." },
                },
              }
            : { kind: "sign_in_code" as const, code };
        }
        if (request.action === "open_sign_in" || request.action === "open_sign_in_code") {
          const signIn = signIns.get(request.provider);
          return signIn === undefined
            ? {
                kind: "answer" as const,
                answer: {
                  ok: false as const,
                  error: "invalid_state" as const,
                  message: "There is no sign-in page to open right now.",
                },
              }
            : {
                kind: "open_sign_in" as const,
                signIn,
                showsCode: request.action === "open_sign_in_code",
              };
        }
        if (
          request.action === "install" ||
          request.action === "update" ||
          request.action === "sign_in" ||
          request.action === "sign_out"
        ) {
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
          if (request.action === "sign_out") {
            if (signingOut.has(request.provider)) {
              return {
                kind: "answer" as const,
                answer: {
                  ok: false as const,
                  error: "invalid_state" as const,
                  message: "Studio is already signing this tool out.",
                },
              };
            }
            // Closed before its runs are listed, so none can start in between and be missed.
            beginSignOut();
            yield* queueHeldRunsOf(request.provider, () => true);
          }
          return {
            kind: "setup" as const,
            step: request.action,
            activeScope,
            update:
              request.action === "update"
                ? (cliUpdates.get(request.provider)?.offer ?? null)
                : null,
            preparedCancel:
              request.action === "sign_out"
                ? dispatcher.prepareCancelMatchingRuns(
                    (entry) => entry.provider === request.provider,
                    "provider_signed_out",
                    true,
                  )
                : null,
          };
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
    if (phase.kind === "check_update") {
      const checked = yield* checkCliUpdate(request.provider, phase.installed, fetchText);
      cliUpdates.set(request.provider, checked);
      return { ok: true as const, data: { update: checked.update } };
    }
    if (phase.kind === "copy_update") {
      return yield* clipboard.writeText(phase.command).pipe(
        Effect.as({ ok: true as const, data: { copiedText: phase.command } }),
        Effect.catch(() =>
          Effect.succeed({
            ok: false as const,
            error: "internal_error" as const,
            message: "Zeke could not copy that command to the clipboard.",
          }),
        ),
      );
    }
    if (phase.kind === "sign_in_code") {
      const codeRefusal = yield* supervisor.submitSignInCode(request.provider, phase.code);
      return { ok: true as const, data: { codeRefusal } };
    }
    if (phase.kind === "open_sign_in") {
      const { signIn, showsCode } = phase;
      if (!showsCode && signIn.page === null) {
        // Not there yet, and it opens by itself when it is.
        return { ok: true as const, data: {} };
      }
      const page = signIn.page ?? (yield* Deferred.await(signIn.ready));
      const url = showsCode ? page?.codeUrl : page?.url;
      if (url === undefined || url === null) {
        return {
          ok: false as const,
          error: "invalid_state" as const,
          message: "This sign-in has no page that shows a code.",
        };
      }
      return yield* browser.open(url).pipe(
        Effect.as({ ok: true as const, data: {} }),
        Effect.catch(() =>
          Effect.succeed({
            ok: false as const,
            error: "internal_error" as const,
            message: "Zeke could not open your browser.",
          }),
        ),
      );
    }
    if (phase.kind === "setup") {
      if (phase.preparedCancel !== null) {
        yield* dispatcher.completeCancelMatchingRuns(phase.preparedCancel);
      }
      yield* supervisor.start;
      const setup = yield* runSetupStep({
        provider: request.provider,
        step: phase.step,
        supervisor,
        browser,
        signIns,
        update: phase.update,
      });
      // A sign-out can remove the login and still end as failed, when something else gives access.
      if (setup.outcome !== "done" && phase.step !== "sign_out") {
        return { ok: true as const, data: { setup } };
      }
      if (phase.step === "update") {
        cliUpdates.delete(request.provider);
      } else {
        // The account may have changed or gone, so earlier sessions must not resume.
        yield* scopeSyncMutex.withPermits(1)(capabilities.prepareRecheckProvider(request.provider));
      }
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

/**
 * Orchestrates a scoped provider setup action, holding `scopeSyncMutex` only
 * for auth/scope checks and fast state mutations while running slow run
 * cancellations, CLI probes, and browser/clipboard operations outside the lock.
 */
export const runScopedStudioProviderAction = (
  deps: Omit<Parameters<typeof runProviderAction>[0], "beginSignOut">,
): Effect.Effect<StudioAnswer<StudioProviderActionResult>> =>
  // Suspended, so each run of this Effect ends only a sign-out it began itself.
  Effect.suspend(() => {
    let began = false;
    return runProviderAction({
      ...deps,
      beginSignOut: () => {
        began = true;
        deps.signingOut.add(deps.request.provider);
      },
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (began) {
            deps.signingOut.delete(deps.request.provider);
          }
        }),
      ),
    );
  });
