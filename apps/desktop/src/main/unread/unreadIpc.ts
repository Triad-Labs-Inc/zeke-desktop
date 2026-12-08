import {
  AccountId,
  ChannelId,
  ChannelNotify,
  MessageId,
  ShownPage,
  UnreadView,
  type UnreadViewEncoded,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { Messages } from "../messages/Messages.ts";
import { Unread } from "./Unread.ts";

/**
 * The main process's answers to the window's unread requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests call
 * them directly. Marking read is decided here, from the channel on screen
 * and the window's real focus, which comes from Electron, never from the
 * page. The page tells only which of its own pages it shows, decoded
 * before use; a bad value changes nothing. A channel's notification
 * setting names the account, workspace and channel, decoded the same way,
 * as does "Mark unread", with the message.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeUnreadView = Schema.encodeSync(UnreadView);

const decodeShownPage = Schema.decodeUnknownOption(Schema.Struct({ page: ShownPage }));

const decodeSetChannelNotify = Schema.decodeUnknownOption(
  Schema.Struct({
    accountId: Schema.String,
    workspaceId: Schema.String,
    channelId: Schema.String,
    setting: ChannelNotify,
  }),
);

const decodeMarkUnread = Schema.decodeUnknownOption(
  Schema.Struct({
    accountId: AccountId,
    workspaceId: WorkspaceId,
    channelId: ChannelId,
    messageId: MessageId,
  }),
);

export interface UnreadIpcHandlers {
  readonly [IpcChannel.getUnread]: (input: unknown) => Effect.Effect<UnreadViewEncoded>;
  readonly [IpcChannel.reportShownPage]: (input: unknown) => Effect.Effect<void>;
  readonly [IpcChannel.setChannelNotify]: (input: unknown) => Effect.Effect<UnreadViewEncoded>;
  readonly [IpcChannel.markUnread]: (input: unknown) => Effect.Effect<void>;
}

export const makeUnreadIpcHandlers = Effect.gen(function* () {
  const unread = yield* Unread;
  const messages = yield* Messages;
  const handlers: UnreadIpcHandlers = {
    // Whatever the window sent is ignored.
    [IpcChannel.getUnread]: () => unread.view.pipe(Effect.map(encodeUnreadView)),
    [IpcChannel.reportShownPage]: (input) => {
      const report = decodeShownPage(input);
      return Option.isSome(report)
        ? unread.shownPageChanged(report.value.page)
        : Effect.logWarning("The window sent a page report that is not valid; nothing was done.");
    },
    [IpcChannel.setChannelNotify]: (input) => {
      const request = decodeSetChannelNotify(input);
      const action = Option.isSome(request)
        ? unread.setChannelNotify(
            {
              accountId: request.value.accountId,
              workspaceId: request.value.workspaceId,
              channelId: request.value.channelId,
            },
            request.value.setting,
          )
        : Effect.logWarning(
            "The window sent a notification setting that is not valid; nothing was done.",
          );
      return action.pipe(Effect.andThen(unread.view), Effect.map(encodeUnreadView));
    },
    // Only for the channel on screen, which `Unread` checks.
    [IpcChannel.markUnread]: (input) => {
      const request = decodeMarkUnread(input);
      if (Option.isNone(request)) {
        return Effect.logWarning(
          "The window sent a mark unread that is not valid; nothing was done.",
        );
      }
      const key = {
        accountId: request.value.accountId,
        workspaceId: request.value.workspaceId,
        channelId: request.value.channelId,
      };
      return messages
        .unreadPreviewFor(key, request.value.messageId)
        .pipe(
          Effect.flatMap((preview) => unread.markUnread(key, request.value.messageId, preview)),
        );
    },
  };
  return handlers;
});
