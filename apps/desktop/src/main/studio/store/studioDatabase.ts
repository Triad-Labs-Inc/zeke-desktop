import type { StudioScope } from "@zeke/shared";
import { DatabaseSync } from "node:sqlite";
import {
  type CreateApprovalInput,
  type DecideApprovalInput,
  type ListApprovalsFilter,
  makeApprovalOps,
  type RetireProviderSessionsFilter,
  type UpsertProviderSessionInput,
} from "./studioApprovalOps.ts";
import {
  type AppendUserMessageInput,
  type CreateChatInput,
  type DeleteChatResult,
  type FinalizeMessageOptions,
  makeChatOps,
  type MoveChatToProjectResult,
  type UpdateChatInput,
} from "./studioChatOps.ts";
import {
  type AttachCodebaseInput,
  type DetachCodebaseResult,
  makeCodebaseOps,
  type MoveCodebaseToProjectResult,
  type UpdateCodebaseInput,
} from "./studioCodebaseOps.ts";
import {
  type CreateProjectInput,
  makeProjectOps,
  type UpdateProjectInput,
} from "./studioProjectOps.ts";
import {
  type EndedProviderLimit,
  type HeldRun,
  makeHeldRunOps,
  type SavedProviderLimit,
} from "./studioHeldRunOps.ts";
import { makeSettingsOps } from "./studioSettingsOps.ts";
import {
  type CommitLibraryFileWithVersionInput,
  type CommitLibraryFileWithVersionResult,
  type IndexLibraryFileContentInput,
  type ListLibraryFilesOptions,
  makeLibraryOps,
  type RecordLibraryFileVersionInput,
  type SearchLibraryFilesOptions,
  type UnindexedLibraryFileCursor,
  type UnindexedLibraryFileEntry,
  type UpsertLibraryFileInput,
} from "./studioLibraryOps.ts";
import {
  studioExpectedSchema,
  studioExpectedSchemaAt,
  type StudioExpectedSchema,
  studioMigrations,
  studioSchemaVersion,
} from "./studioMigrations.ts";
import {
  makeCheckpointOps,
  type PruneLibraryCheckpointsOptions,
  type RecordLibraryCheckpointInput,
  type RecordLibraryCheckpointResult,
  type RecordTurnSnapshotInput,
} from "./studioCheckpointOps.ts";
import {
  type BoardRunRecord,
  type BoardRunRows,
  type BoardRunWrite,
  makeBoardRunOps,
} from "./studioBoardRunOps.ts";
import {
  type DocBlockTrace,
  type DocCallTrace,
  type DocRunRecord,
  type DocRunRecords,
  type DocRunUndone,
  type DocRunWrite,
  type ShownDocChanges,
  makeDocRunOps,
} from "./studioDocRunOps.ts";
import {
  type ConnectionActivityCursor,
  type FinishConnectionActivityInput,
  type ListConnectionActivityOptions,
  makeConnectionOps,
} from "./studioConnectionOps.ts";
import { makeCopiedFromOps, type RecordCopiedFromInput } from "./studioCopiedFromOps.ts";
import { makeEditedFileOps } from "./studioEditedFileOps.ts";
import { makePassageSendOps } from "./studioPassageSendOps.ts";
import { makePublishOps, type RecordPublishedCopyInput } from "./studioPublishOps.ts";
import { makeReconcileOps, type StartupReconciliationReport } from "./studioReconcile.ts";
import { makeReportOps } from "./studioReportOps.ts";
import { classifyStudioSqliteError, inStudioTransaction } from "./studioRows.ts";
import {
  type FinishRunInput,
  type FinishRunResult,
  makeRunOps,
  type StartRunInput,
  type StartRunResult,
  type TransitionRunInput,
} from "./studioRunOps.ts";
import {
  type AppendMessageChunkInput,
  type AppendMessageChunkResult,
  type AppendRunEventInput,
  makeRunStreamOps,
} from "./studioRunStreamOps.ts";
import {
  type AddThreadMessageInput,
  type AnswerQuestionInput,
  type CancelThreadMessagesFilter,
  type ClaimThreadMessagesLimit,
  type HandQuestionToPersonInput,
  type ListThreadMessagesOptions,
  type OpenQuestionsFilter,
  makeThreadMessageOps,
  type SettledRunMessages,
} from "./studioThreadMessageOps.ts";
import { makeThreadMailOps } from "./studioThreadMailOps.ts";
import {
  type AnswerAsThreadInput,
  type AnswerAsThreadResult,
  type AskQuestionInput,
  type AskQuestionResult,
  makeQuestionOps,
} from "./studioQuestionOps.ts";
import { makeSpaceEditOps } from "./studioSpaceEditOps.ts";
import { makeWorkspaceSendOps } from "./studioWorkspaceSendOps.ts";
import {
  type DecideTalkInput,
  makeThreadTalkOps,
  makeThreadTalkRules,
  type RefusedThreadMessages,
  type SendThreadMessageInput,
  type SendThreadMessageResult,
} from "./studioThreadTalkOps.ts";
import {
  type CreateChildChatInput,
  type CreateSeparateChatInput,
  type CreateChildChatResult,
  makeThreadOps,
  makeThreadTreeWrites,
  type ReparentChatResult,
  type ThreadInMove,
  type ThreadMove,
} from "./studioThreadOps.ts";
import {
  makeStopOps,
  type SeenTask,
  type StopThreadsInput,
  type StopThreadsResult,
} from "./studioStopOps.ts";
import { makeReadThreads } from "./studioThreadStates.ts";
import {
  type ActivityCursor,
  makeThreadReadOps,
  type PageThreadsOptions,
  type ProjectOverview,
  type ReadThreadMessage,
  type ReadThreadMessagesOptions,
  type ReceivedThreadMessage,
  type TextPart,
  type ThreadOverview,
  type ThreadStep,
} from "./studioThreadReadOps.ts";
import {
  makeThreadSearchOps,
  type ThreadSearchHit,
  type ThreadSearchOptions,
  type ThreadSearchResult,
} from "./studioThreadSearchOps.ts";
import { StudioStoreCorruptError, StudioStoreVersionError } from "./studioStoreErrors.ts";
import { backUpStudioDatabase } from "./studioBackups.ts";
import { prepareStudioDbFile, tightenStudioSideFiles } from "./studioStoreFiles.ts";
import { assertStudioScope } from "./studioValidation.ts";

