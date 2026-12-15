import {
  AccountId,
  type RunnerProviderCapability,
  RunTarget,
  type StudioApproval,
  StudioApprovalDecision,
  StudioApprovalId,
  type StudioArtifact,
  StudioArtifactId,
  type StudioArtifactVersion,
  StudioAttachmentRef,
  type StudioChat,
  StudioChatId,
  StudioClientRequestId,
  StudioProvider,
  type StudioRun,
  StudioRunId,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import {
  type StudioAnswer,
  type StudioArtifactPreviewPayload,
  type StudioChatPage,
  StudioIpcChannel,
  type StudioPickedAttachments,
  type StudioPrivateFileEntry,
  type StudioProviderActionResult,
  type StudioSnapshot,
} from "../../studioIpc.ts";
import { Studio } from "./Studio.ts";

/**
 * Schema-validated IPC handlers for Agentic Studio (`index.ts` binds each via
 * `answerWindowCalls` gated by `isAppSender`, and tests call handlers directly).
 */

const ScopeFields = { accountId: AccountId, workspaceId: WorkspaceId };

const safeIdRegex = /^[A-Za-z0-9_-]{1,128}$/;
const SafeStudioChatId = StudioChatId.pipe(
  Schema.check(
    Schema.makeFilter((value) => safeIdRegex.test(value), { title: "SafeStudioChatId" }),
  ),
);
const SafeStudioArtifactId = StudioArtifactId.pipe(
  Schema.check(
    Schema.makeFilter((value) => safeIdRegex.test(value), { title: "SafeStudioArtifactId" }),
  ),
);

const NonBlankPrompt = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100_000),
  Schema.makeFilter((value) => value.trim().length > 0, { title: "NonBlankPrompt" }),
);

const decodeChatPage = Schema.decodeUnknownOption(
  Schema.Struct({ ...ScopeFields, chatId: SafeStudioChatId }),
);
const decodeCreateChat = Schema.decodeUnknownOption(
  Schema.Struct({
    ...ScopeFields,
    title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    lastTarget: Schema.optionalKey(Schema.NullOr(RunTarget)),
  }),
);
const decodeUpdateDraft = Schema.decodeUnknownOption(
  Schema.Struct({
    ...ScopeFields,
    chatId: SafeStudioChatId,
    draftText: Schema.String.check(Schema.isMaxLength(100_000)),
    lastTarget: Schema.optionalKey(Schema.NullOr(RunTarget)),
  }),
);
const decodeVisibleChat = Schema.decodeUnknownOption(
  Schema.Struct({ ...ScopeFields, chatId: Schema.NullOr(SafeStudioChatId) }),
);
const decodeStartRun = Schema.decodeUnknownOption(
  Schema.Struct({
    ...ScopeFields,
    chatId: SafeStudioChatId,
    clientRequestId: StudioClientRequestId,
    prompt: NonBlankPrompt,
    target: RunTarget,
    attachments: Schema.optionalKey(
      Schema.Array(StudioAttachmentRef).check(Schema.isMaxLength(32)),
    ),
  }),
);
const decodeCancelRun = Schema.decodeUnknownOption(
  Schema.Struct({ ...ScopeFields, runId: StudioRunId }),
);
const decodeDecideApproval = Schema.decodeUnknownOption(
  Schema.Struct({
    ...ScopeFields,
    runId: StudioRunId,
    approvalId: StudioApprovalId,
    decision: StudioApprovalDecision,
    decisionNote: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2_000)))),
  }),
);
const decodeRecoverRun = Schema.decodeUnknownOption(
  Schema.Struct({
    ...ScopeFields,
    chatId: SafeStudioChatId,
    runId: StudioRunId,
    mode: Schema.Literals(["retry", "continue"]),
    clientRequestId: StudioClientRequestId,
  }),
);
const decodeCapabilities = Schema.decodeUnknownOption(
  Schema.Struct({ refresh: Schema.optionalKey(Schema.Boolean) }),
);
const decodeProviderAction = Schema.decodeUnknownOption(
  Schema.Struct({
    ...ScopeFields,
    provider: StudioProvider,
    action: Schema.Literals([
      "open_install_url",
      "open_auth_url",
      "copy_install",
      "copy_login",
      "recheck",
    ]),
    authUrl: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2_048)))),
  }),
);
const decodePickAttachments = Schema.decodeUnknownOption(
  Schema.Struct({
    ...ScopeFields,
    chatId: Schema.NullOr(SafeStudioChatId),
    lastTarget: Schema.optionalKey(Schema.NullOr(RunTarget)),
  }),
);
const decodeArtifactAction = Schema.decodeUnknownOption(
  Schema.Struct({
    ...ScopeFields,
    artifactId: SafeStudioArtifactId,
    versionNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
);
const decodeSearchFiles = Schema.decodeUnknownOption(
  Schema.Struct({
    ...ScopeFields,
    query: Schema.String.check(Schema.isMaxLength(500)),
    filter: Schema.Literals([
      "all",
      "pdf",
      "spreadsheet",
      "presentation",
      "markdown",
      "image",
      "other",
    ]),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
);
const decodeAccountAction = Schema.decodeUnknownOption(Schema.Struct({ accountId: AccountId }));

export interface StudioIpcHandlers {
  readonly [StudioIpcChannel.getStudioSnapshot]: () => Effect.Effect<StudioSnapshot>;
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
  readonly [StudioIpcChannel.triggerProviderAction]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioProviderActionResult>>;
  readonly [StudioIpcChannel.pickStudioAttachments]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioPickedAttachments>>;
  readonly [StudioIpcChannel.restoreStudioArtifactVersion]: (
    input: unknown,
  ) => Effect.Effect<
    StudioAnswer<{ readonly artifact: StudioArtifact; readonly version: StudioArtifactVersion }>
  >;
  readonly [StudioIpcChannel.saveStudioArtifactCopy]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly savedPath: string | null }>>;
  readonly [StudioIpcChannel.revealStudioArtifact]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly revealed: boolean }>>;
  readonly [StudioIpcChannel.openStudioArtifactExternal]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly opened: boolean }>>;
  readonly [StudioIpcChannel.readStudioArtifactPreview]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<StudioArtifactPreviewPayload>>;
  readonly [StudioIpcChannel.searchStudioFiles]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioPrivateFileEntry>>>;
  readonly [StudioIpcChannel.rescanStudioArtifacts]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly createdCount: number }>>;
  readonly [StudioIpcChannel.hasStudioAccountData]: (input: unknown) => Effect.Effect<boolean>;
  readonly [StudioIpcChannel.deleteStudioAccountData]: (
    input: unknown,
  ) => Effect.Effect<StudioAnswer<{ readonly trashedAccount: boolean }>>;
}

