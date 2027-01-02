import type { StudioChatDiffSummary, StudioChatFileDiff } from "@zeke/shared/studioDiff";
import type { StudioChatPrStatus } from "@zeke/shared/studioPrLoop";
import type { StudioSpaceEdit } from "@zeke/shared/studioSpaceEdits";
import type { StudioPassageSend } from "@zeke/shared/studioPassages";
import type { StudioWorkspaceSend } from "@zeke/shared/studioWorkspaceSends";
import {
  type RunnerProviderCapability,
  type RunnerSupervisorPhase,
  sameStudioScope,
  type StudioApproval,
  type StudioChat,
  type StudioHandoffPreview,
  type StudioRun,
  type StudioProvider,
  type StudioScope,
  type StudioSettings,
} from "@zeke/shared";
import { resolveStudioSettings, studioUntitledChatTitle } from "@zeke/shared/studioTitles";
import { Context, Deferred, Effect, Layer, Semaphore } from "effect";
import type {
  StudioAddConnectionToProjectRequest,
  StudioAllowConnectionToolRequest,
  StudioAnswer,
  StudioBoardRun,
  StudioAnswerQuestionRequest,
  StudioAnswerQuestionResult,
  StudioAnswerSendRequest,
  StudioSendPassageRequest,
  StudioAnswerSpaceEditRequest,
  StudioCancelRunRequest,
  StudioChangedEvent,
  StudioChatFolderRequest,
  StudioChatPage,
  StudioChatWorktreeInfo,
  StudioChatFileDiffRequest,
  StudioCommitChatChangesRequest,
  StudioCommitResult,
  StudioCreateChatPrRequest,
  StudioCreatePrResult,
  StudioMergeChatPrRequest,
  StudioTurnSnapshotSummary,
  StudioUndoChatTurnRequest,
  StudioUndoChatTurnResult,
  StudioPushResult,
  StudioDeleteChatOptions,
  StudioDeleteChatResult,
  StudioCreateChatRequest,
  StudioDecideApprovalRequest,
  StudioDecideTalkRequest,
  StudioDecideTalkResult,
  StudioLetFullAccessUseAppsRequest,
  StudioHandoffPreviewRequest,
  StudioInvalidatedEvent,
  StudioProviderActionRequest,
  StudioProviderActionResult,
  StudioRecoverRunRequest,
  StudioSetThreadConnectionRequest,
  StudioSnapshot,
  StudioStartRunRequest,
  StudioUpdateDraftRequest,
  StudioListBoardRunsRequest,
  StudioStopBoardRunsResult,
  StudioStopThreadRequest,
  StudioMoveThreadRequest,
  StudioMoveThreadResult,
  StudioStopThreadResult,
  StudioThreadConnections,
  StudioThreadConnectionsRequest,
} from "../../studioIpc.ts";
import { Accounts, SystemBrowser } from "../accounts/Accounts.ts";
import { type AllowedForThread, makeConnectionCalls } from "../connections/connectionCalls.ts";
import type { ConnectionPorts } from "../connections/connectionPorts.ts";
import { makeThreadConnections } from "../connections/threadConnections.ts";
import { Clipboard } from "../members/Members.ts";
import { ConnectionStore } from "../connections/ConnectionStore.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { RunnerSupervisor } from "./RunnerSupervisor.ts";
import { StudioStore, type StudioStoreError } from "./store/StudioStore.ts";
import { StudioDirectories } from "./StudioDirectories.ts";
import {
  clearStaleSignOutFencesOp,
  deleteStudioAccountDataOp,
  hasStudioAccountDataOp,
} from "./studioAccountCleanup.ts";
import { makeStudioAutoCodebases } from "./studioAutoCodebases.ts";
import { makeStudioCapabilities } from "./studioCapabilities.ts";
import {
  makeStudioCodebaseService,
  resolveGitBinary,
  type StudioCodebaseService,
} from "./studioCodebases.ts";
import type { StudioModelCacheStore } from "./studioCapabilityCache.ts";
import { makeStudioChatGit } from "./studioChatGit.ts";
import { makeStudioTurnSnapshots } from "./studioTurnSnapshots.ts";
import { makeStudioChatWorktree } from "./studioChatWorktree.ts";
import { makeStudioDispatcher } from "./studioDispatch.ts";
import {
  makeStudioMailbox,
  type StudioMailbox,
  type StudioMailboxDelays,
} from "./studioMailbox.ts";
import { makeStudioNamedPictures } from "./studioNamedPictures.ts";
import { makeStudioQuestionFeed } from "./studioQuestionFeed.ts";
import {
  makeStudioNewRepositories,
  type StudioNewRepositoryService,
} from "./studioNewRepositories.ts";
import { makeStudioQuestions } from "./studioQuestions.ts";
import { makeStudioLimitHolds } from "./studioLimitHolds.ts";
import {
  defaultProviderLimitTiming,
  type ProviderLimitTiming,
  StudioProviderLimits,
} from "./studioProviderLimits.ts";
import { repositoryName } from "./studioRepositories.ts";
import { makeStudioSendMessage } from "./studioSendMessage.ts";
import { makeStudioTalkFeed } from "./studioThreadTalks.ts";
import { makeCheckoutLeases } from "./studioWorktrees.ts";
import { keepThreadSearchUpToDate } from "./studioThreadSearchBackfill.ts";
import { refuseWritesOfReaders } from "./studioReaderDocuments.ts";
import { makeMoveThread } from "./studioMoveThread.ts";
import { makeStartThread } from "./studioStartThread.ts";
import { makeStopThreads } from "./studioStopThreads.ts";
import { makeStudioZekeTools } from "./studioZekeTools.ts";
import { StudioNotices, StudioSending } from "./StudioSending.ts";
import { makeSpaceDocViews } from "./studioSpaceDocViews.ts";
import { makeStudioSpaceEditing } from "./studioSpaceEditing.ts";
import { StudioSpaceWriting } from "./StudioSpaceWriting.ts";
import { StudioWorkspace } from "./StudioWorkspace.ts";
import { makeStudioPassageSending } from "./studioPassageSending.ts";
import { makeStudioWorkspaceSending } from "./studioWorkspaceSending.ts";
import { makeStudioFileCaptureController } from "./studioFileCapture.ts";
import { StudioStagedAttachmentTracker } from "./studioFileImport.ts";
import {
  makeStudioFileOperations,
  type StudioFileOperationsService,
} from "./studioFileOperations.ts";
import {
  type ExtractionWorkerFactory,
  makeNodeWorkerThreadFactory,
} from "./studioLibraryIndexer.ts";
import type { SheetsWorkerFactory } from "./studioSheetsEngine.ts";
import type { StudioSlidesPdfPrinter } from "./studioSlidesPdfExport.ts";
import type { StudioBoardPreviewRenderer } from "./studioBoardPreview.ts";
import type { StudioSlidesPreviewRenderer } from "./studioSlidesPreview.ts";
import { makeStudioRecoveryGate } from "./studioRecoveryGate.ts";
import { recoverInterruptedScopeStorage } from "./studioScopeRecovery.ts";
import { type FetchText, fetchTextFromWeb } from "./studioCliUpdates.ts";
import {
  type CheckedCliUpdates,
  type RunningSignIns,
  runScopedStudioProviderAction,
} from "./studioProviderActions.ts";
import {
  buildEmptyStudioSnapshot,
  buildPatchesInside,
  buildSingleChatSummary,
  formatStudioStoreError,
  isRecoveryStoreError,
  makeStudioProjection,
  runStoreAnswer as runStoreAnswerWithHandler,
  scopeKeyOf,
  studioDisabledAnswer,
  buildChatSummaryPatches,
} from "./studioProjection.ts";
import {
  archivedCountPatches,
  makeStudioOrganizeOps,
  type StudioOrganizeService,
} from "./studioOrganize.ts";
import { previewChatHandoff } from "./studioSessionHandoff.ts";
import { makeStudioTitleGenerator } from "./studioTitleGeneration.ts";
import { StudioRunScheduler } from "./studioScheduler.ts";
import {
  type DrainedShutdownEntries,
  makeStudioSupervisorEventHandler,
} from "./studioSupervisorEvents.ts";

/**
 * Main-process Agentic Studio orchestrator (`Effect 4`):
 * - Always derives the authoritative active `(accountId, workspaceId)` from
 *   Main's `Accounts` + `Workspaces` services (never trusts renderer scope IDs).
 * - Enforces concurrency limits via `StudioRunScheduler` (1 active run per
 *   chat, `maxRunningThreads` at once).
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
    readonly indexWorkerFactory?: ExtractionWorkerFactory;
    readonly sheetsWorkerFactory?: SheetsWorkerFactory;
    readonly slidesPdfPrinter?: StudioSlidesPdfPrinter;
    readonly slidesPreviewRenderer?: StudioSlidesPreviewRenderer;
    readonly boardPreviewRenderer?: StudioBoardPreviewRenderer;
    /** Tests pin `gh` (or `null` for none); the app looks one up. */
    readonly ghBinary?: string | null;
    /** Tests wait less for a provider's usage limit, and set the clock. */
    readonly providerLimitTiming?: ProviderLimitTiming;
    /** Tests answer for the vendors' version pages. */
    readonly fetchText?: FetchText;
    /** Tests wait less before a message wakes its thread. */
    readonly mailboxDelays?: StudioMailboxDelays;
    /** The person's connected apps; missing, no agent has any. */
    readonly connections?: ConnectionPorts;
  }
>()("@zeke/desktop/StudioConfig") {}