/**
 * Synchronous, transactional SQLite engine for one `(accountId, workspaceId)`
 * Studio database. Opens, preflights non-destructively, runs forward-only
 * schema migrations, and composes focused domain operations.
 */

export type {
  ActivityCursor,
  ConnectionActivityCursor,
  FinishConnectionActivityInput,
  ListConnectionActivityOptions,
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
  CancelThreadMessagesFilter,
  ClaimThreadMessagesLimit,
  CreateChildChatInput,
  CreateSeparateChatInput,
  CreateChildChatResult,
  DecideTalkInput,
  DeleteChatResult,
  RefusedThreadMessages,
  SendThreadMessageInput,
  SendThreadMessageResult,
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
  HeldRun,
  EndedProviderLimit,
  SavedProviderLimit,
};

const readUserVersion = (database: DatabaseSync, dbPath: string): number => {
  const row = database.prepare("PRAGMA user_version").get();
  const version = row?.user_version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
    throw new StudioStoreCorruptError({ dbPath, reason: "invalid_user_version" });
  }
  return version;
};

const verifyQuickCheck = (database: DatabaseSync, dbPath: string): void => {
  const row = database.prepare("PRAGMA quick_check(1)").get();
  if (row?.quick_check !== "ok") {
    throw new StudioStoreCorruptError({ dbPath, reason: "quick_check_failed" });
  }
};

