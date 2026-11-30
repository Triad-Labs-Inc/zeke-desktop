import {
  ComposerChoicesView,
  type ComposerChoicesViewEncoded,
  ReactionEmoji,
  RecentEmoji,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { type ComposerChoicesChannel, IpcChannel } from "../../ipc.ts";
import { ComposerChoices } from "./ComposerChoices.ts";

/**
 * The main process's answers to the window's requests about the message
 * box's choices, without Electron, like `appearanceIpc.ts`. Every answer
 * is the encoded `ComposerChoicesView`. What the window sends is decoded
 * first; anything else changes nothing, and is never logged.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeComposerChoicesView = Schema.encodeSync(ComposerChoicesView);

const decodeSetFormattingShown = Schema.decodeUnknownOption(
  Schema.Struct({ shown: Schema.Boolean }),
);
const decodeRememberEmoji = Schema.decodeUnknownOption(Schema.Struct({ emoji: RecentEmoji }));
const decodeRememberReaction = Schema.decodeUnknownOption(Schema.Struct({ emoji: ReactionEmoji }));

export type ComposerChoicesIpcHandlers = Record<
  ComposerChoicesChannel,
  (input: unknown) => Effect.Effect<ComposerChoicesViewEncoded>
>;

export const makeComposerChoicesIpcHandlers = Effect.gen(function* () {
  const composerChoices = yield* ComposerChoices;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(composerChoices.view), Effect.map(encodeComposerChoicesView));

  const setFormattingShown = (input: unknown) => {
    const request = decodeSetFormattingShown(input);
    return Option.isSome(request)
      ? composerChoices.setFormattingShown(request.value.shown)
      : Effect.logWarning(
          "The window sent a formatting row choice that is not valid; nothing was done.",
        );
  };

  const rememberEmoji = (input: unknown) => {
    const request = decodeRememberEmoji(input);
    return Option.isSome(request)
      ? composerChoices.rememberEmoji(request.value.emoji)
      : Effect.logWarning("The window sent an emoji that is not valid; nothing was done.");
  };

  const rememberReaction = (input: unknown) => {
    const request = decodeRememberReaction(input);
    return Option.isSome(request)
      ? composerChoices.rememberReaction(request.value.emoji)
      : Effect.logWarning("The window sent a reaction that is not valid; nothing was done.");
  };

  const handlers: ComposerChoicesIpcHandlers = {
    [IpcChannel.getComposerChoices]: () => answer(Effect.void),
    [IpcChannel.setFormattingShown]: (input) => answer(setFormattingShown(input)),
    [IpcChannel.rememberEmoji]: (input) => answer(rememberEmoji(input)),
    [IpcChannel.rememberReaction]: (input) => answer(rememberReaction(input)),
  };
  return handlers;
});