export interface StudioService
  extends
    StudioFileOperationsService,
    StudioOrganizeService,
    StudioCodebaseService,
    StudioNewRepositoryService {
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
    options?: StudioDeleteChatOptions,
  ) => Effect.Effect<StudioAnswer<StudioDeleteChatResult>>;
  readonly inspectChatWorktree: (
    request: StudioChatFolderRequest,
  ) => Effect.Effect<StudioAnswer<StudioChatWorktreeInfo>>;
  readonly openChatInTerminal: (
    request: StudioChatFolderRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly opened: boolean }>>;
  readonly openChatInEditor: (
    request: StudioChatFolderRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly openedIn: "editor" | "file_manager" }>>;
  readonly revealChatFolder: (
    request: StudioChatFolderRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly revealed: boolean }>>;
  readonly getChatDiffSummary: (
    request: StudioChatFolderRequest,
  ) => Effect.Effect<StudioAnswer<StudioChatDiffSummary>>;
  readonly getChatFileDiff: (
    request: StudioChatFileDiffRequest,
  ) => Effect.Effect<StudioAnswer<StudioChatFileDiff>>;
  readonly getChatPrStatus: (
    request: StudioChatFolderRequest,
  ) => Effect.Effect<StudioAnswer<StudioChatPrStatus>>;
  readonly commitChatChanges: (
    request: StudioCommitChatChangesRequest,
  ) => Effect.Effect<StudioAnswer<StudioCommitResult>>;
  readonly pushChatBranch: (
    request: StudioChatFolderRequest,
  ) => Effect.Effect<StudioAnswer<StudioPushResult>>;
  readonly createChatPr: (
    request: StudioCreateChatPrRequest,
  ) => Effect.Effect<StudioAnswer<StudioCreatePrResult>>;
  readonly mergeChatPr: (
    request: StudioMergeChatPrRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly merged: true }>>;
  readonly listChatTurnSnapshots: (
    request: StudioChatFolderRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioTurnSnapshotSummary>>>;
  readonly undoChatTurn: (
    request: StudioUndoChatTurnRequest,
  ) => Effect.Effect<StudioAnswer<StudioUndoChatTurnResult>>;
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
  /** Ends one run and nothing else, such as a message still in the queue. */
  readonly cancelRun: (
    request: StudioCancelRunRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly cancelled: boolean }>>;
  /** Stops a thread with everything inside it (`studioStopThreads.ts`). */
  readonly stopThread: (
    request: StudioStopThreadRequest,
  ) => Effect.Effect<StudioAnswer<StudioStopThreadResult>>;
  /** Moves a thread under another one, or out of its tree (`studioMoveThread.ts`). */
  readonly moveThread: (
    request: StudioMoveThreadRequest,
  ) => Effect.Effect<StudioAnswer<StudioMoveThreadResult>>;
  readonly stopBoardRuns: (
    request: StudioListBoardRunsRequest,
  ) => Effect.Effect<StudioAnswer<StudioStopBoardRunsResult>>;
  readonly decideApproval: (
    request: StudioDecideApprovalRequest,
  ) => Effect.Effect<StudioAnswer<StudioApproval>>;
  /** "Allow this for the thread", for an open question about a connected app's tool. */
  readonly allowConnectionToolForThread: (
    request: StudioAllowConnectionToolRequest,
  ) => Effect.Effect<StudioAnswer<AllowedForThread>>;
  readonly getThreadConnections: (
    request: StudioThreadConnectionsRequest,
  ) => Effect.Effect<StudioAnswer<StudioThreadConnections>>;
  readonly setThreadConnection: (
    request: StudioSetThreadConnectionRequest,
  ) => Effect.Effect<StudioAnswer<StudioThreadConnections | null>>;
  readonly addConnectionToProject: (
    request: StudioAddConnectionToProjectRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly added: true }>>;
  /**
   * The person's own yes to Full access covering their apps, which nothing else counts as, or that
   * yes taken back. Both count at once.
   */
  readonly letFullAccessUseApps: (
    request: StudioLetFullAccessUseAppsRequest,
  ) => Effect.Effect<StudioAnswer<StudioSettings>>;
  /**
   * To be called after a change to what a workspace keeps about connected apps: their projects,
   * the choices in a thread, the consent for Full access. It counts at once.
   */
  readonly connectionsChanged: (accountId: string) => Effect.Effect<void>;
  readonly recoverRun: (
    request: StudioRecoverRunRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  /** Lets a thread read messages that wait until the person is there (`mayWake`). */
  readonly continueWithMail: (
    request: StudioChatFolderRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly continued: true }>>;
  /** Whether two threads that went back and forth for long may go on writing to each other. */
  readonly decideTalk: (
    request: StudioDecideTalkRequest,
  ) => Effect.Effect<StudioAnswer<StudioDecideTalkResult>>;
  /** The person's answer to what a thread asked, or Skip. Only the first one counts. */
  readonly answerQuestion: (
    request: StudioAnswerQuestionRequest,
  ) => Effect.Effect<StudioAnswer<StudioAnswerQuestionResult>>;
  /** Sends a message an agent wants to send as the person, or declines it. */
  readonly answerSend: (
    request: StudioAnswerSendRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly send: StudioWorkspaceSend }>>;
  /** Sends one passage of a reply to a channel or direct message, as the person. */
  readonly sendPassage: (
    request: StudioSendPassageRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly send: StudioPassageSend }>>;
  readonly answerSpaceEdit: (
    request: StudioAnswerSpaceEditRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly edit: StudioSpaceEdit }>>;
  /** Lets a run that waits for its account's usage limit go now, at the person's word. */
  readonly tryHeldRunNow: (
    request: StudioCancelRunRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly tried: boolean }>>;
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
  /** Messages between threads, for the parts of Main that send them. */
  readonly mailbox: StudioMailbox;
  /**
   * Count of active, starting, and queued Studio tasks across supervisor and
   * scheduler, without those that wait for a usage limit and outlive a quit.
   */
  readonly activeRunCount: () => number;
  /**
   * Runs `work` in the active scope, opened, as every Studio call does;
   * refused when no workspace is selected or it is not `expectedScope`.
   * `work` must not call back into this service: it holds the scope lock.
   */
  readonly inActiveScope: <A>(
    expectedScope: StudioScope | undefined,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ) => Effect.Effect<StudioAnswer<A>>;
}

const chatDeleteKey = (scopeKey: string, chatId: string): string => `${scopeKey}:${chatId}`;
/** An agent reading a thread waits no longer than this for GitHub. */
const pullRequestReadTimeoutMillis = 5_000;
/** An agent that is given a report waits no longer than this for Git. */
const reportedFolderTimeoutMillis = 5_000;
const signInFirst = "Sign in and select a workspace to use Studio.";
const storageNeedsAttention = "Studio storage needs attention before opening.";
const filesNotCheckedNotice =
  "Studio could not check its files after the last start. Try again, or restart Zeke.";
const studioStoppedNotice = "Studio stopped after repeated errors.";

const makeStudio = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const connections = yield* ConnectionStore;
  const browser = yield* SystemBrowser;
  const signIns: RunningSignIns = new Map();
  const signingOut = new Set<StudioProvider>();
  const cliUpdates: CheckedCliUpdates = new Map();
  const clipboard = yield* Clipboard;
  const store = yield* StudioStore;
  const directories = yield* StudioDirectories;
  const supervisor = yield* RunnerSupervisor;
  const listener = yield* StudioListener;
  const config = yield* StudioConfig;
  const workspace = yield* StudioWorkspace;
  const sending = yield* StudioSending;
  const notices = yield* StudioNotices;
  const spaceWriting = yield* StudioSpaceWriting;
  const serviceScope = yield* Effect.scope;
  const mainContext = yield* Effect.context();
  const runPromise = Effect.runPromiseWith(mainContext);
  const runSync = Effect.runSyncWith(mainContext);
  const runFork = Effect.runForkWith(mainContext);

  const scopeSyncMutex = Semaphore.makeUnsafe(1);
  const limitTiming = config.providerLimitTiming ?? defaultProviderLimitTiming;
  // `capabilities` is made below, before any run can start.
  const providerLimits = new StudioProviderLimits(
    (provider) => capabilities.accountOf(provider),
    limitTiming,
  );
  const scheduler = new StudioRunScheduler(providerLimits);
  const stagedTracker = new StudioStagedAttachmentTracker();
  const knownOpenScopes = new Map<string, StudioScope>();
  const scopeNotices = new Map<string, string>();
  const deletingChatKeys = new Set<string>();
  const gitMutatingChatKeys = new Set<string>();
  const gitMutatingCheckoutKeys = new Set<string>();
  const deletingAccountIds = new Set<string>();
  const knownWorkspaceIdsByAccount = new Map<string, Set<string>>();
  const signingOutAccountIds = new Set<string>();
  const signingOutTokens = new Map<string, string>();

  const rememberWorkspaceId = (accountId: string, workspaceId: string) => {
    let set = knownWorkspaceIdsByAccount.get(accountId);
    if (set === undefined) {
      set = new Set();
      knownWorkspaceIdsByAccount.set(accountId, set);
    }
    set.add(workspaceId);
  };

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
    // Made below, before anything can be shown.
    heldMail: (scope) => mailbox.heldMail(scope),
    onSnapshot: (scope, { questionsForPerson, pausedTalks }) => {
      questionFeed.given(scope, questionsForPerson);
      talkFeed.given(scope, pausedTalks);
    },
    onPicturesFreed: (scope, fileIds) => fileCapture.freeOldVersions(scope, fileIds),
  });

  const questionFeed = makeStudioQuestionFeed({ store, projection });

  const talkFeed = makeStudioTalkFeed({
    store,
    projection,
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

  const recovery = makeStudioRecoveryGate({
    serviceScope,
    withScopeLock: (work) => scopeSyncMutex.withPermits(1)(work),
    onFailed: (scope) =>
      Effect.suspend(() => {
        scopeNotices.set(scopeKeyOf(scope), filesNotCheckedNotice);
        return projection.emitScopeInvalidated(scope, "reconciled");
      }),
  });

  const isScopeReady = (sKey: string) => knownOpenScopes.has(sKey) && !recovery.isHeldUp(sKey);

  const fileCapture = makeStudioFileCaptureController({
    store,
    directories,
    projection,
    serviceScope,
    stagedTracker,
    isScopeOpen: (sKey) => knownOpenScopes.has(sKey) && recovery.phaseOf(sKey) !== "failed",
    awaitRecovery: recovery.awaitFiles,
    isChatDeleting: (sKey, chatId) => deletingChatKeys.has(chatDeleteKey(sKey, chatId)),
    hasActiveRunForChat: (sKey, chatId) =>
      scheduler.activeMatching((entry) => entry.scopeKey === sKey && entry.chatId === chatId)
        .length > 0,
    awaitPendingAutoCodebases: (scope, chatId) =>
      autoCodebases.awaitPendingPromotion(scope, chatId),
    onVersionCommitted: (scope, file, version) => {
      fileOps.enqueueIndex(scope, file, version);
    },
  });

  const autoCodebases = makeStudioAutoCodebases({
    store,
    directories,
    projection,
    withChatFileLock: fileCapture.withChatFileLock,
    isScopeOpen: (sKey) => knownOpenScopes.has(sKey),
    isChatDeleting: (sKey, chatId) => deletingChatKeys.has(chatDeleteKey(sKey, chatId)),
  });

  // One lease per repository for `git worktree add/remove`, shared by runs and deletes.
  const checkoutLeases = makeCheckoutLeases();
  const chatWorktree = makeStudioChatWorktree({ store, directories, leases: checkoutLeases });
  const chatGit = makeStudioChatGit({
    gitFolderOfContext: chatWorktree.gitFolderOfContext,
    leases: checkoutLeases,
    ...(config.ghBinary !== undefined ? { ghBinary: config.ghBinary } : {}),
  });
  const turnSnapshots = makeStudioTurnSnapshots({
    store,
    directories,
    leases: checkoutLeases,
    readContext: chatWorktree.readContext,
    gitFolderOfContext: chatWorktree.gitFolderOfContext,
    onTurnSnapshotUpdated: (scope, chatId) =>
      projection.emitScopePatches(scope, [{ kind: "turn_snapshot_updated", chatId }]),
  });

  const dispatcher = makeStudioDispatcher({
    checkoutLeases,
    workingFolderOf: (scope, chatId) =>
      chatWorktree
        .readContext(scope, chatId)
        .pipe(
          Effect.flatMap((ctx) =>
            ctx === null ? Effect.succeed(null) : chatWorktree.workingFolderOfContext(ctx),
          ),
        ),
    autoCodebases,
    onCheckoutReady: (entry, workDir, isCancelled) =>
      turnSnapshots.captureTurnStart(entry.scope, entry.chatId, entry.runId, workDir, isCancelled),
    onStartupAborted: (runId) => {
      turnSnapshots.discardOpenTurn(runId);
    },
    store,
    workspace,
    spaceLost: (...lost) => spaceEditing.spaceLost(...lost),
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
    getProviderCapability: (provider, scope) =>
      capabilities.cached(scope).find((cap) => cap.provider === provider),
    hasLiveModels: (provider) => capabilities.hasLiveModels(provider),
    ensureRunnerCredentialsSynced: (provider) => capabilities.ensureRunnerSynced(provider),
    isProviderDisconnected: (provider, scope) => capabilities.isDisconnected(provider, scope),
    isProviderSigningOut: (provider) => signingOut.has(provider),
    // `fileOps` is made below, before anything can be asked.
    boardAsks: {
      admit: (scope, request) => fileOps.boardAsks.admit(scope, request),
      promptFor: (run, ask, words) => fileOps.boardAsks.promptFor(run, ask, words),
    },
    // Both start runs through this dispatcher, so they are made right after it.
    onPumped: Effect.suspend(() => limitHolds.pumped),
    limitHolds: {
      isPausedBeforeStart: (end) => limitHolds.isPausedBeforeStart(end),
      runEnded: (scope, detail) => limitHolds.runEnded(scope, detail),
      isPausedWork: (entry) => limitHolds.isPausedWork(entry),
      narrowedTarget: (entry) => limitHolds.narrowedTarget(entry),
    },
    mailbox: {
      takeFor: (entry) => mailbox.takeFor(entry),
      isWokenByAnswerAlone: (runId) => mailbox.isWokenByAnswerAlone(runId),
      handedOver: (runId) => mailbox.handedOver(runId),
      runEnded: (scope, ended) => mailbox.runEnded(scope, ended),
      threadStopped: (scope, chatId, runId) => mailbox.threadStopped(scope, chatId, runId),
      personSpoke: (scope, chatId) => mailbox.personSpoke(scope, chatId),
      personWentOn: (scope, chatId) => mailbox.personWentOn(scope, chatId),
      wakeWaiting: Effect.suspend(() => mailbox.wakeWaiting),
    },
  });

  /** Whether a commit, push or merge at work in the thread's folder keeps new runs out of it. */
  const isGitBusy = (scope: StudioScope, chatId: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (gitMutatingChatKeys.has(chatDeleteKey(scopeKeyOf(scope), chatId))) {
        return true;
      }
      if (gitMutatingCheckoutKeys.size === 0) {
        return false;
      }
      const ctx = yield* chatWorktree.readContext(scope, chatId);
      return (
        ctx !== null &&
        (ctx.chat.executionMode === "main" || ctx.chat.executionMode === "folder") &&
        ctx.codebase !== undefined &&
        gitMutatingCheckoutKeys.has(ctx.codebase.rootPath)
      );
    });

  const mailbox = makeStudioMailbox({
    store,
    scheduler,
    dispatcher,
    projection,
    supervisor,
    questions: questionFeed,
    talks: talkFeed,
    serviceScope,
    withScopeLock: (work) => scopeSyncMutex.withPermits(1)(work),
    isScopeOpen: (sKey) => knownOpenScopes.has(sKey),
    isScopeReady,
    isChatDeleting: (sKey, chatId) => deletingChatKeys.has(chatDeleteKey(sKey, chatId)),
    isGitBusy,
    folderOf: (scope, chatId) =>
      chatWorktree.readContext(scope, chatId).pipe(
        Effect.flatMap((ctx) =>
          ctx?.chat.executionMode === "worktree" && ctx.chat.worktreePath !== null
            ? chatWorktree.inspectWithContext(ctx).pipe(
                Effect.map((found) =>
                  found.ok && found.data.hasWorktree
                    ? {
                        repository:
                          ctx.codebase === undefined ? null : repositoryName(ctx.codebase),
                        branch: found.data.branch,
                        uncommitted: found.data.couldNotCheck ? null : found.data.modifiedCount,
                      }
                    : undefined,
                ),
              )
            : Effect.undefined,
        ),
        Effect.timeoutOrElse({
          duration: reportedFolderTimeoutMillis,
          orElse: () => Effect.succeed({ repository: null, branch: null, uncommitted: null }),
        }),
      ),
    // Made below, before any thread can be woken.
    goOnWithPaused: (scope, chatId) => limitHolds.goOnWithPaused(scope, chatId),
    ...(config.mailboxDelays !== undefined ? { delays: config.mailboxDelays } : {}),
  });

  const stopThreads = makeStopThreads({ store, dispatcher, mailbox, projection });

  /** The rows of threads that have another place now, already told to the open page. */
  const patchesOfMoved = (scope: StudioScope, chatIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const moved = yield* buildChatSummaryPatches(store, scope, chatIds);
      // Only the open page can be on its way with the old place; others take it from the rows.
      const open = moved.filter(
        (patch) => patch.kind === "chat_upserted" && patch.summary.chat.chatId === visibleChatId,
      );
      if (visibleChatId !== null) {
        yield* projection.emitChatPatchesOrInvalidate(scope, visibleChatId, open);
      }
      return moved;
    });
  const moveThread = makeMoveThread({
    store,
    mailbox,
    isChatDeleting: (scope, chatId) =>
      deletingChatKeys.has(chatDeleteKey(scopeKeyOf(scope), chatId)),
    showMoved: (scope, chatIds) =>
      patchesOfMoved(scope, chatIds).pipe(
        Effect.flatMap((moved) => projection.emitScopePatches(scope, moved)),
      ),
  });

  const questions = makeStudioQuestions({
    store,
    mailbox,
    feed: questionFeed,
    pictures: makeStudioNamedPictures({
      store,
      directories,
      takeWorkFile: fileCapture.takeWorkFile,
      workDirOf: dispatcher.workDirOf,
    }),
    directories,
    gitBinary: resolveGitBinary(),
    isChatDeleting: (scope, chatId) =>
      deletingChatKeys.has(chatDeleteKey(scopeKeyOf(scope), chatId)),
  });

  /** Of the scope and what is locked, for what agents do in the workspace as the person. */
  const asPerson = {
    store,
    workspace,
    notices,
    mailbox,
    feed: questionFeed,
    isWokenByAnswerAlone: mailbox.isWokenByAnswerAlone,
    serviceScope,
    withScopeLock: <A, E>(work: Effect.Effect<A, E>) => scopeSyncMutex.withPermits(1)(work),
    isScopeOpen: (scope: StudioScope) => knownOpenScopes.has(scopeKeyOf(scope)),
    isChatDeleting: (scope: StudioScope, chatId: string) =>
      deletingChatKeys.has(chatDeleteKey(scopeKeyOf(scope), chatId)),
  };
  const workspaceSending = makeStudioWorkspaceSending({
    ...asPerson,
    sending,
    changed: (scope, send) =>
      projection.emitChatPatchesOrInvalidate(scope, send.chatId, [
        { kind: "workspace_send_changed", chatId: send.chatId, send },
      ]),
  });
  const passageSending = makeStudioPassageSending({
    ...asPerson,
    sending,
    sent: (scope, send) =>
      projection.emitChatPatchesOrInvalidate(scope, send.chatId, [
        { kind: "passage_sent", chatId: send.chatId, send },
      ]),
  });
  const spaceDocViews = makeSpaceDocViews();
  const spaceEditing = makeStudioSpaceEditing({
    ...asPerson,
    writing: spaceWriting,
    views: spaceDocViews,
    changed: (scope, edit) =>
      projection.emitChatPatchesOrInvalidate(scope, edit.chatId, [
        { kind: "space_edit_changed", chatId: edit.chatId, edit },
      ]),
  });

  const messages = makeStudioSendMessage({
    store,
    mailbox,
    isChatDeleting: (scope, chatId) =>
      deletingChatKeys.has(chatDeleteKey(scopeKeyOf(scope), chatId)),
  });

  const limitHolds = makeStudioLimitHolds({
    store,
    scheduler,
    limits: providerLimits,
    dispatcher,
    supervisor,
    serviceScope,
    withScopeLock: (work) => scopeSyncMutex.withPermits(1)(work),
    isScopeOpen: (sKey) => knownOpenScopes.has(sKey),
    isChatDeleting: (sKey, chatId) => deletingChatKeys.has(chatDeleteKey(sKey, chatId)),
    wakeThread: (scope, chatId) => mailbox.lookAgain(scope, chatId),
    isKeptByStop: (scope, chatId) => mailbox.isKeptByStop(scope, chatId),
    timing: limitTiming,
  });
  supervisor.setIsPausedByLimit?.(limitHolds.isPaused, limitHolds.limitToSave);

  const clearStaleSignOutFences = (initialAccountsView: {
    readonly accounts: ReadonlyArray<{ readonly id: string; readonly status: string }>;
  }) =>
    clearStaleSignOutFencesOp({
      accounts,
      signingOutAccountIds,
      signingOutTokens,
      initialAccountsView,
    });

  /**
   * Always derives the authoritative active `(accountId, workspaceId)` directly
   * from Main's `Accounts` and `Workspaces` services — never from renderer input.
   */
  const resolveActiveScope: Effect.Effect<StudioScope | null> = Effect.gen(function* () {
    const initialAccountsView = yield* accounts.view;
    const accountsView = yield* clearStaleSignOutFences(initialAccountsView);
    const workspacesView = yield* workspaces.view;
    const selected = workspacesView.selected;
    if (
      selected === null ||
      signingOutAccountIds.has(selected.accountId) ||
      deletingAccountIds.has(selected.accountId)
    ) {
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

  /** Done, and replaced, whenever `resolveActiveScope` may answer something else. */
  let activeScopeChange = Deferred.makeUnsafe<void>();
  const activeScopeMayHaveChanged = Effect.sync(() => {
    const change = activeScopeChange;
    activeScopeChange = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(change, Effect.void);
  });

  /** The workspace whose `maxRunningThreads` the scheduler goes by. */
  let runningLimitScopeKey: string | null = null;

  const applyRunningLimit = (scope: StudioScope, settings: StudioSettings): Effect.Effect<void> =>
    Effect.suspend(() => {
      runningLimitScopeKey = scopeKeyOf(scope);
      scheduler.setMaxRunning(resolveStudioSettings(settings).maxRunningThreads);
      return dispatcher.pumpScheduler;
    });

  /**
   * Goes by the number of the workspace open in the window, for the runs of all
   * of them. With none open, the last one's number stays, or a lower one
   * (`lowerRunningLimitWithout`).
   */
  const followRunningLimit = (scope: StudioScope): Effect.Effect<void> =>
    Effect.suspend(() =>
      runningLimitScopeKey === scopeKeyOf(scope) || !sameStudioScope(currentScope, scope)
        ? Effect.void
        : store.getSettings(scope).pipe(
            Effect.flatMap((settings) => applyRunningLimit(scope, settings)),
            // Read again at the next call that needs this workspace.
            Effect.catch(() => Effect.void),
          ),
    );

  /**
   * Before the workspace whose number counts is closed. Its runs that end let those of other
   * workspaces start, before it is known which one comes next. So the lowest number of those
   * still open counts until then, if it is lower.
   */
  const lowerRunningLimitWithout = (closing: StudioScope): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (runningLimitScopeKey !== scopeKeyOf(closing)) return;
      const others = Array.from(knownOpenScopes.values()).filter(
        (scope) => !sameStudioScope(scope, closing),
      );
      yield* Effect.forEach(
        others,
        (scope) =>
          store.getSettings(scope).pipe(
            Effect.map((settings) =>
              scheduler.lowerMaxRunning(resolveStudioSettings(settings).maxRunningThreads),
            ),
            Effect.catch(() => Effect.void),
          ),
        { discard: true },
      );
    });

  /**
   * Checks the files of a scope just opened, beside everything else: the window
   * reads lists and threads meanwhile, and what `withActiveScope` runs waits.
   */
  const startRecovery = (scope: StudioScope, isWindowBehind: boolean): Effect.Effect<void> =>
    recovery.start(
      scope,
      recoverInterruptedScopeStorage(store, directories, scope, {
        stagedTracker,
        fileLock: fileCapture.fileLock,
      }),
      (report) =>
        Effect.gen(function* () {
          yield* fileOps.enqueueIndexBackfill(scope);
          // First, so messages that wait for these threads join what they go on with.
          yield* limitHolds.scopeOpened(scope);
          yield* mailbox.scopeOpened(scope);
          yield* Effect.forkIn(
            keepThreadSearchUpToDate({
              store,
              scope,
              // This very opening: one that comes after has its own.
              isScopeOpen: () => knownOpenScopes.get(scopeKeyOf(scope)) === scope,
              workerFactory: config.indexWorkerFactory ?? makeNodeWorkerThreadFactory(),
            }),
            serviceScope,
          );
          const hasQueuedRuns =
            scheduler.queuedMatching((entry) => entry.scopeKey === scopeKeyOf(scope)).length > 0;
          if (
            isWindowBehind ||
            hasQueuedRuns ||
            report.repairedFileIds.length > 0 ||
            report.recoveredOutputFileIds.length > 0
          ) {
            yield* projection.emitScopeInvalidated(scope, "reconciled");
          }
        }),
    );

  /** Must be called while holding `scopeSyncMutex` so open/close never races teardown. */
  const ensureScopeOpenLocked = (scope: StudioScope): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (signingOutAccountIds.has(scope.accountId) || deletingAccountIds.has(scope.accountId)) {
        return false;
      }
      rememberWorkspaceId(scope.accountId, scope.workspaceId);
      const sKey = scopeKeyOf(scope);
      if (knownOpenScopes.has(sKey)) {
        yield* recovery.finishLocked(scope);
        yield* followRunningLimit(scope);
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
      if (config.connections !== undefined) yield* config.connections.workspaces.opened(scope);
      // Before anything below can ask for work on the scope's files, which waits for it.
      yield* startRecovery(
        scope,
        opened.report.interruptedRunIds.length + opened.report.orphanedApprovalIds.length > 0,
      );
      yield* projection.scopeOpened(scope);
      yield* questionFeed.scopeOpened(scope);
      yield* followRunningLimit(scope);
      yield* talkFeed.scopeOpened(scope);
      return true;
    });

  const closeAndTeardownScope = (scope: StudioScope, reason: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const sKey = scopeKeyOf(scope);
      // First: the captures awaited below may be waiting for it.
      yield* recovery.stop(sKey);
      yield* lowerRunningLimitWithout(scope);
      yield* dispatcher.cancelMatchingRuns((entry) => entry.scopeKey === sKey, reason, false);
      if (connectionCalls !== undefined) yield* connectionCalls.closeScope(scope);
      yield* mailbox.dropUnstarted(scope);
      yield* fileOps.closeScopeWatchersAndAwait(sKey);
      yield* fileCapture.cancelScopeAndAwait(sKey);
      yield* fileOps.cancelScopeIndexAndAwait(sKey);
      yield* titleGenerator.cancelScopeAndAwait(sKey);
      stagedTracker.clearScope(sKey);
      autoCodebases.clearScopeNotes(sKey);
      knownOpenScopes.delete(sKey);
      scopeNotices.delete(sKey);
      if (runningLimitScopeKey === sKey) {
        // Its number is read again if this workspace is opened again.
        runningLimitScopeKey = null;
      }
      projection.resetScope(scope);
      questionFeed.scopeClosed(scope);
      talkFeed.scopeClosed(scope);
      limitHolds.scopeClosed(scope);
      if (config.connections !== undefined) yield* config.connections.workspaces.closing(scope);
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
      const initialAccountsView = yield* accounts.view;

      // Clear sign-out fence once the account is signed out or re-authenticated with a new token,
      // and inspect open scopes against the post-check `accountsView`.
      const accountsView = yield* clearStaleSignOutFences(initialAccountsView);
      const workspacesView = yield* workspaces.view;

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

  /**
   * Opens the scope `pick` answers and runs `work` in it, holding `scopeSyncMutex`.
   * Unless `isRead`, it first waits for the scope's recovery, without the mutex so
   * other calls go on, and picks again: the workspace may have changed meanwhile.
   */
  const runInScope = <A>(
    pick: Effect.Effect<StudioAnswer<StudioScope>>,
    isRead: boolean,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ): Effect.Effect<StudioAnswer<A>> =>
    Effect.gen(function* () {
      let hasWaited = false;
      while (true) {
        const attempt = yield* scopeSyncMutex.withPermits(1)(
          Effect.gen(function* () {
            const picked = yield* pick;
            if (!picked.ok) {
              return picked;
            }
            const scope = picked.data;
            const sKey = scopeKeyOf(scope);
            const needsAttention = () => ({
              ok: false as const,
              error: "storage_recovery_required" as const,
              message: scopeNotices.get(sKey) ?? storageNeedsAttention,
            });
            if (!(yield* ensureScopeOpenLocked(scope))) {
              return needsAttention();
            }
            const phase = recovery.phaseOf(sKey);
            if (isRead || phase === "ready") {
              return yield* work(scope);
            }
            if (phase === "failed" || phase === undefined) {
              if (hasWaited) {
                return needsAttention();
              }
              scopeNotices.delete(sKey);
              // The object that stands for this opening: `scope` is a new one with each call.
              yield* startRecovery(knownOpenScopes.get(sKey) ?? scope, true);
            }
            return { waitFor: scope };
          }),
        );
        if (!("waitFor" in attempt)) {
          return attempt;
        }
        yield* recovery.awaitFiles(attempt.waitFor);
        hasWaited = true;
      }
    });

  const runInActiveScope = <A>(
    expectedScope: StudioScope | undefined,
    isRead: boolean,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ): Effect.Effect<StudioAnswer<A>> =>
    Effect.suspend(() => {
      // What was asked for in one workspace is never done in the one chosen while it waited.
      let expected = expectedScope;
      const pick = Effect.gen(function* () {
        if (!config.enabled) {
          return studioDisabledAnswer();
        }
        const activeScope = yield* resolveActiveScope;
        if (activeScope === null) {
          return {
            ok: false as const,
            error: "not_signed_in" as const,
            message: signInFirst,
          };
        }
        if (expected !== undefined && !sameStudioScope(activeScope, expected)) {
          return {
            ok: false as const,
            error: "scope_mismatch" as const,
            message: "Active workspace changed. Please try again.",
          };
        }
        expected = activeScope;
        if (!sameStudioScope(currentScope, activeScope)) {
          currentScope = activeScope;
          visibleChatId = null;
        }
        return { ok: true as const, data: activeScope };
      });
      return runInScope(pick, isRead, work);
    });

  const withActiveScope = <A>(
    expectedScope: StudioScope | undefined,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ): Effect.Effect<StudioAnswer<A>> => runInActiveScope(expectedScope, false, work);

  /**
   * For work that only reads the database, and so need not wait for the scope's
   * files to be recovered. Anything that writes to the scope, opens a file or starts
   * work takes `withActiveScope`.
   */
  const readActiveScope = <A>(
    expectedScope: StudioScope | undefined,
    read: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ): Effect.Effect<StudioAnswer<A>> => runInActiveScope(expectedScope, true, read);

  /**
   * Runs `work` holding `scopeSyncMutex`, once the runs that waited in any open
   * scope are in the scheduler, as they are only after its recovery. For what ends
   * a tool's runs: one it can't see would start later. A scope whose recovery
   * failed is not waited for (`queueHeldRunsOf`). Ends at once with what `refuse`
   * answers, also when the active scope changes meanwhile.
   */
  const withWaitingRunsQueued = <A>(
    refuse: (activeScope: StudioScope | null) => A | null,
    work: Effect.Effect<A>,
  ): Effect.Effect<A> =>
    Effect.gen(function* () {
      while (true) {
        const attempt = yield* scopeSyncMutex.withPermits(1)(
          Effect.gen(function* () {
            // Closing stops every recovery, so the runs that wait would never be queued.
            if (serviceClosed) return yield* Effect.interrupt;
            // Taken before the scope is read, so no change after that is missed.
            const changed = activeScopeChange;
            const activeScope = config.enabled ? yield* resolveActiveScope : null;
            const refusal = config.enabled ? refuse(activeScope) : null;
            if (refusal !== null) return { done: refusal };
            if (activeScope !== null) yield* ensureScopeOpenLocked(activeScope);
            const scopes = Array.from(knownOpenScopes.values());
            const recovering = scopes.filter(
              (scope) => recovery.phaseOf(scopeKeyOf(scope)) === "recovering",
            );
            if (recovering.length > 0) return { recovering, changed };
            yield* Effect.forEach(scopes, recovery.finishLocked, { discard: true });
            // It needs the lock for that, so it gets it first.
            if (limitHolds.isQueueingPaused()) return { recovering, changed };
            return { done: yield* work };
          }),
        );
        if ("done" in attempt) return attempt.done;
        yield* Effect.raceFirst(
          Effect.forEach(attempt.recovering, recovery.awaitFiles, { discard: true }),
          Deferred.await(attempt.changed),
        );
        yield* Effect.yieldNow;
      }
    });

  /** The same for a scope whose recovery failed: a later try would take its runs up again. */
  const queueHeldRunsOf = (
    provider: StudioProvider,
    isMeant: (scopeKey: string) => boolean,
  ): Effect.Effect<void> =>
    Effect.forEach(
      Array.from(knownOpenScopes).filter(
        ([sKey]) => recovery.phaseOf(sKey) === "failed" && isMeant(sKey),
      ),
      ([, scope]) =>
        store.listHeldRuns(scope).pipe(
          Effect.orElseSucceed(() => []),
          Effect.flatMap((held) =>
            Effect.forEach(
              held.filter(({ run }) => run.target.provider === provider),
              ({ run }) => dispatcher.requeueRun(scope, run),
              { discard: true },
            ),
          ),
        ),
      { discard: true },
    );

  const stillWorking = {
    ok: false as const,
    error: "invalid_state" as const,
    message: "Studio is still working in this thread. Commit and push once the task finishes.",
  };

  const gitActionBusy = {
    ok: false as const,
    error: "invalid_state" as const,
    message: "A Git action is already running in this thread. Wait for it to finish and try again.",
  };

  /**
   * Reads a thread's context under `scopeSyncMutex`, then runs `run` after the
   * mutex is released, so `git` and `gh` never hold up other Studio calls.
   */
  const outsideScopeLock = <A>(
    request: { readonly chatId: string; readonly expectedScope?: StudioScope | undefined },
    run: (ctx: Parameters<typeof chatGit.diffSummary>[0]) => Effect.Effect<StudioAnswer<A>>,
  ): Effect.Effect<StudioAnswer<A>> =>
    Effect.gen(function* () {
      const ctxAnswer = yield* withActiveScope(request.expectedScope, (scope) => {
        if (deletingChatKeys.has(chatDeleteKey(scopeKeyOf(scope), request.chatId))) {
          return Effect.succeed({
            ok: false as const,
            error: "not_found" as const,
            message: "This thread is being deleted.",
          });
        }
        return chatWorktree
          .readContext(scope, request.chatId)
          .pipe(Effect.map((ctx) => ({ ok: true as const, data: ctx })));
      });
      if (!ctxAnswer.ok) {
        return ctxAnswer;
      }
      return yield* run(ctxAnswer.data);
    });

  const hasActiveRunForCheckout = (checkoutKey: string): boolean => {
    const matches = (entry: { readonly checkoutKey?: string }) => entry.checkoutKey === checkoutKey;
    return (
      scheduler.activeMatching(matches).length > 0 || scheduler.queuedMatching(matches).length > 0
    );
  };

  /**
   * Serializes mutating Git/PR actions (`commit`, `push`, `createPr`, `mergePr`)
   * against active/queued runs (both this thread AND any other thread sharing a
   * Main checkout), new `startRun` dispatches, and `deleteChat` while running
   * the slow `git`/`gh` commands outside `scopeSyncMutex`.
   */
  const withGitMutationLock = <A>(
    request: { readonly chatId: string; readonly expectedScope?: StudioScope | undefined },
    options: { readonly rejectWhileWorking: boolean },
    run: (ctx: Parameters<typeof chatGit.diffSummary>[0]) => Effect.Effect<StudioAnswer<A>>,
  ): Effect.Effect<StudioAnswer<A>> =>
    Effect.gen(function* () {
      const prepared = yield* withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          const key = chatDeleteKey(scopeKeyOf(scope), request.chatId);
          if (deletingChatKeys.has(key)) {
            return {
              ok: false as const,
              error: "not_found" as const,
              message: "This thread is being deleted.",
            };
          }
          const ctx = yield* chatWorktree.readContext(scope, request.chatId);
          const sharedCheckoutKey =
            ctx !== null && ctx.chat.executionMode === "main" && ctx.codebase !== undefined
              ? ctx.codebase.rootPath
              : null;
          if (
            options.rejectWhileWorking &&
            (hasActiveRunForChat(scope, request.chatId) ||
              (sharedCheckoutKey !== null && hasActiveRunForCheckout(sharedCheckoutKey)))
          ) {
            return stillWorking;
          }
          if (
            gitMutatingChatKeys.has(key) ||
            (sharedCheckoutKey !== null && gitMutatingCheckoutKeys.has(sharedCheckoutKey))
          ) {
            return gitActionBusy;
          }
          gitMutatingChatKeys.add(key);
          if (sharedCheckoutKey !== null) {
            gitMutatingCheckoutKeys.add(sharedCheckoutKey);
          }
          return { ok: true as const, data: { key, sharedCheckoutKey, ctx } };
        }),
      );
      if (!prepared.ok) {
        return prepared;
      }
      const { key, sharedCheckoutKey, ctx } = prepared.data;
      return yield* run(ctx).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            gitMutatingChatKeys.delete(key);
            if (sharedCheckoutKey !== null) {
              gitMutatingCheckoutKeys.delete(sharedCheckoutKey);
            }
          }).pipe(Effect.andThen(mailbox.wakeWaiting)),
        ),
      );
    });

  const fileOps = makeStudioFileOperations({
    enabled: config.enabled,
    store,
    directories,
    projection,
    stagedTracker,
    serviceScope,
    fileLock: fileCapture.fileLock,
    ...(config.indexWorkerFactory !== undefined
      ? { indexWorkerFactory: config.indexWorkerFactory }
      : {}),
    ...(config.sheetsWorkerFactory !== undefined
      ? { sheetsWorkerFactory: config.sheetsWorkerFactory }
      : {}),
    ...(config.slidesPdfPrinter !== undefined ? { slidesPdfPrinter: config.slidesPdfPrinter } : {}),
    ...(config.boardPreviewRenderer !== undefined
      ? { boardPreviewRenderer: config.boardPreviewRenderer }
      : {}),
    ...(config.slidesPreviewRenderer !== undefined
      ? { slidesPreviewRenderer: config.slidesPreviewRenderer }
      : {}),
    isScopeOpen: isScopeReady,
    runPromise,
    runFork: (effect) => {
      runFork(effect);
    },
    resolveActiveScope,
    withActiveScope,
    readActiveScope,
    recordScopeError,
  });
  supervisor.setDocumentOpHandler?.((args) =>
    refuseWritesOfReaders(store, args, fileOps.executeDocumentOpForRun(args)),
  );
  supervisor.setZekeToolHandler?.(
    makeStudioZekeTools({
      store,
      workspace,
      isWokenByAnswerAlone: mailbox.isWokenByAnswerAlone,
      questions: questions.tools,
      sendMessage: messages.sendMessage,
      sendChannelMessage: workspaceSending.sendChannelMessage,
      spaceEditing,
      spaceDocViews,
      deliveryOf: messages.deliveryOf,
      isScopeOpen: (scope) => config.enabled && knownOpenScopes.has(scopeKeyOf(scope)),
      pullRequestOf: (scope, chatId) =>
        chatWorktree.readContext(scope, chatId).pipe(
          Effect.flatMap(chatGit.prStatus),
          Effect.map((status) =>
            !status.ok ||
            status.data.unavailableReason === "no_git" ||
            status.data.unavailableReason === "no_gh" ||
            status.data.unavailableReason === "not_authenticated"
              ? undefined
              : status.data.pr,
          ),
          Effect.timeoutOrElse({
            duration: pullRequestReadTimeoutMillis,
            orElse: () => Effect.succeed(undefined),
          }),
        ),
      startThread: makeStartThread({
        store,
        chatWorktree,
        gitBinary: resolveGitBinary(),
        directories,
        capabilities: (scope) => capabilities.cached(scope),
        mayStart: mailbox.mayStart,
        startedOnItsOwn: mailbox.startedOnItsOwn,
        mailSaved: mailbox.saved,
        showThread: (scope, chatId) =>
          buildSingleChatSummary(store, scope, chatId).pipe(
            Effect.orElseSucceed(() => null),
            Effect.flatMap((summary) =>
              summary === null
                ? Effect.void
                : projection.emitScopePatches(scope, [{ kind: "chat_upserted", summary }]),
            ),
          ),
      }),
      stopThread: stopThreads.stopThread,
    }),
  );

  const connectionDeps =
    config.connections === undefined
      ? undefined
      : {
          ...config.connections,
          store,
          supervisor,
          isScopeOpen: (scope: StudioScope) =>
            config.enabled && knownOpenScopes.has(scopeKeyOf(scope)),
          isSignedIn: (accountId: string) =>
            accounts.view.pipe(
              Effect.map(
                (view) =>
                  !signingOutAccountIds.has(accountId) &&
                  view.accounts.some(
                    ({ id, status }) => id === accountId && status !== "signed-out",
                  ),
              ),
            ),
        };
  const connectionCalls =
    connectionDeps === undefined ? undefined : yield* makeConnectionCalls(connectionDeps);
  const threadConnections =
    connectionDeps === undefined || connectionCalls === undefined
      ? undefined
      : makeThreadConnections({
          ...connectionDeps,
          checks: connectionCalls.checks,
          changed: connectionCalls.changed,
        });
  supervisor.setConnectionHandler?.(connectionCalls);
  const noConnections = {
    ok: false as const,
    error: "not_found" as const,
    message: "There are no connected apps.",
  };

  const titleGenerator = makeStudioTitleGenerator({
    store,
    supervisor,
    projection,
    serviceScope,
    cachedCapabilities: (scope) => capabilities.cached(scope),
    isScopeOpen: (sKey) => knownOpenScopes.has(sKey),
    isChatDeleting: (sKey, chatId) => deletingChatKeys.has(chatDeleteKey(sKey, chatId)),
  });

  const hasActiveRunForChat = (scope: StudioScope, chatId: string): boolean => {
    const sKey = scopeKeyOf(scope);
    const matches = (entry: { readonly scopeKey: string; readonly chatId: string }) =>
      entry.scopeKey === sKey && entry.chatId === chatId;
    return (
      scheduler.activeMatching(matches).length > 0 || scheduler.queuedMatching(matches).length > 0
    );
  };

  const codebaseService = makeStudioCodebaseService({
    enabled: config.enabled,
    store,
    directories,
    projection,
    resolveActiveScope,
    withActiveScope,
    runStoreAnswer,
    hasActiveRunForChat,
  });

  const newRepositories = makeStudioNewRepositories({
    enabled: config.enabled,
    store,
    directories,
    projection,
    resolveActiveScope,
    withActiveScope,
    runStoreAnswer,
    ...(config.ghBinary !== undefined ? { ghBinary: config.ghBinary } : {}),
  });

  const organize = makeStudioOrganizeOps({
    store,
    projection,
    withActiveScope,
    readActiveScope,
    runStoreAnswer,
    fileLock: fileCapture.fileLock,
    hasActiveRunForChat,
    onChatReopened: (scope, chatId) =>
      mailbox
        .lookAgain(scope, chatId)
        .pipe(
          Effect.andThen(questionFeed.changed(scope)),
          Effect.andThen(talkFeed.changed(scope, [])),
        ),
    validatePickedStorageFolder: codebaseService.validatePickedStorageFolder,
    onSettingsSaved: applyRunningLimit,
    onProjectArchived: (scope, projectId) =>
      config.connections?.workspaces.projectGone?.(scope, projectId) ?? Effect.void,
  });

  const handleSupervisorEvent = makeStudioSupervisorEventHandler({
    store,
    scheduler,
    dispatcher,
    capabilities,
    fileCapture,
    titleGenerator,
    projection,
    knownOpenScopes,
    getCurrentScope: () => currentScope,
    getVisibleChatId: () => visibleChatId,
    scopeNoticeFor,
    turnSnapshots,
    autoCodebases,
    mailbox,
    questions: questionFeed,
    limitHolds,
    forkInBackground: (effect) => Effect.forkIn(effect, serviceScope).pipe(Effect.asVoid),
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
        queued: scheduler.releaseQueued(limitHolds.staysQueued),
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
      yield* Effect.forEach(Array.from(knownOpenScopes.keys()), recovery.stop, { discard: true });
      supervisor.setDocumentOpHandler?.(undefined);
      supervisor.setZekeToolHandler?.(undefined);
      supervisor.setConnectionHandler?.(undefined);
      if (connectionCalls !== undefined) yield* connectionCalls.close;
      unsubscribeSupervisor();
      fileOps.disposeIndexer();
      fileOps.disposeSheetsEngine();
      yield* fileOps.closeAllWatchersAndAwait();
      yield* Effect.promise(() => supervisorEventChain);
      dispatcher.cleanupAllRunInputs();
      yield* titleGenerator.cancelAllAndAwait();
      for (const sKey of Array.from(knownOpenScopes.keys())) {
        yield* fileCapture.cancelScopeAndAwait(sKey);
      }
    }),
  );

  yield* accounts.beforeSignOut((session) =>
    Effect.suspend(() => {
      signingOutAccountIds.add(session.accountId);
      signingOutTokens.set(session.accountId, session.token);
      return activeScopeMayHaveChanged.pipe(
        Effect.andThen(
          scopeSyncMutex.withPermits(1)(
            teardownAccountScopes(session.accountId, "account_signed_out"),
          ),
        ),
      );
    }),
  );
  const followScopeChange = activeScopeMayHaveChanged.pipe(
    Effect.andThen(Effect.forkIn(syncActiveScope, serviceScope)),
    Effect.asVoid,
  );
  yield* accounts.follow(followScopeChange);
  yield* workspaces.follow(followScopeChange);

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

  const cancelRun: StudioService["cancelRun"] = (request) =>
    Effect.gen(function* () {
      const initiated = yield* withActiveScope(request.expectedScope, (scope) =>
        dispatcher
          .initiateCancelRun(scope, request)
          .pipe(Effect.map((step) => ({ ok: true as const, data: { scope, step } }))),
      );
      if (!initiated.ok) {
        return initiated;
      }
      const { scope, step } = initiated.data;
      if (step.kind === "done") {
        return step.answer;
      }
      // Wait for startup (e.g. worktree creation / setup) to finish OUTSIDE `scopeSyncMutex`
      // so other Studio actions never stall behind Stop.
      return yield* dispatcher.finishCancelledStartingRun(scope, step.chatId, step.runId);
    });

  const stopThread: StudioService["stopThread"] = ({ chatId, expectedScope, ...aim }) =>
    withActiveScope(expectedScope, (scope) =>
      runStoreAnswer(
        scope,
        stopThreads
          .stop(scope, chatId, "person", aim)
          .pipe(Effect.map(({ stopped, stoppedInside }) => ({ stopped, stoppedInside }))),
      ),
    );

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
            scopeNotices.get(scopeKeyOf(activeScope)) ?? storageNeedsAttention,
          );
        }

        return yield* projection
          .buildSnapshot({
            scope: activeScope,
            capabilities: capabilities.cached(activeScope),
            runnerPhase,
            notice: scopeNoticeFor(activeScope, runnerPhase),
            runWaits: () => scheduler.runWaits(scopeKeyOf(activeScope)),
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
      readActiveScope(expectedScope, (scope) =>
        Effect.gen(function* () {
          const pageAnswer = yield* runStoreAnswer(scope, projection.loadChatPage(scope, chatId));
          if (!pageAnswer.ok) {
            return pageAnswer;
          }
          if (pageAnswer.data === null) {
            return {
              ok: false as const,
              error: "not_found" as const,
              message: "This thread was not found.",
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
              title: request?.title ?? studioUntitledChatTitle,
              ...(request?.lastTarget !== undefined ? { lastTarget: request.lastTarget } : {}),
              ...(request?.projectId !== undefined ? { projectId: request.projectId } : {}),
              ...(request?.codebaseId !== undefined ? { codebaseId: request.codebaseId } : {}),
              ...(request?.executionMode !== undefined
                ? { executionMode: request.executionMode }
                : {}),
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
            // It stays the visible chat while the window shows it, or its page would go stale once reopened.
            projection.clearHiddenDirty(scope, chatId);
            yield* projection.emitScopePatches(scope, [
              { kind: "chat_deleted", chatId, detachLibraryFiles: false },
              ...(yield* buildPatchesInside(store, scope, chatId)),
              ...(yield* archivedCountPatches(store, scope)),
            ]);
            yield* questionFeed.changed(scope);
            // Its tree may have asked there whether to keep going, and asks elsewhere now.
            yield* talkFeed.changed(scope, []);
            yield* mailbox.threadSettled(scope);
          }
          return updated;
        }),
      ),

    deleteChat: (chatId, expectedScope, options) =>
      Effect.gen(function* () {
        // Phase 1 (locked): fence new runs, cancel active/queued runs, and read chat + codebase context.
        const prepared = yield* withActiveScope(expectedScope, (scope) =>
          Effect.gen(function* () {
            const sKey = scopeKeyOf(scope);
            const delKey = chatDeleteKey(sKey, chatId);
            if (gitMutatingChatKeys.has(delKey)) {
              return gitActionBusy;
            }
            deletingChatKeys.add(delKey);
            const context = yield* chatWorktree.readContext(scope, chatId);
            yield* dispatcher.cancelMatchingRuns(
              (entry) => entry.scopeKey === sKey && entry.chatId === chatId,
              "chat_deleted",
              false,
            );
            // A thread that is kept after all still has what waited for it.
            yield* mailbox.dropUnstarted(scope, chatId);
            return {
              ok: true as const,
              data: { scope, sKey, delKey, context },
            };
          }),
        );
        if (!prepared.ok) {
          return prepared;
        }
        const { scope, sKey, delKey, context } = prepared.data;
        let isDeleted = false;
        /** The thread stays, so its dropped runs end and what waits for it may go on. */
        const keepChat = scopeSyncMutex.withPermits(1)(
          Effect.suspend(() =>
            knownOpenScopes.has(sKey)
              ? dispatcher
                  .endDroppedRuns(scope, chatId)
                  .pipe(Effect.andThen(mailbox.lookAgain(scope, chatId)))
              : Effect.void,
          ),
        );
        // Phase 2 (unlocked): run slow file-capture drain and optional Git worktree removal
        // outside `scopeSyncMutex` so Stop, approvals, and scope switches stay responsive.
        return yield* Effect.gen(function* () {
          const verifiedCapture = yield* fileCapture.drainAndVerifyBeforeDelete(scope, chatId);
          if (!verifiedCapture.ok) {
            return verifiedCapture;
          }
          // Only an explicit choice removes the worktree folder, before the thread
          // goes, so a failed removal leaves both in place to try again.
          const removedWorktree =
            options?.removeWorktree === true
              ? yield* chatWorktree.removeForDeleteWithContext(context)
              : false;
          if (options?.removeWorktree === true && !removedWorktree) {
            return {
              ok: false as const,
              error: "invalid_state" as const,
              message:
                "Could not remove this thread's worktree folder, so the thread was kept. Try again, or delete the thread only.",
            };
          }
          // Phase 3 (locked): finish the already-accepted deletion against its captured
          // `scope` even if the user switched workspaces during Phase 2, so an already
          // removed worktree never leaves a broken thread behind.
          return yield* runInScope(Effect.succeed({ ok: true as const, data: scope }), false, () =>
            Effect.gen(function* () {
              const deleted = yield* runStoreAnswer(scope, store.deleteChat(scope, chatId));
              if (!deleted.ok) {
                return deleted;
              }
              stagedTracker.clearChat(sKey, chatId);
              autoCodebases.clearChatNotes(scope, chatId);
              const trashedFolder = yield* directories
                .trashChatWorkDir(scope, chatId)
                .pipe(Effect.orElseSucceed(() => false));
              if (sameStudioScope(currentScope, scope) && visibleChatId === chatId) {
                visibleChatId = null;
              }
              projection.clearHiddenDirty(scope, chatId);
              if (sameStudioScope(currentScope, scope)) {
                // The threads that were inside it are top-level now, or inside another one.
                const moved = yield* patchesOfMoved(
                  scope,
                  deleted.data.movedChats.map((chat) => chat.chatId),
                );
                yield* projection.emitScopePatches(scope, [
                  { kind: "chat_deleted", chatId, detachLibraryFiles: true },
                  ...moved,
                  // A settled thread deleted from the drawer lowers the Settled count.
                  ...(yield* archivedCountPatches(store, scope)),
                ]);
              }
              yield* questionFeed.changed(scope);
              yield* mailbox.threadDeleted(scope, deleted.data.sentToIt);
              yield* mailbox.lookForAll(scope);
              return {
                ok: true as const,
                data: { deleted: true, trashedFolder, removedWorktree },
              };
            }),
          ).pipe(
            // The private turn snapshots go with the thread, outside `scopeSyncMutex`.
            Effect.tap((answer) =>
              answer.ok ? turnSnapshots.removeChatSnapshots(scope, chatId) : Effect.void,
            ),
          );
        }).pipe(
          Effect.tap((answer) =>
            Effect.sync(() => {
              isDeleted = answer.ok;
            }),
          ),
          Effect.ensuring(
            Effect.suspend(() => {
              deletingChatKeys.delete(delKey);
              return isDeleted ? Effect.void : keepChat;
            }),
          ),
        );
      }),

    inspectChatWorktree: (request) =>
      Effect.gen(function* () {
        const ctxAnswer = yield* withActiveScope(request.expectedScope, (scope) =>
          chatWorktree
            .readContext(scope, request.chatId)
            .pipe(Effect.map((ctx) => ({ ok: true as const, data: ctx }))),
        );
        if (!ctxAnswer.ok) {
          return ctxAnswer;
        }
        return yield* chatWorktree.inspectWithContext(ctxAnswer.data);
      }),

    openChatInTerminal: (request) =>
      Effect.gen(function* () {
        const ctxAnswer = yield* withActiveScope(request.expectedScope, (scope) =>
          chatWorktree
            .readContext(scope, request.chatId)
            .pipe(Effect.map((ctx) => ({ ok: true as const, data: ctx }))),
        );
        if (!ctxAnswer.ok) {
          return ctxAnswer;
        }
        return yield* chatWorktree.openInTerminalWithContext(ctxAnswer.data);
      }),

    openChatInEditor: (request) =>
      Effect.gen(function* () {
        const ctxAnswer = yield* withActiveScope(request.expectedScope, (scope) =>
          chatWorktree
            .readContext(scope, request.chatId)
            .pipe(Effect.map((ctx) => ({ ok: true as const, data: ctx }))),
        );
        if (!ctxAnswer.ok) {
          return ctxAnswer;
        }
        return yield* chatWorktree.openInEditorWithContext(ctxAnswer.data);
      }),

    revealChatFolder: (request) =>
      Effect.gen(function* () {
        const ctxAnswer = yield* withActiveScope(request.expectedScope, (scope) =>
          chatWorktree
            .readContext(scope, request.chatId)
            .pipe(Effect.map((ctx) => ({ ok: true as const, data: ctx }))),
        );
        if (!ctxAnswer.ok) {
          return ctxAnswer;
        }
        return yield* chatWorktree.revealWithContext(ctxAnswer.data);
      }),

    getChatDiffSummary: (request) => outsideScopeLock(request, chatGit.diffSummary),

    getChatFileDiff: (request) =>
      outsideScopeLock(request, (ctx) => chatGit.fileDiff(ctx, request.filePath)),

    getChatPrStatus: (request) => outsideScopeLock(request, chatGit.prStatus),

    commitChatChanges: (request) =>
      withGitMutationLock(request, { rejectWhileWorking: true }, (ctx) =>
        chatGit.commit(ctx, request),
      ),

    pushChatBranch: (request) =>
      withGitMutationLock(request, { rejectWhileWorking: true }, (ctx) => chatGit.push(ctx)),

    createChatPr: (request) =>
      withGitMutationLock(request, { rejectWhileWorking: true }, (ctx) =>
        chatGit.createPr(ctx, request),
      ),

    mergeChatPr: (request) =>
      withGitMutationLock(request, { rejectWhileWorking: false }, (ctx) =>
        chatGit.mergePr(ctx, request),
      ),

    listChatTurnSnapshots: (request) =>
      outsideScopeLock(request, (ctx) =>
        ctx === null
          ? Effect.succeed({
              ok: false as const,
              error: "not_found" as const,
              message: "This thread was not found.",
            })
          : turnSnapshots.listForChat(ctx.scope, ctx.chat.chatId).pipe(
              Effect.map((data) => ({ ok: true as const, data })),
              Effect.orElseSucceed(() => ({
                ok: false as const,
                error: "storage_error" as const,
                message: "Could not read this thread's turns.",
              })),
            ),
      ),

    undoChatTurn: (request) =>
      withGitMutationLock(request, { rejectWhileWorking: true }, (ctx) =>
        ctx === null
          ? Effect.succeed({
              ok: false as const,
              error: "not_found" as const,
              message: "This thread was not found.",
            })
          : turnSnapshots.undoTurn(ctx, request.runId, request.confirmed === true),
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
            if (knownOpenScopes.has(scopeKeyOf(activeScope))) {
              yield* followRunningLimit(activeScope);
            }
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
      withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          if (yield* isGitBusy(scope, request.chatId)) {
            return gitActionBusy;
          }
          return yield* dispatcher.startRun(scope, request);
        }),
      ),

    cancelRun,

    stopThread,
    moveThread: ({ chatId, parentChatId, expectedScope }) =>
      withActiveScope(expectedScope, (scope) =>
        runStoreAnswer(scope, moveThread(scope, chatId, parentChatId)).pipe(
          Effect.map((answer) => (answer.ok ? answer.data : answer)),
        ),
      ),

    stopBoardRuns: ({ fileId, expectedScope }) =>
      Effect.gen(function* () {
        const listed = yield* fileOps.publicApi.listBoardRuns({
          fileId,
          ...(expectedScope === undefined ? {} : { expectedScope }),
        });
        if (!listed.ok) return listed;
        const guard = expectedScope === undefined ? {} : { expectedScope };
        const working = listed.data.filter(({ isActive }) => isActive);
        // Each by the run that is listed: its chat may be at something else by now.
        const stopListed = ({ chatId, runId }: StudioBoardRun) =>
          stopThread({ chatId, seen: { runId, withInside: false }, ...guard });
        // Those that wait first: stopping one at work would let the next begin.
        const waiting = yield* Effect.forEach(
          working.filter(({ status }) => status === "queued"),
          (run) =>
            stopListed(run).pipe(
              Effect.flatMap((answer): Effect.Effect<StudioAnswer<unknown>> =>
                // Behind another task of its chat it is only taken back.
                answer.ok && !answer.data.stopped
                  ? cancelRun({ runId: run.runId, ...guard })
                  : Effect.succeed(answer),
              ),
            ),
        );
        const others = yield* Effect.forEach(
          working.filter(({ status }) => status !== "queued"),
          stopListed,
          { concurrency: "unbounded" },
        );
        const left = [...waiting, ...others].filter(({ ok }) => !ok).length;
        return { ok: true as const, data: { left } };
      }),

    decideApproval: (request) =>
      withActiveScope(request.expectedScope, (scope) => dispatcher.decideApproval(scope, request)),

    allowConnectionToolForThread: ({ expectedScope, ...input }) =>
      withActiveScope(expectedScope, (scope) =>
        connectionCalls === undefined
          ? Effect.succeed({
              ok: false as const,
              error: "not_found" as const,
              message: "This question is no longer open.",
            })
          : runStoreAnswer(scope, connectionCalls.allowForThread(scope, input)),
      ),

    getThreadConnections: ({ expectedScope, ...request }) =>
      readActiveScope(expectedScope, (scope) =>
        threadConnections === undefined
          ? Effect.succeed(noConnections)
          : threadConnections.read(scope, request),
      ),

    setThreadConnection: ({ expectedScope, ...choice }) =>
      withActiveScope(expectedScope, (scope) =>
        threadConnections === undefined
          ? Effect.succeed(noConnections)
          : threadConnections.choose(scope, choice),
      ),

    addConnectionToProject: ({ expectedScope, ...input }) =>
      withActiveScope(expectedScope, (scope) =>
        threadConnections === undefined
          ? Effect.succeed(noConnections)
          : threadConnections.addToProject(scope, input),
      ),

    letFullAccessUseApps: (request) =>
      Effect.gen(function* () {
        if (connectionCalls === undefined) return noConnections;
        const saved = yield* organize.saveFullAccessMayUseApps(request, connectionCalls.voidChecks);
        if (!saved.ok) return saved;
        const { scope, settings } = saved.data;
        // Only now, without the scope's lock: both may wait for the keychain.
        yield* request.mayUseApps
          ? connectionCalls.goAhead(scope)
          : connectionCalls.changed(scope.accountId);
        return { ok: true as const, data: settings };
      }),

    connectionsChanged: (accountId) => connectionCalls?.changed(accountId) ?? Effect.void,

    recoverRun: (request) =>
      withActiveScope(request.expectedScope, (scope) => dispatcher.recoverRun(scope, request)),

    continueWithMail: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        runStoreAnswer(scope, mailbox.personContinued(scope, request.chatId)).pipe(
          Effect.map((answer) => {
            if (!answer.ok) return answer;
            return answer.data
              ? { ok: true as const, data: { continued: true as const } }
              : {
                  ok: false as const,
                  error: "invalid_state" as const,
                  message: "Choose a model and send a message to go on.",
                };
          }),
        ),
      ),

    decideTalk: ({ expectedScope, ...input }) =>
      withActiveScope(expectedScope, (scope) =>
        runStoreAnswer(
          scope,
          mailbox.decideTalk(scope, input).pipe(Effect.map((decided) => ({ decided }))),
        ),
      ),

    answerQuestion: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        runStoreAnswer(scope, questions.answerAsPerson(scope, request)).pipe(
          Effect.map((answer) => (answer.ok ? answer.data : answer)),
        ),
      ),

    // Sending waits for the server, which must not hold up everything else in Studio.
    answerSend: ({ sendId, action, expectedScope }) =>
      Effect.gen(function* () {
        const active = yield* withActiveScope(expectedScope, (scope) =>
          Effect.succeed({ ok: true as const, data: scope }),
        );
        if (!active.ok) return active;
        const answer = yield* runStoreAnswer(
          active.data,
          workspaceSending.answerAsPerson(active.data, { sendId, action }),
        );
        return answer.ok ? answer.data : answer;
      }),

    // As `answerSend`, which holds nothing locked while the server is asked either.
    sendPassage: (request) =>
      Effect.gen(function* () {
        const active = yield* withActiveScope(request.expectedScope, (scope) =>
          Effect.succeed({ ok: true as const, data: scope }),
        );
        if (!active.ok) return active;
        const answer = yield* runStoreAnswer(
          active.data,
          passageSending.sendPassage(active.data, request),
        );
        return answer.ok ? answer.data : answer;
      }),

    // As `answerSend`.
    answerSpaceEdit: ({ editId, action, expectedScope }) =>
      Effect.gen(function* () {
        const active = yield* withActiveScope(expectedScope, (scope) =>
          Effect.succeed({ ok: true as const, data: scope }),
        );
        if (!active.ok) return active;
        const answer = yield* runStoreAnswer(
          active.data,
          spaceEditing.answerAsPerson(active.data, { editId, action }),
        );
        return answer.ok ? answer.data : answer;
      }),

    tryHeldRunNow: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          const isTried = yield* limitHolds.tryNow(scope, request.runId);
          return { ok: true as const, data: { tried: isTried } };
        }),
      ),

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
        withWaitingRunsQueued,
        queueHeldRunsOf,
        resolveActiveScope,
        ensureScopeOpenLocked,
        knownOpenScopes,
        store,
        capabilities,
        dispatcher,
        supervisor,
        browser,
        clipboard,
        signIns,
        signingOut,
        cliUpdates,
        fetchText: config.fetchText ?? fetchTextFromWeb,
      }),

    hasAccountData: (accountId) =>
      hasStudioAccountDataOp({
        enabled: config.enabled,
        accounts,
        workspaces,
        directories,
        store,
        rememberedWorkspaceIds: knownWorkspaceIdsByAccount.get(accountId),
        isDeletingAccount: (id) => deletingAccountIds.has(id),
        accountId,
      }),

    deleteAccountData: (accountId) =>
      scopeSyncMutex.withPermits(1)(
        deleteStudioAccountDataOp({
          enabled: config.enabled,
          accounts,
          workspaces,
          directories,
          store,
          rememberedWorkspaceIds: knownWorkspaceIdsByAccount.get(accountId),
          beginAccountDeletion: (id) => {
            deletingAccountIds.add(id);
          },
          endAccountDeletion: (id) => {
            deletingAccountIds.delete(id);
          },
          teardownAccountScopes,
          clearAccountCapabilities: capabilities.clearAccountState,
          connections,
          accountId,
        }),
      ),

    ...fileOps.publicApi,
    ...organize,
    ...codebaseService,
    ...newRepositories,
    mailbox: { send: mailbox.send, saved: mailbox.saved, deliveryOf: mailbox.deliveryOf },
    inActiveScope: withActiveScope,
    activeRunCount: () =>
      Math.max(supervisor.activeRunCount(), scheduler.countEndedByQuit(limitHolds.staysQueued)),
  };

  return service;
});

export class Studio extends Context.Service<Studio, StudioService>()("@zeke/desktop/Studio") {
  static readonly layer = Layer.effect(Studio, makeStudio);
}
