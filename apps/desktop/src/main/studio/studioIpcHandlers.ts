import {
  AccountId,
  type RunnerProviderCapability,
  RunTarget,
  type StudioApproval,
  StudioApprovalDecision,
  StudioApprovalId,
  StudioAttachmentRef,
  type StudioChat,
  StudioChatId,
  StudioClientRequestId,
  StudioDocumentCreateRequestSchema,
  type StudioDocumentCreateResult,
  StudioDocumentExportRequestSchema,
  type StudioDocumentExportResult,
  StudioDocumentPatchRequestSchema,
  type StudioDocumentPatchResult,
  StudioDocumentReadRequestSchema,
  type StudioDocumentReadResult,
  StudioFileId,
  type StudioHandoffPreview,
  type StudioLibraryFile,
  StudioLibraryFileFilter,
  StudioLibraryFileOrigin,
  type StudioLibraryFileVersion,
  type StudioLibrarySearchMatch,
  StudioProvider,
  type StudioRun,
  StudioRunId,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import {
  type StudioAnswer,
  type StudioChannel,
  type StudioChatPage,
  type StudioDocumentIpcAnswer,
  type StudioImportSpreadsheetCopyResult,
  type StudioSlidesImageImport,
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
} from "../../studioIpc.ts";
import { Studio } from "./Studio.ts";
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
const SafeStudioFileId = StudioFileId.pipe(
  Schema.check(Schema.makeFilter((value) => isSafeIdSegment(value), { title: "SafeStudioFileId" })),
);

const ExpectedScopeSchema = Schema.Struct({
  accountId: AccountId,
  workspaceId: WorkspaceId,
});

const NonBlankPrompt = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100_000),
  Schema.makeFilter((value) => value.trim().length > 0, { title: "NonBlankPrompt" }),
);

const decodeChatIdRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeCreateChat = Schema.decodeUnknownOption(
  Schema.Struct({
    title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    lastTarget: Schema.optionalKey(Schema.NullOr(RunTarget)),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeUpdateDraft = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    draftText: Schema.String.check(Schema.isMaxLength(100_000)),
    lastTarget: Schema.optionalKey(Schema.NullOr(RunTarget)),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeVisibleChat = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: Schema.NullOr(SafeStudioChatId),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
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
    target: RunTarget,
    prompt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100_000))),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeStartRun = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    clientRequestId: StudioClientRequestId,
    prompt: NonBlankPrompt,
    target: RunTarget,
    attachments: Schema.optionalKey(
      Schema.Array(SafeStudioAttachmentRef).check(Schema.isMaxLength(32)),
    ),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeCancelRun = Schema.decodeUnknownOption(
  Schema.Struct({
    runId: StudioRunId,
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeDecideApproval = Schema.decodeUnknownOption(
  Schema.Struct({
    runId: StudioRunId,
    approvalId: StudioApprovalId,
    decision: StudioApprovalDecision,
    decisionNote: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2_000)))),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeRecoverRun = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: SafeStudioChatId,
    runId: StudioRunId,
    mode: Schema.Literals(["retry", "continue"]),
    clientRequestId: StudioClientRequestId,
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeCapabilities = Schema.decodeUnknownOption(
  Schema.Struct({ refresh: Schema.optionalKey(Schema.Boolean) }),
);

const decodeProviderAction = Schema.decodeUnknownOption(
  Schema.Struct({
    provider: StudioProvider,
    action: Schema.Literals(studioProviderActionKinds),
    authUrl: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048)))),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeAccountAction = Schema.decodeUnknownOption(Schema.Struct({ accountId: AccountId }));

const decodePickAttachments = Schema.decodeUnknownOption(
  Schema.Struct({
    chatId: Schema.NullOr(SafeStudioChatId),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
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
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

/** A slide picture's bytes, structured-cloned as a `Uint8Array`; the import checks them again. */
const decodeImportSlidesImage = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String.check(Schema.isMaxLength(255)),
    bytes: Schema.Uint8Array,
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeListLibraryFiles = Schema.decodeUnknownOption(
  Schema.Struct({
    sourceChatId: Schema.optionalKey(Schema.NullOr(SafeStudioChatId)),
    origin: Schema.optionalKey(StudioLibraryFileOrigin),
    filter: Schema.optionalKey(StudioLibraryFileFilter),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1_000)),
    ),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeSearchLibraryFiles = Schema.decodeUnknownOption(
  Schema.Struct({
    query: Schema.String.check(Schema.isMaxLength(500)),
    filter: Schema.optionalKey(StudioLibraryFileFilter),
    sourceChatId: Schema.optionalKey(Schema.NullOr(SafeStudioChatId)),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(500)),
    ),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeStartNewChatWithFile = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    lastTarget: Schema.optionalKey(Schema.NullOr(RunTarget)),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeListLibraryFileVersions = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeRestoreLibraryFileVersion = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    versionNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeLibraryFileOptionalVersion = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    versionNumber: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeCreateDocumentIpc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...StudioDocumentCreateRequestSchema.fields,
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

// Renderer IPC intentionally requires canonical `SafeStudioFileId` (the renderer always
// addresses documents by SQLite `fileId`), whereas agent MCP/direct ops accept `StudioDocumentFileRef`.
const decodeReadDocumentIpc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...StudioDocumentReadRequestSchema.fields,
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodePatchDocumentIpc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...StudioDocumentPatchRequestSchema.fields,
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeExportDocumentIpc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...StudioDocumentExportRequestSchema.fields,
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
  }),
);

const decodeExportToDownloadsIpc = Schema.decodeUnknownOption(
  Schema.Struct({
    ...StudioDocumentExportRequestSchema.fields,
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScopeSchema),
    versionInName: Schema.optionalKey(Schema.Boolean),
  }),
);

const decodeShowDocumentExport = Schema.decodeUnknownOption(
  Schema.Struct({ exportId: Schema.String }),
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
  ) => Effect.Effect<StudioAnswer<{ readonly deleted: boolean; readonly trashedFolder: boolean }>>;
  readonly [StudioIpcChannel.setStudioVisibleChat]: (input: unknown) => Effect.Effect<void>;
  readonly [StudioIpcChannel.previewStudioHandoff]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioHandoffPreview>>;
  readonly [StudioIpcChannel.startStudioRun]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  readonly [StudioIpcChannel.cancelStudioRun]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly cancelled: boolean }>>;
  readonly [StudioIpcChannel.decideStudioApproval]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioApproval>>;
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
  readonly [StudioIpcChannel.exportStudioDocument]: (
    input: unknown,
  ) => Effect.Effect<StudioDocumentIpcAnswer<StudioDocumentExportResult>>;
  readonly [StudioIpcChannel.saveStudioDocumentExport]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioSaveLibraryFileCopyResult>>;
  readonly [StudioIpcChannel.importStudioSpreadsheetCopy]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioImportSpreadsheetCopyResult>>;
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

    [StudioIpcChannel.deleteStudioChat]: onValid(
      decodeChatIdRequest,
      "delete chat request",
      (req) => studio.deleteChat(req.chatId, req.expectedScope),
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

    [StudioIpcChannel.cancelStudioRun]: onValid(decodeCancelRun, "cancel run request", (req) =>
      studio.cancelRun(req),
    ),

    [StudioIpcChannel.decideStudioApproval]: onValid(
      decodeDecideApproval,
      "approval decision",
      (req) => studio.decideApproval(req),
    ),

    [StudioIpcChannel.recoverStudioRun]: onValid(decodeRecoverRun, "recover run request", (req) =>
      studio.recoverRun(req),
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

    [StudioIpcChannel.exportStudioDocument]: (input) => {
      const parsed = decodeExportDocumentIpc(input);
      return Option.isSome(parsed)
        ? studio.exportDocument(parsed.value)
        : invalidRequest("export document request");
    },

    [StudioIpcChannel.saveStudioDocumentExport]: onValid(
      decodeExportDocumentIpc,
      "save document export request",
      (req) => studio.saveDocumentExport(req),
    ),

    [StudioIpcChannel.importStudioSpreadsheetCopy]: onValid(
      decodeLibraryFileOptionalVersion,
      "import spreadsheet copy request",
      (req) => studio.importSpreadsheetCopy(req),
    ),

    [StudioIpcChannel.saveStudioDocumentExportToDownloads]: (input) => {
      const parsed = decodeExportToDownloadsIpc(input);
      return Option.isSome(parsed)
        ? studio.saveDocumentExportToDownloads(parsed.value)
        : invalidRequest("save document export request");
    },

    [StudioIpcChannel.showStudioDocumentExport]: onValid(
      decodeShowDocumentExport,
      "show document export request",
      (req) => studio.showDocumentExport(req),
    ),
  };
  return handlers;
});
