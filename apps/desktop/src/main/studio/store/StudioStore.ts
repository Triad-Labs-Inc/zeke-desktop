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
 * partial assistant messages are recovered from `message_chunks` and compacted,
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
  recoveredMessageIds: [],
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
      reconciledScopes.clear();
      pendingReports.clear();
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
      deleteChat: lift((db) => db.deleteChat),
      appendUserMessage: lift((db) => db.appendUserMessage),
      getMessage: lift((db) => db.getMessage),
      listMessages: lift((db) => db.listMessages),
      startRun: lift((db) => db.startRun),
      getRun: lift((db) => db.getRun),
      listRuns: lift((db) => db.listRuns),
      listActiveRuns: lift((db) => db.listActiveRuns),
      listLatestRunStatusByChat: lift((db) => db.listLatestRunStatusByChat),
      transitionRun: lift((db) => db.transitionRun),
      finishRun: lift((db) => db.finishRun),
      updateRunPlan: lift((db) => db.updateRunPlan),
      updateRunTarget: lift((db) => db.updateRunTarget),
      updateRunSuspendedAt: lift((db) => db.updateRunSuspendedAt),
      bindRunProviderSession: lift((db) => db.bindRunProviderSession),
      appendMessageChunk: lift((db) => db.appendMessageChunk),
      getMessageChunks: lift((db) => db.getMessageChunks),
      finalizeMessage: lift((db) => db.finalizeMessage),
      appendRunEvent: lift((db) => db.appendRunEvent),
      listRunEvents: lift((db) => db.listRunEvents),
      listRecentRunEventsByKind: lift((db) => db.listRecentRunEventsByKind),
      createApproval: lift((db) => db.createApproval),
      getApproval: lift((db) => db.getApproval),
      listApprovals: lift((db) => db.listApprovals),
      decideApproval: lift((db) => db.decideApproval),
      settleApproval: lift((db) => db.settleApproval),
      orphanApproval: lift((db) => db.orphanApproval),
      cancelApproval: lift((db) => db.cancelApproval),
      expireApproval: lift((db) => db.expireApproval),
      upsertProviderSession: lift((db) => db.upsertProviderSession),
      getProviderSession: lift((db) => db.getProviderSession),
      listProviderSessionsForChat: lift((db) => db.listProviderSessionsForChat),
      retireProviderSessions: lift((db) => db.retireProviderSessions),
      upsertLibraryFile: lift((db) => db.upsertLibraryFile),
      commitLibraryFileWithVersion: lift((db) => db.commitLibraryFileWithVersion),
      getLibraryFile: lift((db) => db.getLibraryFile),
      listLibraryFiles: lift((db) => db.listLibraryFiles),
      recordLibraryFileVersion: lift((db) => db.recordLibraryFileVersion),
      getLibraryFileVersion: lift((db) => db.getLibraryFileVersion),
      updateLibraryFileVersionSnapshotPath: lift((db) => db.updateLibraryFileVersionSnapshotPath),
      listLibraryFileVersions: lift((db) => db.listLibraryFileVersions),
      deleteLibraryFileVersions: lift((db) => db.deleteLibraryFileVersions),
      deleteLibraryFile: lift((db) => db.deleteLibraryFile),
      indexLibraryFileContent: lift((db) => db.indexLibraryFileContent),
      searchLibraryFiles: lift((db) => db.searchLibraryFiles),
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
  AppendUserMessageInput,
  CommitLibraryFileWithVersionInput,
  CommitLibraryFileWithVersionResult,
  CreateApprovalInput,
  CreateChatInput,
  DecideApprovalInput,
  FinalizeMessageOptions,
  FinishRunInput,
  FinishRunResult,
  IndexLibraryFileContentInput,
  ListApprovalsFilter,
  ListLibraryFilesOptions,
  RecordLibraryFileVersionInput,
  RetireProviderSessionsFilter,
  SearchLibraryFilesOptions,
  StartRunInput,
  StartRunResult,
  StartupReconciliationReport,
  TransitionRunInput,
  UpdateChatInput,
  UpsertLibraryFileInput,
  UpsertProviderSessionInput,
} from "./studioDatabase.ts";
export {
  StudioIdempotencyConflictError,
  type StudioInvalidInputEntity,
  StudioInvalidInputError,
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
