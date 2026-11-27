import {
  AccountId,
  ChannelId,
  ChannelName,
  ChannelsView,
  type ChannelsViewEncoded,
  ChannelVisibility,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { type ChannelsChannel, IpcChannel } from "../../ipc.ts";
import { Channels } from "./Channels.ts";

/**
 * The main process's answers to the window's channels requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests call
 * them directly.
 *
 * The window is not trusted. Its arguments arrive as one object, whose
 * shape and every field are decoded before use; a bad one changes nothing.
 * Every answer is the encoded `ChannelsView`.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeChannelsView = Schema.encodeSync(ChannelsView);

/** The workspace an action is for: the one on screen, as the view names it. */
const onWorkspace = { accountId: AccountId, workspaceId: WorkspaceId };

/** The channel an action is for, in the workspace on screen. */
const onChannel = { ...onWorkspace, channelId: ChannelId };

/** A person's id: a Better Auth user id, like an account id. */
const UserId = AccountId;

const decodeWorkspace = Schema.decodeUnknownOption(Schema.Struct(onWorkspace));
const decodeChannel = Schema.decodeUnknownOption(Schema.Struct(onChannel));
const decodeCreate = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace, name: ChannelName, visibility: ChannelVisibility }),
);
const decodeRename = Schema.decodeUnknownOption(Schema.Struct({ ...onChannel, name: ChannelName }));
const decodePerson = Schema.decodeUnknownOption(Schema.Struct({ ...onChannel, userId: UserId }));

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export type ChannelsIpcHandlers = Record<
  ChannelsChannel,
  (input: unknown) => Effect.Effect<ChannelsViewEncoded>
>;

export const makeChannelsIpcHandlers = Effect.gen(function* () {
  const channels = yield* Channels;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(
      Effect.andThen(channels.view),
      // Every action reports its problems in the view, and the view holds
      // plain values, so a failure to encode it is a bug.
      Effect.map(encodeChannelsView),
    );

  /** Runs `act` with the decoded request, or logs a request that is not valid. */
  const withRequest =
    <A>(
      decode: (input: unknown) => Option.Option<A>,
      what: string,
      act: (request: A) => Effect.Effect<void>,
    ) =>
    (input: unknown) => {
      const request = decode(input);
      return answer(Option.isSome(request) ? act(request.value) : refused(what));
    };

  const handlers: ChannelsIpcHandlers = {
    [IpcChannel.getChannels]: () => answer(Effect.void),
    [IpcChannel.refreshChannels]: () => answer(channels.refresh),
    [IpcChannel.selectChannel]: withRequest(decodeChannel, "a channel to select", (request) =>
      channels.select(request.accountId, request.workspaceId, request.channelId),
    ),
    [IpcChannel.viewChannel]: withRequest(decodeChannel, "a channel to view", (request) =>
      channels.viewChannel(request.accountId, request.workspaceId, request.channelId),
    ),
    [IpcChannel.createChannel]: withRequest(decodeCreate, "a new channel", (request) =>
      channels.create(request.accountId, request.workspaceId, request.name, request.visibility),
    ),
    [IpcChannel.renameChannel]: withRequest(decodeRename, "a channel rename", (request) =>
      channels.rename(request.accountId, request.workspaceId, request.channelId, request.name),
    ),
    [IpcChannel.browseChannels]: withRequest(decodeWorkspace, "a browse request", (request) =>
      channels.browse(request.accountId, request.workspaceId),
    ),
    [IpcChannel.joinChannel]: withRequest(decodeChannel, "a join request", (request) =>
      channels.join(request.accountId, request.workspaceId, request.channelId),
    ),
    [IpcChannel.leaveChannel]: withRequest(decodeChannel, "a leave request", (request) =>
      channels.leave(request.accountId, request.workspaceId, request.channelId),
    ),
    [IpcChannel.loadChannelPeople]: withRequest(decodeChannel, "a people request", (request) =>
      channels.loadPeople(request.accountId, request.workspaceId, request.channelId),
    ),
    [IpcChannel.addToChannel]: withRequest(decodePerson, "a person to add", (request) =>
      channels.addPerson(request.accountId, request.workspaceId, request.channelId, request.userId),
    ),
    [IpcChannel.removeFromChannel]: withRequest(decodePerson, "a person to remove", (request) =>
      channels.removePerson(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.userId,
      ),
    ),
  };
  return handlers;
});
