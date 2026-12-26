import { PlacedItem } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import {
  type AddedFilesChannel,
  addedFilesHandedOver,
  type AddedFilesView,
} from "../../addedFilesIpc.ts";
import { IpcChannel } from "../../ipc.ts";
import { Uuid, Workspace } from "../docs/docsIpc.ts";
import { AddedFiles } from "./AddedFiles.ts";

/**
 * The main process's answers to the window's calls about files added to
 * Spaces. The window is not trusted: a call that is not valid does nothing.
 * A file's path comes from the preload, which reads it off the `File` the
 * window hands over.
 */
const To = Schema.Struct({
  ...Workspace,
  place: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("personal"), folderId: Schema.NullOr(Uuid) }),
    Schema.Struct({
      kind: Schema.Literal("space"),
      spaceId: Uuid,
      folderId: Schema.NullOr(Uuid),
    }),
  ]),
  after: Schema.NullOr(PlacedItem),
});
const Files = Schema.Array(
  Schema.Struct({
    path: Schema.String.check(Schema.isMaxLength(4_096)),
    name: Schema.String.check(Schema.isMaxLength(4_096)),
  }),
).check(Schema.isMaxLength(addedFilesHandedOver));
const decodeAdd = Schema.decodeUnknownOption(Schema.Struct({ to: To, files: Files }));
const decodeChoose = Schema.decodeUnknownOption(Schema.Struct({ to: To }));
const decodeIds = Schema.decodeUnknownOption(
  Schema.Struct({ ids: Schema.Array(Uuid).check(Schema.isMaxLength(10_000)) }),
);

interface AddedFilesAnswers {
  readonly [IpcChannel.getAddedFiles]: AddedFilesView;
  readonly [IpcChannel.addSpaceFiles]: void;
  readonly [IpcChannel.chooseSpaceFiles]: boolean;
  readonly [IpcChannel.tryAddedFilesAgain]: void;
  readonly [IpcChannel.dismissAddedFiles]: void;
}

export type AddedFilesIpcHandlers = {
  readonly [Channel in AddedFilesChannel]: (
    input: unknown,
  ) => Effect.Effect<AddedFilesAnswers[Channel]>;
};

const notValid = Effect.logWarning(
  "The window sent files for Spaces in a way that is not valid; nothing was done.",
);

const withIds = (act: (ids: ReadonlyArray<string>) => Effect.Effect<void>) => (input: unknown) =>
  Option.match(decodeIds(input), { onNone: () => notValid, onSome: ({ ids }) => act(ids) });

export const makeAddedFilesIpcHandlers = Effect.gen(function* () {
  const added = yield* AddedFiles;
  const handlers: AddedFilesIpcHandlers = {
    [IpcChannel.getAddedFiles]: () => added.view,
    [IpcChannel.addSpaceFiles]: (input) =>
      Option.match(decodeAdd(input), {
        onNone: () => notValid,
        onSome: ({ to, files }) => added.add(to, files),
      }),
    [IpcChannel.chooseSpaceFiles]: (input) =>
      Option.match(decodeChoose(input), {
        onNone: () => notValid.pipe(Effect.as(false)),
        onSome: ({ to }) => added.choose(to),
      }),
    [IpcChannel.tryAddedFilesAgain]: withIds((ids) => added.tryAgain(ids)),
    [IpcChannel.dismissAddedFiles]: withIds((ids) => added.dismiss(ids)),
  };
  return handlers;
});
