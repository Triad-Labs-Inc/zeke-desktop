import type { StudioScope } from "@zeke/shared";
import { Context, Effect, Layer, type Scope } from "effect";
import {
  openStudioDatabase,
  type OpenStudioDatabaseOptions,
  type StartupReconciliationReport,
  type StudioDatabase,
} from "./studioDatabase.ts";
import { deleteStudioAccountBackups, hasStudioAccountBackups } from "./studioBackups.ts";
import { classifyStudioSqliteError } from "./studioRows.ts";
import type { StudioStoreError } from "./studioStoreErrors.ts";
import {
  deleteStudioAccountDbFiles,
  hasStudioAccountDbFiles,
  studioDbPath,
  studioScopeHash,
} from "./studioStoreFiles.ts";

/**
 * Authoritative local Studio SQLite service (`Effect 4`).
 *
 * Manages one isolated SQLite database per `(accountId, workspaceId)` under
 * `<userData>/<serverFolder>/studio/<accountHash>-<scopeHash>.sqlite`,
 * completely separate from `Cache`.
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
  "dbPath" | "isOpen" | "close" | "checkpoint" | "backUp" | "reconcileStartup"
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
  /**
   * Called within each save after which a thread, or one below it, may be allowed less: it moved
   * to another project or thread, its mode or its run's got narrower, or a thread was deleted. At
   * once, so nothing can run between the save and this. It must not wait or throw.
   */
  readonly onThreadLimitsChanged: (
    follower: (scope: StudioScope) => void,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly hasAccountData: (
    accountId: string,
    knownWorkspaceIds?: ReadonlyArray<string>,
    knownScopeHashes?: ReadonlyArray<string>,
  ) => Effect.Effect<boolean>;
  readonly deleteAccountData: (
    accountId: string,
    knownWorkspaceIds?: ReadonlyArray<string>,
    knownScopeHashes?: ReadonlyArray<string>,
  ) => Effect.Effect<number, StudioStoreError>;
  readonly checkpointAll: Effect.Effect<void>;
  /** Copies each open database that has no copy from today yet (`studioBackups.ts`). */
  readonly backUpAll: Effect.Effect<void>;
  readonly closeAll: Effect.Effect<void>;
}

const emptyReconciliation: StartupReconciliationReport = {
  interruptedRunIds: [],
  recoveredMessageIds: [],
  orphanedApprovalIds: [],
  idledSessionIds: [],
  releasedThreadMessageIds: [],
  cancelledThreadMessageIds: [],
  questionForPersonIds: [],
};

const keyOf = (scope: StudioScope) => studioScopeHash(scope.accountId, scope.workspaceId);

export interface StudioStoreLayerOptions extends Pick<OpenStudioDatabaseOptions, "synchronous"> {
  readonly storageRoot: string;
}

