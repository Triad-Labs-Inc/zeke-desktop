import {
  type RunnerProviderCapability,
  type RunnerSupervisorPhase,
  sameStudioScope,
  type StudioApproval,
  type StudioAttachmentRef,
  type StudioChat,
  type StudioHandoffPreview,
  type StudioLibraryFile,
  type StudioLibrarySearchMatch,
  type StudioRun,
  type StudioScope,
} from "@zeke/shared";
import { Context, Effect, Layer, Semaphore } from "effect";
import type {
  StudioAnswer,
  StudioCancelRunRequest,
  StudioChangedEvent,
  StudioChatPage,
  StudioCreateChatRequest,
  StudioDecideApprovalRequest,
  StudioHandoffPreviewRequest,
  StudioImportAttachmentsRequest,
  StudioInvalidatedEvent,
  StudioListLibraryFilesRequest,
  StudioPickAttachmentsRequest,
  StudioProviderActionRequest,
  StudioProviderActionResult,
  StudioRecoverRunRequest,
  StudioSearchLibraryFilesRequest,
  StudioSnapshot,
  StudioStartNewChatWithFileRequest,
  StudioStartNewChatWithFileResult,
  StudioStartRunRequest,
  StudioUpdateDraftRequest,
} from "../../studioIpc.ts";
import { Accounts, SystemBrowser } from "../accounts/Accounts.ts";
import { Clipboard } from "../members/Members.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { RunnerSupervisor, type SupervisedStudioEvent } from "./RunnerSupervisor.ts";
import { finalizeTracksAsInterrupted } from "./runnerEventCommitter.ts";
import { StudioStore, type StudioStoreError } from "./store/StudioStore.ts";
import { StudioDirectories } from "./StudioDirectories.ts";
import { makeStudioCapabilities } from "./studioCapabilities.ts";
import type { StudioModelCacheStore } from "./studioCapabilityCache.ts";
import { makeStudioDispatcher } from "./studioDispatch.ts";
import { makeStudioFileCaptureController } from "./studioFileCapture.ts";
import { StudioStagedAttachmentTracker } from "./studioFileImport.ts";
import { makeStudioFileOperations } from "./studioFileOperations.ts";
import { recoverInterruptedScopeStorage } from "./studioLegacyMigration.ts";
import { runScopedStudioProviderAction } from "./studioProviderActions.ts";
import {
  buildEmptyStudioSnapshot,
  formatStudioStoreError,
  isRecoveryStoreError,
  makeStudioProjection,
  runStoreAnswer as runStoreAnswerWithHandler,
  scopeKeyOf,
  studioDisabledAnswer,
} from "./studioProjection.ts";
import { previewChatHandoff } from "./studioSessionHandoff.ts";
import {
  type ActiveRunEntry,
  type QueuedRunEntry,
  StudioRunScheduler,
  studioMaxGlobalConcurrentRuns,
} from "./studioScheduler.ts";

export { studioMaxGlobalConcurrentRuns };

