import {
  AccountId,
  ConnectionId,
  isSafeModelOptionToken,
  runnerModelOptionLimits,
  type RunnerProviderCapability,
  RunTarget,
  type StudioApproval,
  StudioApprovalDecision,
  StudioApprovalId,
  StudioAttachmentRef,
  type StudioChat,
  StudioChatId,
  StudioClientRequestId,
  StudioCodebaseId,
  StudioCodebaseSetupCommand,
  StudioCodebaseStorageSetting,
  StudioMaxRunningThreads,
  StudioDocumentCreateRequestSchema,
  type StudioDocumentCreateResult,
  StudioDocumentExportRequestSchema,
  type StudioDocumentExportResult,
  StudioDocumentPatchRequestSchema,
  type StudioDocumentPatchResult,
  StudioDocumentReadRequestSchema,
  type StudioDocumentReadResult,
  StudioExecutionMode,
  type StudioHandoffPreview,
  type StudioLibraryFile,
  StudioLibraryFileFilter,
  StudioLibraryFileOrigin,
  type StudioLibraryFileVersion,
  type StudioLibrarySearchMatch,
  type StudioPickedCodebaseFolder,
  StudioPrivateFilesChoice,
  type StudioProject,
  type StudioProjectCodebase,
  StudioProjectId,
  StudioProjectInstructions,
  StudioProjectName,
  StudioProjectTintIndex,
  StudioProvider,
  type StudioRun,
  StudioRunId,
  StudioNonEmptyId,
  type StudioSettings,
  StudioTitleModelSetting,
} from "@zeke/shared";
import type { StudioChatDiffSummary, StudioChatFileDiff } from "@zeke/shared/studioDiff";
import {
  type StudioChatPrStatus,
  studioCommitMessageMaxLength,
  studioPrBodyMaxLength,
  studioPrMergeMethods,
  studioPrTitleMaxLength,
} from "@zeke/shared/studioPrLoop";
import type { StudioPrivateFilesFound } from "@zeke/shared/studioPrivateFiles";
import { generatedUiLimits } from "@zeke/shared/generatedUi";
import { isNewStudioRepositoryName } from "@zeke/shared/studioState";
import { studioBoardJobIds } from "@zeke/shared/studioBoardJobs";
import { messageMaxLength } from "@zeke/shared/messageText";
import type { StudioSpaceEdit } from "@zeke/shared/studioSpaceEdits";
import { type StudioPassageSend, studioPassageMaxLength } from "@zeke/shared/studioPassages";
import type { StudioWorkspaceSend } from "@zeke/shared/studioWorkspaceSends";
import { whiteboardMaxItems } from "@zeke/shared/whiteboard";
import { downloadFormats } from "../../downloadFormats.ts";
import { Effect, Option, Schema } from "effect";
import {
  type StudioAllowedConnectionTool,
  type StudioAnswer,
  type StudioAnswerQuestionResult,
  type StudioCreateRepositoryResult,
  type StudioNewRepositoryOptions,
  type StudioBoardRun,
  type StudioDocRun,
  type StudioDocUndone,
  type StudioDecideTalkResult,
  type StudioSettleBoardRunResult,
  type StudioStopBoardRunsResult,
  type StudioMoveThreadResult,
  type StudioStopThreadResult,
  type StudioChannel,
  type StudioChatPage,
  type StudioChatWorktreeInfo,
  type StudioCodebaseRemovalInfo,
  type StudioCodebaseStorageUsage,
  type StudioCommitResult,
  type StudioRemoveManagedCodebaseResult,
  type StudioTurnSnapshotSummary,
  type StudioUndoChatTurnResult,
  type StudioCreatePrResult,
  type StudioPushResult,
  type StudioDeleteChatResult,
  type StudioDocumentIpcAnswer,
  type StudioEditMarkdownFileResult,
  type StudioImportSpreadsheetCopyResult,
  type StudioSlidesImageImport,
  type StudioDocImageImport,
  StudioIpcChannel,
  type StudioLibraryFilePreviewPayload,
  type StudioOpenLibraryFileResult,
  type StudioProviderActionResult,
  studioProviderActionKinds,
  type StudioRestoreLibraryFileVersionResult,
  type StudioRevealLibraryFileResult,
  type StudioSaveLibraryFileCopyResult,
  type StudioSnapshot,
  type StudioStartNewChatWithFileResult,
  type StudioThreadConnections,
} from "../../studioIpc.ts";
import { Studio } from "./Studio.ts";
import { ExpectedScope, SafeStudioFileId } from "./studioCallParts.ts";
import { isFakeAdapterTestExtraKey } from "./studioCapabilitySanitize.ts";
import { isSafeIdSegment } from "../../studio/fsHelpers.ts";

/**
 * Effect Schema-validated IPC handlers for Agentic Studio's private-chat loop.
 * `main/index.ts` binds each via `answerWindowCalls` gated by `isAppSender`.
 *
 * Scope fields (`expectedScope`) are optional stale-request guards only; Main
 * always derives the authoritative active scope from `Accounts` + `Workspaces`.
 */

const SafeStudioChatId = StudioChatId.pipe(
  Schema.check(Schema.makeFilter((value) => isSafeIdSegment(value), { title: "SafeStudioChatId" })),
);

const NonBlankPrompt = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100_000),
  Schema.makeFilter((value) => value.trim().length > 0, { title: "NonBlankPrompt" }),
);

const decodeChatIdRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeDeleteChat = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    expectedScope: Schema.optionalKey(ExpectedScope),
    removeWorktree: Schema.optionalKey(Schema.Boolean),
  }),
);

const SafeStudioProjectId = StudioProjectId.pipe(
  Schema.check(
    Schema.makeFilter((value) => isSafeIdSegment(value), { title: "SafeStudioProjectId" }),
  ),
);

const SafeStudioCodebaseId = StudioCodebaseId.pipe(
  Schema.check(
    Schema.makeFilter((value) => isSafeIdSegment(value), { title: "SafeStudioCodebaseId" }),
  ),
);

const isSafeRunTargetExtra = (extra: Readonly<Record<string, unknown>>): boolean => {
  const entries = Object.entries(extra);
  if (entries.length > runnerModelOptionLimits.maxOptionsPerModel) {
    return false;
  }
  return entries.every(
    ([key, value]) =>
      !isFakeAdapterTestExtraKey(key) &&
      isSafeModelOptionToken(key) &&
      isSafeModelOptionToken(value),
  );
};

const SafeRunTarget = RunTarget.pipe(
  Schema.check(
    Schema.makeFilter(
      (target) => target.options.extra === undefined || isSafeRunTargetExtra(target.options.extra),
      { title: "SafeRunTarget" },
    ),
  ),
);