const makeStudioStore = (options: StudioStoreLayerOptions) =>
  Effect.gen(function* () {
    const { storageRoot, synchronous } = options;
    const openDatabases = new Map<
      string,
      { readonly scope: StudioScope; readonly db: StudioDatabase }
    >();
    const reconciledScopes = new Set<string>();
    const pendingReports = new Map<string, StartupReconciliationReport>();
    const limitFollowers = new Set<(scope: StudioScope) => void>();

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
        if (existing.db.isOpen()) {
          return existing.db;
        }
        openDatabases.delete(key);
      }

      const db = openStudioDatabase(storageRoot, scope, {
        synchronous,
        onThreadLimitsChanged: () => {
          for (const follower of limitFollowers) follower(scope);
        },
      });
      try {
        if (!reconciledScopes.has(key)) {
          const report = db.reconcileStartup();
          reconciledScopes.add(key);
          pendingReports.set(key, report);
        }
        openDatabases.set(key, { scope, db });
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
      for (const [key, entry] of Array.from(openDatabases.entries())) {
        closeEntry(key, entry.db);
      }
      reconciledScopes.clear();
      pendingReports.clear();
    };

    yield* Effect.addFinalizer(() => Effect.sync(closeAllSync));

    const backUpAll = Effect.suspend(() =>
      Effect.forEach(
        Array.from(openDatabases.values()),
        ({ db }) =>
          Effect.tryPromise(() => db.backUp(new Date())).pipe(
            Effect.catch(() => Effect.logWarning("Studio's threads could not be backed up.")),
          ),
        { discard: true },
      ),
    );
    // Not at once, to leave the start of the app alone. Hourly, as the app can stay open for days.
    yield* Effect.sleep("1 minute").pipe(
      Effect.andThen(backUpAll.pipe(Effect.andThen(Effect.sleep("1 hour")), Effect.forever)),
      Effect.forkScoped,
    );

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
          const entry = openDatabases.get(key);
          if (entry !== undefined) {
            closeEntry(key, entry.db);
          } else {
            reconciledScopes.delete(key);
            pendingReports.delete(key);
          }
        }),
      onThreadLimitsChanged: (follower) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            limitFollowers.add(follower);
          }),
          () =>
            Effect.sync(() => {
              limitFollowers.delete(follower);
            }),
        ),
      hasAccountData: (accountId, knownWorkspaceIds, knownScopeHashes) =>
        Effect.sync(
          () =>
            hasStudioAccountDbFiles(storageRoot, accountId, knownWorkspaceIds, knownScopeHashes) ||
            hasStudioAccountBackups(storageRoot, accountId),
        ),
      deleteAccountData: (accountId, knownWorkspaceIds, knownScopeHashes) =>
        Effect.try({
          try: () => {
            for (const [key, entry] of Array.from(openDatabases.entries())) {
              if (entry.scope.accountId === accountId) {
                closeEntry(key, entry.db);
              }
            }
            deleteStudioAccountBackups(storageRoot, accountId);
            return deleteStudioAccountDbFiles(
              storageRoot,
              accountId,
              knownWorkspaceIds,
              knownScopeHashes,
            );
          },
          catch: (error) => classifyStudioSqliteError(storageRoot, "delete_account_data", error),
        }),
      checkpointAll: Effect.sync(() => {
        for (const entry of openDatabases.values()) {
          try {
            entry.db.checkpoint();
          } catch {
            // Best-effort checkpoint; caller continues shutting down cleanly.
          }
        }
      }),
      backUpAll,
      closeAll: Effect.sync(closeAllSync),

      createChat: lift((db) => db.createChat),
      getChat: lift((db) => db.getChat),
      listChats: lift((db) => db.listChats),
      updateChat: lift((db) => db.updateChat),
      renameChat: lift((db) => db.renameChat),
      setGeneratedTitle: lift((db) => db.setGeneratedTitle),
      reopenChat: lift((db) => db.reopenChat),
      listArchivedChats: lift((db) => db.listArchivedChats),
      countArchivedChats: lift((db) => db.countArchivedChats),
      moveChatToProject: lift((db) => db.moveChatToProject),
      createChildChat: lift((db) => db.createChildChat),
      listSeparateStarters: lift((db) => db.listSeparateStarters),
      createSeparateChat: lift((db) => db.createSeparateChat),
      reparentChat: lift((db) => db.reparentChat),
      listChatChildren: lift((db) => db.listChatChildren),
      listSettledThreadsStartedIn: lift((db) => db.listSettledThreadsStartedIn),
      listChatAncestors: lift((db) => db.listChatAncestors),
      listProvidersAbove: lift((db) => db.listProvidersAbove),
      listChatDescendants: lift((db) => db.listChatDescendants),
      listChatTree: lift((db) => db.listChatTree),
      countThreadsInside: lift((db) => db.countThreadsInside),
      describeThreads: lift((db) => db.describeThreads),
      pageProjects: lift((db) => db.pageProjects),
      pageThreads: lift((db) => db.pageThreads),
      getThreadOverview: lift((db) => db.getThreadOverview),
      readThreadMessages: lift((db) => db.readThreadMessages),
      getLatestAnswer: lift((db) => db.getLatestAnswer),
      getThreadBrief: lift((db) => db.getThreadBrief),
      readMessageBetweenThreads: lift((db) => db.readMessageBetweenThreads),
      getOpenQuestion: lift((db) => db.getOpenQuestion),
      listThreadDocuments: lift((db) => db.listThreadDocuments),
      readThreadSteps: lift((db) => db.readThreadSteps),
      searchThreads: lift((db) => db.searchThreads),
      indexNextThreadMessages: lift((db) => db.indexNextThreadMessages),
      isThreadSearchBehind: lift((db) => db.isThreadSearchBehind),
      takeUncheckedThreadSearchFile: lift((db) => db.takeUncheckedThreadSearchFile),
      cleanUpThreadSearch: lift((db) => db.cleanUpThreadSearch),
      rebuildThreadSearch: lift((db) => db.rebuildThreadSearch),
      addThreadMessage: lift((db) => db.addThreadMessage),
      getThreadMessage: lift((db) => db.getThreadMessage),
      listPendingThreadMessages: lift((db) => db.listPendingThreadMessages),
      listChatsWithPendingThreadMessages: lift((db) => db.listChatsWithPendingThreadMessages),
      noteStoppedThreadMessages: lift((db) => db.noteStoppedThreadMessages),
      countStoppedThreadMessages: lift((db) => db.countStoppedThreadMessages),
      listDeliveredThreadMessages: lift((db) => db.listDeliveredThreadMessages),
      claimThreadMessages: lift((db) => db.claimThreadMessages),
      cancelPendingThreadMessages: lift((db) => db.cancelPendingThreadMessages),
      saveDueReports: lift((db) => db.saveDueReports),
      whoStopped: lift((db) => db.whoStopped),
      listHeldBackThreads: lift((db) => db.listHeldBackThreads),
      stopThreads: lift((db) => db.stopThreads),
      listOpenQuestionsForPerson: lift((db) => db.listOpenQuestionsForPerson),
      handQuestionToPerson: lift((db) => db.handQuestionToPerson),
      answerQuestionAsPerson: lift((db) => db.answerQuestionAsPerson),
      listThreadMail: lift((db) => db.listThreadMail),
      getThreadMail: lift((db) => db.getThreadMail),
      takeChangedThreadMail: lift((db) => db.takeChangedThreadMail),
      takeChangedQuestions: lift((db) => db.takeChangedQuestions),
      listThreadMessages: lift((db) => db.listThreadMessages),
      askQuestion: lift((db) => db.askQuestion),
      getAskRefusal: lift((db) => db.getAskRefusal),
      getThreadQuestion: lift((db) => db.getThreadQuestion),
      listThreadQuestions: lift((db) => db.listThreadQuestions),
      listLostQuestions: lift((db) => db.listLostQuestions),
      getWorkspaceSend: lift((db) => db.getWorkspaceSend),
      listWorkspaceSends: lift((db) => db.listWorkspaceSends),
      beginWorkspaceSend: lift((db) => db.beginWorkspaceSend),
      askToSend: lift((db) => db.askToSend),
      updateWorkspaceSend: lift((db) => db.updateWorkspaceSend),
      settleWorkspaceSend: lift((db) => db.settleWorkspaceSend),
      recordPassageSend: lift((db) => db.recordPassageSend),
      listPassageSends: lift((db) => db.listPassageSends),
      noteTaggedDoc: lift((db) => db.noteTaggedDoc),
      listTaggedDocs: lift((db) => db.listTaggedDocs),
      getSpaceEdit: lift((db) => db.getSpaceEdit),
      getSpaceEditWork: lift((db) => db.getSpaceEditWork),
      listSpaceEdits: lift((db) => db.listSpaceEdits),
      beginSpaceEdit: lift((db) => db.beginSpaceEdit),
      askToEdit: lift((db) => db.askToEdit),
      noteSpaceEdit: lift((db) => db.noteSpaceEdit),
      updateSpaceEdit: lift((db) => db.updateSpaceEdit),
      settleSpaceEdit: lift((db) => db.settleSpaceEdit),
      notePrivateRead: lift((db) => db.notePrivateRead),
      inheritPrivateReads: lift((db) => db.inheritPrivateReads),
      listPrivateReads: lift((db) => db.listPrivateReads),
      sendThreadMessage: lift((db) => db.sendThreadMessage),
      listSentThreadMessages: lift((db) => db.listSentThreadMessages),
      refuseThreadMessages: lift((db) => db.refuseThreadMessages),
      listMessagesFromBelow: lift((db) => db.listMessagesFromBelow),
      listPausedTalks: lift((db) => db.listPausedTalks),
      releasePausedMessages: lift((db) => db.releasePausedMessages),
      listTypedMessages: lift((db) => db.listTypedMessages),
      listTypedTexts: lift((db) => db.listTypedTexts),
      notePersonSpoke: lift((db) => db.notePersonSpoke),
      holdAtLimit: lift((db) => db.holdAtLimit),
      isHeldByStop: lift((db) => db.isHeldByStop),
      isTreeAtLimit: lift((db) => db.isTreeAtLimit),
      answerQuestionAsThread: lift((db) => db.answerQuestionAsThread),
      decideTalk: lift((db) => db.decideTalk),
      createProject: lift((db) => db.createProject),
      getProject: lift((db) => db.getProject),
      listProjects: lift((db) => db.listProjects),
      updateProject: lift((db) => db.updateProject),
      archiveProject: lift((db) => db.archiveProject),
      attachCodebase: lift((db) => db.attachCodebase),
      getCodebase: lift((db) => db.getCodebase),
      listCodebases: lift((db) => db.listCodebases),
      updateCodebase: lift((db) => db.updateCodebase),
      moveCodebaseToProject: lift((db) => db.moveCodebaseToProject),
      detachCodebase: lift((db) => db.detachCodebase),
      setChatExecutionTarget: lift((db) => db.setChatExecutionTarget),
      setChatWorktree: lift((db) => db.setChatWorktree),
      recordChatPrivateFiles: lift((db) => db.recordChatPrivateFiles),
      listChatPrivateFiles: lift((db) => db.listChatPrivateFiles),
      recordCleanStart: lift((db) => db.recordCleanStart),
      getCleanStart: lift((db) => db.getCleanStart),
      getSettings: lift((db) => db.getSettings),
      updateSettings: lift((db) => db.updateSettings),
      holdRuns: lift((db) => db.holdRuns),
      releaseHeldRuns: lift((db) => db.releaseHeldRuns),
      listHeldRuns: lift((db) => db.listHeldRuns),
      getCutOffLimit: lift((db) => db.getCutOffLimit),
      forgetCutOffLimit: lift((db) => db.forgetCutOffLimit),
      listCutOffChats: lift((db) => db.listCutOffChats),
      deleteChat: lift((db) => db.deleteChat),
      appendUserMessage: lift((db) => db.appendUserMessage),
      getMessage: lift((db) => db.getMessage),
      listMessages: lift((db) => db.listMessages),
      startRun: lift((db) => db.startRun),
      getRun: lift((db) => db.getRun),
      listRuns: lift((db) => db.listRuns),
      listActiveRuns: lift((db) => db.listActiveRuns),
      listLatestRunStatusByChat: lift((db) => db.listLatestRunStatusByChat),
      listWorkedMsByChat: lift((db) => db.listWorkedMsByChat),
      getMadeWithTarget: lift((db) => db.getMadeWithTarget),
      transitionRun: lift((db) => db.transitionRun),
      finishRun: lift((db) => db.finishRun),
      updateRunPlan: lift((db) => db.updateRunPlan),
      updateRunTarget: lift((db) => db.updateRunTarget),
      updateRunSuspendedAt: lift((db) => db.updateRunSuspendedAt),
      bindRunProviderSession: lift((db) => db.bindRunProviderSession),
      appendMessageChunk: lift((db) => db.appendMessageChunk),
      getAssistantContentLength: lift((db) => db.getAssistantContentLength),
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
      getLibraryFileByChatPath: lift((db) => db.getLibraryFileByChatPath),
      findActiveLibraryFilesByRef: lift((db) => db.findActiveLibraryFilesByRef),
      listActiveRelativePathsEndingWith: lift((db) => db.listActiveRelativePathsEndingWith),
      listActiveLibraryFilesTouchedByRuns: lift((db) => db.listActiveLibraryFilesTouchedByRuns),
      listLibraryFiles: lift((db) => db.listLibraryFiles),
      moveLibraryFileToProject: lift((db) => db.moveLibraryFileToProject),
      recordLibraryFileVersion: lift((db) => db.recordLibraryFileVersion),
      getLibraryFileVersion: lift((db) => db.getLibraryFileVersion),
      listLibraryFileVersions: lift((db) => db.listLibraryFileVersions),
      listVersionsKeptForQuestions: lift((db) => db.listVersionsKeptForQuestions),
      deleteLibraryFileVersions: lift((db) => db.deleteLibraryFileVersions),
      deleteLibraryFile: lift((db) => db.deleteLibraryFile),
      purgeLibraryFile: lift((db) => db.purgeLibraryFile),
      indexLibraryFileContent: lift((db) => db.indexLibraryFileContent),
      listUnindexedLibraryFiles: lift((db) => db.listUnindexedLibraryFiles),
      searchLibraryFiles: lift((db) => db.searchLibraryFiles),
      recordPublishedCopy: lift((db) => db.recordPublishedCopy),
      listPublishedCopies: lift((db) => db.listPublishedCopies),
      claimPendingPublish: lift((db) => db.claimPendingPublish),
      forgetPendingPublish: lift((db) => db.forgetPendingPublish),
      recordCopiedFrom: lift((db) => db.recordCopiedFrom),
      getCopiedFrom: lift((db) => db.getCopiedFrom),
      listCopiedFrom: lift((db) => db.listCopiedFrom),
      recordEditedFile: lift((db) => db.recordEditedFile),
      listEditedFiles: lift((db) => db.listEditedFiles),
      hasOtherEditedDoc: lift((db) => db.hasOtherEditedDoc),
      listBoardRunRecords: lift((db) => db.listBoardRunRecords),
      listBoardRuns: lift((db) => db.listBoardRuns),
      forgetBoardRun: lift((db) => db.forgetBoardRun),
      listDocRuns: lift((db) => db.listDocRuns),
      listDocRunCalls: lift((db) => db.listDocRunCalls),
      listDocTraces: lift((db) => db.listDocTraces),
      closeDocRun: lift((db) => db.closeDocRun),
      noteDocRunUndone: lift((db) => db.noteDocRunUndone),
      recordLibraryCheckpoint: lift((db) => db.recordLibraryCheckpoint),
      listLibraryCheckpoints: lift((db) => db.listLibraryCheckpoints),
      countLibraryCheckpoints: lift((db) => db.countLibraryCheckpoints),
      getLibraryCheckpoint: lift((db) => db.getLibraryCheckpoint),
      getLibraryCheckpointPayload: lift((db) => db.getLibraryCheckpointPayload),
      pruneLibraryCheckpoints: lift((db) => db.pruneLibraryCheckpoints),
      recordTurnSnapshot: lift((db) => db.recordTurnSnapshot),
      completeTurnSnapshot: lift((db) => db.completeTurnSnapshot),
      getTurnSnapshot: lift((db) => db.getTurnSnapshot),
      listChatTurnSnapshots: lift((db) => db.listChatTurnSnapshots),
      markTurnSnapshotRestored: lift((db) => db.markTurnSnapshotRestored),
      getConnectionProjects: lift((db) => db.getConnectionProjects),
      setConnectionProjects: lift((db) => db.setConnectionProjects),
      listConnectionChoices: lift((db) => db.listConnectionChoices),
      setConnectionChoice: lift((db) => db.setConnectionChoice),
      listConnectionAllowances: lift((db) => db.listConnectionAllowances),
      allowConnectionTool: lift((db) => db.allowConnectionTool),
      recordConnectionActivity: lift((db) => db.recordConnectionActivity),
      finishConnectionActivity: lift((db) => db.finishConnectionActivity),
      listConnectionActivity: lift((db) => db.listConnectionActivity),
      pruneConnectionActivity: lift((db) => db.pruneConnectionActivity),
      clearConnectionActivity: lift((db) => db.clearConnectionActivity),
      listKnownConnectionIds: lift((db) => db.listKnownConnectionIds),
      removeConnection: lift((db) => db.removeConnection),
    };

    return service;
  });

