import { AccountId, ChannelId, LiveView, type LiveViewEncoded, WorkspaceId } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type LiveChannel } from "../../ipc.ts";
import { Live } from "./Live.ts";

/**
 * The main process's answers to the window's live requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests call
 * them directly.
 *
 * The window is not trusted. Its arguments are decoded before use; a bad
 * one changes nothing. Every answer is the encoded `LiveView`.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeLiveView = Schema.encodeSync(LiveView);

const decodeTyping = Schema.decodeUnknownOption(
  Schema.Struct({
    accountId: AccountId,
    workspaceId: WorkspaceId,
    channelId: ChannelId,
    typing: Schema.Boolean,
  }),
);

export type LiveIpcHandlers = Record<
  LiveChannel,
  (input: unknown) => Effect.Effect<LiveViewEncoded>
>;

export const makeLiveIpcHandlers = Effect.gen(function* () {
  const live = yield* Live;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(live.view), Effect.map(encodeLiveView));

  const handlers: LiveIpcHandlers = {
    [IpcChannel.getLive]: () => answer(Effect.void),
    [IpcChannel.refreshLive]: () => answer(live.refresh),
    [IpcChannel.reportLiveUse]: () => answer(live.reportUse),
    [IpcChannel.reportTyping]: (input) => {
      const request = decodeTyping(input);
      return answer(
        Option.isSome(request)
          ? live.reportTyping(
              request.value.accountId,
              request.value.workspaceId,
              request.value.channelId,
              request.value.typing,
            )
          : Effect.logWarning(
              "The window sent a typing report that is not valid; nothing was done.",
            ),
      );
    },
  };
  return handlers;
});
