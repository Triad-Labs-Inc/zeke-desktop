import { AccountId, DocId, StudioFileId, WorkspaceId } from "@zeke/shared";
import { docKinds } from "@zeke/shared/docRules";
import { Effect, Option, Schema } from "effect";
import {
  type StudioCopiedFrom,
  type StudioPrivateCopyAnswer,
  type StudioPrivateCopyChannel,
  StudioPrivateCopyIpcChannel,
} from "../../studioPrivateCopyIpc.ts";
import { studioPrivateCopyNotices } from "../../studioPrivateCopyKinds.ts";
import { isSafeIdSegment } from "../../studio/fsHelpers.ts";
import { StudioPrivateCopy } from "./studioPrivateCopy.ts";

/**
 * The window's private copy calls, checked with Schemas. The scope the
 * window names must be the active Studio scope (`inActiveScope` refuses
 * any other), so a copy only ever lands in the workspace it was taken in.
 */

const SafeStudioFileId = StudioFileId.pipe(
  Schema.check(Schema.makeFilter((value) => isSafeIdSegment(value), { title: "SafeStudioFileId" })),
);

const ExpectedScope = Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId });

const decodeTake = Schema.decodeUnknownOption(
  Schema.Struct({
    expectedScope: ExpectedScope,
    docId: DocId,
    docKind: Schema.Literals(docKinds),
    title: Schema.String.check(Schema.isMaxLength(1_000)),
    spaceId: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
    spaceName: Schema.String.check(Schema.isMaxLength(1_000)),
    state: Schema.Uint8Array,
  }),
);

const decodeCopiedFrom = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

export type StudioPrivateCopyIpcHandlers = {
  readonly [StudioPrivateCopyIpcChannel.takeStudioPrivateCopy]: (
    input: unknown,
  ) => Effect.Effect<StudioPrivateCopyAnswer>;
  readonly [StudioPrivateCopyIpcChannel.getStudioCopiedFrom]: (
    input: unknown,
  ) => Effect.Effect<StudioCopiedFrom | null>;
} & Record<StudioPrivateCopyChannel, (input: unknown) => Effect.Effect<unknown>>;

export const makeStudioPrivateCopyIpcHandlers = Effect.gen(function* () {
  const copier = yield* StudioPrivateCopy;
  const handlers: StudioPrivateCopyIpcHandlers = {
    [StudioPrivateCopyIpcChannel.takeStudioPrivateCopy]: (input) => {
      const request = decodeTake(input);
      return Option.isSome(request)
        ? copier.take(request.value)
        : Effect.succeed({
            status: "failed",
            reason: "failed",
            message: studioPrivateCopyNotices.failed,
          } as const);
    },
    [StudioPrivateCopyIpcChannel.getStudioCopiedFrom]: (input) => {
      const request = decodeCopiedFrom(input);
      return Option.isSome(request)
        ? copier.copiedFrom(request.value.fileId, request.value.expectedScope)
        : Effect.succeed(null);
    },
  };
  return handlers;
});
