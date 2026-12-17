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
  type StudioHandoffPreview,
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
  StudioIpcChannel,
  type StudioProviderActionResult,
  studioProviderActionKinds,
  type StudioSnapshot,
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
  };
  return handlers;
});
