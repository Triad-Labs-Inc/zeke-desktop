import type { StudioScope } from "@zeke/shared";
import { Context, Effect, Layer } from "effect";
import {
  openStudioDatabase,
  type StartupReconciliationReport,
  type StudioDatabase,
} from "./studioDatabase.ts";
import { classifyStudioSqliteError } from "./studioRows.ts";
import type { StudioStoreError } from "./studioStoreErrors.ts";
import { studioDbPath, studioScopeHash } from "./studioStoreFiles.ts";

/**
 * Authoritative local Studio SQLite service (`Effect 4`).
 *
 * Manages one isolated SQLite database per `(accountId, workspaceId)` under
 * `<userData>/<serverFolder>/studio/<scopeHash>.sqlite`, completely separate
 * from `Cache`.
 *
 * The first open of any scope executes the startup reconciliation pass once
 * (before any run dispatch) so stale nonterminal runs become `interrupted`,
 * unsettled approvals become `orphaned` (preserving recorded decisions), and
 * `warm`/`busy` sessions reset to `idle` (preserving `native_session_ref`).
 * Mid-session reconnects after a failed rollback do NOT re-run startup
 * reconciliation.
 */

type DatabaseOperations = Omit<
  StudioDatabase,
  "dbPath" | "isOpen" | "close" | "checkpoint" | "reconcileStartup"
>;

export type ScopedStudioDatabaseOperations = {
  readonly [K in keyof DatabaseOperations]: (
    scope: StudioScope,
    ...args: Parameters<DatabaseOperations[K]>
  ) => Effect.Effect<ReturnType<DatabaseOperations[K]>, StudioStoreError>;
};

export interface StudioStoreService extends ScopedStudioDatabaseOperations {
  readonly scopeDbPath: (scope: StudioScope) => string;
  readonly openScope: (
    scope: StudioScope,
  ) => Effect.Effect<StartupReconciliationReport, StudioStoreError>;
  readonly closeScope: (scope: StudioScope) => Effect.Effect<void>;
  readonly checkpointAll: Effect.Effect<void>;
  readonly closeAll: Effect.Effect<void>;
}

const emptyReconciliation: StartupReconciliationReport = {
  interruptedRunIds: [],
  orphanedApprovalIds: [],
  idledSessionIds: [],
};

const keyOf = (scope: StudioScope) => studioScopeHash(scope.accountId, scope.workspaceId);

