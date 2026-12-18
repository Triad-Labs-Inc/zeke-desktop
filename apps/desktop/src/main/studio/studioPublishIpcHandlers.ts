import { AccountId, StudioFileId, WorkspaceId } from "@zeke/shared";
import { studioMaxDocumentTitleLength } from "@zeke/shared/studioDocumentContracts";
import { Effect, Option, Schema } from "effect";
import {
  type StudioPublishAnswer,
  type StudioPublishChannel,
  type StudioPublishedCopy,
  StudioPublishIpcChannel,
} from "../../studioPublishIpc.ts";
import { isSafeIdSegment } from "../../studio/fsHelpers.ts";
import { StudioPublish } from "./studioPublish.ts";

/**
 * The window's publish calls, checked with Schemas. The scope the window
 * names is only a guard against a stale request: the main process decides
 * the workspace from the active Studio scope, and the account's token
 * never comes from or goes to the window.
 */

const SafeStudioFileId = StudioFileId.pipe(
  Schema.check(Schema.makeFilter((value) => isSafeIdSegment(value), { title: "SafeStudioFileId" })),
);

const RequestId = Schema.String.check(Schema.isUUID());

const ExpectedScope = Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId });

const decodePublish = Schema.decodeUnknownOption(
  Schema.Struct({
    requestId: RequestId,
    fileId: SafeStudioFileId,
    spaceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    title: Schema.String.check(Schema.isMaxLength(studioMaxDocumentTitleLength)),
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeCancel = Schema.decodeUnknownOption(Schema.Struct({ requestId: RequestId }));

const decodeList = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

export type StudioPublishIpcHandlers = {
  readonly [StudioPublishIpcChannel.publishStudioDocument]: (
    input: unknown,
  ) => Effect.Effect<StudioPublishAnswer>;
  readonly [StudioPublishIpcChannel.cancelStudioPublish]: (
    input: unknown,
  ) => Effect.Effect<boolean>;
  readonly [StudioPublishIpcChannel.listStudioPublishedCopies]: (
    input: unknown,
  ) => Effect.Effect<ReadonlyArray<StudioPublishedCopy>>;
} & Record<StudioPublishChannel, (input: unknown) => Effect.Effect<unknown>>;

export const makeStudioPublishIpcHandlers = Effect.gen(function* () {
  const publisher = yield* StudioPublish;
  const handlers: StudioPublishIpcHandlers = {
    [StudioPublishIpcChannel.publishStudioDocument]: (input) => {
      const request = decodePublish(input);
      return Option.isSome(request)
        ? publisher.publish(request.value)
        : Effect.succeed({
            status: "failed",
            reason: "failed",
            message: "That didn't work. Check what you entered and try again.",
          } as const);
    },
    [StudioPublishIpcChannel.cancelStudioPublish]: (input) => {
      const request = decodeCancel(input);
      return Option.isSome(request)
        ? publisher.cancel(request.value.requestId)
        : Effect.succeed(false);
    },
    [StudioPublishIpcChannel.listStudioPublishedCopies]: (input) => {
      const request = decodeList(input);
      return Option.isSome(request)
        ? publisher.listCopies(request.value.fileId, request.value.expectedScope)
        : Effect.succeed([]);
    },
  };
  return handlers;
});