/**
 * Main-process Agentic Studio orchestrator (`Effect 4`):
 * - Always derives the authoritative active `(accountId, workspaceId)` from
 *   Main's `Accounts` + `Workspaces` services (never trusts renderer scope IDs).
 * - Enforces concurrency limits via `StudioRunScheduler` (1 active run per
 *   chat, 3 globally).
 * - Projects revisioned incremental updates (`studioChanged`) for the active
 *   scope and visible chat, and coalesced coarse invalidations
 *   (`studioInvalidated`) for hidden chats, scope switches, and crashes.
 * - Tears down runs (`RunnerSupervisor.forgetRun`) and closes SQLite scopes
 *   (`StudioStore.closeScope`) on account sign-out or workspace revocation.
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
    readonly modelCache?: StudioModelCacheStore;
  }
>()("@zeke/desktop/StudioConfig") {}

export interface StudioService {
  readonly getSnapshot: Effect.Effect<StudioSnapshot>;
  readonly getChatPage: (
    chatId: string,
    expectedScope?: StudioScope,
  ) => Effect.Effect<StudioAnswer<StudioChatPage>>;
  readonly createChat: (
    request?: StudioCreateChatRequest,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly updateDraft: (
    request: StudioUpdateDraftRequest,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly archiveChat: (
    chatId: string,
    expectedScope?: StudioScope,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly deleteChat: (
    chatId: string,
    expectedScope?: StudioScope,
  ) => Effect.Effect<StudioAnswer<{ readonly deleted: boolean; readonly trashedFolder: boolean }>>;
  readonly setVisibleChat: (
    chatId: string | null,
    expectedScope?: StudioScope,
  ) => Effect.Effect<void>;
  readonly previewHandoff: (
    request: StudioHandoffPreviewRequest,
  ) => Effect.Effect<StudioAnswer<StudioHandoffPreview>>;
  readonly startRun: (
    request: StudioStartRunRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  readonly cancelRun: (
    request: StudioCancelRunRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly cancelled: boolean }>>;
  readonly decideApproval: (
    request: StudioDecideApprovalRequest,
  ) => Effect.Effect<StudioAnswer<StudioApproval>>;
  readonly recoverRun: (
    request: StudioRecoverRunRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  readonly getCapabilities: (
    refresh?: boolean,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  readonly triggerProviderAction: (
    request: StudioProviderActionRequest,
  ) => Effect.Effect<StudioAnswer<StudioProviderActionResult>>;
  readonly hasAccountData: (accountId: string) => Effect.Effect<boolean>;
  readonly deleteAccountData: (
    accountId: string,
  ) => Effect.Effect<StudioAnswer<{ readonly trashedAccount: boolean }>>;
  readonly pickAttachments: (
    request: StudioPickAttachmentsRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>>;
  readonly importAttachments: (
    request: StudioImportAttachmentsRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>>;
  readonly listLibraryFiles: (
    request?: StudioListLibraryFilesRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibraryFile>>>;
  readonly searchLibraryFiles: (
    request: StudioSearchLibraryFilesRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibrarySearchMatch>>>;
  readonly startNewChatWithFile: (
    request: StudioStartNewChatWithFileRequest,
  ) => Effect.Effect<StudioAnswer<StudioStartNewChatWithFileResult>>;
  /** Count of active, starting, and queued Studio tasks across supervisor and scheduler. */
  readonly activeRunCount: () => number;
}

const chatDeleteKey = (scopeKey: string, chatId: string): string => `${scopeKey}:${chatId}`;
const studioStoppedNotice = "Studio stopped after repeated errors.";