const makeStudioStore = (options: { readonly storageRoot: string }) =>
  Effect.gen(function* () {
    const { storageRoot } = options;
    const openDatabases = new Map<string, StudioDatabase>();
    const reconciledScopes = new Set<string>();
    const pendingReports = new Map<string, StartupReconciliationReport>();

    const closeEntry = (key: string, db: StudioDatabase) => {
      openDatabases.delete(key);
      reconciledScopes.delete(key);
      pendingReports.delete(key);
      try {
        db.checkpoint();
      } catch {
        // Best-effort WAL flush on close; database remains crash-safe in WAL mode.
      }
      try {
        db.close();
      } catch {
        // Ignore close errors during teardown.
      }
    };

    const ensureOpen = (scope: StudioScope): StudioDatabase => {
      const key = keyOf(scope);
      const existing = openDatabases.get(key);
      if (existing !== undefined) {
        if (existing.isOpen()) {
          return existing;
        }
        openDatabases.delete(key);
      }

      const db = openStudioDatabase(storageRoot, scope);
      try {
        if (!reconciledScopes.has(key)) {
          const report = db.reconcileStartup();
          reconciledScopes.add(key);
          pendingReports.set(key, report);
        }
        openDatabases.set(key, db);
        return db;
      } catch (error) {
        try {
          db.close();
        } catch {
          // Preserve original error.
        }
        throw error;
      }
    };

    const withDb = <A>(
      scope: StudioScope,
      work: (db: StudioDatabase) => A,
    ): Effect.Effect<A, StudioStoreError> =>
      Effect.try({
        try: () => work(ensureOpen(scope)),
        catch: (error) =>
          classifyStudioSqliteError(studioDbPath(storageRoot, scope), "store_op", error),
      });

    const closeAllSync = () => {
      for (const [key, db] of Array.from(openDatabases.entries())) {
        closeEntry(key, db);
      }
    };

    yield* Effect.addFinalizer(() => Effect.sync(closeAllSync));

    const lift =
      <Args extends ReadonlyArray<unknown>, R>(
        pick: (db: StudioDatabase) => (...args: Args) => R,
      ) =>
      (scope: StudioScope, ...args: Args): Effect.Effect<R, StudioStoreError> =>
        withDb(scope, (db) => pick(db)(...args));

    const service: StudioStoreService = {
      scopeDbPath: (scope) => studioDbPath(storageRoot, scope),
      openScope: (scope) =>
        withDb(scope, () => {
          const key = keyOf(scope);
          const report = pendingReports.get(key) ?? emptyReconciliation;
          pendingReports.delete(key);
          return report;
        }),
      closeScope: (scope) =>
        Effect.sync(() => {
          const key = keyOf(scope);
          const db = openDatabases.get(key);
          if (db !== undefined) {
            closeEntry(key, db);
          } else {
            reconciledScopes.delete(key);
            pendingReports.delete(key);
          }
        }),
      checkpointAll: Effect.sync(() => {
        for (const db of openDatabases.values()) {
          try {
            db.checkpoint();
          } catch {
            // Best-effort checkpoint; caller continues shutting down cleanly.
          }
        }
      }),
      closeAll: Effect.sync(closeAllSync),

      createChat: lift((db) => db.createChat),
      getChat: lift((db) => db.getChat),
      listChats: lift((db) => db.listChats),
      updateChat: lift((db) => db.updateChat),
      softDeleteChat: lift((db) => db.softDeleteChat),
      startRun: lift((db) => db.startRun),
      getRun: lift((db) => db.getRun),
      listRunsForChat: lift((db) => db.listRunsForChat),
      listActiveRuns: lift((db) => db.listActiveRuns),
      transitionRun: lift((db) => db.transitionRun),
      updateRunPlan: lift((db) => db.updateRunPlan),
      updateRunSuspendedAt: lift((db) => db.updateRunSuspendedAt),
      bindRunProviderSession: lift((db) => db.bindRunProviderSession),
      listMessages: lift((db) => db.listMessages),
      appendMessageChunk: lift((db) => db.appendMessageChunk),
      readMessageChunks: lift((db) => db.readMessageChunks),
      finalizeAssistantMessage: lift((db) => db.finalizeAssistantMessage),
      appendRunEvent: lift((db) => db.appendRunEvent),
      listRunEvents: lift((db) => db.listRunEvents),
      listRecentRunEventsByKind: lift((db) => db.listRecentRunEventsByKind),
      createApproval: lift((db) => db.createApproval),
      getApproval: lift((db) => db.getApproval),
      listApprovalsForRun: lift((db) => db.listApprovalsForRun),
      listPendingApprovalsForChat: lift((db) => db.listPendingApprovalsForChat),
      recordApprovalDecision: lift((db) => db.recordApprovalDecision),
      settleApproval: lift((db) => db.settleApproval),
      orphanApproval: lift((db) => db.orphanApproval),
      cancelApproval: lift((db) => db.cancelApproval),
      expireApproval: lift((db) => db.expireApproval),
      upsertProviderSession: lift((db) => db.upsertProviderSession),
      getProviderSession: lift((db) => db.getProviderSession),
      listProviderSessionsForChat: lift((db) => db.listProviderSessionsForChat),
      retireProviderSessions: lift((db) => db.retireProviderSessions),
      upsertArtifact: lift((db) => db.upsertArtifact),
      recordArtifactVersion: lift((db) => db.recordArtifactVersion),
      getArtifact: lift((db) => db.getArtifact),
      getArtifactVersion: lift((db) => db.getArtifactVersion),
      deleteArtifactVersions: lift((db) => db.deleteArtifactVersions),
      listArtifacts: lift((db) => db.listArtifacts),
      listArtifactVersions: lift((db) => db.listArtifactVersions),
      listArtifactVersionsForChat: lift((db) => db.listArtifactVersionsForChat),
      listScopeArtifactsWithChats: lift((db) => db.listScopeArtifactsWithChats),
      listScopeArtifactsByIds: lift((db) => db.listScopeArtifactsByIds),
      listUnindexedArtifacts: lift((db) => db.listUnindexedArtifacts),
      indexArtifactSearch: lift((db) => db.indexArtifactSearch),
      deleteArtifactSearchForChat: lift((db) => db.deleteArtifactSearchForChat),
      searchArtifacts: lift((db) => db.searchArtifacts),
    };

    return service;
  });

export class StudioStore extends Context.Service<StudioStore, StudioStoreService>()(
  "@zeke/desktop/StudioStore",
) {
  static readonly layer = (options: { readonly storageRoot: string }) =>
    Layer.effect(StudioStore, makeStudioStore(options));
}

export type {
  AppendMessageChunkInput,
  AppendMessageChunkResult,
  AppendRunEventInput,
  ArtifactSearchHit,
  CreateApprovalInput,
  CreateChatInput,
  IndexArtifactSearchInput,
  RecordApprovalDecisionInput,
  RecordArtifactVersionInput,
  RetireProviderSessionsFilter,
  StartRunInput,
  StartRunResult,
  StartupReconciliationReport,
  TransitionRunInput,
  UpdateChatInput,
  UpsertArtifactInput,
  UpsertProviderSessionInput,
} from "./studioDatabase.ts";
export {
  StudioIdempotencyConflictError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
  StudioStoreCorruptError,
  type StudioStoreError,
  StudioStoreIOError,
  StudioStoreVersionError,
} from "./studioStoreErrors.ts";
export {
  studioDbFileName,
  studioDbPath,
  studioFolderName,
  studioScopeHash,
} from "./studioStoreFiles.ts";
export { studioSchemaVersion } from "./studioMigrations.ts";