const verifySchema = (
  database: DatabaseSync,
  dbPath: string,
  expectedSchema: StudioExpectedSchema,
): void => {
  const existingTables = new Set(
    database
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((row) => (typeof row.name === "string" ? row.name : "")),
  );
  for (const tableName of Object.keys(expectedSchema)) {
    if (!existingTables.has(tableName)) {
      throw new StudioStoreCorruptError({ dbPath, reason: "missing_expected_tables" });
    }
  }
  for (const [tableName, expectedColumns] of Object.entries(expectedSchema)) {
    const existingColumns = new Set(
      database
        .prepare(`PRAGMA table_info("${tableName}")`)
        .all()
        .map((row) => (typeof row.name === "string" ? row.name : "")),
    );
    for (const columnName of expectedColumns) {
      if (!existingColumns.has(columnName)) {
        throw new StudioStoreCorruptError({ dbPath, reason: "missing_expected_columns" });
      }
    }
  }
};

const verifyForeignKeys = (database: DatabaseSync, dbPath: string): void => {
  if (database.prepare("PRAGMA foreign_key_check").all().length > 0) {
    throw new StudioStoreCorruptError({ dbPath, reason: "foreign_key_check_failed" });
  }
};

/**
 * Validates `user_version` and schema layout for both read-only preflight and
 * read-write open so foreign, damaged, or future-version files stay untouched.
 */
const assertSupportedLayout = (
  database: DatabaseSync,
  dbPath: string,
  options?: { readonly quickCheck?: boolean },
): number => {
  const foundVersion = readUserVersion(database, dbPath);
  if (foundVersion > studioSchemaVersion) {
    throw new StudioStoreVersionError({
      dbPath,
      foundVersion,
      supportedVersion: studioSchemaVersion,
    });
  }
  if (options?.quickCheck) {
    // Catches mid-file page corruption non-destructively before opening read-write.
    verifyQuickCheck(database, dbPath);
  }
  if (foundVersion === 0) {
    const countRow = database.prepare("SELECT count(*) AS count FROM sqlite_schema").get();
    if (typeof countRow?.count === "number" && countRow.count > 0) {
      throw new StudioStoreCorruptError({ dbPath, reason: "unknown_layout" });
    }
    return foundVersion;
  }
  verifySchema(database, dbPath, studioExpectedSchemaAt(foundVersion));
  if (options?.quickCheck) {
    verifyForeignKeys(database, dbPath);
  }
  return foundVersion;
};

/**
 * Inspects an existing non-empty database file in read-only mode so corrupt,
 * foreign (`user_version = 0` with existing tables), damaged v1, or
 * future-version WAL databases are never modified or checkpointed on disk.
 */
const preflightExistingDatabase = (dbPath: string): void => {
  const probe = new DatabaseSync(dbPath, { readOnly: true });
  try {
    probe.exec("PRAGMA busy_timeout = 5000;");
    assertSupportedLayout(probe, dbPath, { quickCheck: true });
  } finally {
    if (probe.isOpen) {
      probe.close();
    }
  }
};

export interface OpenStudioDatabaseOptions {
  /**
   * Defaults to `"FULL"` (with `checkpoint_fullfsync = ON`) for crash durability.
   * Test helpers may pass `"OFF"` so multi-hundred-transaction suites do not
   * wait on per-commit disk syncs; production always leaves this unset.
   */
  readonly synchronous?: "FULL" | "OFF" | undefined;
  /** See `StudioStoreService.onThreadLimitsChanged`. */
  readonly onThreadLimitsChanged?: () => void;
}

export type StudioDatabase = ReturnType<typeof openStudioDatabase>;

/**
 * Opens an authoritative local Studio SQLite database. Never deletes, renames,
 * or overwrites a corrupt or future-schema database file.
 */