export class StudioStore extends Context.Service<StudioStore, StudioStoreService>()(
  "@zeke/desktop/StudioStore",
) {
  static readonly layer = (options: StudioStoreLayerOptions) =>
    Layer.effect(StudioStore, makeStudioStore(options));
}

export type {
  ActivityCursor,
  ConnectionActivityCursor,
  FinishConnectionActivityInput,
  ListConnectionActivityOptions,
  HeldRun,
  EndedProviderLimit,
  SavedProviderLimit,
  PageThreadsOptions,
  ProjectOverview,
  ReadThreadMessage,
  ReadThreadMessagesOptions,
  ReceivedThreadMessage,
  TextPart,
  ThreadOverview,
  ThreadStep,
  ThreadSearchHit,
  ThreadSearchOptions,
  ThreadSearchResult,
  AddThreadMessageInput,
  AnswerQuestionInput,
  AnswerAsThreadInput,
  AnswerAsThreadResult,
  AskQuestionInput,
  AskQuestionResult,
  DecideTalkInput,
  RefusedThreadMessages,
  SendThreadMessageInput,
  SendThreadMessageResult,
  CancelThreadMessagesFilter,
  ClaimThreadMessagesLimit,
  CreateChildChatInput,
  CreateSeparateChatInput,
  CreateChildChatResult,
  DeleteChatResult,
  HandQuestionToPersonInput,
  ListThreadMessagesOptions,
  OpenQuestionsFilter,
  SettledRunMessages,
  ReparentChatResult,
  ThreadInMove,
  ThreadMove,
  PruneLibraryCheckpointsOptions,
  RecordLibraryCheckpointInput,
  RecordLibraryCheckpointResult,
  RecordTurnSnapshotInput,
  AttachCodebaseInput,
  DetachCodebaseResult,
  MoveCodebaseToProjectResult,
  UpdateCodebaseInput,
  AppendMessageChunkInput,
  AppendMessageChunkResult,
  AppendRunEventInput,
  AppendUserMessageInput,
  BoardRunRecord,
  BoardRunRows,
  BoardRunWrite,
  DocBlockTrace,
  DocCallTrace,
  DocRunRecord,
  DocRunRecords,
  DocRunUndone,
  DocRunWrite,
  ShownDocChanges,
  CommitLibraryFileWithVersionInput,
  CommitLibraryFileWithVersionResult,
  CreateApprovalInput,
  CreateChatInput,
  CreateProjectInput,
  DecideApprovalInput,
  FinalizeMessageOptions,
  FinishRunInput,
  FinishRunResult,
  IndexLibraryFileContentInput,
  ListApprovalsFilter,
  ListLibraryFilesOptions,
  MoveChatToProjectResult,
  RecordLibraryFileVersionInput,
  RecordCopiedFromInput,
  RecordPublishedCopyInput,
  RetireProviderSessionsFilter,
  SearchLibraryFilesOptions,
  StartRunInput,
  StartRunResult,
  StartupReconciliationReport,
  SeenTask,
  StopThreadsInput,
  StopThreadsResult,
  TransitionRunInput,
  UnindexedLibraryFileCursor,
  UnindexedLibraryFileEntry,
  UpdateChatInput,
  UpdateProjectInput,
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
  deleteStudioAccountDbFiles,
  hasStudioAccountDbFiles,
  studioAccountDbPrefix,
  studioAccountHash,
  studioDbFileName,
  studioDbPath,
  studioFolderName,
  studioScopeHash,
} from "./studioStoreFiles.ts";
export type { HeldBackThread } from "./studioReportOps.ts";
export { studioSchemaVersion } from "./studioMigrations.ts";
export type {
  StudioCheckpointEncoding,
  StudioCodingTurnSnapshot,
  StudioLibraryCheckpoint,
} from "./studioCheckpointOps.ts";
