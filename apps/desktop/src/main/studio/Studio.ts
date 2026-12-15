import {
  isTerminalRunStatus,
  type RunnerProviderCapability,
  type StudioProvider,
  type StudioRun,
  type StudioRunOrigin,
  type StudioScope,
} from "@zeke/shared";
import { Context, Effect, Layer, Semaphore } from "effect";
import type {
  StudioAnswer,
  StudioChangedEvent,
  StudioInvalidatedEvent,
  StudioStartRunRequest,
} from "../../studioIpc.ts";
import { Accounts, SystemBrowser } from "../accounts/Accounts.ts";
import { Clipboard } from "../members/Members.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { finalizeRunInStore } from "./runnerEventCommitter.ts";
import { RunnerSupervisor, type SupervisedStudioEvent } from "./RunnerSupervisor.ts";
import { StudioStore } from "./store/StudioStore.ts";
import { type StudioStoreError } from "./store/studioStoreErrors.ts";
import { studioScopeHash } from "./store/studioStoreFiles.ts";
import {
  buildStudioChatPage,
  buildStudioChatSummaries,
  deriveChatTitle,
  ensureStudioChatWorkDir,
  formatStudioStoreError,
  isRecoveryStoreError,
  storeErrorAnswer,
  type StudioService,
} from "./studioProjection.ts";
import { executeStudioProviderAction } from "./studioProviderActions.ts";
import {
  type ActiveRunEntry,
  type QueuedRunEntry,
  StudioRunScheduler,
  studioMaxGlobalConcurrentRuns,
} from "./studioScheduler.ts";

export { studioMaxGlobalConcurrentRuns, type StudioService };

/**
 * Main-process Agentic Studio orchestrator (`Effect 4`).
 *
 * Architectural & isolation invariants:
 * - Every mutating or read call requires an explicit `(accountId, workspaceId)`
 *   matching the currently selected Zeke account/workspace (`Workspaces.view`),
 *   refusing cross-account IPC calls with `scope_mismatch`.
 * - Switching accounts/workspaces swaps Studio projections immediately and emits
 *   a revisioned `StudioInvalidated` event while letting healthy background runs
 *   in the other account finish cleanly (`Workspaces.membershipOf` distinguishes
 *   `confirmed | unknown | revoked`).
 * - Signing out of an account (`Accounts.beforeSignOut`) or losing workspace
 *   membership (`revoked`) finalizes & cancels all queued/active runs for that
 *   scope, forgets them from `RunnerSupervisor` so trailing runner frames never
 *   reopen the closed SQLite DB, and closes the isolated SQLite database.
 * - Enforces the locked M1 concurrency cap: 1 active run per chat (FIFO queue),
 *   up to 3 active runs globally across all chats.
 */

export const isStudioEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.ZEKE_STUDIO_ENABLED !== "0";

export class StudioListener extends Context.Service<
  StudioListener,
  {
    readonly changed: (event: StudioChangedEvent) => Effect.Effect<void>;
    readonly invalidated: (event: StudioInvalidatedEvent) => Effect.Effect<void>;
  }
>()("@zeke/desktop/StudioListener") {}

export class StudioConfig extends Context.Service<
  StudioConfig,
  {
    readonly enabled: boolean;
    readonly workStorageRoot: string;
  }
>()("@zeke/desktop/StudioConfig") {}

const scopeKeyOf = (scope: StudioScope): string =>
  studioScopeHash(scope.accountId, scope.workspaceId);

const sameScope = (a: StudioScope | null, b: StudioScope | null): boolean =>
  a !== null && b !== null && a.accountId === b.accountId && a.workspaceId === b.workspaceId;

const nowIso = () => new Date().toISOString();