export const openStudioDatabase = (
  storageRoot: string,
  scope: StudioScope,
  options?: OpenStudioDatabaseOptions,
) => {
  assertStudioScope(scope);
  const { dbPath, existingSize } = prepareStudioDbFile(storageRoot, scope);
  let db: DatabaseSync | undefined;

  try {
    if (existingSize > 0) {
      preflightExistingDatabase(dbPath);
    }

    const opened = new DatabaseSync(dbPath);
    db = opened;
    opened.exec("PRAGMA busy_timeout = 5000;");

    const foundVersion = assertSupportedLayout(opened, dbPath);

    opened.exec("PRAGMA journal_mode = WAL;");
    if (options?.synchronous === "OFF") {
      opened.exec("PRAGMA synchronous = OFF;");
      opened.exec("PRAGMA checkpoint_fullfsync = OFF;");
    } else {
      opened.exec("PRAGMA synchronous = FULL;");
      opened.exec("PRAGMA checkpoint_fullfsync = ON;");
    }

    if (foundVersion < studioSchemaVersion) {
      // Disable foreign-key actions only across schema migrations (e.g. table rebuilds
      // in v9) and verify every reference before turning `foreign_keys` back on.
      opened.exec("PRAGMA foreign_keys = OFF;");
      try {
        for (let version = foundVersion; version < studioSchemaVersion; version += 1) {
          const migrate = studioMigrations[version];
          if (migrate === undefined) {
            throw new StudioStoreCorruptError({ dbPath, reason: "missing_migration" });
          }
          const nextVersion = version + 1;
          inStudioTransaction(opened, () => {
            const currentVersion = readUserVersion(opened, dbPath);
            if (currentVersion > studioSchemaVersion) {
              throw new StudioStoreVersionError({
                dbPath,
                foundVersion: currentVersion,
                supportedVersion: studioSchemaVersion,
              });
            }
            if (currentVersion >= nextVersion) {
              return;
            }
            migrate(opened, dbPath);
            verifyForeignKeys(opened, dbPath);
            opened.exec(`PRAGMA user_version = ${nextVersion};`);
          });
        }
      } finally {
        opened.exec("PRAGMA foreign_keys = ON;");
      }
    } else {
      opened.exec("PRAGMA foreign_keys = ON;");
    }

    verifySchema(opened, dbPath, studioExpectedSchema);
    tightenStudioSideFiles(dbPath);

    const database = opened;
    const runOp = <A>(operation: string, work: () => A): A => {
      try {
        return work();
      } catch (error) {
        throw classifyStudioSqliteError(dbPath, operation, error);
      }
    };

    const streamingMessageLengths = new Map<string, number>();
    const onThreadLimitsChanged = () => options?.onThreadLimitsChanged?.();
    const codebase = makeCodebaseOps({ db: database, dbPath, runOp });
    const talkRules = makeThreadTalkRules({ db: database, dbPath });
    const threadMessages = makeThreadMessageOps({ db: database, dbPath, runOp, talks: talkRules });
    const threadMail = makeThreadMailOps({ db: database, dbPath, runOp });
    const threadTalks = makeThreadTalkOps({
      db: database,
      dbPath,
      runOp,
      rules: talkRules,
      addThreadMessageInTx: threadMessages.helpers.addThreadMessageInTx,
      askAgainFor: threadMessages.helpers.askAgainFor,
    });
    const threadTree = makeThreadTreeWrites({ db: database, dbPath });
    const readThreads = makeReadThreads({ db: database, dbPath });
    const reports = makeReportOps({
      db: database,
      dbPath,
      runOp,
      readThreads,
      addReportInTx: threadMessages.helpers.addReportInTx,
      noteAwaitedInTx: talkRules.noteAwaitedInTx,
    });
    const chat = makeChatOps({
      db: database,
      dbPath,
      runOp,
      streamingMessageLengths,
      getCodebase: codebase.helpers.getCodebase,
      promoteChildrenInTx: threadTree.promoteChildrenInTx,
      keepTreeCountInTx: talkRules.keepTreeCountInTx,
      keepTalksOfDeletedInTx: threadTalks.helpers.keepTalksOfDeletedInTx,
      handQuestionsToPersonInTx: threadMessages.helpers.handQuestionsToPersonInTx,
      settleQuestionsOfDeletedInTx: threadMessages.helpers.settleQuestionsOfDeletedInTx,
      reportDeletedInTx: reports.helpers.reportDeletedInTx,
      saveDueReportsInTx: reports.helpers.saveDueReportsInTx,
      onThreadLimitsChanged,
    });
    const connections = makeConnectionOps({
      db: database,
      dbPath,
      runOp,
      hasChat: chat.helpers.hasChat,
    });
    const reconcile = makeReconcileOps({
      db: database,
      dbPath,
      runOp,
      readChunksText: chat.helpers.readChunksText,
      settleEndedRunsInTx: threadMessages.helpers.settleEndedRunsInTx,
      saveAllDueReportsInTx: reports.helpers.saveAllDueReportsInTx,
      reconcileConnectionActivityInTx: connections.helpers.reconcileActivityInTx,
    });
    const boardRuns = makeBoardRunOps({ db: database, dbPath, runOp });
    const docRuns = makeDocRunOps({ db: database, dbPath, runOp });
    const run = makeRunOps({
      db: database,
      dbPath,
      runOp,
      getChat: chat.helpers.getChat,
      getMessage: chat.helpers.getMessage,
      nextMessageSeq: chat.helpers.nextMessageSeq,
      joinBoardInTx: boardRuns.helpers.joinBoardInTx,
      saveDueReportsInTx: reports.helpers.saveDueReportsInTx,
      moveHeldBackInTx: reports.helpers.moveHeldBackInTx,
      settleRunInTx: threadMessages.helpers.settleRunInTx,
      closePassedQuestionsInTx: threadMessages.helpers.closePassedQuestionsInTx,
      noteRunStartedInTx: talkRules.noteRunStartedInTx,
      personSpokeInTx: talkRules.personSpokeInTx,
      handQuestionsToPersonInTx: threadMessages.helpers.handQuestionsToPersonInTx,
      finalizeAssistantMessageInTx: chat.helpers.finalizeAssistantMessageInTx,
      onThreadLimitsChanged,
    });
    const threads = makeThreadOps({
      db: database,
      dbPath,
      runOp,
      readThreads,
      getChat: chat.helpers.getChat,
      noteToldInTx: reports.helpers.noteToldInTx,
      isActiveProject: chat.helpers.isActiveProject,
      insertChatInTx: chat.helpers.insertChatInTx,
      runSummaryOf: run.helpers.runSummaryOf,
      addThreadMessageInTx: threadMessages.helpers.addThreadMessageInTx,
      handQuestionsToPersonInTx: threadMessages.helpers.handQuestionsToPersonInTx,
      placeInTx: threadTree.placeInTx,
      keepTreeCountInTx: talkRules.keepTreeCountInTx,
      takeOverStopInTx: talkRules.takeOverStopInTx,
      separateStartStateInTx: talkRules.separateStartStateInTx,
      noteSeparateStartInTx: talkRules.noteSeparateStartInTx,
      saveDueReportsInTx: reports.helpers.saveDueReportsInTx,
      takeHeldBackAlongInTx: reports.helpers.takeHeldBackAlongInTx,
      inheritPrivateFilesInTx: codebase.helpers.inheritPrivateFilesInTx,
      onThreadLimitsChanged,
    });
    const stops = makeStopOps({
      db: database,
      dbPath,
      runOp,
      readThreads,
      getChat: chat.helpers.getChat,
      cancelToChatsInTx: threadMessages.helpers.cancelToChatsInTx,
      noteWorkStoppedInTx: talkRules.noteWorkStoppedInTx,
      recordStoppedRunInTx: run.helpers.recordStoppedRunInTx,
      forgetAwaitedInTx: reports.helpers.forgetAwaitedInTx,
      isHeldBackInTx: reports.helpers.isHeldBackInTx,
      holdReportBackInTx: reports.helpers.holdReportBackInTx,
      saveDueReportsInTx: reports.helpers.saveDueReportsInTx,
    });
    const threadReads = makeThreadReadOps({ db: database, dbPath, runOp });
    const threadSearch = makeThreadSearchOps({ db: database, dbPath, runOp });
    const questions = makeQuestionOps({
      db: database,
      dbPath,
      runOp,
      addThreadMessageInTx: threadMessages.helpers.addThreadMessageInTx,
      askPersonInsteadInTx: threadMessages.helpers.askPersonInsteadInTx,
      talks: talkRules,
    });
    const workspaceSends = makeWorkspaceSendOps({
      db: database,
      dbPath,
      runOp,
      askQuestionInTx: questions.helpers.askQuestionInTx,
      addThreadMessageInTx: threadMessages.helpers.addThreadMessageInTx,
    });
    const passageSends = makePassageSendOps({ db: database, dbPath, runOp });
    const spaceEdits = makeSpaceEditOps({
      db: database,
      dbPath,
      runOp,
      askQuestionInTx: questions.helpers.askQuestionInTx,
      addThreadMessageInTx: threadMessages.helpers.addThreadMessageInTx,
    });
    const runStream = makeRunStreamOps({
      db: database,
      dbPath,
      runOp,
      getRun: run.helpers.getRun,
      runSummaryOf: run.helpers.runSummaryOf,
      getMessage: chat.helpers.getMessage,
      readChunksText: chat.helpers.readChunksText,
      streamingMessageLengths,
      nextMessageSeq: chat.helpers.nextMessageSeq,
    });
    const approval = makeApprovalOps({
      db: database,
      dbPath,
      runOp,
      hasChat: chat.helpers.hasChat,
      runSummaryOf: run.helpers.runSummaryOf,
    });
    const library = makeLibraryOps({
      db: database,
      dbPath,
      runOp,
      runSummaryOf: run.helpers.runSummaryOf,
      writeBoardRunsInTx: boardRuns.helpers.writeBoardRunsInTx,
      putBoardRunsBackInTx: boardRuns.helpers.putBoardRunsBackInTx,
      writeDocRunInTx: docRuns.helpers.writeDocRunInTx,
    });
    const publish = makePublishOps({ db: database, dbPath, runOp });
    const copiedFrom = makeCopiedFromOps({ db: database, dbPath, runOp });
    const editedFiles = makeEditedFileOps({ db: database, dbPath, runOp });
    const checkpoints = makeCheckpointOps({ db: database, dbPath, runOp });
    const project = makeProjectOps({ db: database, dbPath, runOp });
    const settings = makeSettingsOps({ db: database, runOp });
    const heldRuns = makeHeldRunOps({ db: database, dbPath, runOp });

    return {
      dbPath,
      isOpen: () => database.isOpen,
      close: () => {
        streamingMessageLengths.clear();
        threadSearch.closeThreadSearch();
        if (database.isOpen) {
          database.close();
        }
      },
      checkpoint: () =>
        runOp("checkpoint", () => {
          if (!database.isOpen) {
            return;
          }
          database.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        }),
      backUp: (now: Date) =>
        backUpStudioDatabase({
          db: database,
          storageRoot,
          scope,
          now,
          verify: (copy) => {
            assertSupportedLayout(copy, dbPath, { quickCheck: true });
          },
        }),
      ...reconcile,
      ...chat.ops,
      ...run.ops,
      ...threads,
      ...threadMessages.ops,
      ...reports.ops,
      ...stops,
      ...threadReads,
      ...threadSearch.ops,
      ...questions.ops,
      ...workspaceSends,
      ...passageSends,
      ...spaceEdits,
      ...threadMail,
      ...threadTalks.ops,
      ...runStream,
      ...approval,
      ...library,
      ...publish,
      ...boardRuns.ops,
      ...docRuns.ops,
      ...copiedFrom,
      ...editedFiles,
      ...checkpoints,
      ...project,
      ...codebase.ops,
      ...settings,
      ...heldRuns,
      ...connections.ops,
    };
  } catch (error) {
    if (db !== undefined && db.isOpen) {
      try {
        db.close();
      } catch {
        // Keep the original error.
      }
    }
    throw classifyStudioSqliteError(dbPath, "open", error);
  }
};
