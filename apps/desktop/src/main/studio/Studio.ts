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
import { RunnerSupervisor, type SupervisedStudioEvent } from "./RunnerSupervisor.ts";
import { StudioStore } from "./store/StudioStore.ts";
import { type StudioStoreError } from "./store/studioStoreErrors.ts";
import { snapshotChatWorkArtifacts } from "./StudioArtifacts.ts";
import { StudioDirectories, StudioFileShell } from "./StudioDirectories.ts";
import { makeStudioDispatcher, prepareRecoveryRunInput } from "./studioDispatch.ts";
import { StudioExternalWatcher } from "./studioExternalWatch.ts";
import { makeChatFileLock, makeStudioFileOperations } from "./studioFileActions.ts";
import { areRunAttachmentsContainedInInputs } from "./studioPathContainment.ts";
import {
  buildStudioChatPage,
  buildStudioChatSummaries,
  deriveChatTitle,
  formatStudioStoreError,
  isRecoveryStoreError,
  runStoreAnswer as runStoreAnswerWithHandler,
  sameScope,
  scopeKeyOf,
  type StudioService,
} from "./studioProjection.ts";
import { executeStudioProviderAction } from "./studioProviderActions.ts";
import { StudioRunScheduler, studioMaxGlobalConcurrentRuns } from "./studioScheduler.ts";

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
  }
>()("@zeke/desktop/StudioConfig") {}

