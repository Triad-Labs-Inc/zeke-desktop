import type {
  StudioMessage,
  StudioProvider,
  StudioProviderSession,
  StudioScope,
} from "@zeke/shared";
import { Effect } from "effect";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";

/**
 * Provider session compatibility checks, mismatched-session retirement, and
 * bounded conversation-history fallback prompts for Studio run dispatch.
 */

export interface ProviderSessionPolicy {
  readonly expectedConfigDir?: string | null;
  readonly minCredentialGeneration: number;
  readonly minSessionUpdatedAt?: string | null;
}

const maxFallbackPromptChars = 16_000;
const maxFallbackMessages = 24;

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

/**
 * Builds a bounded, provider-agnostic conversation-history fallback prompt so
 * that if a native session resume fails (or an interrupted task had no native
 * session yet), the fresh session still receives prior conversation context.
 */
export const buildResumeFallbackPrompt = (
  messages: ReadonlyArray<StudioMessage>,
  currentRunId: string,
  currentPrompt: string,
): string | null => {
  const prior = messages.filter(
    (msg) =>
      msg.runId !== currentRunId &&
      (msg.role === "user" || msg.role === "assistant") &&
      msg.content.trim().length > 0,
  );
  if (prior.length === 0) {
    return null;
  }
  const recent = prior.slice(-maxFallbackMessages);
  const lines: Array<string> = [];
  let usedChars = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const msg = recent[i];
    if (msg === undefined) {
      continue;
    }
    const speaker = msg.role === "user" ? "User" : "Assistant";
    const entry = `${speaker}: ${msg.content.trim()}`;
    if (usedChars + entry.length > maxFallbackPromptChars && lines.length > 0) {
      break;
    }
    lines.unshift(entry.slice(0, maxFallbackPromptChars));
    usedChars += entry.length;
  }
  if (lines.length === 0) {
    return null;
  }
  return `Previous conversation context:\n${lines.join("\n\n")}\n\nCurrent user request:\n${currentPrompt}`;
};

export interface ResolvedRunSessionAndPrompts {
  readonly reusable: StudioProviderSession | undefined;
  readonly dispatchPrompt: string;
  readonly fallbackPrompt: string | null;
}

/**
 * Aligns runner credential generation if needed, selects any compatible saved
 * native session (retiring mismatched ones in SQLite and Runner), and computes
 * `dispatchPrompt` and `fallbackPrompt`.
 */
export const resolveSessionAndPrompts = (deps: {
  readonly store: StudioStoreService;
  readonly supervisor: Pick<RunnerSupervisorService, "retireSessions">;
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly runId: string;
  readonly prompt: string;
  readonly provider: StudioProvider;
  readonly providerInstanceId: string;
  readonly resumeGeneration: number;
  readonly policy: ProviderSessionPolicy;
  readonly ensureRunnerSynced?: (provider: StudioProvider) => Effect.Effect<void>;
}): Effect.Effect<ResolvedRunSessionAndPrompts> =>
  Effect.gen(function* () {
    if (deps.ensureRunnerSynced !== undefined) {
      yield* deps.ensureRunnerSynced(deps.provider);
    }

    const sessions = yield* deps.store
      .listProviderSessionsForChat(deps.scope, deps.chatId)
      .pipe(Effect.orElseSucceed(() => [] as const));

    const { reusable, mismatched } = selectCompatibleSessions(
      sessions,
      deps.provider,
      deps.providerInstanceId,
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
                provider: deps.provider,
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
          // Retire timestamp- or generation-stale rows on the active `configDir`
          // individually so valid post-relogin sessions in this or sibling chats
          // are never clobbered.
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
          provider: deps.provider,
          configDir,
          credentialGeneration,
        });
      }
    }

    const priorMessages =
      reusable !== undefined || deps.resumeGeneration > 0
        ? yield* deps.store
            .listMessages(deps.scope, deps.chatId)
            .pipe(Effect.orElseSucceed(() => [] as const))
        : [];
    const contextualFallback = buildResumeFallbackPrompt(priorMessages, deps.runId, deps.prompt);
    const dispatchPrompt =
      reusable === undefined && deps.resumeGeneration > 0 && contextualFallback !== null
        ? contextualFallback
        : deps.prompt;
    const fallbackPrompt = reusable !== undefined ? contextualFallback : null;

    return { reusable, dispatchPrompt, fallbackPrompt };
  });
