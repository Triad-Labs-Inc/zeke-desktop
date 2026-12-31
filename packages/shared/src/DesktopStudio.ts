import { Effect, Schema } from "effect";
import { studioBoardJobIds } from "./studioBoardJobs.ts";
import { isStudioPrivateFilePath, studioMaxPrivateFiles } from "./studioPrivateFiles.ts";
import { isUtcInstantText } from "./utcInstants.ts";
import {
  studioActivityKinds,
  studioActivityStatuses,
  studioApprovalDecisions,
  studioApprovalKinds,
  studioApprovalStatuses,
  studioChatAccessModes,
  studioChatCreators,
  studioChatStatuses,
  studioCodebaseDefaultModes,
  studioCodebaseOrigins,
  studioCodebaseSetupCommandMaxLength,
  studioExecutionModes,
  studioHandoffReceiptKinds,
  studioLibraryFileFilters,
  studioLibraryFileOrigins,
  studioMessageRoles,
  studioPermissionModes,
  studioPlanStepStatuses,
  studioProviderHealthStatuses,
  studioProviders,
  studioProviderSessionStatuses,
  studioReasoningEfforts,
  studioRunOrigins,
  studioRunStatuses,
  studioProjectTintCount,
  studioTerminalRunStatuses,
  studioThreadMessageKinds,
  studioThreadMessageStateReasons,
  studioThreadMessageStates,
  studioTitleSources,
  topLevelStudioChatPlace,
} from "./studioState.ts";
import { studioMaxRunningThreadsRange } from "./studioTitles.ts";

/**
 * Wire and storage contracts for Agentic Studio.
 *
 * Separate identities are modeled explicitly (`chatId`, `runId`,
 * `providerSessionId`, `approvalId`, `fileId`, `versionId`,
 * `clientRequestId`) so chat history, execution attempts, external CLI
 * sessions, approval lifecycles, and scoped private library files never
 * conflate.
 *
 * Pure, Effect-free constants and run/approval state machines live in
 * `studioState.ts` so the desktop renderer can import them without Effect.
 */

// Reject unpaired UTF-16 surrogates so IDs round-trip losslessly through UTF-8 SQLite.
const isWellFormedUnicode = (value: string): boolean => value.isWellFormed();

export const StudioNonEmptyId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
  Schema.makeFilter(isWellFormedUnicode, { title: "WellFormedUnicode" }),
);
export const StudioNonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const StudioTitle = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500));
export const StudioIsoTimestamp = Schema.String.check(
  Schema.makeFilter(isUtcInstantText, { title: "StudioIsoTimestamp" }),
);

export const StudioChatId = StudioNonEmptyId;
export type StudioChatId = typeof StudioChatId.Type;

export const StudioRunId = StudioNonEmptyId;
export type StudioRunId = typeof StudioRunId.Type;

export const StudioProviderSessionId = StudioNonEmptyId;
export type StudioProviderSessionId = typeof StudioProviderSessionId.Type;

export const StudioApprovalId = StudioNonEmptyId;
export type StudioApprovalId = typeof StudioApprovalId.Type;

export const StudioFileId = StudioNonEmptyId;
export type StudioFileId = typeof StudioFileId.Type;

export const StudioVersionId = StudioNonEmptyId;
export type StudioVersionId = typeof StudioVersionId.Type;

export const StudioClientRequestId = StudioNonEmptyId;
export type StudioClientRequestId = typeof StudioClientRequestId.Type;

export const StudioMessageId = StudioNonEmptyId;
export type StudioMessageId = typeof StudioMessageId.Type;

export const StudioRunEventId = StudioNonEmptyId;
export type StudioRunEventId = typeof StudioRunEventId.Type;

export const StudioTerminalRunStatus = Schema.Literals(studioTerminalRunStatuses);
export type StudioTerminalRunStatus = typeof StudioTerminalRunStatus.Type;

export const StudioProvider = Schema.Literals(studioProviders);
export type StudioProvider = typeof StudioProvider.Type;

export const StudioPermissionMode = Schema.Literals(studioPermissionModes);
export type StudioPermissionMode = typeof StudioPermissionMode.Type;