const makeStudio = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const store = yield* StudioStore;
  const directories = yield* StudioDirectories;
  const fileShell = yield* StudioFileShell;
  const supervisor = yield* RunnerSupervisor;
  const listener = yield* StudioListener;
  const browser = yield* SystemBrowser;
  const clipboard = yield* Clipboard;
  const config = yield* StudioConfig;
  const serviceScope = yield* Effect.scope;
  const mainContext = yield* Effect.context();
  const runFork = Effect.runForkWith(mainContext);
  const emitMutex = Semaphore.makeUnsafe(1);
  const externalWatcher = new StudioExternalWatcher();
  const snapshottedRunIds = new Set<string>();
  const deletingChatKeys = new Set<string>();
  const withChatFileLock = makeChatFileLock();

  yield* Effect.addFinalizer(() => Effect.sync(() => externalWatcher.closeAll()));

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
    runStoreAnswerWithHandler(effect, (err) => recordScopeError(scope, err));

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

  const { finalizeCancelledInStore, pumpScheduler, cancelMatchingRuns } = makeStudioDispatcher({
    store,
    supervisor,
    scheduler,
    serviceScope,
    knownOpenScopes,
    isChatDeleting: (sKey, chatId) => deletingChatKeys.has(`${sKey}:${chatId}`),
    emitVisibleOrBackground,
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
      );

      yield* emitMutex.withPermits(1)(
        Effect.gen(function* () {
          if (currentScope !== null && predicate(currentScope)) {
            currentScope = null;
            visibleChatId = null;
          }
          for (const [key, scope] of Array.from(knownOpenScopes.entries())) {
            if (predicate(scope)) {
              externalWatcher.closeMatchingScopes((k) => k === key);
              knownOpenScopes.delete(key);
              scopeNotices.delete(key);
              yield* store.closeScope(scope);
            }
          }
        }),
      );

      yield* pumpScheduler;
    });

  const recordSnapshottedRun = (runId: string) => {
    if (snapshottedRunIds.size >= 256) {
      const oldest = snapshottedRunIds.values().next().value;
      if (oldest !== undefined) {
        snapshottedRunIds.delete(oldest);
      }
    }
    snapshottedRunIds.add(runId);
  };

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
            if (
              run !== undefined &&
              isTerminalRunStatus(run.status) &&
              !snapshottedRunIds.has(run.runId)
            ) {
              recordSnapshottedRun(run.runId);
              const eventScopeKey = scopeKeyOf(event.scope);
              // Keep the chat's active scheduler slot held until the post-run async snapshot
              // completes so duplicate `committed` events or sibling chats cannot overlap `work/`.
              yield* withChatFileLock(
                event.scope,
                run.chatId,
                Effect.gen(function* () {
                  if (!knownOpenScopes.has(eventScopeKey)) {
                    return;
                  }
                  yield* snapshotChatWorkArtifacts(
                    store,
                    directories,
                    event.scope,
                    run.chatId,
                    run.runId,
                    undefined,
                    undefined,
                    () => knownOpenScopes.has(eventScopeKey),
                  ).pipe(Effect.ignore);
                }),
              ).pipe(Effect.ensuring(Effect.sync(() => scheduler.releaseActive(run.runId))));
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
      if (deletingChatKeys.has(`${scopeKeyOf(scope)}:${request.chatId}`)) {
        return {
          ok: false as const,
          error: "invalid_state" as const,
          message: "This conversation is being moved to Trash.",
        };
      }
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

      const dirResult = yield* directories.ensureChatDirectories(scope, request.chatId).pipe(
        Effect.map((paths) => ({ ok: true as const, paths })),
        Effect.catch((err) =>
          Effect.succeed({
            ok: false as const,
            error: "internal_error" as const,
            message: err.message,
          }),
        ),
      );
      if (!dirResult.ok) {
        return dirResult;
      }
      const { workDir, inputsDir } = dirResult.paths;
      if (request.attachments !== undefined && request.attachments.length > 0) {
        const attachmentsValid = yield* Effect.sync(() =>
          areRunAttachmentsContainedInInputs(inputsDir, request.attachments ?? []),
        );
        if (!attachmentsValid) {
          return {
            ok: false as const,
            error: "invalid_request" as const,
            message: "One or more attached files are no longer available in this chat's inputs.",
          };
        }
      }
      const needsTitle =
        existingChat.title === "New conversation" || existingChat.title.trim().length === 0;
      yield* store
        .updateChat(scope, {
          chatId: request.chatId,
          ...(existingChat.workDir !== workDir ? { workDir } : {}),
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
          inputsDir,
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
          const archived = yield* runStoreAnswer(
            scope,
            store.updateChat(scope, { chatId, status: "archived" }),
          );
          if (!archived.ok) {
            return archived;
          }
          externalWatcher.closeChat(scopeKeyOf(scope), chatId);
          yield* cancelMatchingRuns(
            (entry) => sameScope(entry.scope, scope) && entry.chatId === chatId,
            (entry) => sameScope(entry.scope, scope) && entry.chatId === chatId,
            "chat_archived",
          );
          yield* pumpScheduler;
          if (visibleChatId === chatId) {
            visibleChatId = null;
          }
          yield* emitVisibleOrBackground(scope, null, "chat_list_changed");
          return archived;
        }),
      ),

    deleteChat: (requestedScope, chatId) =>
      withValidatedScope(requestedScope, (scope) =>
        withChatFileLock(
          scope,
          chatId,
          Effect.gen(function* () {
            const sKey = scopeKeyOf(scope);
            if (!knownOpenScopes.has(sKey)) {
              return {
                ok: false as const,
                error: "scope_mismatch" as const,
                message: "Studio scope is no longer active.",
              };
            }
            const existing = yield* runStoreAnswer(scope, store.getChat(scope, chatId));
            if (!existing.ok) {
              return existing;
            }
            if (existing.data === undefined || existing.data.deletedAt !== null) {
              return {
                ok: false as const,
                error: "not_found" as const,
                message: "Conversation was not found.",
              };
            }
            const chatDeleteKey = `${sKey}:${chatId}`;
            deletingChatKeys.add(chatDeleteKey);
            return yield* Effect.gen(function* () {
              externalWatcher.closeChat(sKey, chatId);
              yield* cancelMatchingRuns(
                (entry) => sameScope(entry.scope, scope) && entry.chatId === chatId,
                (entry) => sameScope(entry.scope, scope) && entry.chatId === chatId,
                "chat_deleted",
              );
              yield* pumpScheduler;

              // Move files to Trash BEFORE hiding the chat in SQLite so a failed
              // OS Trash move reports a real error and leaves the chat retryable.
              const trashResult = yield* directories.trashChatDirectory(scope, chatId).pipe(
                Effect.map((trashedFolder) => ({ ok: true as const, trashedFolder })),
                Effect.catch(() =>
                  Effect.succeed({
                    ok: false as const,
                    error: "internal_error" as const,
                    message:
                      "Could not move this conversation's files to Trash. Close any app using its files and try deleting again.",
                  }),
                ),
              );
              if (!trashResult.ok) {
                yield* emitVisibleOrBackground(scope, chatId);
                return trashResult;
              }
              const deleted = yield* runStoreAnswer(scope, store.softDeleteChat(scope, chatId));
              if (!deleted.ok) {
                return deleted;
              }
              if (visibleChatId === chatId) {
                visibleChatId = null;
              }
              yield* emitVisibleOrBackground(scope, null, "chat_list_changed");
              return {
                ok: true as const,
                data: { deleted: true, trashedFolder: trashResult.trashedFolder },
              };
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  deletingChatKeys.delete(chatDeleteKey);
                }),
              ),
            );
          }),
        ),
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
          const prepared = yield* prepareRecoveryRunInput(store, scope, request, (err) =>
            recordScopeError(scope, err),
          );
          if (!prepared.ok) {
            return prepared;
          }
          return yield* enqueueRun(scope, prepared.data.startRequest, prepared.data.extra);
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

    ...makeStudioFileOperations({
      enabled: config.enabled,
      store,
      directories,
      fileShell,
      externalWatcher,
      serviceScope,
      runFork,
      knownOpenScopes,
      getCurrentScope: () => currentScope,
      resolveActiveScope,
      isAccountSignedOut: (accountId) =>
        accounts.view.pipe(
          Effect.map(
            (view) => view.accounts.find((a) => a.id === accountId)?.status === "signed-out",
          ),
        ),
      hasActiveRunForChat: (scopeKey, chatId) => scheduler.hasActiveRunForChat(scopeKey, chatId),
      withChatFileLock,
      validateCallerScope: (requested) =>
        validateCallerScope(requested).pipe(
          Effect.map((check) =>
            check.ok ? { ok: true as const, data: check.scope } : check.answer,
          ),
        ),
      withValidatedScope: (requested, run) => withValidatedScope(requested, run),
      recordScopeError,
      emitVisibleOrBackground,
      emitInvalidated,
      cancelAccountScopes: (accountId) =>
        cancelScopeRuns((s) => s.accountId === accountId, "account_signed_out"),
    }),
  };

  return service;
});

export class Studio extends Context.Service<Studio, StudioService>()("@zeke/desktop/Studio") {
  static readonly layer = Layer.effect(Studio, makeStudio);
}
