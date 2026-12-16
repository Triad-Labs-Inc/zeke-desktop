import {
  capPermissionMode,
  type RunTarget,
  type StudioActivityItem,
  type StudioHandoffPreview,
  type StudioHandoffReceipt,
  type StudioMessage,
  type StudioPermissionMode,
  type StudioProvider,
  type StudioProviderSession,
  type StudioRun,
  type StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import type { StudioAnswer, StudioHandoffPreviewRequest } from "../../studioIpc.ts";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import {
  buildStudioHandoffPackage,
  buildStudioHandoffReceipt,
  computeStudioHandoffPreview,
  findLastEligibleRun,
  wrapPromptWithHandoff,
} from "./studioContextHandoff.ts";
import {
  extractActivitiesForRun,
  runStoreAnswer,
  scopeKeyOf,
  type StudioProjection,
} from "./studioProjection.ts";

/**
 * Provider session compatibility checks, mismatched-session retirement,
 * handoff preview computation, and bounded conversation-history handoff /
 * resume-fallback prompts for Studio run dispatch.
 */

export interface ProviderSessionPolicy {
  readonly expectedConfigDir?: string | null;
  readonly minCredentialGeneration: number;
  readonly minSessionUpdatedAt?: string | null;
}

export const isSessionCompatible = (
  session: StudioProviderSession,
  policy: ProviderSessionPolicy,
): boolean => {
  if (session.credentialGeneration < policy.minCredentialGeneration) {
    return false;
  }
  if (policy.expectedConfigDir !== undefined && session.configDir !== policy.expectedConfigDir) {
    return false;
  }
  if (
    policy.minSessionUpdatedAt !== undefined &&
    policy.minSessionUpdatedAt !== null &&
    session.updatedAt < policy.minSessionUpdatedAt
  ) {
    return false;
  }
  return true;
};

export const selectCompatibleSessions = (
  sessions: ReadonlyArray<StudioProviderSession>,
  provider: StudioProvider,
  providerInstanceId: string,
  policy: ProviderSessionPolicy,
): {
  readonly reusable: StudioProviderSession | undefined;
  readonly mismatched: ReadonlyArray<StudioProviderSession>;
} => {
  const candidates = sessions.filter(
    (session) =>
      session.provider === provider &&
      session.providerInstanceId === providerInstanceId &&
      session.status !== "retired" &&
      session.nativeSessionRef !== null,
  );
  let reusable: StudioProviderSession | undefined;
  const mismatched: Array<StudioProviderSession> = [];
  for (const candidate of candidates) {
    if (isSessionCompatible(candidate, policy)) {
      if (reusable === undefined) {
        reusable = candidate;
      }
    } else {
      mismatched.push(candidate);
    }
  }
  return { reusable, mismatched };
};

export const loadActivitiesByRun = (
  store: StudioStoreService,
  scope: StudioScope,
  runs: ReadonlyArray<StudioRun>,
): Effect.Effect<Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>> =>
  Effect.gen(function* () {
    const map: Record<string, ReadonlyArray<StudioActivityItem>> = {};
    for (const run of runs) {
      const events = yield* store
        .listRunEvents(scope, run.runId)
        .pipe(Effect.orElseSucceed(() => [] as const));
      const activities = extractActivitiesForRun(events);
      if (activities.length > 0) {
        map[run.runId] = activities;
      }
    }
    return map;
  });

/**
 * Pure wrapper kept for direct callers/tests that pass raw messages without run
 * metadata; delegates to the canonical bounded `buildStudioHandoffPackage`.
 */
export const buildResumeFallbackPrompt = (
  messages: ReadonlyArray<StudioMessage>,
  currentRunId: string,
  currentPrompt: string,
  runs: ReadonlyArray<StudioRun> = [],
): string | null => {
  const pkg = buildStudioHandoffPackage({
    currentRunId,
    reusableProviderSessionId: null,
    runs,
    messages,
  });
  return pkg.promptBlock !== null ? wrapPromptWithHandoff(pkg.promptBlock, currentPrompt) : null;
};

/**
 * Computes a preview of what will transfer, what will be omitted, and whether
 * permissions will be preserved or narrowed when switching providers mid-chat.
 */
export const previewChatHandoff = (deps: {
  readonly store: StudioStoreService;
  readonly scope: StudioScope;
  readonly request: StudioHandoffPreviewRequest;
  readonly policy: ProviderSessionPolicy;
  readonly onStoreError: (scope: StudioScope, error: StudioStoreError) => void;
}): Effect.Effect<StudioAnswer<StudioHandoffPreview>> =>
  Effect.gen(function* () {
    const chatAnswer = yield* runStoreAnswer(
      deps.store.getChat(deps.scope, deps.request.chatId),
      (err) => deps.onStoreError(deps.scope, err),
    );
    if (!chatAnswer.ok) {
      return chatAnswer;
    }
    const chat = chatAnswer.data;
    if (chat === undefined || chat.deletedAt !== null || chat.status !== "active") {
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "Studio conversation was not found.",
      };
    }

    const [runs, messages, sessions] = yield* Effect.all([
      deps.store
        .listRuns(deps.scope, deps.request.chatId)
        .pipe(Effect.orElseSucceed(() => [] as const)),
      deps.store
        .listMessages(deps.scope, deps.request.chatId)
        .pipe(Effect.orElseSucceed(() => [] as const)),
      deps.store
        .listProviderSessionsForChat(deps.scope, deps.request.chatId)
        .pipe(Effect.orElseSucceed(() => [] as const)),
    ]);

    const activitiesByRun = yield* loadActivitiesByRun(deps.store, deps.scope, runs);
    const { reusable } = selectCompatibleSessions(
      sessions,
      deps.request.target.provider,
      deps.request.target.providerInstanceId,
      deps.policy,
    );

    const preview = computeStudioHandoffPreview({
      target: deps.request.target,
      runs,
      messages,
      activitiesByRun,
      reusableProviderSessionId: reusable?.providerSessionId ?? null,
    });
    return { ok: true as const, data: preview };
  });

