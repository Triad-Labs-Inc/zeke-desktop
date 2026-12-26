import { AccountId, ChannelId, MessageDraftId, MessageId, WorkspaceId } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel } from "../../ipc.ts";
import type { KeepDraftAnswer, KeptDraft } from "../../draftsIpc.ts";
import { Drafts } from "./Drafts.ts";

/**
 * The main process's answers to the window's calls on drafts, without
 * Electron, like `savedItemsIpc.ts`. The window is not trusted: its
 * arguments are decoded first, and a bad one changes nothing. No answer and
 * no log line ever holds a word of a draft but what `getDrafts` is for.
 */

const Box = Schema.Struct({
  accountId: AccountId,
  workspaceId: WorkspaceId,
  channelId: ChannelId,
  parentMessageId: Schema.NullOr(MessageId),
});
const decodeBox = Schema.decodeUnknownOption(Box);
const Seen = Schema.Struct({ box: Box, draftId: MessageDraftId, text: Schema.String });
const decodeSeen = Schema.decodeUnknownOption(Seen);
const decodeKeep = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Seen.fields,
    picked: Schema.Array(
      Schema.Struct({
        userId: Schema.String,
        name: Schema.String,
        slack: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
    isLeft: Schema.Boolean,
    goesOut: Schema.optionalKey(Schema.Literals(["now", "with-files"])),
  }),
);

export interface DraftsIpcHandlers {
  readonly [IpcChannel.getDrafts]: (input: unknown) => Effect.Effect<ReadonlyArray<KeptDraft>>;
  readonly [IpcChannel.keepDraft]: (input: unknown) => Effect.Effect<KeepDraftAnswer | null>;
  readonly [IpcChannel.deleteDraft]: (input: unknown) => Effect.Effect<boolean>;
  readonly [IpcChannel.openDraft]: (input: unknown) => Effect.Effect<void>;
}

const notValid = Effect.logWarning(
  "The window sent a draft call that is not valid; nothing was done.",
);

export const makeDraftsIpcHandlers = Effect.gen(function* () {
  const drafts = yield* Drafts;
  const handlers: DraftsIpcHandlers = {
    [IpcChannel.getDrafts]: () => drafts.all,
    [IpcChannel.keepDraft]: (input) =>
      Option.match(decodeKeep(input), {
        onNone: () => Effect.as(notValid, { onDisk: false, draftId: null }),
        onSome: (request) => drafts.keep(request),
      }),
    [IpcChannel.deleteDraft]: (input) =>
      Option.match(decodeSeen(input), {
        onNone: () => Effect.as(notValid, false),
        onSome: (draft) => drafts.remove(draft),
      }),
    [IpcChannel.openDraft]: (input) =>
      Option.match(decodeBox(input), { onNone: () => notValid, onSome: (box) => drafts.open(box) }),
  };
  return handlers;
});
