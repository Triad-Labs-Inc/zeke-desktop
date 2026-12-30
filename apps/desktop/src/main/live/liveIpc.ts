import {
  AccountId,
  ChannelId,
  LiveView,
  type LiveViewEncoded,
  MessageId,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { Live } from "./Live.ts";

/**
 * The main process's answers to the window's live requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests call
 * them directly.
 *
 * The window is not trusted. Its arguments are decoded before use; a bad
 * one changes nothing. Getting and refreshing answer the encoded
 * `LiveView`; the reports of use and typing answer nothing, since they
 * come on every click and keystroke and the pushes carry the view anyway.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeLiveView = Schema.encodeSync(LiveView);

const decodeTyping = Schema.decodeUnknownOption(
  Schema.Struct({
    accountId: AccountId,
    workspaceId: WorkspaceId,
    channelId: ChannelId,
    // `null` for the channel's own text box; else the thread typed in.
    parentMessageId: Schema.NullOr(MessageId),
    typing: Schema.Boolean,
  }),
);

export interface LiveIpcHandlers {
  readonly [IpcChannel.getLive]: (input: unknown) => Effect.Effect<LiveViewEncoded>;
  readonly [IpcChannel.refreshLive]: (input: unknown) => Effect.Effect<LiveViewEncoded>;
  readonly [IpcChannel.reportLiveUse]: (input: unknown) => Effect.Effect<void>;
  readonly [IpcChannel.reportTyping]: (input: unknown) => Effect.Effect<void>;
}

export const makeLiveIpcHandlers = Effect.gen(function* () {
  const live = yield* Live;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(live.view), Effect.map(encodeLiveView));

  const handlers: LiveIpcHandlers = {
    [IpcChannel.getLive]: () => answer(Effect.void),
    // Anything but the network's return reads as the window's focus.
    [IpcChannel.refreshLive]: (input) =>
      answer(input === "network-returned" ? live.networkReturned : live.refresh),
    [IpcChannel.reportLiveUse]: () => live.reportUse,
    [IpcChannel.reportTyping]: (input) => {
      const request = decodeTyping(input);
      return Option.isSome(request)
        ? live.reportTyping(
            request.value.accountId,
            request.value.workspaceId,
            request.value.channelId,
            request.value.parentMessageId,
            request.value.typing,
          )
        : Effect.logWarning("The window sent a typing report that is not valid; nothing was done.");
    },
  };
  return handlers;
});