const decodeCreateChat = Schema.decodeUnknownOption(
  Schema.Struct({
    title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    lastTarget: Schema.optionalKey(Schema.NullOr(SafeRunTarget)),
    projectId: Schema.optionalKey(Schema.NullOr(SafeStudioProjectId)),
    codebaseId: Schema.optionalKey(Schema.NullOr(SafeStudioCodebaseId)),
    executionMode: Schema.optionalKey(StudioExecutionMode),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodePickCodebaseFolder = Schema.decodeUnknownOption(
  Schema.Struct({
    linkedCodebaseId: Schema.optionalKey(SafeStudioCodebaseId),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeCreateRepository = Schema.decodeUnknownOption(
  Schema.Struct({
    projectId: Schema.NullOr(SafeStudioProjectId),
    name: Schema.String.check(
      Schema.makeFilter(isNewStudioRepositoryName, { title: "NewRepositoryName" }),
    ),
    parentPath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096)),
    publishTo: Schema.Literals(["github_private", "nowhere"]),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeAttachProjectCodebase = Schema.decodeUnknownOption(
  Schema.Struct({
    projectId: Schema.NullOr(SafeStudioProjectId),
    rootPath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096)),
    setupCommand: Schema.optionalKey(Schema.NullOr(StudioCodebaseSetupCommand)),
    setupApproved: Schema.optionalKey(Schema.Boolean),
    privateFiles: Schema.optionalKey(StudioPrivateFilesChoice),
    trustConfirmed: Schema.Literal(true),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeUpdateProjectCodebase = Schema.decodeUnknownOption(
  Schema.Struct({
    codebaseId: SafeStudioCodebaseId,
    setupCommand: Schema.optionalKey(Schema.NullOr(StudioCodebaseSetupCommand)),
    setupApproved: Schema.optionalKey(Schema.Boolean),
    privateFiles: Schema.optionalKey(StudioPrivateFilesChoice),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeFindPrivateFiles = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      codebaseId: SafeStudioCodebaseId,
      expectedScope: Schema.optionalKey(ExpectedScope),
    }),
    Schema.Struct({
      rootPath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096)),
      expectedScope: Schema.optionalKey(ExpectedScope),
    }),
  ]),
);

const decodeMoveCodebaseToProject = Schema.decodeUnknownOption(
  Schema.Struct({
    codebaseId: SafeStudioCodebaseId,
    projectId: Schema.NullOr(SafeStudioProjectId),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeDetachProjectCodebase = Schema.decodeUnknownOption(
  Schema.Struct({
    codebaseId: SafeStudioCodebaseId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeSetChatExecutionTarget = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    codebaseId: Schema.NullOr(SafeStudioCodebaseId),
    executionMode: StudioExecutionMode,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeCreateProject = Schema.decodeUnknownOption(
  Schema.Struct({
    name: StudioProjectName,
    tintIndex: Schema.optionalKey(StudioProjectTintIndex),
    instructions: Schema.optionalKey(StudioProjectInstructions),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeUpdateProject = Schema.decodeUnknownOption(
  Schema.Struct({
    projectId: SafeStudioProjectId,
    name: Schema.optionalKey(StudioProjectName),
    tintIndex: Schema.optionalKey(StudioProjectTintIndex),
    instructions: Schema.optionalKey(StudioProjectInstructions),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeProjectIdRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    projectId: SafeStudioProjectId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeRenameChat = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    title: Schema.String.check(
      Schema.isMaxLength(200),
      Schema.makeFilter((value) => value.trim().length > 0, { title: "NonBlankTitle" }),
    ),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeAnswerSend = Schema.decodeUnknownOption(
  Schema.Struct({
    sendId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    action: Schema.Union([
      // Too long is for main to say, beside the message.
      Schema.Struct({
        kind: Schema.Literal("send"),
        text: Schema.String.check(Schema.isMaxLength(messageMaxLength * 4)),
      }),
      Schema.Struct({ kind: Schema.Literal("decline") }),
    ]),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeSendPassage = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String.check(Schema.isUUID()),
    chatId: SafeStudioChatId,
    messageId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    passage: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(studioPassageMaxLength)),
    // Too long is for main to say, beside the message.
    words: Schema.String.check(Schema.isMaxLength(messageMaxLength * 4)),
    to: Schema.Union([
      Schema.Struct({
        kind: Schema.Literals(["channel", "dm"]),
        channelId: Schema.String.check(Schema.isUUID()),
      }),
      Schema.Struct({
        kind: Schema.Literal("person"),
        userId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
      }),
    ]),
    mayHaveArrived: Schema.Boolean,
    placeName: Schema.String.check(Schema.isMaxLength(2_000)),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeAnswerSpaceEdit = Schema.decodeUnknownOption(
  Schema.Struct({
    editId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    action: Schema.Literals(["allow", "decline"]),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

// Whether the answers fit is for main to say, from the question it saved.
const decodeAnswerQuestion = Schema.decodeUnknownOption(
  Schema.Struct({
    questionId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    reply: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("answers"),
        answers: Schema.Record(
          Schema.String.check(Schema.isMaxLength(generatedUiLimits.idLength)),
          Schema.NullOr(
            Schema.Union([
              Schema.String.check(Schema.isMaxLength(generatedUiLimits.answerLength)),
              Schema.Finite,
              Schema.Boolean,
              Schema.Array(
                Schema.String.check(Schema.isMaxLength(generatedUiLimits.answerLength)),
              ).check(Schema.isMaxLength(100)),
            ]),
          ),
        ),
      }),
      Schema.Struct({
        kind: Schema.Literal("words"),
        text: Schema.String.check(Schema.isMaxLength(generatedUiLimits.answerLength)),
      }),
      Schema.Struct({ kind: Schema.Literal("repository"), codebaseId: SafeStudioCodebaseId }),
      Schema.Struct({ kind: Schema.Literal("skip") }),
    ]),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeMoveThread = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    parentChatId: Schema.NullOr(SafeStudioChatId),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeDecideTalk = Schema.decodeUnknownOption(
  Schema.Struct({
    kind: Schema.Literals(["pair", "tree", "group"]),
    chatIds: Schema.Array(SafeStudioChatId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(10_000),
    ),
    decision: Schema.Literals(["keep_going", "stop"]),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeScopeOnly = Schema.decodeUnknownOption(
  Schema.Struct({ expectedScope: Schema.optionalKey(ExpectedScope) }),
);

const decodeListSettledChats = Schema.decodeUnknownOption(
  Schema.Struct({
    projectId: Schema.optionalKey(Schema.NullOr(SafeStudioProjectId)),
    text: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeMoveChatToProject = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    projectId: Schema.NullOr(SafeStudioProjectId),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeMoveFileToProject = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    projectId: Schema.NullOr(SafeStudioProjectId),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeDeleteLibraryFile = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeUpdateSettings = Schema.decodeUnknownOption(
  Schema.Struct({
    titleModel: Schema.optionalKey(StudioTitleModelSetting),
    codebaseStorage: Schema.optionalKey(StudioCodebaseStorageSetting),
    autoManageClonedRepos: Schema.optionalKey(Schema.Boolean),
    autoManageCreatedProjects: Schema.optionalKey(Schema.Boolean),
    copyPrivateFiles: Schema.optionalKey(Schema.Boolean),
    maxRunningThreads: Schema.optionalKey(StudioMaxRunningThreads),
    fullAccessMaySend: Schema.optionalKey(Schema.Boolean),
    fullAccessMayEditSpaces: Schema.optionalKey(Schema.Boolean),
    fullAccessMayEditPersonal: Schema.optionalKey(Schema.Boolean),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeUpdateDraft = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    draftText: Schema.String.check(Schema.isMaxLength(100_000)),
    lastTarget: Schema.optionalKey(Schema.NullOr(SafeRunTarget)),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeVisibleChat = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: Schema.NullOr(SafeStudioChatId),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const isSafeAttachmentRelativePath = (relativePath: string): boolean => {
  if (
    relativePath.length === 0 ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.startsWith("/") ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    return false;
  }
  const segments = relativePath.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
};

const SafeStudioAttachmentRef = StudioAttachmentRef.pipe(
  Schema.check(
    Schema.makeFilter((att) => isSafeAttachmentRelativePath(att.relativePath), {
      title: "SafeStudioAttachmentRef",
    }),
  ),
);

const decodePreviewHandoff = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    target: SafeRunTarget,
    prompt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100_000))),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeStartRun = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    clientRequestId: StudioClientRequestId,
    prompt: NonBlankPrompt,
    target: SafeRunTarget,
    attachments: Schema.optionalKey(
      Schema.Array(SafeStudioAttachmentRef).check(Schema.isMaxLength(32)),
    ),
    board: Schema.optionalKey(
      Schema.Struct({
        fileId: SafeStudioFileId,
        itemIds: Schema.Array(StudioNonEmptyId).check(Schema.isMaxLength(whiteboardMaxItems)),
        job: Schema.NullOr(Schema.Literals(studioBoardJobIds)),
      }),
    ),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeCancelRun = Schema.decodeUnknownOption(
  Schema.Struct({
    runId: StudioRunId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeStopThread = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    seen: Schema.optionalKey(Schema.Struct({ runId: StudioRunId, withInside: Schema.Boolean })),
    isForAll: Schema.optionalKey(Schema.Boolean),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeDecideApproval = Schema.decodeUnknownOption(
  Schema.Struct({
    runId: StudioRunId,
    approvalId: StudioApprovalId,
    decision: StudioApprovalDecision,
    decisionNote: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2_000)))),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeThreadConnections = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: Schema.NullOr(SafeStudioChatId),
    projectId: Schema.NullOr(SafeStudioProjectId),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeSetThreadConnection = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    connectionId: ConnectionId,
    isOn: Schema.Boolean,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeAddConnectionToProject = Schema.decodeUnknownOption(
  Schema.Struct({
    projectId: SafeStudioProjectId,
    connectionId: ConnectionId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeAllowConnectionTool = Schema.decodeUnknownOption(
  Schema.Struct({
    runId: StudioRunId,
    approvalId: StudioApprovalId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeLetFullAccessUseApps = Schema.decodeUnknownOption(
  Schema.Struct({
    mayUseApps: Schema.Boolean,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeRecoverRun = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    runId: StudioRunId,
    mode: Schema.Literals(["retry", "continue"]),
    clientRequestId: StudioClientRequestId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeCapabilities = Schema.decodeUnknownOption(
  Schema.Struct({ refresh: Schema.optionalKey(Schema.Boolean) }),
);

const decodeProviderAction = Schema.decodeUnknownOption(
  Schema.Struct({
    provider: StudioProvider,
    action: Schema.Literals(studioProviderActionKinds),
    code: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_096))),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeAccountAction = Schema.decodeUnknownOption(Schema.Struct({ accountId: AccountId }));

const decodePickAttachments = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: Schema.NullOr(SafeStudioChatId),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeImportAttachments = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: Schema.NullOr(SafeStudioChatId),
    filePaths: Schema.Array(
      Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(4_096),
        Schema.makeFilter((value) => !value.includes("\0"), { title: "SafeFilePath" }),
      ),
    ).check(Schema.isMaxLength(32)),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

/** A slide picture's or doc image's bytes, structured-cloned as a `Uint8Array`; the import checks them again. */
const decodeImportSlidesImage = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String.check(Schema.isMaxLength(255)),
    bytes: Schema.Uint8Array,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeReadDocImage = Schema.decodeUnknownOption(
  Schema.Struct({
    libraryFileId: Schema.String.check(Schema.isMaxLength(128)),
    expectedScope: ExpectedScope,
  }),
);

const decodeListLibraryFiles = Schema.decodeUnknownOption(
  Schema.Struct({
    sourceChatId: Schema.optionalKey(Schema.NullOr(SafeStudioChatId)),
    projectId: Schema.optionalKey(Schema.NullOr(SafeStudioProjectId)),
    origin: Schema.optionalKey(StudioLibraryFileOrigin),
    filter: Schema.optionalKey(StudioLibraryFileFilter),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1_000)),
    ),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeSearchLibraryFiles = Schema.decodeUnknownOption(
  Schema.Struct({
    query: Schema.String.check(Schema.isMaxLength(500)),
    filter: Schema.optionalKey(StudioLibraryFileFilter),
    sourceChatId: Schema.optionalKey(Schema.NullOr(SafeStudioChatId)),
    projectId: Schema.optionalKey(Schema.NullOr(SafeStudioProjectId)),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(500)),
    ),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeStartNewChatWithFile = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    lastTarget: Schema.optionalKey(Schema.NullOr(SafeRunTarget)),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeListLibraryFileVersions = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeRestoreLibraryFileVersion = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    versionNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeLibraryFileOptionalVersion = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    versionNumber: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeEditMarkdownFile = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    contentSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
    chatId: Schema.optionalKey(SafeStudioChatId),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeCreateDocumentIpc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...StudioDocumentCreateRequestSchema.fields,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

// Renderer IPC intentionally requires canonical `SafeStudioFileId` (the renderer always
// addresses documents by SQLite `fileId`), whereas agent MCP/direct ops accept `StudioDocumentFileRef`.
const decodeReadDocumentIpc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...StudioDocumentReadRequestSchema.fields,
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodePatchDocumentIpc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...StudioDocumentPatchRequestSchema.fields,
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeListBoardRuns = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeDocRun = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    runId: StudioNonEmptyId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeSettleBoardRun = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    runId: StudioNonEmptyId,
    action: Schema.Literals(["keep", "discard"]),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeExportDocumentIpc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...StudioDocumentExportRequestSchema.fields,
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

/** A person's download: never Zeke's own JSON, nor a chart's SVG, which only agents ask for. */
const decodeDownloadIpc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...StudioDocumentExportRequestSchema.fields,
    fileId: SafeStudioFileId,
    format: Schema.Literals(downloadFormats),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeShowDocumentExport = Schema.decodeUnknownOption(
  Schema.Struct({ exportId: Schema.String }),
);

const nonBlankText = (maxLength: number, title: string) =>
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxLength),
    Schema.makeFilter((value) => value.trim().length > 0 && !value.includes("\0"), { title }),
  );

const decodeChatFileDiff = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    // Main checks it again against the files Git reports as changed.
    filePath: nonBlankText(4_096, "ChangedFilePath"),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeCommitChatChanges = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    message: nonBlankText(studioCommitMessageMaxLength, "CommitMessage"),
    stageAll: Schema.optionalKey(Schema.Boolean),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeCreateChatPr = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    title: nonBlankText(studioPrTitleMaxLength, "PrTitle"),
    body: Schema.String.check(
      Schema.isMaxLength(studioPrBodyMaxLength),
      Schema.makeFilter((value) => !value.includes("\0"), { title: "PrBody" }),
    ),
    baseBranch: Schema.optionalKey(nonBlankText(255, "BaseBranch")),
    draft: Schema.optionalKey(Schema.Boolean),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeUndoChatTurn = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    runId: SafeStudioChatId,
    confirmed: Schema.optionalKey(Schema.Boolean),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeMergeChatPr = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    prNumber: Schema.Number.check(
      Schema.makeFilter((value) => Number.isSafeInteger(value) && value > 0, {
        title: "PrNumber",
      }),
    ),
    expectedHeadSha: Schema.String.check(
      Schema.makeFilter((value) => /^[0-9a-f]{7,64}$/iu.test(value), { title: "HeadSha" }),
    ),
    method: Schema.optionalKey(Schema.Literals(studioPrMergeMethods)),
    // Only the explicit Confirm merge sends `true`; anything else is refused here.
    confirmed: Schema.Literal(true),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const invalidRequest = (what: string): Effect.Effect<StudioAnswer<never>> =>
  Effect.succeed({
    ok: false as const,
    error: "invalid_request" as const,
    message: `Invalid ${what}.`,
  });

const onValid =
  <A, R>(
    decode: (input: unknown) => Option.Option<A>,
    what: string,
    run: (value: A) => Effect.Effect<StudioAnswer<R>>,
  ) =>
  (input: unknown): Effect.Effect<StudioAnswer<R>> => {
    const parsed = decode(input);
    return Option.isSome(parsed) ? run(parsed.value) : invalidRequest(what);
  };

export type StudioIpcHandlers = {
  readonly [StudioIpcChannel.getStudioSnapshot]: (input: unknown) => Effect.Effect<StudioSnapshot>;
  readonly [StudioIpcChannel.getStudioChatPage]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChatPage>>;
  readonly [StudioIpcChannel.createStudioChat]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly [StudioIpcChannel.updateStudioDraft]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly [StudioIpcChannel.archiveStudioChat]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly [StudioIpcChannel.deleteStudioChat]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioDeleteChatResult>>;
  readonly [StudioIpcChannel.inspectStudioChatWorktree]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChatWorktreeInfo>>;
  readonly [StudioIpcChannel.openStudioChatInTerminal]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly opened: boolean }>>;
  readonly [StudioIpcChannel.openStudioChatInEditor]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly openedIn: "editor" | "file_manager" }>>;
  readonly [StudioIpcChannel.revealStudioChatFolder]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly revealed: boolean }>>;
  readonly [StudioIpcChannel.getStudioChatDiffSummary]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChatDiffSummary>>;
  readonly [StudioIpcChannel.getStudioChatFileDiff]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChatFileDiff>>;
  readonly [StudioIpcChannel.getStudioChatPrStatus]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChatPrStatus>>;
  readonly [StudioIpcChannel.commitStudioChatChanges]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioCommitResult>>;
  readonly [StudioIpcChannel.pushStudioChatBranch]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioPushResult>>;
  readonly [StudioIpcChannel.createStudioChatPr]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioCreatePrResult>>;
  readonly [StudioIpcChannel.mergeStudioChatPr]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly merged: true }>>;
  readonly [StudioIpcChannel.listStudioChatTurnSnapshots]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioTurnSnapshotSummary>>>;
  readonly [StudioIpcChannel.undoStudioChatTurn]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioUndoChatTurnResult>>;
  readonly [StudioIpcChannel.setStudioVisibleChat]: (input: unknown) => Effect.Effect<void>;
  readonly [StudioIpcChannel.previewStudioHandoff]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioHandoffPreview>>;
  readonly [StudioIpcChannel.startStudioRun]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  readonly [StudioIpcChannel.tryHeldStudioRunNow]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly tried: boolean }>>;
  readonly [StudioIpcChannel.cancelStudioRun]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly cancelled: boolean }>>;
  readonly [StudioIpcChannel.stopStudioThread]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioStopThreadResult>>;
  readonly [StudioIpcChannel.moveStudioThread]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioMoveThreadResult>>;
  readonly [StudioIpcChannel.decideStudioApproval]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioApproval>>;
  readonly [StudioIpcChannel.getStudioThreadConnections]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioThreadConnections>>;
  readonly [StudioIpcChannel.setStudioThreadConnection]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioThreadConnections | null>>;
  readonly [StudioIpcChannel.addStudioConnectionToProject]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly added: true }>>;
  readonly [StudioIpcChannel.allowStudioConnectionTool]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioAllowedConnectionTool>>;
  readonly [StudioIpcChannel.letStudioFullAccessUseApps]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioSettings>>;
  readonly [StudioIpcChannel.answerStudioQuestion]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioAnswerQuestionResult>>;
  readonly [StudioIpcChannel.answerStudioSend]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly send: StudioWorkspaceSend }>>;
  readonly [StudioIpcChannel.sendStudioPassage]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly send: StudioPassageSend }>>;
  readonly [StudioIpcChannel.answerStudioSpaceEdit]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly edit: StudioSpaceEdit }>>;
  readonly [StudioIpcChannel.decideStudioTalk]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioDecideTalkResult>>;
  readonly [StudioIpcChannel.continueStudioChatWithMail]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly continued: true }>>;
  readonly [StudioIpcChannel.recoverStudioRun]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  readonly [StudioIpcChannel.getStudioCapabilities]: (
    input: unknown,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  readonly [StudioIpcChannel.triggerStudioProviderAction]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioProviderActionResult>>;
  readonly [StudioIpcChannel.hasStudioAccountData]: (input: unknown) => Effect.Effect<boolean>;
  readonly [StudioIpcChannel.deleteStudioAccountData]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly trashedAccount: boolean }>>;
  readonly [StudioIpcChannel.pickStudioAttachments]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>>;
  readonly [StudioIpcChannel.importStudioAttachments]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>>;
  readonly [StudioIpcChannel.importStudioSlidesImage]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioSlidesImageImport>>;
  readonly [StudioIpcChannel.importStudioDocImage]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioDocImageImport>>;
  readonly [StudioIpcChannel.readStudioDocImage]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<Uint8Array | null>>;
  readonly [StudioIpcChannel.listStudioLibraryFiles]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibraryFile>>>;
  readonly [StudioIpcChannel.searchStudioLibraryFiles]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibrarySearchMatch>>>;
  readonly [StudioIpcChannel.startNewStudioChatWithFile]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioStartNewChatWithFileResult>>;
  readonly [StudioIpcChannel.listStudioLibraryFileVersions]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioLibraryFileVersion>>>;
  readonly [StudioIpcChannel.restoreStudioLibraryFileVersion]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioRestoreLibraryFileVersionResult>>;
  readonly [StudioIpcChannel.openStudioLibraryFile]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioOpenLibraryFileResult>>;
  readonly [StudioIpcChannel.readStudioLibraryFilePreview]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioLibraryFilePreviewPayload>>;
  readonly [StudioIpcChannel.revealStudioLibraryFile]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioRevealLibraryFileResult>>;
  readonly [StudioIpcChannel.saveStudioLibraryFileCopy]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioSaveLibraryFileCopyResult>>;
  readonly [StudioIpcChannel.createStudioDocument]: (
    input: unknown,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocumentCreateResult>>;
  readonly [StudioIpcChannel.readStudioDocument]: (
    input: unknown,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocumentReadResult>>;
  readonly [StudioIpcChannel.patchStudioDocument]: (
    input: unknown,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocumentPatchResult>>;
  readonly [StudioIpcChannel.listStudioBoardRuns]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioBoardRun>>>;
  readonly [StudioIpcChannel.stopStudioBoardRuns]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioStopBoardRunsResult>>;
  readonly [StudioIpcChannel.listStudioDocRuns]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioDocRun>>>;
  readonly [StudioIpcChannel.undoStudioDocRun]: (
    input: unknown,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocUndone>>;
  readonly [StudioIpcChannel.closeStudioDocRun]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<null>>;
  readonly [StudioIpcChannel.settleStudioBoardRun]: (
    input: unknown,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioSettleBoardRunResult>>;
  readonly [StudioIpcChannel.exportStudioDocument]: (
    input: unknown,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocumentExportResult>>;
  readonly [StudioIpcChannel.saveStudioDocumentExport]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioSaveLibraryFileCopyResult>>;
  readonly [StudioIpcChannel.editStudioMarkdownFile]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioEditMarkdownFileResult>>;
  readonly [StudioIpcChannel.importStudioSpreadsheetCopy]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioImportSpreadsheetCopyResult>>;
  readonly [StudioIpcChannel.createStudioProject]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioProject>>;
  readonly [StudioIpcChannel.updateStudioProject]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioProject>>;
  readonly [StudioIpcChannel.archiveStudioProject]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioProject>>;
  readonly [StudioIpcChannel.findStudioChat]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChat | null>>;
  readonly [StudioIpcChannel.renameStudioChat]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly [StudioIpcChannel.reopenStudioChat]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly [StudioIpcChannel.listArchivedStudioChats]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioChat>>>;
  readonly [StudioIpcChannel.countArchivedStudioChats]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<number>>;
  readonly [StudioIpcChannel.moveStudioChatToProject]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly [StudioIpcChannel.moveStudioFileToProject]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioLibraryFile>>;
  readonly [StudioIpcChannel.deleteStudioLibraryFile]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioLibraryFile>>;
  readonly [StudioIpcChannel.getStudioSettings]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioSettings>>;
  readonly [StudioIpcChannel.updateStudioSettings]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioSettings>>;
  readonly [StudioIpcChannel.pickStudioCodebaseFolder]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioPickedCodebaseFolder | null>>;
  readonly [StudioIpcChannel.attachStudioProjectCodebase]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioProjectCodebase>>;
  readonly [StudioIpcChannel.updateStudioProjectCodebase]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioProjectCodebase>>;
  readonly [StudioIpcChannel.moveStudioCodebaseToProject]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioProjectCodebase>>;
  readonly [StudioIpcChannel.detachStudioProjectCodebase]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly detached: boolean }>>;
  readonly [StudioIpcChannel.inspectStudioCodebaseRemoval]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioCodebaseRemovalInfo>>;
  readonly [StudioIpcChannel.removeStudioManagedCodebase]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioRemoveManagedCodebaseResult>>;
  readonly [StudioIpcChannel.revealStudioCodebaseFolder]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly revealed: boolean }>>;
  readonly [StudioIpcChannel.openStudioCodebaseInTerminal]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly opened: boolean }>>;
  readonly [StudioIpcChannel.pickStudioCodebaseStorageFolder]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly rootPath: string } | null>>;
  readonly [StudioIpcChannel.getStudioCodebaseStorageUsage]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioCodebaseStorageUsage>>;
  readonly [StudioIpcChannel.getNewStudioRepositoryOptions]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioNewRepositoryOptions>>;
  readonly [StudioIpcChannel.pickNewStudioRepositoryPlace]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly parentPath: string } | null>>;
  readonly [StudioIpcChannel.createStudioRepository]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioCreateRepositoryResult>>;
  readonly [StudioIpcChannel.findStudioPrivateFiles]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioPrivateFilesFound>>;
  readonly [StudioIpcChannel.setStudioChatExecutionTarget]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
} & Record<StudioChannel, (input: unknown) => Effect.Effect<unknown>>;

export const makeStudioIpcHandlers = Effect.gen(function* () {
  const studio = yield* Studio;
  const handlers: StudioIpcHandlers = {
    [StudioIpcChannel.getStudioSnapshot]: () => studio.getSnapshot,

    [StudioIpcChannel.getStudioChatPage]: onValid(decodeChatIdRequest, "chat page request", (req) =>
      studio.getChatPage(req.chatId, req.expectedScope),
    ),

    [StudioIpcChannel.createStudioChat]: onValid(decodeCreateChat, "create chat request", (req) =>
      studio.createChat(req),
    ),

    [StudioIpcChannel.updateStudioDraft]: onValid(
      decodeUpdateDraft,
      "update draft request",
      (req) => studio.updateDraft(req),
    ),

    [StudioIpcChannel.archiveStudioChat]: onValid(
      decodeChatIdRequest,
      "archive chat request",
      (req) => studio.archiveChat(req.chatId, req.expectedScope),
    ),

    [StudioIpcChannel.deleteStudioChat]: onValid(decodeDeleteChat, "delete chat request", (req) =>
      studio.deleteChat(
        req.chatId,
        req.expectedScope,
        req.removeWorktree === true ? { removeWorktree: true } : undefined,
      ),
    ),

    [StudioIpcChannel.inspectStudioChatWorktree]: onValid(
      decodeChatIdRequest,
      "thread worktree request",
      (req) => studio.inspectChatWorktree(req),
    ),

    [StudioIpcChannel.openStudioChatInTerminal]: onValid(
      decodeChatIdRequest,
      "open in terminal request",
      (req) => studio.openChatInTerminal(req),
    ),

    [StudioIpcChannel.openStudioChatInEditor]: onValid(
      decodeChatIdRequest,
      "open in editor request",
      (req) => studio.openChatInEditor(req),
    ),

    [StudioIpcChannel.revealStudioChatFolder]: onValid(
      decodeChatIdRequest,
      "show folder request",
      (req) => studio.revealChatFolder(req),
    ),

    [StudioIpcChannel.getStudioChatDiffSummary]: onValid(
      decodeChatIdRequest,
      "changed files request",
      (req) => studio.getChatDiffSummary(req),
    ),

    [StudioIpcChannel.getStudioChatFileDiff]: onValid(
      decodeChatFileDiff,
      "file changes request",
      (req) => studio.getChatFileDiff(req),
    ),

    [StudioIpcChannel.getStudioChatPrStatus]: onValid(
      decodeChatIdRequest,
      "pull request status request",
      (req) => studio.getChatPrStatus(req),
    ),

    [StudioIpcChannel.commitStudioChatChanges]: onValid(
      decodeCommitChatChanges,
      "commit request",
      (req) => studio.commitChatChanges(req),
    ),

    [StudioIpcChannel.pushStudioChatBranch]: onValid(decodeChatIdRequest, "push request", (req) =>
      studio.pushChatBranch(req),
    ),

    [StudioIpcChannel.createStudioChatPr]: onValid(decodeCreateChatPr, "pull request", (req) =>
      studio.createChatPr(req),
    ),

    [StudioIpcChannel.mergeStudioChatPr]: onValid(decodeMergeChatPr, "merge request", (req) =>
      studio.mergeChatPr(req),
    ),

    [StudioIpcChannel.listStudioChatTurnSnapshots]: onValid(
      decodeChatIdRequest,
      "turn snapshots request",
      (req) => studio.listChatTurnSnapshots(req),
    ),

    [StudioIpcChannel.undoStudioChatTurn]: onValid(decodeUndoChatTurn, "undo turn request", (req) =>
      studio.undoChatTurn(req),
    ),

    [StudioIpcChannel.setStudioVisibleChat]: (input) => {
      const req = decodeVisibleChat(input);
      if (Option.isNone(req)) {
        return Effect.logWarning("Studio IPC rejected invalid visible chat request.");
      }
      return studio.setVisibleChat(req.value.chatId, req.value.expectedScope);
    },

    [StudioIpcChannel.previewStudioHandoff]: onValid(
      decodePreviewHandoff,
      "handoff preview request",
      (req) => studio.previewHandoff(req),
    ),

    [StudioIpcChannel.startStudioRun]: onValid(decodeStartRun, "start run request", (req) =>
      studio.startRun(req),
    ),

    [StudioIpcChannel.tryHeldStudioRunNow]: onValid(decodeCancelRun, "try now request", (req) =>
      studio.tryHeldRunNow(req),
    ),

    [StudioIpcChannel.cancelStudioRun]: onValid(decodeCancelRun, "cancel run request", (req) =>
      studio.cancelRun(req),
    ),

    [StudioIpcChannel.stopStudioThread]: onValid(decodeStopThread, "stop request", (req) =>
      studio.stopThread(req),
    ),

    [StudioIpcChannel.moveStudioThread]: onValid(decodeMoveThread, "move request", (req) =>
      studio.moveThread(req),
    ),

    [StudioIpcChannel.decideStudioApproval]: onValid(
      decodeDecideApproval,
      "approval decision",
      (req) => studio.decideApproval(req),
    ),

    [StudioIpcChannel.getStudioThreadConnections]: onValid(
      decodeThreadConnections,
      "thread",
      (req) => studio.getThreadConnections(req),
    ),

    [StudioIpcChannel.setStudioThreadConnection]: onValid(
      decodeSetThreadConnection,
      "app choice",
      (req) => studio.setThreadConnection(req),
    ),

    [StudioIpcChannel.addStudioConnectionToProject]: onValid(
      decodeAddConnectionToProject,
      "project choice",
      (req) => studio.addConnectionToProject(req),
    ),

    [StudioIpcChannel.allowStudioConnectionTool]: onValid(
      decodeAllowConnectionTool,
      "approval decision",
      (req) => studio.allowConnectionToolForThread(req),
    ),

    [StudioIpcChannel.letStudioFullAccessUseApps]: onValid(
      decodeLetFullAccessUseApps,
      "consent",
      (req) => studio.letFullAccessUseApps(req),
    ),

    [StudioIpcChannel.recoverStudioRun]: onValid(decodeRecoverRun, "recover run request", (req) =>
      studio.recoverRun(req),
    ),

    [StudioIpcChannel.answerStudioQuestion]: onValid(
      decodeAnswerQuestion,
      "answer to a question",
      (req) => studio.answerQuestion(req),
    ),

    [StudioIpcChannel.answerStudioSend]: onValid(
      decodeAnswerSend,
      "answer about a message",
      (req) => studio.answerSend(req),
    ),

    [StudioIpcChannel.sendStudioPassage]: onValid(decodeSendPassage, "passage to send", (req) =>
      studio.sendPassage(req),
    ),

    [StudioIpcChannel.answerStudioSpaceEdit]: onValid(
      decodeAnswerSpaceEdit,
      "answer about a change to a doc",
      (req) => studio.answerSpaceEdit(req),
    ),

    [StudioIpcChannel.decideStudioTalk]: onValid(
      decodeDecideTalk,
      "decision about two threads",
      (req) => studio.decideTalk(req),
    ),

    [StudioIpcChannel.continueStudioChatWithMail]: onValid(
      decodeChatIdRequest,
      "continue request",
      (req) => studio.continueWithMail(req),
    ),

    [StudioIpcChannel.getStudioCapabilities]: (input) => {
      const req = decodeCapabilities(input);
      return studio.getCapabilities(Option.isSome(req) ? req.value.refresh === true : false);
    },

    [StudioIpcChannel.triggerStudioProviderAction]: onValid(
      decodeProviderAction,
      "provider action request",
      (req) => studio.triggerProviderAction(req),
    ),

    [StudioIpcChannel.hasStudioAccountData]: (input) => {
      const req = decodeAccountAction(input);
      return Option.isSome(req)
        ? studio.hasAccountData(req.value.accountId)
        : Effect.succeed(false);
    },

    [StudioIpcChannel.deleteStudioAccountData]: onValid(
      decodeAccountAction,
      "delete studio account data request",
      (req) => studio.deleteAccountData(req.accountId),
    ),

    [StudioIpcChannel.pickStudioAttachments]: onValid(
      decodePickAttachments,
      "pick attachments request",
      (req) => studio.pickAttachments(req),
    ),

    [StudioIpcChannel.importStudioAttachments]: onValid(
      decodeImportAttachments,
      "import attachments request",
      (req) => studio.importAttachments(req),
    ),

    [StudioIpcChannel.importStudioSlidesImage]: onValid(
      decodeImportSlidesImage,
      "import slides image request",
      (req) => studio.importSlidesImage(req),
    ),

    [StudioIpcChannel.importStudioDocImage]: onValid(
      decodeImportSlidesImage,
      "import doc image request",
      (req) => studio.importDocImage(req),
    ),

    [StudioIpcChannel.readStudioDocImage]: onValid(
      decodeReadDocImage,
      "read doc image request",
      (req) => studio.readLibraryDocImage(req),
    ),

    [StudioIpcChannel.listStudioLibraryFiles]: onValid(
      decodeListLibraryFiles,
      "list library files request",
      (req) => studio.listLibraryFiles(req),
    ),

    [StudioIpcChannel.searchStudioLibraryFiles]: onValid(
      decodeSearchLibraryFiles,
      "search library files request",
      (req) => studio.searchLibraryFiles(req),
    ),

    [StudioIpcChannel.startNewStudioChatWithFile]: onValid(
      decodeStartNewChatWithFile,
      "start new chat with file request",
      (req) => studio.startNewChatWithFile(req),
    ),

    [StudioIpcChannel.listStudioLibraryFileVersions]: onValid(
      decodeListLibraryFileVersions,
      "list library file versions request",
      (req) => studio.listLibraryFileVersions(req),
    ),

    [StudioIpcChannel.restoreStudioLibraryFileVersion]: onValid(
      decodeRestoreLibraryFileVersion,
      "restore library file version request",
      (req) => studio.restoreLibraryFileVersion(req),
    ),

    [StudioIpcChannel.openStudioLibraryFile]: onValid(
      decodeLibraryFileOptionalVersion,
      "open library file request",
      (req) => studio.openLibraryFile(req),
    ),

    [StudioIpcChannel.readStudioLibraryFilePreview]: onValid(
      decodeLibraryFileOptionalVersion,
      "read library file preview request",
      (req) => studio.readLibraryFilePreview(req),
    ),

    [StudioIpcChannel.revealStudioLibraryFile]: onValid(
      decodeLibraryFileOptionalVersion,
      "reveal library file request",
      (req) => studio.revealLibraryFile(req),
    ),

    [StudioIpcChannel.saveStudioLibraryFileCopy]: onValid(
      decodeLibraryFileOptionalVersion,
      "save library file copy request",
      (req) => studio.saveLibraryFileCopy(req),
    ),

    [StudioIpcChannel.createStudioDocument]: (input) => {
      const parsed = decodeCreateDocumentIpc(input);
      return Option.isSome(parsed)
        ? studio.createDocument(parsed.value)
        : invalidRequest("create document request");
    },

    [StudioIpcChannel.readStudioDocument]: (input) => {
      const parsed = decodeReadDocumentIpc(input);
      return Option.isSome(parsed)
        ? studio.readDocument(parsed.value)
        : invalidRequest("read document request");
    },

    [StudioIpcChannel.patchStudioDocument]: (input) => {
      const parsed = decodePatchDocumentIpc(input);
      return Option.isSome(parsed)
        ? studio.patchDocument(parsed.value)
        : invalidRequest("patch document request");
    },

    [StudioIpcChannel.listStudioBoardRuns]: (input) => {
      const parsed = decodeListBoardRuns(input);
      return Option.isSome(parsed)
        ? studio.listBoardRuns(parsed.value)
        : invalidRequest("whiteboard runs request");
    },

    [StudioIpcChannel.stopStudioBoardRuns]: onValid(
      decodeListBoardRuns,
      "whiteboard runs request",
      (req) => studio.stopBoardRuns(req),
    ),

    [StudioIpcChannel.listStudioDocRuns]: onValid(decodeListBoardRuns, "doc runs request", (req) =>
      studio.listDocRuns(req),
    ),

    [StudioIpcChannel.undoStudioDocRun]: (input) => {
      const parsed = decodeDocRun(input);
      return Option.isSome(parsed)
        ? studio.undoDocRun(parsed.value)
        : invalidRequest("doc run request");
    },

    [StudioIpcChannel.closeStudioDocRun]: onValid(decodeDocRun, "doc run request", (req) =>
      studio.closeDocRun(req),
    ),

    [StudioIpcChannel.settleStudioBoardRun]: (input) => {
      const parsed = decodeSettleBoardRun(input);
      return Option.isSome(parsed)
        ? studio.settleBoardRun(parsed.value)
        : invalidRequest("whiteboard run request");
    },

    [StudioIpcChannel.exportStudioDocument]: (input) => {
      const parsed = decodeExportDocumentIpc(input);
      return Option.isSome(parsed)
        ? studio.exportDocument(parsed.value)
        : invalidRequest("export document request");
    },

    [StudioIpcChannel.saveStudioDocumentExport]: onValid(
      decodeDownloadIpc,
      "save document export request",
      (req) => studio.saveDocumentExport(req),
    ),

    [StudioIpcChannel.editStudioMarkdownFile]: onValid(
      decodeEditMarkdownFile,
      "edit file request",
      (req) => studio.editMarkdownFile(req),
    ),

    [StudioIpcChannel.importStudioSpreadsheetCopy]: onValid(
      decodeLibraryFileOptionalVersion,
      "import spreadsheet copy request",
      (req) => studio.importSpreadsheetCopy(req),
    ),

    [StudioIpcChannel.saveStudioDocumentExportToDownloads]: (input) => {
      const parsed = decodeDownloadIpc(input);
      return Option.isSome(parsed)
        ? studio.saveDocumentExportToDownloads(parsed.value)
        : invalidRequest("save document export request");
    },

    [StudioIpcChannel.showStudioDocumentExport]: onValid(
      decodeShowDocumentExport,
      "show document export request",
      (req) => studio.showDocumentExport(req),
    ),

    [StudioIpcChannel.createStudioProject]: onValid(
      decodeCreateProject,
      "create project request",
      (req) => studio.createProject(req),
    ),

    [StudioIpcChannel.updateStudioProject]: onValid(
      decodeUpdateProject,
      "update project request",
      (req) => studio.updateProject(req),
    ),

    [StudioIpcChannel.archiveStudioProject]: onValid(
      decodeProjectIdRequest,
      "archive project request",
      (req) => studio.archiveProject(req.projectId, req.expectedScope),
    ),

    [StudioIpcChannel.findStudioChat]: onValid(decodeChatIdRequest, "find chat request", (req) =>
      studio.findChat(req.chatId, req.expectedScope),
    ),

    [StudioIpcChannel.renameStudioChat]: onValid(decodeRenameChat, "rename chat request", (req) =>
      studio.renameChat(req),
    ),

    [StudioIpcChannel.reopenStudioChat]: onValid(
      decodeChatIdRequest,
      "reopen chat request",
      (req) => studio.reopenChat(req.chatId, req.expectedScope),
    ),

    [StudioIpcChannel.listArchivedStudioChats]: onValid(
      decodeListSettledChats,
      "list settled chats request",
      ({ expectedScope, ...view }) => studio.listArchivedChats(expectedScope, view),
    ),

    [StudioIpcChannel.countArchivedStudioChats]: onValid(
      decodeProjectIdRequest,
      "count settled chats request",
      (req) => studio.countArchivedChats(req.projectId, req.expectedScope),
    ),

    [StudioIpcChannel.moveStudioChatToProject]: onValid(
      decodeMoveChatToProject,
      "move chat request",
      (req) => studio.moveChatToProject(req),
    ),

    [StudioIpcChannel.moveStudioFileToProject]: onValid(
      decodeMoveFileToProject,
      "move file request",
      (req) => studio.moveFileToProject(req),
    ),

    [StudioIpcChannel.deleteStudioLibraryFile]: onValid(
      decodeDeleteLibraryFile,
      "delete file request",
      (req) => studio.deleteLibraryFile(req),
    ),

    [StudioIpcChannel.getStudioSettings]: onValid(
      decodeScopeOnly,
      "studio settings request",
      (req) => studio.getSettings(req.expectedScope),
    ),

    [StudioIpcChannel.updateStudioSettings]: onValid(
      decodeUpdateSettings,
      "update studio settings request",
      (req) => studio.updateSettings(req),
    ),

    [StudioIpcChannel.pickStudioCodebaseFolder]: onValid(
      decodePickCodebaseFolder,
      "pick folder request",
      (req) => studio.pickCodebaseFolder(req),
    ),

    [StudioIpcChannel.attachStudioProjectCodebase]: onValid(
      decodeAttachProjectCodebase,
      "link folder request",
      (req) => studio.attachProjectCodebase(req),
    ),

    [StudioIpcChannel.updateStudioProjectCodebase]: onValid(
      decodeUpdateProjectCodebase,
      "update folder request",
      (req) => studio.updateProjectCodebase(req),
    ),

    [StudioIpcChannel.moveStudioCodebaseToProject]: onValid(
      decodeMoveCodebaseToProject,
      "move repo request",
      (req) => studio.moveCodebaseToProject(req),
    ),

    [StudioIpcChannel.detachStudioProjectCodebase]: onValid(
      decodeDetachProjectCodebase,
      "unlink folder request",
      (req) => studio.detachProjectCodebase(req),
    ),

    [StudioIpcChannel.inspectStudioCodebaseRemoval]: onValid(
      decodeDetachProjectCodebase,
      "inspect repo removal request",
      (req) => studio.inspectCodebaseRemoval(req),
    ),

    [StudioIpcChannel.removeStudioManagedCodebase]: onValid(
      decodeDetachProjectCodebase,
      "remove repo request",
      (req) => studio.removeManagedCodebase(req),
    ),

    [StudioIpcChannel.revealStudioCodebaseFolder]: onValid(
      decodeDetachProjectCodebase,
      "reveal repo folder request",
      (req) => studio.revealCodebaseFolder(req),
    ),

    [StudioIpcChannel.openStudioCodebaseInTerminal]: onValid(
      decodeDetachProjectCodebase,
      "open repo in terminal request",
      (req) => studio.openCodebaseInTerminal(req),
    ),

    [StudioIpcChannel.pickStudioCodebaseStorageFolder]: onValid(
      decodePickCodebaseFolder,
      "pick storage folder request",
      (req) => studio.pickCodebaseStorageFolder(req),
    ),

    [StudioIpcChannel.getStudioCodebaseStorageUsage]: onValid(
      decodePickCodebaseFolder,
      "storage usage request",
      (req) => studio.getCodebaseStorageUsage(req),
    ),

    [StudioIpcChannel.getNewStudioRepositoryOptions]: onValid(
      decodeScopeOnly,
      "new repo options request",
      (req) => studio.newRepositoryOptions(req),
    ),

    [StudioIpcChannel.pickNewStudioRepositoryPlace]: onValid(
      decodeScopeOnly,
      "new repo place request",
      (req) => studio.pickNewRepositoryPlace(req),
    ),

    [StudioIpcChannel.createStudioRepository]: onValid(
      decodeCreateRepository,
      "create repo request",
      (req) => studio.createRepository(req),
    ),

    [StudioIpcChannel.findStudioPrivateFiles]: onValid(
      decodeFindPrivateFiles,
      "private files request",
      (req) => studio.findPrivateFiles(req),
    ),

    [StudioIpcChannel.setStudioChatExecutionTarget]: onValid(
      decodeSetChatExecutionTarget,
      "thread folder request",
      (req) => studio.setChatExecutionTarget(req),
    ),
  };
  return handlers;
});