export const persistAndEmitHandoffReceipt = (deps: {
  readonly store: StudioStoreService;
  readonly projection: StudioProjection;
  readonly knownOpenScopes: ReadonlyMap<string, StudioScope>;
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly receipt: StudioHandoffReceipt;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const saved = yield* deps.store
      .appendRunEvent(deps.scope, {
        runId: deps.receipt.runId,
        kind: "handoff_receipt",
        payload: deps.receipt,
      })
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    if (saved && deps.knownOpenScopes.has(scopeKeyOf(deps.scope))) {
      yield* deps.projection.emitChatPatchesOrInvalidate(deps.scope, deps.chatId, [
        { kind: "handoff_receipt_recorded", chatId: deps.chatId, receipt: deps.receipt },
      ]);
    }
  });

export interface PendingFallbackReceipt {
  readonly expectedProviderSessionId: string;
  readonly receipt: StudioHandoffReceipt;
}

export interface ResolvedRunSessionAndPrompts {
  readonly reusable: StudioProviderSession | undefined;
  readonly dispatchPrompt: string;
  readonly fallbackPrompt: string | null;
  readonly immediateReceipt: StudioHandoffReceipt | null;
  readonly pendingFallbackReceipt: PendingFallbackReceipt | null;
}

/**
 * Aligns runner credential generation if needed, selects any compatible saved
 * native session (retiring mismatched ones in SQLite and Runner), and computes
 * `dispatchPrompt`, `fallbackPrompt`, and durable handoff receipts.
 */