export const StudioReasoningEffort = Schema.Literals(studioReasoningEfforts);
export type StudioReasoningEffort = typeof StudioReasoningEffort.Type;

export const StudioRunOrigin = Schema.Literals(studioRunOrigins);
export type StudioRunOrigin = typeof StudioRunOrigin.Type;

export const StudioRunStatus = Schema.Literals(studioRunStatuses);
export type StudioRunStatus = typeof StudioRunStatus.Type;

export const StudioApprovalKind = Schema.Literals(studioApprovalKinds);
export type StudioApprovalKind = typeof StudioApprovalKind.Type;

export const StudioApprovalStatus = Schema.Literals(studioApprovalStatuses);
export type StudioApprovalStatus = typeof StudioApprovalStatus.Type;

export const StudioApprovalDecision = Schema.Literals(studioApprovalDecisions);
export type StudioApprovalDecision = typeof StudioApprovalDecision.Type;

export const StudioProviderSessionStatus = Schema.Literals(studioProviderSessionStatuses);
export type StudioProviderSessionStatus = typeof StudioProviderSessionStatus.Type;

export const StudioProviderHealthStatus = Schema.Literals(studioProviderHealthStatuses);
export type StudioProviderHealthStatus = typeof StudioProviderHealthStatus.Type;

export const StudioMessageRole = Schema.Literals(studioMessageRoles);
export type StudioMessageRole = typeof StudioMessageRole.Type;

export const StudioActivityKind = Schema.Literals(studioActivityKinds);
export type StudioActivityKind = typeof StudioActivityKind.Type;

export const StudioActivityStatus = Schema.Literals(studioActivityStatuses);
export type StudioActivityStatus = typeof StudioActivityStatus.Type;

export const StudioPlanStepStatus = Schema.Literals(studioPlanStepStatuses);
export type StudioPlanStepStatus = typeof StudioPlanStepStatus.Type;

export const StudioChatStatus = Schema.Literals(studioChatStatuses);
export type StudioChatStatus = typeof StudioChatStatus.Type;

export const StudioChatCreator = Schema.Literals(studioChatCreators);
export type StudioChatCreator = typeof StudioChatCreator.Type;

export const StudioChatAccess = Schema.Literals(studioChatAccessModes);
export type StudioChatAccess = typeof StudioChatAccess.Type;

export const StudioThreadMessageKind = Schema.Literals(studioThreadMessageKinds);
export type StudioThreadMessageKind = typeof StudioThreadMessageKind.Type;

export const StudioThreadMessageState = Schema.Literals(studioThreadMessageStates);
export type StudioThreadMessageState = typeof StudioThreadMessageState.Type;

export const StudioTitleSource = Schema.Literals(studioTitleSources);
export type StudioTitleSource = typeof StudioTitleSource.Type;

export const StudioProjectId = StudioNonEmptyId;
export type StudioProjectId = typeof StudioProjectId.Type;

export const StudioProjectName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.makeFilter((value) => value.trim().length > 0, { title: "NonBlankProjectName" }),
);
export const StudioProjectInstructions = Schema.String.check(Schema.isMaxLength(8_000));
export const StudioProjectTintIndex = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(studioProjectTintCount - 1),
);

export const StudioLibraryFileOrigin = Schema.Literals(studioLibraryFileOrigins);
export type StudioLibraryFileOrigin = typeof StudioLibraryFileOrigin.Type;

export const StudioLibraryFileFilter = Schema.Literals(studioLibraryFileFilters);
export type StudioLibraryFileFilter = typeof StudioLibraryFileFilter.Type;

export const StudioHandoffReceiptKind = Schema.Literals(studioHandoffReceiptKinds);
export type StudioHandoffReceiptKind = typeof StudioHandoffReceiptKind.Type;

/** Scoping key for an isolated Studio database (`(accountId, workspaceId)`). */
export const StudioScope = Schema.Struct({
  accountId: StudioNonEmptyId,
  workspaceId: StudioNonEmptyId,
});
export type StudioScope = typeof StudioScope.Type;

