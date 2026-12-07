import {
  AccountId,
  ChannelId,
  FollowedThreadsView,
  type FollowedThreadsViewEncoded,
  MessageId,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { Messages } from "../messages/Messages.ts";
import { FollowedThreads } from "./FollowedThreads.ts";

/**
 * The main process's answers to the window's followed-threads calls,
 * without Electron: `index.ts` registers each with `ipcMain.handle`, and
 * tests call them directly. The window is not trusted: its arguments are
 * decoded first, and a bad one changes nothing.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeFollowedThreadsView = Schema.encodeSync(FollowedThreadsView);

const Workspace = Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId });
const decodeWorkspace = Schema.decodeUnknownOption(Workspace);
const decodeUnreadsOnly = Schema.decodeUnknownOption(
  Schema.Struct({ ...Workspace.fields, unreadsOnly: Schema.Boolean }),
);
const Thread = Schema.Struct({
  ...Workspace.fields,
  channelId: ChannelId,
  parentMessageId: MessageId,
});
const decodeThread = Schema.decodeUnknownOption(Thread);
const decodeFollow = Schema.decodeUnknownOption(
  Schema.Struct({ ...Thread.fields, following: Schema.Boolean }),
);

export interface FollowedThreadsIpcHandlers {
  readonly [IpcChannel.getFollowedThreads]: (
    input: unknown,
  ) => Effect.Effect<FollowedThreadsViewEncoded>;
  readonly [IpcChannel.refreshFollowedThreads]: (
    input: unknown,
  ) => Effect.Effect<FollowedThreadsViewEncoded>;
  readonly [IpcChannel.setThreadsUnreadsOnly]: (
    input: unknown,
  ) => Effect.Effect<FollowedThreadsViewEncoded>;
  readonly [IpcChannel.loadMoreFollowedThreads]: (
    input: unknown,
  ) => Effect.Effect<FollowedThreadsViewEncoded>;
  readonly [IpcChannel.setThreadFollow]: (input: unknown) => Effect.Effect<boolean>;
  readonly [IpcChannel.openFollowedThread]: (input: unknown) => Effect.Effect<void>;
  readonly [IpcChannel.revealThreadParent]: (input: unknown) => Effect.Effect<void>;
}

const notValid = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export const makeFollowedThreadsIpcHandlers = Effect.gen(function* () {
  const threads = yield* FollowedThreads;
  const messages = yield* Messages;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(threads.view), Effect.map(encodeFollowedThreadsView));

  const handlers: FollowedThreadsIpcHandlers = {
    [IpcChannel.getFollowedThreads]: () => answer(Effect.void),
    [IpcChannel.refreshFollowedThreads]: (input) => {
      const request = decodeWorkspace(input);
      return answer(
        Option.isSome(request)
          ? threads.refresh(request.value.accountId, request.value.workspaceId)
          : notValid("a threads refresh"),
      );
    },
    [IpcChannel.setThreadsUnreadsOnly]: (input) => {
      const request = decodeUnreadsOnly(input);
      return answer(
        Option.isSome(request)
          ? threads.setUnreadsOnly(
              request.value.accountId,
              request.value.workspaceId,
              request.value.unreadsOnly,
            )
          : notValid("a threads filter"),
      );
    },
    [IpcChannel.loadMoreFollowedThreads]: (input) => {
      const request = decodeWorkspace(input);
      return answer(
        Option.isSome(request)
          ? threads.loadMore(request.value.accountId, request.value.workspaceId)
          : notValid("a threads page request"),
      );
    },
    [IpcChannel.setThreadFollow]: (input) => {
      const request = decodeFollow(input);
      if (Option.isNone(request)) {
        return notValid("a thread follow").pipe(Effect.as(false));
      }
      const { accountId, workspaceId, channelId, parentMessageId, following } = request.value;
      return threads.setThreadFollow(
        { accountId, workspaceId, channelId },
        parentMessageId,
        following,
      );
    },
    [IpcChannel.openFollowedThread]: (input) => {
      const request = decodeThread(input);
      if (Option.isNone(request)) {
        return notValid("a thread to open");
      }
      const { accountId, workspaceId, channelId, parentMessageId } = request.value;
      return threads.openThread({ accountId, workspaceId, channelId }, parentMessageId);
    },
    [IpcChannel.revealThreadParent]: (input) => {
      const request = decodeThread(input);
      if (Option.isNone(request)) {
        return notValid("a message to show");
      }
      const { accountId, workspaceId, channelId, parentMessageId } = request.value;
      return messages.revealMessage({ accountId, workspaceId, channelId }, parentMessageId);
    },
  };
  return handlers;
});