const makeStudio = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const store = yield* StudioStore;
  const supervisor = yield* RunnerSupervisor;
  const listener = yield* StudioListener;
  const browser = yield* SystemBrowser;
  const clipboard = yield* Clipboard;
  const config = yield* StudioConfig;
  const serviceScope = yield* Effect.scope;
  const mainContext = yield* Effect.context();
  const runFork = Effect.runForkWith(mainContext);
  const emitMutex = Semaphore.makeUnsafe(1);

  let revision = 0;
  let currentScope: StudioScope | null = null;
  let visibleChatId: string | null = null;
  let cachedCapabilities: ReadonlyArray<RunnerProviderCapability> = [];
  let capabilityProbedOnce = false;
  let capabilityProbeInFlight = false;
  const providerGenerations = new Map<StudioProvider, number>();
  const scopeNotices = new Map<string, string>();
  const scheduler = new StudioRunScheduler(studioMaxGlobalConcurrentRuns);
  const knownOpenScopes = new Map<string, StudioScope>();

  const nextRevision = () => {
    revision += 1;
    return revision;
  };

  const recordScopeError = (scope: StudioScope, error: StudioStoreError) => {
    if (isRecoveryStoreError(error)) {
      scopeNotices.set(scopeKeyOf(scope), formatStudioStoreError(error));
    }
  };

  const clearScopeNotice = (scope: StudioScope) => {
    scopeNotices.delete(scopeKeyOf(scope));
  };

  const resolveActiveScope = Effect.gen(function* () {
    const wsView = yield* workspaces.view;
    if (wsView.selected === null) {
      return null;
    }
    const scope: StudioScope = {
      accountId: wsView.selected.accountId,
      workspaceId: wsView.selected.workspaceId,
    };
    const membership = yield* workspaces.membershipOf(scope.accountId, scope.workspaceId);
    if (membership === "revoked") {
      return null;
    }
    return scope;
  });

  const validateCallerScope = (
    requested: StudioScope,
    allowKnownAuthorized = false,
  ): Effect.Effect<
    | { readonly ok: true; readonly scope: StudioScope }
    | { readonly ok: false; readonly answer: StudioAnswer<never> }
  > =>
    Effect.gen(function* () {
      if (!config.enabled) {
        return {
          ok: false as const,
          answer: {
            ok: false as const,
            error: "studio_disabled" as const,
            message: "Studio is turned off in this build.",
          },
        };
      }
      const active = yield* resolveActiveScope;
      if (active !== null && sameScope(active, requested)) {
        currentScope = active;
        knownOpenScopes.set(scopeKeyOf(active), active);
        return { ok: true as const, scope: active };
      }
      if (allowKnownAuthorized && knownOpenScopes.has(scopeKeyOf(requested))) {
        const membership = yield* workspaces.membershipOf(
          requested.accountId,
          requested.workspaceId,
        );
        const known = knownOpenScopes.get(scopeKeyOf(requested));
        if (known !== undefined && membership !== "revoked") {
          return { ok: true as const, scope: known };
        }
      }
      return {
        ok: false as const,
        answer: {
          ok: false as const,
          error: "scope_mismatch" as const,
          message: "This request does not match the active workspace.",
        },
      };
    });

  const withValidatedScope = <A>(
    requested: StudioScope,
    run: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
    allowKnownAuthorized = false,
  ): Effect.Effect<StudioAnswer<A>> =>
    Effect.gen(function* () {
      const check = yield* validateCallerScope(requested, allowKnownAuthorized);
      return check.ok ? yield* run(check.scope) : check.answer;
    });

  const runStoreAnswer = <A>(
    scope: StudioScope,
    effect: Effect.Effect<A, StudioStoreError>,
  ): Effect.Effect<StudioAnswer<A>> =>
    effect.pipe(
      Effect.map((data) => ({ ok: true as const, data })),
      Effect.catch((err) => {
        recordScopeError(scope, err);
        return Effect.succeed(storeErrorAnswer(err));
      }),
    );

  const emitVisibleOrBackground = (
    scope: StudioScope,
    chatId: string | null,
    backgroundReason: StudioInvalidatedEvent["reason"] = "background_chat_updated",
  ): Effect.Effect<void> =>
    emitMutex.withPermits(1)(
      Effect.gen(function* () {
        if (!sameScope(currentScope, scope) || !knownOpenScopes.has(scopeKeyOf(scope))) {
          return;
        }
        const rev = nextRevision();
        const summaryResult = yield* buildStudioChatSummaries(store, scope).pipe(
          Effect.map((data) => ({ ok: true as const, data })),
          Effect.catch((error) => {
            recordScopeError(scope, error);
            return Effect.succeed({ ok: false as const });
          }),
        );
        const chats = summaryResult.ok ? summaryResult.data.chats : [];
        const pendingApprovalCount = summaryResult.ok ? summaryResult.data.pendingApprovalCount : 0;
        const activeRunIds = scheduler.activeRunIdsMatching((entry) =>
          sameScope(entry.scope, scope),
        );

        if (chatId !== null && chatId === visibleChatId) {
          const chatPage = yield* buildStudioChatPage(store, scope, chatId, rev).pipe(
            Effect.catch((error) => {
              recordScopeError(scope, error);
              return Effect.succeed(null);
            }),
          );
          yield* listener.changed({
            revision: rev,
            scope,
            chatId,
            ...(chatPage !== null ? { chatPage } : {}),
            chats,
            activeRunIds,
            pendingApprovalCount,
            runnerPhase: supervisor.state().phase,
          });
          return;
        }

        yield* listener.invalidated({
          revision: rev,
          scope,
          chatId,
          reason: backgroundReason,
        });
      }),
    );

  const dispatchSingleQueued = (entry: QueuedRunEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!scheduler.isStillStarting(entry.runId) || !knownOpenScopes.has(entry.scopeKey)) {
        scheduler.completeStarting(entry.runId);
        return;
      }
      // Look up latest reusable provider session matching provider + instance + non-retired status.
      const sessions = yield* store
        .listProviderSessionsForChat(entry.scope, entry.chatId)
        .pipe(Effect.orElseSucceed(() => [] as const));
      const reusable = sessions.find(
        (s) =>
          s.provider === entry.target.provider &&
          s.providerInstanceId === entry.target.providerInstanceId &&
          s.status !== "retired" &&
          s.nativeSessionRef !== null,
      );

      yield* supervisor.start;
      const ready = yield* supervisor.waitUntilReady(5_000);
      if (!scheduler.isStillStarting(entry.runId) || !knownOpenScopes.has(entry.scopeKey)) {
        scheduler.completeStarting(entry.runId);
        return;
      }

      if (!ready) {
        scheduler.completeStarting(entry.runId);
        scheduler.releaseActive(entry.runId);
        yield* finalizeRunInStore(store, entry.scope, {
          runId: entry.runId,
          status: "failed",
          errorCode: "runner_unavailable",
          errorMessage: "The local Studio runner could not start.",
          finishedAt: nowIso(),
        });
        yield* emitVisibleOrBackground(entry.scope, entry.chatId);
        yield* pumpScheduler;
        return;
      }

      const dispatched = yield* supervisor.dispatchRun(entry.scope, {
        runId: entry.runId,
        chatId: entry.chatId,
        prompt: entry.prompt,
        workDir: entry.workDir,
        inputsDir: null,
        attachments: entry.attachments ?? [],
        target: entry.target,
        providerSessionId: reusable?.providerSessionId ?? null,
        nativeSessionRef: reusable?.nativeSessionRef ?? null,
        resumeGeneration: entry.resumeGeneration,
      });

      // Keep starting guard held through `dispatchRun`: if cancelled/revoked
      // during `dispatchRun`, cancel/forget immediately and never leave a stray run.
      if (!scheduler.completeStarting(entry.runId)) {
        if (dispatched) {
          if (knownOpenScopes.has(entry.scopeKey)) {
            yield* supervisor.cancelRun(entry.runId, "cancelled_during_startup");
          } else {
            yield* supervisor.forgetRun(entry.runId, "cancelled_during_startup");
          }
        }
        yield* pumpScheduler;
        return;
      }

      if (!dispatched) {
        scheduler.releaseActive(entry.runId);
        yield* finalizeRunInStore(store, entry.scope, {
          runId: entry.runId,
          status: "interrupted",
          errorCode: "runner_suspended_or_busy",
          errorMessage: "Task could not start right now. Retry when ready.",
          finishedAt: nowIso(),
        });
        yield* emitVisibleOrBackground(entry.scope, entry.chatId);
        yield* pumpScheduler;
        return;
      }
    });

  /**
   * Claims open scheduler slots synchronously and forks each dispatch into
   * `serviceScope` so IPC mutations and `beforeSignOut` never block on
   * `waitUntilReady(5_000)`.
   */
  const pumpScheduler: Effect.Effect<void> = Effect.gen(function* () {
    while (true) {
      const next = scheduler.popNextDispatchable();
      if (next === undefined) {
        break;
      }
      scheduler.markStarting(next);
      yield* Effect.forkIn(dispatchSingleQueued(next), serviceScope);
    }
  });

  const finalizeCancelledInStore = (scope: StudioScope, runId: string, reason: string) =>
    finalizeRunInStore(store, scope, {
      runId,
      status: "cancelled",
      errorCode: reason,
      errorMessage: null,
      finishedAt: nowIso(),
    });

  const cancelMatchingRuns = (
    matchQueued: (entry: QueuedRunEntry) => boolean,
    matchActive: (entry: ActiveRunEntry) => boolean,
    reason: string,
    options: { readonly forgetInSupervisor: boolean },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const item of scheduler.queuedMatching(matchQueued)) {
        scheduler.removeQueued(item.runId);
        yield* finalizeCancelledInStore(item.scope, item.runId, reason);
      }

      for (const item of scheduler.activeMatching(matchActive)) {
        if (scheduler.isStarting(item.runId)) {
          scheduler.cancelStarting(item.runId);
        } else {
          scheduler.releaseActive(item.runId);
          yield* options.forgetInSupervisor
            ? supervisor.forgetRun(item.runId, reason)
            : supervisor.cancelRun(item.runId, reason);
        }
        yield* finalizeCancelledInStore(item.scope, item.runId, reason);
      }
    });

  const cancelScopeRuns = (
    predicate: (scope: StudioScope) => boolean,
    reason: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* cancelMatchingRuns(
        (entry) => predicate(entry.scope),
        (entry) => predicate(entry.scope),
        reason,
        { forgetInSupervisor: true },
      );

      yield* emitMutex.withPermits(1)(
        Effect.gen(function* () {
          if (currentScope !== null && predicate(currentScope)) {
            currentScope = null;
            visibleChatId = null;
          }
          for (const [key, scope] of Array.from(knownOpenScopes.entries())) {
            if (predicate(scope)) {
              knownOpenScopes.delete(key);
              scopeNotices.delete(key);
              yield* store.closeScope(scope);
            }
          }
        }),
      );

      yield* pumpScheduler;
    });

  const handleSupervisorEvent = (event: SupervisedStudioEvent) => {
    if (event.kind === "committed") {
      runFork(
        Effect.forkIn(
          Effect.gen(function* () {
            if (!knownOpenScopes.has(scopeKeyOf(event.scope))) {
              return;
            }
            const run = yield* store
              .getRun(event.scope, event.runId)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (run !== undefined && isTerminalRunStatus(run.status)) {
              scheduler.releaseActive(run.runId);
              yield* pumpScheduler;
            }
            yield* emitVisibleOrBackground(event.scope, run?.chatId ?? null);
          }),
          serviceScope,
        ),
      );
      return;
    }

    if (event.kind === "runner_crashed") {
      runFork(
        Effect.forkIn(
          emitMutex.withPermits(1)(
            Effect.gen(function* () {
              for (const runId of event.interruptedRunIds) {
                scheduler.releaseActive(runId);
              }
              const rev = nextRevision();
              yield* listener.invalidated({
                revision: rev,
                scope: currentScope,
                chatId: visibleChatId,
                reason: "runner_crashed",
              });
              yield* pumpScheduler;
            }),
          ),
          serviceScope,
        ),
      );
      return;
    }

    if (event.kind === "state_changed") {
      runFork(
        Effect.forkIn(
          emitMutex.withPermits(1)(
            Effect.gen(function* () {
              if (currentScope === null) {
                return;
              }
              const rev = nextRevision();
              yield* listener.changed({
                revision: rev,
                scope: currentScope,
                chatId: visibleChatId,
                runnerPhase: event.state.phase,
              });
            }),
          ),
          serviceScope,
        ),
      );
    }
  };

  const unsubscribeSupervisor = supervisor.subscribe(handleSupervisorEvent);
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribeSupervisor));

  const emitInvalidated = (scope: StudioScope | null, reason: StudioInvalidatedEvent["reason"]) =>
    emitMutex.withPermits(1)(
      Effect.suspend(() =>
        listener.invalidated({ revision: nextRevision(), scope, chatId: null, reason }),
      ),
    );

  const syncScopeFromWorkspaces: Effect.Effect<void> = Effect.gen(function* () {
    if (!config.enabled) {
      return;
    }
    const prevScope = currentScope;
    for (const scope of Array.from(knownOpenScopes.values())) {
      const status = yield* workspaces.membershipOf(scope.accountId, scope.workspaceId);
      if (status === "revoked") {
        yield* cancelScopeRuns((s) => sameScope(s, scope), "workspace_revoked");
      }
    }

    const nextScope = yield* resolveActiveScope;
    const scopeChanged =
      (prevScope === null) !== (nextScope === null) ||
      (prevScope !== null && !sameScope(prevScope, nextScope));
    if (scopeChanged) {
      currentScope = nextScope;
      visibleChatId = null;
      if (nextScope !== null) {
        knownOpenScopes.set(scopeKeyOf(nextScope), nextScope);
        yield* store.openScope(nextScope).pipe(
          Effect.tap(() => Effect.sync(() => clearScopeNotice(nextScope))),
          Effect.catch((error) => Effect.sync(() => recordScopeError(nextScope, error))),
        );
      }
      yield* emitInvalidated(nextScope, "scope_changed");
    }
  });

  yield* workspaces.follow(syncScopeFromWorkspaces);
  yield* accounts.follow(syncScopeFromWorkspaces);
  yield* accounts.beforeSignOut((session) =>
    Effect.gen(function* () {
      const wasActiveAccount = currentScope?.accountId === session.accountId;
      yield* cancelScopeRuns((s) => s.accountId === session.accountId, "account_signed_out");
      if (wasActiveAccount) {
        yield* emitInvalidated(currentScope, "account_signed_out");
      }
    }),
  );

  yield* syncScopeFromWorkspaces;

  const refreshCapabilities = (
    force: boolean,
  ): Effect.Effect<ReadonlyArray<RunnerProviderCapability>> =>
    Effect.gen(function* () {
      if (!config.enabled) {
        return [] as const;
      }
      if (!force && capabilityProbedOnce && cachedCapabilities.length > 0) {
        return cachedCapabilities;
      }
      yield* supervisor.start;
      const ready = yield* supervisor.waitUntilReady(5_000);
      if (!ready) {
        return cachedCapabilities;
      }
      const probed = yield* supervisor.probeCapabilities(undefined, 8_000);
      if (probed.length > 0) {
        cachedCapabilities = probed;
        capabilityProbedOnce = true;
      }
      return cachedCapabilities;
    });

  const publishLiveCapabilities = (
    capabilities: ReadonlyArray<RunnerProviderCapability>,
  ): Effect.Effect<void> =>
    emitMutex.withPermits(1)(
      Effect.gen(function* () {
        if (currentScope === null) {
          return;
        }
        const rev = nextRevision();
        yield* listener.changed({
          revision: rev,
          scope: currentScope,
          chatId: visibleChatId,
          capabilities,
        });
      }),
    );

  const triggerBackgroundCapabilityProbe: Effect.Effect<void> = Effect.gen(function* () {
    if (!config.enabled || capabilityProbedOnce || capabilityProbeInFlight) {
      return;
    }
    capabilityProbeInFlight = true;
    yield* Effect.forkIn(
      refreshCapabilities(false).pipe(
        Effect.tap((capabilities) =>
          capabilities.length === 0 ? Effect.void : publishLiveCapabilities(capabilities),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            capabilityProbeInFlight = false;
          }),
        ),
      ),
      serviceScope,
    );
  });

  const enqueueRun = (
    scope: StudioScope,
    request: StudioStartRunRequest,
    extra?: {
      readonly origin?: StudioRunOrigin;
      readonly recoveryOfRunId?: string | null;
      readonly resumeGeneration?: number;
      readonly clearDraft?: boolean;
    },
  ): Effect.Effect<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>> =>
    Effect.gen(function* () {
      const chatAnswer = yield* runStoreAnswer(scope, store.getChat(scope, request.chatId));
      if (!chatAnswer.ok) {
        return chatAnswer;
      }
      const existingChat = chatAnswer.data;
      if (existingChat === undefined) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "Conversation was not found.",
        };
      }
      if (existingChat.status !== "active" || existingChat.deletedAt !== null) {
        return {
          ok: false as const,
          error: "invalid_state" as const,
          message: "Archived conversations cannot start new tasks.",
        };
      }

      const workDirResult =
        existingChat.workDir !== null
          ? { ok: true as const, workDir: existingChat.workDir }
          : yield* ensureStudioChatWorkDir(config.workStorageRoot, scope, request.chatId).pipe(
              Effect.map((workDir) => ({ ok: true as const, workDir })),
              Effect.catch((err) =>
                Effect.succeed({
                  ok: false as const,
                  error: "internal_error" as const,
                  message: err.message,
                }),
              ),
            );
      if (!workDirResult.ok) {
        return workDirResult;
      }
      const workDir = workDirResult.workDir;
      const needsTitle =
        existingChat.title === "New conversation" || existingChat.title.trim().length === 0;
      yield* store
        .updateChat(scope, {
          chatId: request.chatId,
          ...(existingChat.workDir === null ? { workDir } : {}),
          ...(needsTitle ? { title: deriveChatTitle(request.prompt) } : {}),
          lastTarget: request.target,
        })
        .pipe(Effect.ignore);

      const startedResult = yield* runStoreAnswer(
        scope,
        store.startRun(scope, {
          chatId: request.chatId,
          clientRequestId: request.clientRequestId,
          prompt: request.prompt,
          ...(request.attachments !== undefined ? { attachments: request.attachments } : {}),
          target: request.target,
          ...(extra?.origin !== undefined ? { origin: extra.origin } : {}),
          ...(extra?.recoveryOfRunId !== undefined
            ? { recoveryOfRunId: extra.recoveryOfRunId }
            : {}),
          clearDraft: extra?.clearDraft ?? true,
        }),
      );

      if (!startedResult.ok) {
        return startedResult;
      }

      const { run, replayed } = startedResult.data;
      if (!replayed && !isTerminalRunStatus(run.status)) {
        scheduler.enqueue({
          scope,
          scopeKey: scopeKeyOf(scope),
          chatId: request.chatId,
          runId: run.runId,
          prompt: request.prompt,
          target: request.target,
          attachments: request.attachments,
          workDir,
          resumeGeneration: extra?.resumeGeneration ?? 0,
        });
        yield* pumpScheduler;
      }

      yield* emitVisibleOrBackground(scope, request.chatId);
      return { ok: true as const, data: { run, replayed } };
    });

  const service: StudioService = {
    getSnapshot: Effect.gen(function* () {
      const scope = yield* resolveActiveScope;
      currentScope = scope;
      if (!config.enabled || scope === null) {
        return {
          enabled: config.enabled,
          revision,
          scope: null,
          chats: [],
          capabilities: cachedCapabilities,
          activeRunIds: [],
          pendingApprovalCount: 0,
          runnerPhase: supervisor.state().phase,
          notice: null,
        };
      }
      const sKey = scopeKeyOf(scope);
      knownOpenScopes.set(sKey, scope);
      const openErr = yield* store.openScope(scope).pipe(
        Effect.tap(() => Effect.sync(() => clearScopeNotice(scope))),
        Effect.as<StudioStoreError | null>(null),
        Effect.catch((error) => {
          recordScopeError(scope, error);
          return Effect.succeed(error);
        }),
      );

      // Capture revision BEFORE reading chat summaries so a concurrent mutation
      // never stamps a newer revision onto an older `chats` projection.
      const snapRevision = revision;
      const summary =
        openErr !== null
          ? { chats: [] as const, pendingApprovalCount: 0 }
          : yield* buildStudioChatSummaries(store, scope).pipe(
              Effect.catch((error) => {
                recordScopeError(scope, error);
                return Effect.succeed({ chats: [] as const, pendingApprovalCount: 0 });
              }),
            );

      // Kick off a single coalesced background capability probe (never stall initial snapshot).
      yield* triggerBackgroundCapabilityProbe;

      const activeRunIds = scheduler.activeRunIdsMatching((entry) => sameScope(entry.scope, scope));
      return {
        enabled: config.enabled,
        revision: snapRevision,
        scope,
        chats: summary.chats,
        capabilities: cachedCapabilities,
        activeRunIds,
        pendingApprovalCount: summary.pendingApprovalCount,
        runnerPhase: supervisor.state().phase,
        notice: scopeNotices.get(sKey) ?? null,
      };
    }),

    getChatPage: (requestedScope, chatId) =>
      withValidatedScope(requestedScope, (scope) =>
        Effect.gen(function* () {
          const pageAnswer = yield* runStoreAnswer(
            scope,
            buildStudioChatPage(store, scope, chatId, revision),
          );
          if (!pageAnswer.ok) {
            return pageAnswer;
          }
          if (pageAnswer.data === null) {
            return {
              ok: false as const,
              error: "not_found" as const,
              message: "Conversation was not found.",
            };
          }
          return { ok: true as const, data: pageAnswer.data };
        }),
      ),

    createChat: (request) =>
      withValidatedScope(
        { accountId: request.accountId, workspaceId: request.workspaceId },
        (scope) =>
          Effect.gen(function* () {
            const created = yield* runStoreAnswer(
              scope,
              store.createChat(scope, {
                title: request.title ?? "New conversation",
                ...(request.lastTarget !== undefined ? { lastTarget: request.lastTarget } : {}),
              }),
            );
            if (created.ok) {
              visibleChatId = created.data.chatId;
              yield* emitVisibleOrBackground(scope, created.data.chatId, "chat_list_changed");
            }
            return created;
          }),
      ),

    updateDraft: (request) =>
      withValidatedScope(
        request,
        (scope) =>
          runStoreAnswer(
            scope,
            store.updateChat(scope, {
              chatId: request.chatId,
              draftText: request.draftText,
              ...(request.lastTarget !== undefined ? { lastTarget: request.lastTarget } : {}),
            }),
          ),
        // Allow unmount draft flushes for a previously opened, still-authorized workspace
        // right after `Workspaces.select` switches away within the 300ms debounce window.
        true,
      ),

    archiveChat: (requestedScope, chatId) =>
      withValidatedScope(requestedScope, (scope) =>
        Effect.gen(function* () {
          yield* cancelMatchingRuns(
            (entry) => sameScope(entry.scope, scope) && entry.chatId === chatId,
            (entry) => sameScope(entry.scope, scope) && entry.chatId === chatId,
            "chat_archived",
            { forgetInSupervisor: false },
          );
          // Always pump freed global slots even if `updateChat` fails below.
          yield* pumpScheduler;

          const archived = yield* runStoreAnswer(
            scope,
            store.updateChat(scope, { chatId, status: "archived" }),
          );
          if (archived.ok) {
            if (visibleChatId === chatId) {
              visibleChatId = null;
            }
            yield* emitVisibleOrBackground(scope, null, "chat_list_changed");
          }
          return archived;
        }),
      ),

    setVisibleChat: (requestedScope, chatId) =>
      Effect.gen(function* () {
        const check = yield* validateCallerScope(requestedScope);
        if (check.ok) {
          visibleChatId = chatId;
        }
      }),

    startRun: (request) => withValidatedScope(request, (scope) => enqueueRun(scope, request)),

    cancelRun: (request) =>
      withValidatedScope<{ readonly cancelled: boolean }>(request, (scope) =>
        Effect.gen(function* () {
          // Scope-checked queued removal: never evict another account/workspace's queued run.
          const removedQueue = scheduler.removeQueuedMatching(request.runId, (entry) =>
            sameScope(entry.scope, scope),
          );
          if (removedQueue !== undefined) {
            yield* finalizeCancelledInStore(scope, request.runId, "user_stop");
            yield* emitVisibleOrBackground(scope, removedQueue.chatId);
            return { ok: true as const, data: { cancelled: true } };
          }

          const active = scheduler.getActive(request.runId);
          if (active !== undefined && sameScope(active.scope, scope)) {
            if (scheduler.isStarting(request.runId)) {
              scheduler.cancelStarting(request.runId);
              yield* finalizeCancelledInStore(scope, request.runId, "user_stop");
              yield* emitVisibleOrBackground(scope, active.chatId);
              yield* pumpScheduler;
              return { ok: true as const, data: { cancelled: true } };
            }
            yield* supervisor.cancelRun(request.runId, "user_stop");
            return { ok: true as const, data: { cancelled: true } };
          }

          return { ok: true as const, data: { cancelled: false } };
        }),
      ),

    decideApproval: (request) =>
      withValidatedScope(request, (scope) =>
        Effect.gen(function* () {
          const decided = yield* runStoreAnswer(
            scope,
            supervisor.decideApproval(scope, {
              runId: request.runId,
              approvalId: request.approvalId,
              decision: request.decision,
              ...(request.decisionNote !== undefined ? { decisionNote: request.decisionNote } : {}),
            }),
          );
          if (decided.ok) {
            yield* emitVisibleOrBackground(scope, decided.data.chatId);
          }
          return decided;
        }),
      ),

    recoverRun: (request) =>
      withValidatedScope(request, (scope) =>
        Effect.gen(function* () {
          const runAnswer = yield* runStoreAnswer(scope, store.getRun(scope, request.runId));
          if (!runAnswer.ok) {
            return runAnswer;
          }
          const run = runAnswer.data;
          if (run === undefined || run.chatId !== request.chatId) {
            return {
              ok: false as const,
              error: "not_found" as const,
              message: "Interrupted task was not found.",
            };
          }
          if (run.status !== "interrupted") {
            return {
              ok: false as const,
              error: "invalid_state" as const,
              message: "Only an interrupted task can be recovered.",
            };
          }

          const messages = yield* store
            .listMessages(scope, run.chatId)
            .pipe(Effect.orElseSucceed(() => [] as const));
          const originalUserMsg = messages.find((m) => m.messageId === run.userMessageId);
          const prompt =
            request.mode === "retry"
              ? (originalUserMsg?.content ?? "Retry the previous request.")
              : "Continue from where the previous interrupted task left off.";

          return yield* enqueueRun(
            scope,
            {
              accountId: request.accountId,
              workspaceId: request.workspaceId,
              chatId: run.chatId,
              clientRequestId: request.clientRequestId,
              prompt,
              target: run.target,
              ...(originalUserMsg !== undefined && request.mode === "retry"
                ? { attachments: originalUserMsg.attachments }
                : {}),
            },
            {
              origin: "studio",
              recoveryOfRunId: run.runId,
              resumeGeneration: request.mode === "continue" ? 1 : 0,
              clearDraft: false,
            },
          );
        }),
      ),

    getCapabilities: (refresh = false) => refreshCapabilities(refresh),

    triggerProviderAction: (request) =>
      withValidatedScope(request, (scope) =>
        executeStudioProviderAction({
          scope,
          request,
          cachedCapabilities,
          knownOpenScopes: Array.from(knownOpenScopes.values()),
          providerGenerations,
          store,
          supervisor,
          browser,
          clipboard,
          refreshCapabilities,
          publishCapabilities: (_targetScope, capabilities) =>
            publishLiveCapabilities(capabilities),
        }),
      ),
  };

  return service;
});

export class Studio extends Context.Service<Studio, StudioService>()("@zeke/desktop/Studio") {
  static readonly layer = Layer.effect(Studio, makeStudio);
}