const makeStudio = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const browser = yield* SystemBrowser;
  const clipboard = yield* Clipboard;
  const store = yield* StudioStore;
  const directories = yield* StudioDirectories;
  const supervisor = yield* RunnerSupervisor;
  const listener = yield* StudioListener;
  const config = yield* StudioConfig;
  const serviceScope = yield* Effect.scope;
  const mainContext = yield* Effect.context();
  const runPromise = Effect.runPromiseWith(mainContext);
  const runSync = Effect.runSyncWith(mainContext);

  const scopeSyncMutex = Semaphore.makeUnsafe(1);
  const scheduler = new StudioRunScheduler(studioMaxGlobalConcurrentRuns);
  const stagedTracker = new StudioStagedAttachmentTracker();
  const knownOpenScopes = new Map<string, StudioScope>();
  const scopeNotices = new Map<string, string>();
  const deletingChatKeys = new Set<string>();
  const signingOutAccountIds = new Set<string>();
  const signingOutTokens = new Map<string, string>();

  let currentScope: StudioScope | null = null;
  let visibleChatId: string | null = null;
  let supervisorEventChain: Promise<void> = Promise.resolve();
  let serviceClosed = false;

  const projection = makeStudioProjection({
    store,
    listener,
    getCurrentScope: () => currentScope,
    getVisibleChatId: () => visibleChatId,
    isScopeOpen: (sKey) => knownOpenScopes.has(sKey),
  });

  const capabilities = makeStudioCapabilities({
    enabled: config.enabled,
    store,
    supervisor,
    projection,
    knownOpenScopes,
    getCurrentScope: () => currentScope,
    runPromise,
    ...(config.modelCache !== undefined ? { modelCache: config.modelCache } : {}),
  });
  supervisor.setSessionPolicyProvider?.((provider) => capabilities.getPolicy(provider));

  const recordScopeError = (scope: StudioScope, error: StudioStoreError) => {
    if (isRecoveryStoreError(error)) {
      scopeNotices.set(scopeKeyOf(scope), formatStudioStoreError(error).message);
    }
  };

  const scopeNoticeFor = (scope: StudioScope, runnerPhase: RunnerSupervisorPhase): string | null =>
    runnerPhase === "circuit_open"
      ? studioStoppedNotice
      : (scopeNotices.get(scopeKeyOf(scope)) ?? null);

  const runStoreAnswer = <A>(
    scope: StudioScope,
    effect: Effect.Effect<A, StudioStoreError>,
  ): Effect.Effect<StudioAnswer<A>> =>
    runStoreAnswerWithHandler(effect, (err) => recordScopeError(scope, err));

  const fileCapture = makeStudioFileCaptureController({
    store,
    directories,
    projection,
    serviceScope,
    stagedTracker,
    isScopeOpen: (sKey) => knownOpenScopes.has(sKey),
    isChatDeleting: (sKey, chatId) => deletingChatKeys.has(chatDeleteKey(sKey, chatId)),
    hasActiveRunForChat: (sKey, chatId) =>
      scheduler.activeMatching((entry) => entry.scopeKey === sKey && entry.chatId === chatId)
        .length > 0,
  });

  const dispatcher = makeStudioDispatcher({
    store,
    directories,
    supervisor,
    scheduler,
    projection,
    serviceScope,
    knownOpenScopes,
    stagedTracker,
    withChatFileLock: fileCapture.withChatFileLock,
    isChatDeleting: (sKey, chatId) => deletingChatKeys.has(chatDeleteKey(sKey, chatId)),
    onStoreError: recordScopeError,
    getProviderSessionPolicy: (provider) => capabilities.getPolicy(provider),
    ensureRunnerCredentialsSynced: (provider) => capabilities.ensureRunnerSynced(provider),
    isProviderDisconnected: (provider, scope) => capabilities.isDisconnected(provider, scope),
  });

  /**
   * Always derives the authoritative active `(accountId, workspaceId)` directly
   * from Main's `Accounts` and `Workspaces` services — never from renderer input.
   */
  const resolveActiveScope: Effect.Effect<StudioScope | null> = Effect.gen(function* () {
    const [accountsView, workspacesView] = yield* Effect.all([accounts.view, workspaces.view]);
    const selected = workspacesView.selected;
    if (selected === null || signingOutAccountIds.has(selected.accountId)) {
      return null;
    }
    const account = accountsView.accounts.find((a) => a.id === selected.accountId);
    if (account === undefined || account.status === "signed-out") {
      return null;
    }
    const accountWorkspaces = workspacesView.accounts.find(
      (entry) => entry.accountId === selected.accountId,
    );
    if (
      accountWorkspaces === undefined ||
      !accountWorkspaces.workspaces.some((w) => w.id === selected.workspaceId)
    ) {
      return null;
    }
    return { accountId: selected.accountId, workspaceId: selected.workspaceId };
  });

  /** Must be called while holding `scopeSyncMutex` so open/close never races teardown. */
  const ensureScopeOpenLocked = (scope: StudioScope): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (signingOutAccountIds.has(scope.accountId)) {
        return false;
      }
      const sKey = scopeKeyOf(scope);
      if (knownOpenScopes.has(sKey)) {
        return true;
      }
      const opened = yield* store.openScope(scope).pipe(
        Effect.map((report) => ({ ok: true as const, report })),
        Effect.catch((error) => {
          recordScopeError(scope, error);
          return Effect.succeed({ ok: false as const });
        }),
      );
      if (!opened.ok) {
        return false;
      }
      knownOpenScopes.set(sKey, scope);
      scopeNotices.delete(sKey);
      const recovery = yield* recoverInterruptedScopeStorage(store, directories, scope, {
        stagedTracker,
        fileLock: fileCapture.fileLock,
      });
      if (
        opened.report.interruptedRunIds.length > 0 ||
        opened.report.orphanedApprovalIds.length > 0 ||
        recovery.migration.migratedFileIds.length > 0 ||
        recovery.recoveredOutputFileIds.length > 0
      ) {
        yield* projection.emitScopeInvalidated(scope, "reconciled");
      }
      return true;
    });

  const closeAndTeardownScope = (scope: StudioScope, reason: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const sKey = scopeKeyOf(scope);
      yield* dispatcher.cancelMatchingRuns((entry) => entry.scopeKey === sKey, reason, false);
      yield* fileCapture.cancelScopeAndAwait(sKey);
      stagedTracker.clearScope(sKey);
      knownOpenScopes.delete(sKey);
      scopeNotices.delete(sKey);
      projection.resetScope(scope);
      yield* store.closeScope(scope);
    });

  const teardownAccountScopes = (accountId: string, reason: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const scopes = Array.from(knownOpenScopes.values()).filter(
        (scope) => scope.accountId === accountId,
      );
      for (const scope of scopes) {
        yield* closeAndTeardownScope(scope, reason);
      }
      if (currentScope !== null && currentScope.accountId === accountId) {
        currentScope = null;
        visibleChatId = null;
        yield* projection.emitScopeInvalidated(null, "scope_changed");
      }
    });

  const syncActiveScope: Effect.Effect<void> = scopeSyncMutex.withPermits(1)(
    Effect.gen(function* () {
      const [accountsView, workspacesView] = yield* Effect.all([accounts.view, workspaces.view]);

      // Clear sign-out fence once the account is signed out or re-authenticated with a new token.
      for (const accountId of Array.from(signingOutAccountIds)) {
        const account = accountsView.accounts.find((a) => a.id === accountId);
        const signedIn = account !== undefined && account.status !== "signed-out";
        if (!signedIn) {
          signingOutAccountIds.delete(accountId);
          signingOutTokens.delete(accountId);
          continue;
        }
        const token = signingOutTokens.get(accountId);
        if (token !== undefined && !(yield* accounts.holdsToken({ accountId, token }))) {
          signingOutAccountIds.delete(accountId);
          signingOutTokens.delete(accountId);
        }
      }

      // Tear down any open scopes whose account signed out or whose workspace membership ended.
      for (const openScope of Array.from(knownOpenScopes.values())) {
        const account = accountsView.accounts.find((a) => a.id === openScope.accountId);
        const signedIn =
          account !== undefined &&
          account.status !== "signed-out" &&
          !signingOutAccountIds.has(openScope.accountId);
        const wsEntry = workspacesView.accounts.find((e) => e.accountId === openScope.accountId);
        const hasWorkspace =
          wsEntry === undefined
            ? false
            : wsEntry.status === "loaded"
              ? wsEntry.workspaces.some((w) => w.id === openScope.workspaceId)
              : true;
        if (!signedIn || !hasWorkspace) {
          yield* closeAndTeardownScope(
            openScope,
            signedIn ? "workspace_revoked" : "account_signed_out",
          );
        }
      }

      const nextScope = yield* resolveActiveScope;
      if (!sameStudioScope(currentScope, nextScope)) {
        currentScope = nextScope;
        visibleChatId = null;
        if (config.enabled && nextScope !== null) {
          yield* ensureScopeOpenLocked(nextScope);
        }
        yield* projection.emitScopeInvalidated(nextScope, "scope_changed");
      }
    }),
  );

  const withActiveScope = <A>(
    expectedScope: StudioScope | undefined,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ): Effect.Effect<StudioAnswer<A>> =>
    scopeSyncMutex.withPermits(1)(
      Effect.gen(function* () {
        if (!config.enabled) {
          return studioDisabledAnswer();
        }
        const activeScope = yield* resolveActiveScope;
        if (activeScope === null) {
          return {
            ok: false as const,
            error: "not_signed_in" as const,
            message: "Sign in and select a workspace to use Studio.",
          };
        }
        if (expectedScope !== undefined && !sameStudioScope(activeScope, expectedScope)) {
          return {
            ok: false as const,
            error: "scope_mismatch" as const,
            message: "Active workspace changed. Please try again.",
          };
        }
        if (!sameStudioScope(currentScope, activeScope)) {
          currentScope = activeScope;
          visibleChatId = null;
        }
        const opened = yield* ensureScopeOpenLocked(activeScope);
        if (!opened) {
          return {
            ok: false as const,
            error: "storage_recovery_required" as const,
            message:
              scopeNotices.get(scopeKeyOf(activeScope)) ??
              "Studio storage needs attention before opening.",
          };
        }
        return yield* work(activeScope);
      }),
    );

  type DrainedShutdownEntries = {
    readonly released: ReadonlyArray<ActiveRunEntry>;
    readonly queued: ReadonlyArray<QueuedRunEntry>;
  };

  const handleSupervisorEvent = (
    event: SupervisedStudioEvent,
    drainedShutdown?: DrainedShutdownEntries,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      switch (event.kind) {
        case "committed": {
          if (event.detail?.kind === "provider_session_bound") {
            yield* dispatcher.onProviderSessionBound(
              event.scope,
              event.chatId,
              event.runId,
              event.detail.providerSessionId,
            );
            return;
          }
          if (event.detail?.kind === "run_finished") {
            dispatcher.clearPendingFallbackReceipt(event.runId);
            if (
              event.detail.run.status === "failed" &&
              event.detail.run.errorCode !== null &&
              event.detail.run.errorCode.endsWith("_session_retired")
            ) {
              // Persist session retirement in SQLite and advance Main's credential
              // generation so runner crashes/restarts never re-admit the stale ref.
              yield* capabilities.retireProviderOnSessionRetired(event.detail.run.target.provider);
            }
            scheduler.releaseActive(event.runId);
            yield* fileCapture.schedulePostRunCapture(event.scope, event.chatId, event.runId);
            yield* dispatcher.pumpScheduler;
          }
          yield* projection.emitCommittedDetail(
            event.scope,
            event.chatId,
            event.runId,
            event.detail,
          );
          return;
        }
        case "run_dropped": {
          dispatcher.clearPendingFallbackReceipt(event.runId);
          scheduler.releaseActive(event.runId);
          yield* dispatcher.pumpScheduler;
          return;
        }
        case "runner_error": {
          const targetScope = event.scope ?? currentScope;
          if (targetScope === null || !sameStudioScope(currentScope, targetScope)) {
            return;
          }
          const patch = {
            kind: "runner_error" as const,
            chatId: event.chatId,
            runId: event.runId,
            code: event.code,
            message: event.message,
          };
          if (event.chatId !== null) {
            yield* projection.emitChatPatchesOrInvalidate(targetScope, event.chatId, [patch]);
          }
          yield* projection.emitScopePatches(targetScope, [patch]);
          return;
        }
        case "runner_crashed": {
          for (const runId of event.interruptedRunIds) {
            dispatcher.clearPendingFallbackReceipt(runId);
            scheduler.releaseActive(runId);
          }
          // Interrupted runs are NEVER auto-restarted; user explicitly chooses Continue or Retry.
          if (currentScope !== null && knownOpenScopes.has(scopeKeyOf(currentScope))) {
            yield* projection.emitScopeInvalidated(currentScope, "runner_crashed");
            if (visibleChatId !== null) {
              yield* projection.emitScopeInvalidated(currentScope, "runner_crashed", visibleChatId);
            }
          }
          yield* dispatcher.pumpScheduler;
          return;
        }
        case "state_changed": {
          if (event.state.phase === "ready") {
            yield* capabilities.resyncAllToRunner;
          }
          if (
            drainedShutdown !== undefined &&
            (event.state.phase === "shutting_down" || event.state.phase === "stopped")
          ) {
            // Use ONLY the entries drained synchronously in `supervisor.subscribe` so an
            // async catch-up on `supervisorEventChain` never cancels a brand-new run
            // started after a failed update install returned the app to active use.
            const { released, queued } = drainedShutdown;
            const affectedScopes = new Map<string, StudioScope>();
            for (const entry of released) {
              dispatcher.clearPendingFallbackReceipt(entry.runId);
              if (knownOpenScopes.has(entry.scopeKey)) {
                affectedScopes.set(entry.scopeKey, entry.scope);
              }
            }
            const openQueued = queued.filter((entry) => knownOpenScopes.has(entry.scopeKey));
            for (const entry of queued) {
              dispatcher.clearPendingFallbackReceipt(entry.runId);
            }
            for (const entry of openQueued) {
              affectedScopes.set(entry.scopeKey, entry.scope);
            }
            if (openQueued.length > 0) {
              yield* finalizeTracksAsInterrupted({
                store,
                tracks: openQueued,
                errorCode: "app_shutdown",
                errorMessage: "Zeke shut down.",
              });
            }
            for (const scope of affectedScopes.values()) {
              yield* projection.emitScopeInvalidated(scope, "runner_stopped");
            }
          }
          if (currentScope !== null && knownOpenScopes.has(scopeKeyOf(currentScope))) {
            yield* projection.emitScopePatches(currentScope, [
              {
                kind: "runner_state_changed",
                runnerPhase: event.state.phase,
                notice: scopeNoticeFor(currentScope, event.state.phase),
              },
            ]);
          }
          return;
        }
        default: {
          const exhaustive: never = event;
          void exhaustive;
        }
      }
    });

  // Preserve strict FIFO ordering of supervisor events so stream revisions stay contiguous.
  const unsubscribeSupervisor = supervisor.subscribe((event) => {
    if (serviceClosed) {
      return;
    }
    // Drain scheduler state synchronously on shutdown transitions BEFORE chaining async
    // SQLite/projection work so no queued pre-shutdown event or starting fiber can pump
    // and resurrect a stopped runner while `supervisorEventChain` catches up.
    let drainedShutdown: DrainedShutdownEntries | undefined;
    if (
      event.kind === "state_changed" &&
      (event.state.phase === "shutting_down" || event.state.phase === "stopped")
    ) {
      scheduler.cancelAllStarting("shutdown");
      drainedShutdown = {
        released: event.state.phase === "stopped" ? scheduler.releaseDispatchedActive() : [],
        queued: scheduler.releaseAllQueued(),
      };
    }
    supervisorEventChain = supervisorEventChain
      .then(() =>
        serviceClosed
          ? undefined
          : runPromise(
              handleSupervisorEvent(event, drainedShutdown).pipe(
                Effect.catchCause((cause) =>
                  Effect.logError(`Studio supervisor event handling failed (${event.kind})`, cause),
                ),
              ),
            ),
      )
      .catch((error) => {
        runSync(
          Effect.logError(
            `Studio supervisor event chain failed (${event.kind}): ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      });
  });
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      serviceClosed = true;
      unsubscribeSupervisor();
      yield* Effect.promise(() => supervisorEventChain);
      for (const sKey of Array.from(knownOpenScopes.keys())) {
        yield* fileCapture.cancelScopeAndAwait(sKey);
      }
    }),
  );

  yield* accounts.beforeSignOut((session) =>
    Effect.suspend(() => {
      signingOutAccountIds.add(session.accountId);
      signingOutTokens.set(session.accountId, session.token);
      return scopeSyncMutex.withPermits(1)(
        teardownAccountScopes(session.accountId, "account_signed_out"),
      );
    }),
  );
  yield* accounts.follow(Effect.forkIn(syncActiveScope, serviceScope).pipe(Effect.asVoid));
  yield* workspaces.follow(Effect.forkIn(syncActiveScope, serviceScope).pipe(Effect.asVoid));

  // Initialize active scope once on startup.
  yield* syncActiveScope;

  const emptySnapshot = (
    enabled: boolean,
    scope: StudioScope | null,
    runnerPhase: RunnerSupervisorPhase,
    notice: string | null,
  ): StudioSnapshot =>
    buildEmptyStudioSnapshot({
      enabled,
      scope,
      scopeRevision: scope !== null ? projection.currentRevision(scope, "scope") : 0,
      capabilities: enabled ? capabilities.cached(scope) : [],
      runnerPhase,
      notice,
    });

  const fileOps = makeStudioFileOperations({
    enabled: config.enabled,
    store,
    directories,
    projection,
    stagedTracker,
    fileLock: fileCapture.fileLock,
    resolveActiveScope,
    withActiveScope,
    recordScopeError,
  });

  const service: StudioService = {
    getSnapshot: scopeSyncMutex.withPermits(1)(
      Effect.gen(function* () {
        const runnerPhase = supervisor.state().phase;
        if (!config.enabled) {
          return emptySnapshot(false, null, runnerPhase, null);
        }
        const activeScope = yield* resolveActiveScope;
        if (!sameStudioScope(currentScope, activeScope)) {
          currentScope = activeScope;
          visibleChatId = null;
        }
        if (activeScope === null) {
          return emptySnapshot(true, null, runnerPhase, null);
        }
        const opened = yield* ensureScopeOpenLocked(activeScope);
        if (!opened) {
          return emptySnapshot(
            true,
            activeScope,
            runnerPhase,
            scopeNotices.get(scopeKeyOf(activeScope)) ??
              "Studio storage needs attention before opening.",
          );
        }

        return yield* projection
          .buildSnapshot({
            scope: activeScope,
            capabilities: capabilities.cached(activeScope),
            runnerPhase,
            notice: scopeNoticeFor(activeScope, runnerPhase),
          })
          .pipe(
            Effect.catch((error) => {
              recordScopeError(activeScope, error);
              return Effect.succeed(
                emptySnapshot(
                  true,
                  activeScope,
                  runnerPhase,
                  formatStudioStoreError(error).message,
                ),
              );
            }),
          );
      }),
    ),

    getChatPage: (chatId, expectedScope) =>
      withActiveScope(expectedScope, (scope) =>
        Effect.gen(function* () {
          const pageAnswer = yield* runStoreAnswer(scope, projection.loadChatPage(scope, chatId));
          if (!pageAnswer.ok) {
            return pageAnswer;
          }
          if (pageAnswer.data === null) {
            return {
              ok: false as const,
              error: "not_found" as const,
              message: "Studio conversation was not found.",
            };
          }
          return { ok: true as const, data: pageAnswer.data };
        }),
      ),

    createChat: (request) =>
      withActiveScope(request?.expectedScope, (scope) =>
        Effect.gen(function* () {
          const created = yield* runStoreAnswer(
            scope,
            store.createChat(scope, {
              title: request?.title ?? "New conversation",
              ...(request?.lastTarget !== undefined ? { lastTarget: request.lastTarget } : {}),
            }),
          );
          if (!created.ok) {
            return created;
          }
          yield* projection.emitScopePatches(scope, [
            {
              kind: "chat_upserted",
              summary: {
                chat: created.data,
                activeRunStatus: null,
                pendingApprovalCount: 0,
                hasInterruptedRun: false,
              },
            },
          ]);
          return created;
        }),
      ),

    updateDraft: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        runStoreAnswer(
          scope,
          store.updateChat(scope, {
            chatId: request.chatId,
            draftText: request.draftText,
            ...(request.lastTarget !== undefined ? { lastTarget: request.lastTarget } : {}),
          }),
        ),
      ),

    archiveChat: (chatId, expectedScope) =>
      withActiveScope(expectedScope, (scope) =>
        Effect.gen(function* () {
          const sKey = scopeKeyOf(scope);
          yield* dispatcher.cancelMatchingRuns(
            (entry) => entry.scopeKey === sKey && entry.chatId === chatId,
            "chat_archived",
            true,
          );
          const updated = yield* runStoreAnswer(
            scope,
            store.updateChat(scope, { chatId, status: "archived" }),
          );
          if (updated.ok) {
            if (visibleChatId === chatId) {
              visibleChatId = null;
            }
            projection.clearHiddenDirty(scope, chatId);
            yield* projection.emitScopePatches(scope, [
              { kind: "chat_deleted", chatId, detachLibraryFiles: false },
            ]);
          }
          return updated;
        }),
      ),

    deleteChat: (chatId, expectedScope) =>
      withActiveScope(expectedScope, (scope) =>
        Effect.gen(function* () {
          const sKey = scopeKeyOf(scope);
          const delKey = chatDeleteKey(sKey, chatId);
          deletingChatKeys.add(delKey);
          return yield* Effect.gen(function* () {
            yield* dispatcher.cancelMatchingRuns(
              (entry) => entry.scopeKey === sKey && entry.chatId === chatId,
              "chat_deleted",
              false,
            );
            const verifiedCapture = yield* fileCapture.drainAndVerifyBeforeDelete(scope, chatId);
            if (!verifiedCapture.ok) {
              return verifiedCapture;
            }
            const deleted = yield* runStoreAnswer(scope, store.deleteChat(scope, chatId));
            if (!deleted.ok) {
              return deleted;
            }
            stagedTracker.clearChat(sKey, chatId);
            const trashedFolder = yield* directories
              .trashChatWorkDir(scope, chatId)
              .pipe(Effect.orElseSucceed(() => false));
            if (visibleChatId === chatId) {
              visibleChatId = null;
            }
            projection.clearHiddenDirty(scope, chatId);
            yield* projection.emitScopePatches(scope, [
              { kind: "chat_deleted", chatId, detachLibraryFiles: true },
            ]);
            return { ok: true as const, data: { deleted: true, trashedFolder } };
          }).pipe(Effect.ensuring(Effect.sync(() => deletingChatKeys.delete(delKey))));
        }),
      ),

    setVisibleChat: (chatId, expectedScope) =>
      scopeSyncMutex.withPermits(1)(
        Effect.gen(function* () {
          if (!config.enabled) {
            return;
          }
          const activeScope = yield* resolveActiveScope;
          if (activeScope === null) {
            visibleChatId = null;
            return;
          }
          if (expectedScope !== undefined && !sameStudioScope(activeScope, expectedScope)) {
            return;
          }
          if (!sameStudioScope(currentScope, activeScope)) {
            currentScope = activeScope;
          }
          visibleChatId = chatId;
        }),
      ),

    previewHandoff: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        previewChatHandoff({
          store,
          scope,
          request,
          policy: capabilities.getPolicy(request.target.provider),
          onStoreError: recordScopeError,
        }),
      ),

    startRun: (request) =>
      withActiveScope(request.expectedScope, (scope) => dispatcher.startRun(scope, request)),

    cancelRun: (request) =>
      withActiveScope(request.expectedScope, (scope) => dispatcher.cancelRun(scope, request)),

    decideApproval: (request) =>
      withActiveScope(request.expectedScope, (scope) => dispatcher.decideApproval(scope, request)),

    recoverRun: (request) =>
      withActiveScope(request.expectedScope, (scope) => dispatcher.recoverRun(scope, request)),

    getCapabilities: (refresh) =>
      Effect.gen(function* () {
        if (!config.enabled) {
          return [];
        }
        const activeScope = yield* resolveActiveScope;
        return yield* capabilities.getCapabilities(refresh, activeScope);
      }),

    triggerProviderAction: (request) =>
      runScopedStudioProviderAction({
        request,
        enabled: config.enabled,
        scopeSyncMutex,
        resolveActiveScope,
        ensureScopeOpenLocked,
        knownOpenScopes,
        store,
        capabilities,
        dispatcher,
        browser,
        clipboard,
      }),

    hasAccountData: (accountId) =>
      Effect.gen(function* () {
        if (!config.enabled) {
          return false;
        }
        const accountsView = yield* accounts.view;
        const account = accountsView.accounts.find((a) => a.id === accountId);
        if (account === undefined || account.status !== "signed-out") {
          return false;
        }
        return yield* directories.hasAccountDirectories(accountId);
      }),

    deleteAccountData: (accountId) =>
      scopeSyncMutex.withPermits(1)(
        Effect.gen(function* () {
          if (!config.enabled) {
            return studioDisabledAnswer();
          }
          const accountsView = yield* accounts.view;
          const account = accountsView.accounts.find((a) => a.id === accountId);
          if (account === undefined) {
            return {
              ok: false as const,
              error: "not_found" as const,
              message: "Account was not found.",
            };
          }
          if (account.status !== "signed-out") {
            return {
              ok: false as const,
              error: "invalid_state" as const,
              message: "Sign out of this account before deleting its local Studio files.",
            };
          }
          yield* teardownAccountScopes(accountId, "account_data_deleted");
          yield* capabilities.clearAccountState(accountId);
          return yield* directories.trashAccountDirectories(accountId).pipe(
            Effect.map((trashedAccount) => ({
              ok: true as const,
              data: { trashedAccount },
            })),
            Effect.catch((error) =>
              Effect.succeed({
                ok: false as const,
                error: "storage_error" as const,
                message: error.message,
              }),
            ),
          );
        }),
      ),

    pickAttachments: fileOps.pickAttachments,
    importAttachments: fileOps.importAttachments,
    listLibraryFiles: fileOps.listLibraryFiles,
    searchLibraryFiles: fileOps.searchLibraryFiles,
    startNewChatWithFile: fileOps.startNewChatWithFile,
    activeRunCount: () => Math.max(supervisor.activeRunCount(), scheduler.activeAndQueuedCount()),
  };

  return service;
});

export class Studio extends Context.Service<Studio, StudioService>()("@zeke/desktop/Studio") {
  static readonly layer = Layer.effect(Studio, makeStudio);
}
