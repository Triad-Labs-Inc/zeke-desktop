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
  StudioProvider,
  type StudioRun,
  StudioRunId,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import {
  type StudioAnswer,
  type StudioChatPage,
  StudioIpcChannel,
  type StudioProviderActionResult,
  type StudioSnapshot,
} from "../../studioIpc.ts";
import { Studio } from "./Studio.ts";

/**
 * Schema-validated IPC handlers for Agentic Studio (`index.ts` binds each via
 * `answerWindowCalls` gated by `isAppSender`, and tests call handlers directly).
 */

const ScopeFields = { accountId: AccountId, workspaceId: WorkspaceId };

const NonBlankPrompt = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100_000),
  Schema.makeFilter((value) => value.trim().length > 0, { title: "NonBlankPrompt" }),
);

const decodeChatPage = Schema.decodeUnknownOption(
  Schema.Struct({ ...ScopeFields, chatId: StudioChatId }),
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
    chatId: StudioChatId,
    draftText: Schema.String.check(Schema.isMaxLength(100_000)),
    lastTarget: Schema.optionalKey(Schema.NullOr(RunTarget)),
  }),
);
const decodeVisibleChat = Schema.decodeUnknownOption(
  Schema.Struct({ ...ScopeFields, chatId: Schema.NullOr(StudioChatId) }),
);
const decodeStartRun = Schema.decodeUnknownOption(
  Schema.Struct({
    ...ScopeFields,
    chatId: StudioChatId,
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
    chatId: StudioChatId,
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
  };
  return handlers;
});
