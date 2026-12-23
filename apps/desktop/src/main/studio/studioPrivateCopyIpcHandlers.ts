import { DocId } from "@zeke/shared";
import { docMaxImagesPerPublish } from "@zeke/shared/docImageRules";
import { docKinds } from "@zeke/shared/docRules";
import { whiteboardMaxItems } from "@zeke/shared/whiteboard";
import { Effect, Option, Schema } from "effect";
import {
  type StudioCopiedFrom,
  type StudioCopiedFromEntry,
  type StudioPrivateCopyAnswer,
  type StudioPrivateCopyChannel,
  StudioPrivateCopyIpcChannel,
  studioPrivateCopyTextMaxLength,
} from "../../studioPrivateCopyIpc.ts";
import { studioPrivateCopyNotices } from "../../studioPrivateCopyKinds.ts";
import { ExpectedScope, SafeStudioFileId } from "./studioCallParts.ts";
import { StudioPrivateCopy } from "./studioPrivateCopy.ts";

/**
 * The window's private copy calls, checked with Schemas. The scope the
 * window names must be the active Studio scope (`inActiveScope` refuses
 * any other), so a copy only ever lands in the workspace it was taken in.
 */

const decodeTake = Schema.decodeUnknownOption(
  Schema.Struct({
    expectedScope: ExpectedScope,
    docId: DocId,
    docKind: Schema.Literals(docKinds),
    title: Schema.String.check(Schema.isMaxLength(studioPrivateCopyTextMaxLength)),
    copyTitle: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(studioPrivateCopyTextMaxLength)),
    ),
    spaceId: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
    spaceName: Schema.String.check(Schema.isMaxLength(studioPrivateCopyTextMaxLength)),
    state: Schema.Uint8Array,
    cards: Schema.optionalKey(
      Schema.Struct({
        cards: Schema.Array(
          Schema.Struct({
            itemId: Schema.String,
            title: Schema.String,
            place: Schema.String,
            // Read with the file's own rules when it is saved (`studioPrivateCopyConverters.ts`).
            body: Schema.Unknown,
          }),
        ).check(Schema.isMaxLength(whiteboardMaxItems)),
        pictures: Schema.Array(
          Schema.Struct({ id: Schema.String, bytes: Schema.Uint8Array }),
        ).check(Schema.isMaxLength(docMaxImagesPerPublish)),
      }),
    ),
  }),
);

const decodeCopiedFrom = Schema.decodeUnknownOption(
  Schema.Struct({
    fileId: SafeStudioFileId,
    expectedScope: Schema.optionalKey(ExpectedScope),
  }),
);

const decodeListCopiedFrom = Schema.decodeUnknownOption(
  Schema.Struct({ expectedScope: ExpectedScope }),
);

export type StudioPrivateCopyIpcHandlers = {
  readonly [StudioPrivateCopyIpcChannel.takeStudioPrivateCopy]: (
    input: unknown,
  ) => Effect.Effect<StudioPrivateCopyAnswer>;
  readonly [StudioPrivateCopyIpcChannel.getStudioCopiedFrom]: (
    input: unknown,
  ) => Effect.Effect<StudioCopiedFrom | null>;
  readonly [StudioPrivateCopyIpcChannel.listStudioCopiedFrom]: (
    input: unknown,
  ) => Effect.Effect<ReadonlyArray<StudioCopiedFromEntry>>;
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
    [StudioPrivateCopyIpcChannel.listStudioCopiedFrom]: (input) => {
      const request = decodeListCopiedFrom(input);
      return Option.isSome(request)
        ? copier.listCopiedFrom(request.value.expectedScope)
        : Effect.succeed([]);
    },
  };
  return handlers;
});