export const resolveSessionAndPrompts = (deps: {
  readonly store: StudioStoreService;
  readonly supervisor: Pick<RunnerSupervisorService, "retireSessions">;
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly runId: string;
  readonly prompt: string;
  readonly target: RunTarget;
  readonly requestedPermissionMode?: StudioPermissionMode;
  readonly resumeGeneration: number;
  readonly policy: ProviderSessionPolicy;
  readonly ensureRunnerSynced?: (provider: StudioProvider) => Effect.Effect<void>;
}): Effect.Effect<ResolvedRunSessionAndPrompts> =>
  Effect.gen(function* () {
    const { provider, providerInstanceId, model } = deps.target;
    if (deps.ensureRunnerSynced !== undefined) {
      yield* deps.ensureRunnerSynced(provider);
    }

    const sessions = yield* deps.store
      .listProviderSessionsForChat(deps.scope, deps.chatId)
      .pipe(Effect.orElseSucceed(() => [] as const));

    const { reusable, mismatched } = selectCompatibleSessions(
      sessions,
      provider,
      providerInstanceId,
      deps.policy,
    );

    if (mismatched.length > 0) {
      const retiredConfigDirs = new Set<string | null>();
      const supervisorRetireGens = new Map<string | null, number>();

      for (const stale of mismatched) {
        const isWrongConfigDir =
          deps.policy.expectedConfigDir !== undefined &&
          stale.configDir !== deps.policy.expectedConfigDir;

        if (isWrongConfigDir) {
          if (!retiredConfigDirs.has(stale.configDir)) {
            retiredConfigDirs.add(stale.configDir);
            yield* deps.store
              .retireProviderSessions(deps.scope, {
                provider,
                configDir: stale.configDir,
              })
              .pipe(Effect.orElseSucceed(() => 0));
          }
          const prevGen = supervisorRetireGens.get(stale.configDir) ?? 0;
          supervisorRetireGens.set(
            stale.configDir,
            Math.max(prevGen, deps.policy.minCredentialGeneration, stale.credentialGeneration + 1),
          );
        } else {
          yield* deps.store
            .upsertProviderSession(deps.scope, {
              providerSessionId: stale.providerSessionId,
              chatId: stale.chatId,
              provider: stale.provider,
              providerInstanceId: stale.providerInstanceId,
              nativeSessionRef: stale.nativeSessionRef,
              configDir: stale.configDir,
              credentialGeneration: stale.credentialGeneration,
              status: "retired",
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          const prevGen = supervisorRetireGens.get(stale.configDir) ?? 0;
          supervisorRetireGens.set(
            stale.configDir,
            Math.max(prevGen, deps.policy.minCredentialGeneration),
          );
        }
      }

      for (const [configDir, credentialGeneration] of supervisorRetireGens) {
        yield* deps.supervisor.retireSessions({
          provider,
          configDir,
          credentialGeneration,
        });
      }
    }

    const runs = yield* deps.store
      .listRuns(deps.scope, deps.chatId)
      .pipe(Effect.orElseSucceed(() => [] as const));

    const priorRuns = runs.filter((r) => r.runId !== deps.runId);
    if (priorRuns.length === 0) {
      return {
        reusable,
        dispatchPrompt: deps.prompt,
        fallbackPrompt: null,
        immediateReceipt: null,
        pendingFallbackReceipt: null,
      };
    }

    const messages = yield* deps.store
      .listMessages(deps.scope, deps.chatId)
      .pipe(Effect.orElseSucceed(() => [] as const));

    const activitiesByRun = yield* loadActivitiesByRun(deps.store, deps.scope, priorRuns);
    const previousRun = findLastEligibleRun(runs, messages, {
      excludeRunId: deps.runId,
      activitiesByRun,
    });
    const isCrossProviderSwitch =
      previousRun !== null && previousRun.target.provider !== deps.target.provider;
    const previousPermissionMode = previousRun?.target.options.permissionMode ?? null;
    const effectivePermissionMode = deps.target.options.permissionMode;
    const permissionNarrowed =
      deps.requestedPermissionMode !== undefined
        ? effectivePermissionMode !== deps.requestedPermissionMode
        : previousPermissionMode !== null &&
          capPermissionMode(effectivePermissionMode, previousPermissionMode) !==
            effectivePermissionMode;

    const fullPackage = buildStudioHandoffPackage({
      currentRunId: deps.runId,
      reusableProviderSessionId: null,
      runs,
      messages,
      activitiesByRun,
    });

    if (reusable !== undefined) {
      const deltaPackage = buildStudioHandoffPackage({
        currentRunId: deps.runId,
        reusableProviderSessionId: reusable.providerSessionId,
        runs,
        messages,
        activitiesByRun,
      });
      const dispatchPrompt =
        deltaPackage.promptBlock !== null
          ? wrapPromptWithHandoff(deltaPackage.promptBlock, deps.prompt)
          : deps.prompt;
      const fallbackPrompt =
        fullPackage.promptBlock !== null
          ? wrapPromptWithHandoff(fullPackage.promptBlock, deps.prompt)
          : null;

      const immediateReceipt =
        isCrossProviderSwitch && deltaPackage.promptBlock !== null
          ? buildStudioHandoffReceipt({
              runId: deps.runId,
              kind: "cross_provider_handoff",
              fromProvider: previousRun.target.provider,
              fromModel: previousRun.target.model,
              toProvider: provider,
              toModel: model,
              previousPermissionMode,
              effectivePermissionMode,
              permissionNarrowed,
              pkg: deltaPackage,
            })
          : null;

      const pendingFallbackReceipt: PendingFallbackReceipt | null =
        fullPackage.promptBlock !== null
          ? {
              expectedProviderSessionId: reusable.providerSessionId,
              receipt: buildStudioHandoffReceipt({
                runId: deps.runId,
                kind: isCrossProviderSwitch ? "cross_provider_handoff" : "resume_fallback",
                fromProvider: previousRun?.target.provider ?? null,
                fromModel: previousRun?.target.model ?? null,
                toProvider: provider,
                toModel: model,
                previousPermissionMode,
                effectivePermissionMode,
                permissionNarrowed,
                pkg: fullPackage,
              }),
            }
          : null;

      return {
        reusable,
        dispatchPrompt,
        fallbackPrompt,
        immediateReceipt,
        pendingFallbackReceipt,
      };
    }

    // Whenever no reusable native session exists (cross-provider switch, explicit
    // recovery, retired session after recheck/disconnect/CLI upgrade, or prior turn
    // without a bound session), pass bounded conversation history and record a receipt.
    const shouldSendBoundedHandoff =
      fullPackage.promptBlock !== null &&
      (isCrossProviderSwitch ||
        deps.resumeGeneration > 0 ||
        mismatched.length > 0 ||
        previousRun !== null);
    const dispatchPrompt =
      shouldSendBoundedHandoff && fullPackage.promptBlock !== null
        ? wrapPromptWithHandoff(fullPackage.promptBlock, deps.prompt)
        : deps.prompt;

    const immediateReceipt =
      shouldSendBoundedHandoff && fullPackage.promptBlock !== null
        ? buildStudioHandoffReceipt({
            runId: deps.runId,
            kind: isCrossProviderSwitch ? "cross_provider_handoff" : "resume_fallback",
            fromProvider: previousRun?.target.provider ?? null,
            fromModel: previousRun?.target.model ?? null,
            toProvider: provider,
            toModel: model,
            previousPermissionMode,
            effectivePermissionMode,
            permissionNarrowed,
            pkg: fullPackage,
          })
        : null;

    return {
      reusable: undefined,
      dispatchPrompt,
      fallbackPrompt: null,
      immediateReceipt,
      pendingFallbackReceipt: null,
    };
  });