/**
 * Execution target for a run (includes M2 seam `providerInstanceId` + extensible
 * `options` so multi-instance routing and delegation require no schema break).
 */
export const RunTargetOptions = Schema.Struct({
  permissionMode: StudioPermissionMode,
  reasoningEffort: Schema.optionalKey(StudioReasoningEffort),
  extra: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type RunTargetOptions = typeof RunTargetOptions.Type;

export const RunTarget = Schema.Struct({
  providerInstanceId: StudioNonEmptyId,
  provider: StudioProvider,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  options: RunTargetOptions,
});
export type RunTarget = typeof RunTarget.Type;

export const StudioAttachmentRef = Schema.Struct({
  fileId: Schema.optionalKey(StudioFileId),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  relativePath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  mimeType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  sizeBytes: StudioNonNegativeInt,
});
export type StudioAttachmentRef = typeof StudioAttachmentRef.Type;

export const StudioPlanStep = Schema.Struct({
  id: StudioNonEmptyId,
  label: StudioTitle,
  status: StudioPlanStepStatus,
});
export type StudioPlanStep = typeof StudioPlanStep.Type;

/** Optional agent-emitted plan; Studio never synthesizes plans or progress bars. */
export const StudioPlan = Schema.Struct({
  steps: Schema.Array(StudioPlanStep),
  updatedAt: StudioIsoTimestamp,
});
export type StudioPlan = typeof StudioPlan.Type;

export const StudioActivityItem = Schema.Struct({
  id: StudioNonEmptyId,
  kind: StudioActivityKind,
  title: StudioTitle,
  detail: Schema.NullOr(Schema.String),
  status: StudioActivityStatus,
  startedAt: StudioIsoTimestamp,
  finishedAt: Schema.NullOr(StudioIsoTimestamp),
  /**
   * UTF-16 length of the run's assistant text when this step first appeared,
   * stamped by Main; the runner sends one only for a step it tells of late.
   * Studio splits a turn into bursts of steps and prose at these offsets; rows
   * saved before it existed have none.
   */
  contentOffset: Schema.optionalKey(StudioNonNegativeInt),
  /** The thread this step started, once Zeke answered; its title is what it had then. */
  startedThread: Schema.optionalKey(Schema.Struct({ chatId: StudioChatId, title: Schema.String })),
  /**
   * The other threads this step was about, once Zeke answered: one it `read` or `answered`,
   * or those it `looked` through, `inside` a project or thread. Titles are what they were then.
   */
  otherThreads: Schema.optionalKey(
    Schema.Struct({
      how: Schema.Literals(["read", "looked", "answered"]),
      threads: Schema.Array(Schema.Struct({ chatId: StudioChatId, title: Schema.String })),
      inside: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type StudioActivityItem = typeof StudioActivityItem.Type;

/**
 * A private group of chats and files in one Studio scope, with instructions
 * Studio adds to every run started in one of its chats.
 */
export const StudioProject = Schema.Struct({
  projectId: StudioProjectId,
  name: StudioProjectName,
  tintIndex: StudioProjectTintIndex,
  instructions: StudioProjectInstructions,
  createdAt: StudioIsoTimestamp,
  updatedAt: StudioIsoTimestamp,
  archivedAt: Schema.NullOr(StudioIsoTimestamp),
});
export type StudioProject = typeof StudioProject.Type;

export const StudioCodebaseId = StudioNonEmptyId;
export type StudioCodebaseId = typeof StudioCodebaseId.Type;

export const StudioExecutionMode = Schema.Literals(studioExecutionModes);
export type StudioExecutionMode = typeof StudioExecutionMode.Type;

export const StudioCodebaseDefaultMode = Schema.Literals(studioCodebaseDefaultModes);
export type StudioCodebaseDefaultMode = typeof StudioCodebaseDefaultMode.Type;

export const StudioCodebaseOrigin = Schema.Literals(studioCodebaseOrigins);
export type StudioCodebaseOrigin = typeof StudioCodebaseOrigin.Type;

export const StudioCodebaseSetupCommand = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(studioCodebaseSetupCommandMaxLength),
  Schema.makeFilter((value) => value.trim().length > 0 && !value.includes("\0"), {
    title: "NonBlankSetupCommand",
  }),
);

const StudioPrivateFilePaths = Schema.Array(
  Schema.String.check(
    Schema.makeFilter((value) => isStudioPrivateFilePath(value), { title: "PrivateFilePath" }),
  ),
).check(Schema.isMaxLength(studioMaxPrivateFiles));

/** Which private files (`.env`) the person lets Zeke copy into a repo's new worktrees. */
export const StudioPrivateFilesChoice = Schema.Struct({
  files: StudioPrivateFilePaths,
  skipped: StudioPrivateFilePaths,
  addsNew: Schema.Boolean,
});
export type StudioPrivateFilesChoice = typeof StudioPrivateFilesChoice.Type;

/**
 * A folder or Git checkout known to Studio — either attached by the person
 * (`origin: "attached"`, never touched on disk when detached) or cloned/created
 * by an agent (`origin: "cloned" | "created"`, removable to OS Trash).
 * `projectId: null` marks a Personal (unscoped) codebase.
 */
export const StudioProjectCodebase = Schema.Struct({
  codebaseId: StudioCodebaseId,
  projectId: Schema.NullOr(StudioProjectId),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  rootPath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096)),
  origin: Schema.optional(StudioCodebaseOrigin),
  isGitRepo: Schema.Boolean,
  hasRemote: Schema.optional(Schema.Boolean),
  defaultBranch: Schema.NullOr(Schema.String),
  gitCommonDir: Schema.NullOr(Schema.String),
  defaultMode: StudioCodebaseDefaultMode,
  setupCommand: Schema.NullOr(StudioCodebaseSetupCommand),
  setupApprovedAt: Schema.NullOr(StudioIsoTimestamp),
  /** `null` when the person hasn't chosen yet. */
  privateFiles: Schema.optional(Schema.NullOr(StudioPrivateFilesChoice)),
  sourceChatId: Schema.optional(Schema.NullOr(StudioChatId)),
  sourceRunId: Schema.optional(Schema.NullOr(StudioRunId)),
  trustedAt: StudioIsoTimestamp,
  createdAt: StudioIsoTimestamp,
  updatedAt: StudioIsoTimestamp,
});
export type StudioProjectCodebase = typeof StudioProjectCodebase.Type;

/** What the folder picker found, before the person trusts and attaches it. */
export const StudioPickedCodebaseFolder = Schema.Struct({
  name: Schema.String,
  rootPath: Schema.String,
  isGitRepo: Schema.Boolean,
  hasRemote: Schema.optional(Schema.Boolean),
  defaultBranch: Schema.NullOr(Schema.String),
  gitCommonDir: Schema.NullOr(Schema.String),
});
export type StudioPickedCodebaseFolder = typeof StudioPickedCodebaseFolder.Type;

export const StudioChat = Schema.Struct({
  chatId: StudioChatId,
  title: Schema.String,
  titleSource: StudioTitleSource,
  projectId: Schema.NullOr(StudioProjectId),
  /** The attached codebase this thread works in, or `null` for the project only. */
  codebaseId: Schema.NullOr(StudioCodebaseId),
  executionMode: StudioExecutionMode,
  worktreePath: Schema.NullOr(Schema.String),
  worktreeBranch: Schema.NullOr(Schema.String),
  /** Its place among other threads (`StudioChatPlace`); one saved without it is top-level. */
  parentChatId: Schema.NullOr(StudioChatId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  rootChatId: Schema.NullOr(StudioChatId).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  createdBy: StudioChatCreator.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(topLevelStudioChatPlace.createdBy)),
  ),
  spawnedByRunId: Schema.NullOr(StudioRunId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  access: StudioChatAccess.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(topLevelStudioChatPlace.access)),
  ),
  readsChatId: Schema.NullOr(StudioChatId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  status: StudioChatStatus,
  workDir: Schema.NullOr(Schema.String),
  draftText: Schema.String,
  lastTarget: Schema.NullOr(RunTarget),
  createdAt: StudioIsoTimestamp,
  updatedAt: StudioIsoTimestamp,
  deletedAt: Schema.NullOr(StudioIsoTimestamp),
});
export type StudioChat = typeof StudioChat.Type;

/**
 * One message from a thread to another, saved before it is delivered. What an
 * agent sent is information for the thread that gets it, never the person's
 * instructions.
 */
export const StudioThreadMessage = Schema.Struct({
  id: StudioNonEmptyId,
  /** The thread it came from; `null` from the person, or once that thread was deleted. */
  fromChatId: Schema.NullOr(StudioChatId),
  /** The sending thread's title when it was sent; empty from the person (`isThreadMessageFromPerson`). */
  fromLabel: Schema.String,
  fromRunId: Schema.NullOr(StudioRunId),
  /** The thread it is for; `null` for a question to the person, or once that thread was deleted. */
  toChatId: Schema.NullOr(StudioChatId),
  /** The receiving thread's title when it was sent; only for a `message`. */
  toLabel: Schema.optionalKey(Schema.String),
  kind: StudioThreadMessageKind,
  body: Schema.String,
  payload: Schema.Unknown,
  /** The message this answers. */
  inReplyTo: Schema.NullOr(StudioNonEmptyId),
  state: StudioThreadMessageState,
  /** Missing for a message that simply waits, was read, or went with a run the person stopped. */
  stateReason: Schema.optionalKey(Schema.Literals(studioThreadMessageStateReasons)),
  createdAt: StudioIsoTimestamp,
  /**
   * The run that took it; `null` for a question that was answered before one
   * did. For a `cancelled` message, the run the person stopped.
   */
  deliveredRunId: Schema.NullOr(StudioRunId),
  deliveredAt: Schema.NullOr(StudioIsoTimestamp),
});
export type StudioThreadMessage = typeof StudioThreadMessage.Type;

/** The private whiteboard a message asked about, and which of its items. */
export const StudioBoardAsk = Schema.Struct({
  fileId: StudioFileId,
  /** The board's name when it was asked. */
  title: Schema.String,
  /** The items it is about; none for the whole board. */
  itemIds: Schema.Array(StudioNonEmptyId),
  /** Those items in words, such as "10 stickies"; empty for the whole board. */
  about: Schema.String,
  /** The job picked in place of words, or beside them. */
  job: Schema.NullOr(Schema.Literals(studioBoardJobIds)),
});
export type StudioBoardAsk = typeof StudioBoardAsk.Type;

export const StudioMessage = Schema.Struct({
  messageId: StudioMessageId,
  chatId: StudioChatId,
  runId: Schema.NullOr(StudioRunId),
  role: StudioMessageRole,
  content: Schema.String,
  attachments: Schema.Array(StudioAttachmentRef),
  finalized: Schema.Boolean,
  board: Schema.optionalKey(StudioBoardAsk),
  createdAt: StudioIsoTimestamp,
  updatedAt: StudioIsoTimestamp,
});
export type StudioMessage = typeof StudioMessage.Type;

export const StudioMessageChunk = Schema.Struct({
  messageId: StudioMessageId,
  seq: StudioNonNegativeInt,
  delta: Schema.String,
  createdAt: StudioIsoTimestamp,
});
export type StudioMessageChunk = typeof StudioMessageChunk.Type;

export const StudioRun = Schema.Struct({
  runId: StudioRunId,
  chatId: StudioChatId,
  userMessageId: StudioMessageId,
  assistantMessageId: Schema.NullOr(StudioMessageId),
  clientRequestId: StudioClientRequestId,
  requestHash: StudioNonEmptyId,
  target: RunTarget,
  origin: StudioRunOrigin,
  parentRunId: Schema.NullOr(StudioRunId),
  recoveryOfRunId: Schema.NullOr(StudioRunId),
  providerSessionId: Schema.NullOr(StudioProviderSessionId),
  status: StudioRunStatus,
  plan: Schema.NullOr(StudioPlan),
  errorCode: Schema.NullOr(Schema.String),
  errorMessage: Schema.NullOr(Schema.String),
  createdAt: StudioIsoTimestamp,
  startedAt: Schema.NullOr(StudioIsoTimestamp),
  finishedAt: Schema.NullOr(StudioIsoTimestamp),
  suspendedAt: Schema.NullOr(StudioIsoTimestamp),
});
export type StudioRun = typeof StudioRun.Type;

export const StudioRunEvent = Schema.Struct({
  eventId: StudioRunEventId,
  runId: StudioRunId,
  seq: StudioNonNegativeInt,
  kind: StudioNonEmptyId,
  payload: Schema.Unknown,
  createdAt: StudioIsoTimestamp,
});
export type StudioRunEvent = typeof StudioRunEvent.Type;

export const StudioApproval = Schema.Struct({
  approvalId: StudioApprovalId,
  runId: StudioRunId,
  chatId: StudioChatId,
  kind: StudioApprovalKind,
  title: StudioTitle,
  plainSummary: Schema.String,
  technicalDetails: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  targetPath: Schema.NullOr(Schema.String),
  status: StudioApprovalStatus,
  decision: Schema.NullOr(StudioApprovalDecision),
  decisionNote: Schema.NullOr(Schema.String),
  requestedAt: StudioIsoTimestamp,
  decidedAt: Schema.NullOr(StudioIsoTimestamp),
  settledAt: Schema.NullOr(StudioIsoTimestamp),
});
export type StudioApproval = typeof StudioApproval.Type;

export const StudioProviderSession = Schema.Struct({
  providerSessionId: StudioProviderSessionId,
  chatId: StudioChatId,
  provider: StudioProvider,
  providerInstanceId: StudioNonEmptyId,
  nativeSessionRef: Schema.NullOr(Schema.String),
  configDir: Schema.NullOr(Schema.String),
  accountFingerprint: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  ),
  credentialGeneration: StudioNonNegativeInt,
  status: StudioProviderSessionStatus,
  /** The folder the session was bound in; `null` for sessions saved before it was kept. */
  workDir: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: StudioIsoTimestamp,
  updatedAt: StudioIsoTimestamp,
  lastUsedAt: Schema.NullOr(StudioIsoTimestamp),
});
export type StudioProviderSession = typeof StudioProviderSession.Type;

/**
 * A durable file entry in the scope's private Studio library. Owned by the
 * `(accountId, workspaceId)` scope rather than a single chat: deleting the
 * originating chat clears `sourceChatId` while preserving the file, original
 * copy, version history, and private search index.
 */
export const StudioLibraryFile = Schema.Struct({
  fileId: StudioFileId,
  sourceChatId: Schema.NullOr(StudioChatId),
  projectId: Schema.NullOr(StudioProjectId),
  sourceChatTitle: Schema.NullOr(Schema.String),
  origin: StudioLibraryFileOrigin,
  relativePath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  storagePath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  originalPath: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  displayName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  mimeType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  sizeBytes: StudioNonNegativeInt,
  latestVersionId: Schema.NullOr(StudioVersionId),
  createdAt: StudioIsoTimestamp,
  updatedAt: StudioIsoTimestamp,
  deletedAt: Schema.NullOr(StudioIsoTimestamp),
});
export type StudioLibraryFile = typeof StudioLibraryFile.Type;

export const StudioLibraryFileVersion = Schema.Struct({
  versionId: StudioVersionId,
  fileId: StudioFileId,
  versionNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  runId: Schema.NullOr(StudioRunId),
  snapshotPath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  sha256: StudioNonEmptyId,
  sizeBytes: StudioNonNegativeInt,
  pinned: Schema.Boolean,
  createdAt: StudioIsoTimestamp,
});
export type StudioLibraryFileVersion = typeof StudioLibraryFileVersion.Type;

export const StudioLibrarySearchMatch = Schema.Struct({
  fileId: StudioFileId,
  sourceChatId: Schema.NullOr(StudioChatId),
  sourceChatTitle: Schema.NullOr(Schema.String),
  displayName: Schema.String,
  relativePath: Schema.String,
  snippet: Schema.String,
});
export type StudioLibrarySearchMatch = typeof StudioLibrarySearchMatch.Type;

export const StudioHandoffPreview = Schema.Struct({
  required: Schema.Boolean,
  fromProvider: Schema.NullOr(StudioProvider),
  fromModel: Schema.NullOr(Schema.String),
  toProvider: StudioProvider,
  toModel: Schema.String,
  previousPermissionMode: Schema.NullOr(StudioPermissionMode),
  requestedPermissionMode: StudioPermissionMode,
  effectivePermissionMode: StudioPermissionMode,
  permissionNarrowed: Schema.Boolean,
  includedMessageCount: StudioNonNegativeInt,
  totalMessageCount: StudioNonNegativeInt,
  omittedMessageCount: StudioNonNegativeInt,
  truncatedMessageCount: StudioNonNegativeInt,
  includedCharCount: StudioNonNegativeInt,
  charBudget: StudioNonNegativeInt,
  includedActivityRunCount: StudioNonNegativeInt,
  omittedDetails: Schema.Array(Schema.String),
  summaryExcerpt: Schema.String,
});
export type StudioHandoffPreview = typeof StudioHandoffPreview.Type;

export const StudioHandoffReceipt = Schema.Struct({
  receiptId: StudioNonEmptyId,
  runId: StudioRunId,
  kind: StudioHandoffReceiptKind,
  fromProvider: Schema.NullOr(StudioProvider),
  fromModel: Schema.NullOr(Schema.String),
  toProvider: StudioProvider,
  toModel: Schema.String,
  previousPermissionMode: Schema.NullOr(StudioPermissionMode),
  effectivePermissionMode: StudioPermissionMode,
  permissionNarrowed: Schema.Boolean,
  includedMessageCount: StudioNonNegativeInt,
  omittedMessageCount: StudioNonNegativeInt,
  truncatedMessageCount: StudioNonNegativeInt,
  includedCharCount: StudioNonNegativeInt,
  omittedDetails: Schema.Array(Schema.String),
  createdAt: StudioIsoTimestamp,
});
export type StudioHandoffReceipt = typeof StudioHandoffReceipt.Type;

/**
 * Which model titles new chats after their first reply: `auto` picks the
 * lightest ready model Studio can title with, `off` keeps the title made
 * from the first message (`studioTitles.ts`).
 */
export const StudioTitleModelSetting = Schema.Union([
  Schema.Literal("auto"),
  Schema.Literal("off"),
  Schema.Struct({
    provider: StudioProvider,
    model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  }),
]);
export type StudioTitleModelSetting = typeof StudioTitleModelSetting.Type;

export const StudioCodebaseStorageSetting = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("studio") }),
  Schema.Struct({
    kind: Schema.Literal("custom"),
    rootPath: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4_096),
      Schema.makeFilter((value) => !value.includes("\0"), { title: "ValidRootPath" }),
    ),
  }),
]);
export type StudioCodebaseStorageSetting = typeof StudioCodebaseStorageSetting.Type;

export const StudioMaxRunningThreads = Schema.Int.check(
  Schema.isBetween(studioMaxRunningThreadsRange),
);

/** Studio preferences kept in the scope's own database, on this computer only. */
export const StudioSettings = Schema.Struct({
  titleModel: StudioTitleModelSetting,
  codebaseStorage: Schema.optional(StudioCodebaseStorageSetting),
  autoManageClonedRepos: Schema.optional(Schema.Boolean),
  autoManageCreatedProjects: Schema.optional(Schema.Boolean),
  copyPrivateFiles: Schema.optional(Schema.Boolean),
  maxRunningThreads: Schema.optional(StudioMaxRunningThreads),
  fullAccessMaySend: Schema.optional(Schema.Boolean),
  fullAccessMayEditSpaces: Schema.optional(Schema.Boolean),
  fullAccessMayEditPersonal: Schema.optional(Schema.Boolean),
  fullAccessMayUseApps: Schema.optional(Schema.Boolean),
});
export type StudioSettings = typeof StudioSettings.Type;
