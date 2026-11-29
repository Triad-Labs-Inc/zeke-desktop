import { UnreadView, type UnreadViewEncoded } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { Unread } from "./Unread.ts";

/**
 * The main process's answers to the window's unread requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests call
 * them directly. Marking read is decided here, from the channel on screen
 * and the window's real focus, which comes from Electron, never from the
 * page. The page tells only which of its own pages it shows, decoded
 * before use; a bad value changes nothing.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeUnreadView = Schema.encodeSync(UnreadView);

const decodePageShown = Schema.decodeUnknownOption(Schema.Struct({ shown: Schema.Boolean }));

export interface UnreadIpcHandlers {
  readonly [IpcChannel.getUnread]: (input: unknown) => Effect.Effect<UnreadViewEncoded>;
  readonly [IpcChannel.reportChannelPageShown]: (input: unknown) => Effect.Effect<void>;
}

export const makeUnreadIpcHandlers = Effect.gen(function* () {
  const unread = yield* Unread;
  const handlers: UnreadIpcHandlers = {
    // Whatever the window sent is ignored.
    [IpcChannel.getUnread]: () => unread.view.pipe(Effect.map(encodeUnreadView)),
    [IpcChannel.reportChannelPageShown]: (input) => {
      const report = decodePageShown(input);
      return Option.isSome(report)
        ? unread.channelPageShown(report.value.shown)
        : Effect.logWarning("The window sent a page report that is not valid; nothing was done.");
    },
  };
  return handlers;
});
