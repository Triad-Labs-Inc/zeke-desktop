import type { RunnerProviderCapability, StudioProvider, StudioScope } from "@zeke/shared";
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
  readonly scope: StudioScope;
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
  readonly publishCapabilities: (
    scope: StudioScope,
    capabilities: ReadonlyArray<RunnerProviderCapability>,
  ) => Effect.Effect<void>;
}): Effect.Effect<StudioAnswer<StudioProviderActionResult>> =>
  Effect.gen(function* () {
    const {
      scope,
      request,
      cachedCapabilities,
      knownOpenScopes,
      providerGenerations,
      store,
      supervisor,
      browser,
      clipboard,
      refreshCapabilities,
      publishCapabilities,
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
    yield* publishCapabilities(scope, capabilities);
    return { ok: true as const, data: { capabilities } };
  });

/**
 * Generation-fenced capability probe controller so an earlier startup probe can
 * never overwrite or publish stale capabilities after a newer forced `recheck`.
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
}) => {
  const probeTimeoutMillis = deps.probeTimeoutMillis ?? 22_000;
  let cached: ReadonlyArray<RunnerProviderCapability> = [];
  let probedOnce = false;
  let backgroundInFlight = false;
  let probeGeneration = 0;

  const refresh = (
    force: boolean,
    options?: { readonly publish?: boolean },
  ): Effect.Effect<ReadonlyArray<RunnerProviderCapability>> =>
    Effect.gen(function* () {
      if (!deps.enabled) {
        return [] as const;
      }
      if (!force && probedOnce && cached.length > 0) {
        return cached;
      }
      const myGen = ++probeGeneration;
      yield* deps.supervisor.start;
      const ready = yield* deps.supervisor.waitUntilReady(5_000);
      if (!ready || myGen !== probeGeneration) {
        return cached;
      }
      const probed = yield* deps.supervisor.probeCapabilities(undefined, probeTimeoutMillis);
      if (myGen === probeGeneration && probed.length > 0) {
        cached = probed;
        probedOnce = true;
        if (options?.publish === true) {
          yield* deps.publishCapabilities(probed);
        }
      }
      return cached;
    });

  const runBackgroundProbe: Effect.Effect<void> = Effect.gen(function* () {
    if (!deps.enabled || probedOnce || backgroundInFlight) {
      return;
    }
    backgroundInFlight = true;
    yield* refresh(false, { publish: true }).pipe(
      Effect.asVoid,
      Effect.ensuring(
        Effect.sync(() => {
          backgroundInFlight = false;
        }),
      ),
    );
  });

  return {
    getCached: (): ReadonlyArray<RunnerProviderCapability> => cached,
    refresh,
    runBackgroundProbe,
  };
};