const invalidRequest = (what: string): Effect.Effect<StudioAnswer<never>> =>
  Effect.logWarning(`Studio IPC rejected invalid ${what}.`).pipe(
    Effect.as({
      ok: false as const,
      error: "invalid_request" as const,
      message: "That request was not valid.",
    }),
  );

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

export const makeStudioIpcHandlers = Effect.gen(function* () {
  const studio = yield* Studio;
  const handlers: StudioIpcHandlers = {
    [StudioIpcChannel.getStudioSnapshot]: () => studio.getSnapshot,

    [StudioIpcChannel.getStudioChatPage]: onValid(decodeChatPage, "chat page request", (req) =>
      studio.getChatPage({ accountId: req.accountId, workspaceId: req.workspaceId }, req.chatId),
    ),

    [StudioIpcChannel.createStudioChat]: onValid(decodeCreateChat, "create chat request", (req) =>
      studio.createChat(req),
    ),

    [StudioIpcChannel.updateStudioDraft]: onValid(
      decodeUpdateDraft,
      "update draft request",
      (req) => studio.updateDraft(req),
    ),

    [StudioIpcChannel.archiveStudioChat]: onValid(decodeChatPage, "archive chat request", (req) =>
      studio.archiveChat({ accountId: req.accountId, workspaceId: req.workspaceId }, req.chatId),
    ),

    [StudioIpcChannel.deleteStudioChat]: onValid(decodeChatPage, "delete chat request", (req) =>
      studio.deleteChat({ accountId: req.accountId, workspaceId: req.workspaceId }, req.chatId),
    ),

    [StudioIpcChannel.setStudioVisibleChat]: (input) => {
      const req = decodeVisibleChat(input);
      if (Option.isNone(req)) {
        return Effect.logWarning("Studio IPC rejected invalid visible chat request.");
      }
      return studio.setVisibleChat(
        { accountId: req.value.accountId, workspaceId: req.value.workspaceId },
        req.value.chatId,
      );
    },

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

    [StudioIpcChannel.triggerProviderAction]: onValid(
      decodeProviderAction,
      "provider action",
      (req) => studio.triggerProviderAction(req),
    ),

    [StudioIpcChannel.pickStudioAttachments]: onValid(
      decodePickAttachments,
      "pick attachments request",
      (req) =>
        studio.pickAttachments(
          { accountId: req.accountId, workspaceId: req.workspaceId },
          req.chatId,
          req.lastTarget,
        ),
    ),

    [StudioIpcChannel.restoreStudioArtifactVersion]: onValid(
      decodeArtifactAction,
      "restore artifact version request",
      (req) => studio.restoreArtifactVersion(req),
    ),

    [StudioIpcChannel.saveStudioArtifactCopy]: onValid(
      decodeArtifactAction,
      "save artifact copy request",
      (req) => studio.saveArtifactCopy(req),
    ),

    [StudioIpcChannel.revealStudioArtifact]: onValid(
      decodeArtifactAction,
      "reveal artifact request",
      (req) => studio.revealArtifact(req),
    ),

    [StudioIpcChannel.openStudioArtifactExternal]: onValid(
      decodeArtifactAction,
      "open artifact external request",
      (req) => studio.openArtifactExternal(req),
    ),

    [StudioIpcChannel.readStudioArtifactPreview]: onValid(
      decodeArtifactAction,
      "read artifact preview request",
      (req) => studio.readArtifactPreview(req),
    ),

    [StudioIpcChannel.searchStudioFiles]: onValid(
      decodeSearchFiles,
      "search studio files request",
      (req) => studio.searchFiles(req),
    ),

    [StudioIpcChannel.rescanStudioArtifacts]: onValid(
      decodeChatPage,
      "rescan artifacts request",
      (req) =>
        studio.rescanChatArtifacts(
          { accountId: req.accountId, workspaceId: req.workspaceId },
          req.chatId,
        ),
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
  };
  return handlers;
});
