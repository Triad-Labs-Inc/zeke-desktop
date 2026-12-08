import {
  AccountId,
  AddConversationPeopleAnswer,
  type AddConversationPeopleAnswerEncoded,
  AddConversationPeopleHistory,
  ChannelId,
  ChannelDescription,
  ChannelName,
  ChannelsView,
  type ChannelsViewEncoded,
  ChannelVisibility,
  conversationPeopleLimit,
  distinctUserIds,
  InviteEmail,
  slackPeopleQueryMaxLength,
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
const decodeSearchSlackPeople = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onChannel,
    query: Schema.String.check(Schema.isMaxLength(slackPeopleQueryMaxLength)),
  }),
);
const decodeCreate = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace,
    name: ChannelName,
    visibility: ChannelVisibility,
    description: Schema.optionalKey(ChannelDescription),
  }),
);
const decodeCreateShared = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace,
    name: ChannelName,
    visibility: ChannelVisibility,
    recipientEmail: InviteEmail,
  }),
);
const decodeFavorite = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, favorite: Schema.Boolean }),
);
const decodeRename = Schema.decodeUnknownOption(Schema.Struct({ ...onChannel, name: ChannelName }));
const decodeDescription = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, description: Schema.NullOr(ChannelDescription) }),
);
const decodeArchived = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, archived: Schema.Boolean }),
);
const decodePerson = Schema.decodeUnknownOption(Schema.Struct({ ...onChannel, userId: UserId }));

/**
 * The other people of a conversation: user ids, each once, at least `min`
 * and at most the server's limit without the person. The server checks
 * the same again.
 */
const otherPeople = (min: number) => distinctUserIds(UserId, min, conversationPeopleLimit - 1);

const decodeStart = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace, userIds: otherPeople(0) }),
);
const decodeAddPeople = Schema.decodeUnknownOption(
  Schema.Struct({ ...onChannel, userIds: otherPeople(1), history: AddConversationPeopleHistory }),
);

const encodeAddPeopleAnswer = Schema.encodeSync(AddConversationPeopleAnswer);

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export type ChannelsIpcHandlers = Record<
  Exclude<ChannelsChannel, typeof IpcChannel.addConversationPeople>,
  (input: unknown) => Effect.Effect<ChannelsViewEncoded>
> &
  Record<
    typeof IpcChannel.addConversationPeople,
    (input: unknown) => Effect.Effect<AddConversationPeopleAnswerEncoded>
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
      channels
        .viewChannel(request.accountId, request.workspaceId, request.channelId)
        .pipe(
          Effect.flatMap((viewed) =>
            viewed
              ? Effect.void
              : Effect.logWarning(
                  "The window asked to view a channel that Browse does not offer on screen; nothing was done.",
                ),
          ),
        ),
    ),
    [IpcChannel.createChannel]: withRequest(decodeCreate, "a new channel", (request) =>
      channels.create(
        request.accountId,
        request.workspaceId,
        request.name,
        request.visibility,
        request.description,
      ),
    ),
    [IpcChannel.createSharedChannel]: withRequest(
      decodeCreateShared,
      "a new shared channel",
      (request) =>
        channels.createShared(
          request.accountId,
          request.workspaceId,
          request.name,
          request.visibility,
          request.recipientEmail,
        ),
    ),
    [IpcChannel.renameChannel]: withRequest(decodeRename, "a channel rename", (request) =>
      channels.rename(request.accountId, request.workspaceId, request.channelId, request.name),
    ),
    [IpcChannel.setChannelDescription]: withRequest(
      decodeDescription,
      "a channel description",
      (request) =>
        channels.setDescription(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.description,
        ),
    ),
    [IpcChannel.setChannelArchived]: withRequest(decodeArchived, "an archive request", (request) =>
      channels.setArchived(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.archived,
      ),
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
    [IpcChannel.loadChannelPeopleQuietly]: withRequest(
      decodeChannel,
      "a people request",
      (request) =>
        channels.loadPeopleQuietly(request.accountId, request.workspaceId, request.channelId),
    ),
    [IpcChannel.searchChannelSlackPeople]: withRequest(
      decodeSearchSlackPeople,
      "a Slack people search request",
      (request) =>
        channels.searchSlackPeople(
          request.accountId,
          request.workspaceId,
          request.channelId,
          request.query,
        ),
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
    [IpcChannel.startConversation]: withRequest(decodeStart, "a conversation to start", (request) =>
      channels.startConversation(request.accountId, request.workspaceId, request.userIds),
    ),
    [IpcChannel.addConversationPeople]: (input: unknown) => {
      const request = decodeAddPeople(input);
      return Effect.gen(function* () {
        if (Option.isNone(request)) {
          yield* refused("people to add to a conversation");
        }
        const outcome = Option.isSome(request)
          ? yield* channels.addConversationPeople(
              request.value.accountId,
              request.value.workspaceId,
              request.value.channelId,
              request.value.userIds,
              request.value.history,
            )
          : "not-on-screen";
        // Plain values, like every view: a failure to encode it is a bug.
        return encodeAddPeopleAnswer({ outcome, view: yield* channels.view });
      });
    },
    [IpcChannel.hideConversation]: withRequest(decodeChannel, "a conversation to hide", (request) =>
      channels.hideConversation(request.accountId, request.workspaceId, request.channelId),
    ),
    [IpcChannel.setChannelFavorite]: withRequest(decodeFavorite, "a favorite to set", (request) =>
      channels.setFavorite(
        request.accountId,
        request.workspaceId,
        request.channelId,
        request.favorite,
      ),
    ),
    [IpcChannel.loadConversationCandidates]: withRequest(
      decodeWorkspace,
      "a request for people to message",
      (request) => channels.loadConversationCandidates(request.accountId, request.workspaceId),
    ),
  };
  return handlers;
});
