import {
  AddChannelMemberRequest,
  AddConversationPeopleRequest,
  Channel,
  channelArchivePath,
  channelDescriptionPath,
  ChannelFavoriteSaved,
  channelFavoritePath,
  ChannelList,
  ChannelMemberList,
  channelMemberPath,
  ChannelCompanies,
  channelCompaniesPath,
  channelMembersPath,
  type ChannelNotify,
  channelNotifyPath,
  ChannelNotifySaved,
  channelPath,
  ChannelSlackPeopleList,
  channelSlackPeoplePath,
  ConversationCandidateList,
  conversationCandidatesPath,
  ConversationHidden,
  type ConversationHistory,
  conversationPeoplePath,
  conversationsPath,
  CreateChannelRequest,
  findConversationPath,
  FoundConversation,
  hideConversationPath,
  joinChannelPath,
  leaveChannelPath,
  OpenedConversation,
  PublicChannelList,
  publicChannelsPath,
  RenameChannelRequest,
  SetChannelArchivedRequest,
  SetChannelDescriptionRequest,
  SetChannelFavoriteRequest,
  SetChannelNotifyRequest,
  StartConversationRequest,
  workspaceChannelsPath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { nameTaken, noSuchChannel, noSuchMember, noSuchWorkspace } from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  encodeBody,
  jsonRequest,
  type ServerApiTransport,
} from "./transport.ts";
import type { ChannelsCallFailure } from "./types.ts";

const decodeChannel = Schema.decodeUnknownEffect(Channel);
const decodeChannelList = Schema.decodeUnknownEffect(ChannelList);
const decodePublicChannelList = Schema.decodeUnknownEffect(PublicChannelList);
const decodeChannelMemberList = Schema.decodeUnknownEffect(ChannelMemberList);
const decodeChannelCompanies = Schema.decodeUnknownEffect(ChannelCompanies);
const decodeChannelSlackPeopleList = Schema.decodeUnknownEffect(ChannelSlackPeopleList);
const encodeCreateChannel = Schema.encodeEffect(CreateChannelRequest);
const encodeRenameChannel = Schema.encodeEffect(RenameChannelRequest);
const encodeSetChannelDescription = Schema.encodeEffect(SetChannelDescriptionRequest);
const encodeSetChannelArchived = Schema.encodeEffect(SetChannelArchivedRequest);
const encodeAddChannelMember = Schema.encodeEffect(AddChannelMemberRequest);
const decodeChannelNotifySaved = Schema.decodeUnknownEffect(ChannelNotifySaved);
const encodeSetChannelNotify = Schema.encodeEffect(SetChannelNotifyRequest);
const decodeChannelFavoriteSaved = Schema.decodeUnknownEffect(ChannelFavoriteSaved);
const encodeSetChannelFavorite = Schema.encodeEffect(SetChannelFavoriteRequest);
const decodeCandidates = Schema.decodeUnknownEffect(ConversationCandidateList);
const decodeFoundConversation = Schema.decodeUnknownEffect(FoundConversation);
const decodeOpenedConversation = Schema.decodeUnknownEffect(OpenedConversation);
const decodeConversationHidden = Schema.decodeUnknownEffect(ConversationHidden);
const encodeStartConversation = Schema.encodeEffect(StartConversationRequest);
const encodeAddConversationPeople = Schema.encodeEffect(AddConversationPeopleRequest);

export interface ChannelsApi {
  /** The channels the token's person is in, from `GET /api/workspaces/<id>/channels`. */
  listChannels(token: string, workspaceId: string): Effect.Effect<ChannelList, ChannelsCallFailure>;

  /** Every public channel of the workspace, from `GET …/public-channels`. Not for guests. */
  listPublicChannels(
    token: string,
    workspaceId: string,
  ): Effect.Effect<PublicChannelList, ChannelsCallFailure>;

  /** Creates a channel with the token's person in it, at `POST …/channels`. */
  createChannel(
    token: string,
    workspaceId: string,
    channel: CreateChannelRequest,
  ): Effect.Effect<Channel, ChannelsCallFailure>;

  /** Renames a channel, at `PATCH …/channels/<channelId>`. */
  renameChannel(
    token: string,
    workspaceId: string,
    channelId: string,
    name: string,
  ): Effect.Effect<Channel, ChannelsCallFailure>;

  /** Sets a channel's description (`null` for none), at `PUT …/channels/<channelId>/description`. */
  setChannelDescription(
    token: string,
    workspaceId: string,
    channelId: string,
    description: string | null,
  ): Effect.Effect<Channel, ChannelsCallFailure>;

  /** Archives a channel or brings it back, at `PUT …/channels/<channelId>/archive`. */
  setChannelArchived(
    token: string,
    workspaceId: string,
    channelId: string,
    archived: boolean,
  ): Effect.Effect<Channel, ChannelsCallFailure>;

  /**
   * The token's person joins a public channel, at `POST …/join`; answers
   * their channels after it.
   */
  joinChannel(
    token: string,
    workspaceId: string,
    channelId: string,
  ): Effect.Effect<ChannelList, ChannelsCallFailure>;

  /**
   * The token's person leaves a channel, at `POST …/leave`; answers their
   * channels after it.
   */
  leaveChannel(
    token: string,
    workspaceId: string,
    channelId: string,
  ): Effect.Effect<ChannelList, ChannelsCallFailure>;

  /** The people in a channel, from `GET …/channels/<channelId>/members`. */
  listChannelMembers(
    token: string,
    workspaceId: string,
    channelId: string,
  ): Effect.Effect<ChannelMemberList, ChannelsCallFailure>;

  /** The other companies that share a channel through Slack, from `GET …/channels/<channelId>/companies`. */
  listChannelCompanies(
    token: string,
    workspaceId: string,
    channelId: string,
  ): Effect.Effect<ChannelCompanies, ChannelsCallFailure>;

  /** Unmatched Slack-only people matching `query`, from `GET …/channels/<channelId>/slack-people`. */
  searchChannelSlackPeople(
    token: string,
    workspaceId: string,
    channelId: string,
    query: string,
  ): Effect.Effect<ChannelSlackPeopleList, ChannelsCallFailure>;

  /** Adds a member of the workspace to a channel, at `POST …/members`; answers its people. */
  addChannelMember(
    token: string,
    workspaceId: string,
    channelId: string,
    userId: string,
  ): Effect.Effect<ChannelMemberList, ChannelsCallFailure>;

  /** Removes a person from a channel, at `DELETE …/members/<userId>`; answers its people. */
  removeChannelMember(
    token: string,
    workspaceId: string,
    channelId: string,
    userId: string,
  ): Effect.Effect<ChannelMemberList, ChannelsCallFailure>;

  /**
   * Sets the token's person's own notification setting for a channel or
   * conversation, at `PUT …/channels/<channelId>/notification-setting`,
   * and answers the setting stored. A 403 `WorkspaceActionNotAllowed`
   * means the person is not in the channel.
   */
  setChannelNotify(
    token: string,
    workspaceId: string,
    channelId: string,
    setting: ChannelNotify,
  ): Effect.Effect<ChannelNotifySaved, ChannelsCallFailure>;

  /**
   * Stars or unstars a channel or conversation for the token's person, at
   * `PUT …/channels/<channelId>/favorite`, and answers whether it is
   * starred now. A 403 `WorkspaceActionNotAllowed` means the person is not
   * in the channel.
   */
  setChannelFavorite(
    token: string,
    workspaceId: string,
    channelId: string,
    favorite: boolean,
  ): Effect.Effect<ChannelFavoriteSaved, ChannelsCallFailure>;

  /**
   * The people the token's person may start a one-to-one with, from
   * `GET …/conversation-candidates`.
   */
  listConversationCandidates(
    token: string,
    workspaceId: string,
  ): Effect.Effect<ConversationCandidateList, ChannelsCallFailure>;

  /**
   * The conversation of the token's person and `userIds`, without
   * starting one, from `POST …/conversations/find`: `null` when they have
   * none. Refused, as starting it would be, for people who may not
   * converse.
   */
  findConversation(
    token: string,
    workspaceId: string,
    userIds: ReadonlyArray<string>,
  ): Effect.Effect<FoundConversation, ChannelsCallFailure>;

  /**
   * Starts the conversation of the token's person and `userIds`, or opens
   * the one they have, at `POST …/conversations`. No one else opens the
   * person's notes.
   */
  startConversation(
    token: string,
    workspaceId: string,
    userIds: ReadonlyArray<string>,
  ): Effect.Effect<OpenedConversation, ChannelsCallFailure>;

  /**
   * Adds people to a conversation, at `POST …/conversations/<channelId>/people`:
   * makes, or opens, the conversation of the larger set.
   */
  addConversationPeople(
    token: string,
    workspaceId: string,
    channelId: string,
    userIds: ReadonlyArray<string>,
    history: ConversationHistory,
  ): Effect.Effect<OpenedConversation, ChannelsCallFailure>;

  /**
   * Hides a conversation from the token's person's list until its next
   * message, at `POST …/conversations/<channelId>/hide`.
   */
  hideConversation(
    token: string,
    workspaceId: string,
    channelId: string,
  ): Effect.Effect<ConversationHidden, ChannelsCallFailure>;
}

export const makeChannelsApi = ({ sendReadingRefusals }: ServerApiTransport): ChannelsApi => ({
  listChannels: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceChannelsPath(workspaceId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeChannelList,
    ),

  listPublicChannels: (token, workspaceId) =>
    sendReadingRefusals(
      publicChannelsPath(workspaceId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodePublicChannelList,
    ),

  createChannel: (token, workspaceId, channel) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeCreateChannel(channel));
      return yield* sendReadingRefusals(
        workspaceChannelsPath(workspaceId),
        jsonRequest("POST", body, bearer(token)),
        [noSuchWorkspace, nameTaken],
        decodeChannel,
      );
    }),

  renameChannel: (token, workspaceId, channelId, name) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeRenameChannel({ name }));
      return yield* sendReadingRefusals(
        channelPath(workspaceId, channelId),
        jsonRequest("PATCH", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel, nameTaken],
        decodeChannel,
      );
    }),

  setChannelDescription: (token, workspaceId, channelId, description) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSetChannelDescription({ description }));
      return yield* sendReadingRefusals(
        channelDescriptionPath(workspaceId, channelId),
        jsonRequest("PUT", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel],
        decodeChannel,
      );
    }),

  setChannelArchived: (token, workspaceId, channelId, archived) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSetChannelArchived({ archived }));
      return yield* sendReadingRefusals(
        channelArchivePath(workspaceId, channelId),
        jsonRequest("PUT", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel],
        decodeChannel,
      );
    }),

  joinChannel: (token, workspaceId, channelId) =>
    sendReadingRefusals(
      joinChannelPath(workspaceId, channelId),
      bodylessJsonRequest("POST", bearer(token)),
      [noSuchWorkspace, noSuchChannel],
      decodeChannelList,
    ),

  leaveChannel: (token, workspaceId, channelId) =>
    sendReadingRefusals(
      leaveChannelPath(workspaceId, channelId),
      bodylessJsonRequest("POST", bearer(token)),
      [noSuchWorkspace, noSuchChannel],
      decodeChannelList,
    ),

  listChannelMembers: (token, workspaceId, channelId) =>
    sendReadingRefusals(
      channelMembersPath(workspaceId, channelId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace, noSuchChannel],
      decodeChannelMemberList,
    ),

  listChannelCompanies: (token, workspaceId, channelId) =>
    sendReadingRefusals(
      channelCompaniesPath(workspaceId, channelId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace, noSuchChannel],
      decodeChannelCompanies,
    ),

  searchChannelSlackPeople: (token, workspaceId, channelId, query) =>
    sendReadingRefusals(
      channelSlackPeoplePath(workspaceId, channelId, query),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace, noSuchChannel],
      decodeChannelSlackPeopleList,
    ),

  addChannelMember: (token, workspaceId, channelId, userId) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeAddChannelMember({ userId }));
      return yield* sendReadingRefusals(
        channelMembersPath(workspaceId, channelId),
        jsonRequest("POST", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel, noSuchMember],
        decodeChannelMemberList,
      );
    }),

  removeChannelMember: (token, workspaceId, channelId, userId) =>
    sendReadingRefusals(
      channelMemberPath(workspaceId, channelId, userId),
      bodylessJsonRequest("DELETE", bearer(token)),
      [noSuchWorkspace, noSuchChannel, noSuchMember],
      decodeChannelMemberList,
    ),

  setChannelNotify: (token, workspaceId, channelId, setting) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSetChannelNotify({ setting }));
      return yield* sendReadingRefusals(
        channelNotifyPath(workspaceId, channelId),
        jsonRequest("PUT", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel],
        decodeChannelNotifySaved,
      );
    }),

  setChannelFavorite: (token, workspaceId, channelId, favorite) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSetChannelFavorite({ favorite }));
      return yield* sendReadingRefusals(
        channelFavoritePath(workspaceId, channelId),
        jsonRequest("PUT", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel],
        decodeChannelFavoriteSaved,
      );
    }),

  listConversationCandidates: (token, workspaceId) =>
    sendReadingRefusals(
      conversationCandidatesPath(workspaceId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeCandidates,
    ),

  findConversation: (token, workspaceId, userIds) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeStartConversation({ userIds }));
      return yield* sendReadingRefusals(
        findConversationPath(workspaceId),
        jsonRequest("POST", body, bearer(token)),
        // `MemberNotFound`: someone named is no longer an active member.
        [noSuchWorkspace, noSuchMember],
        decodeFoundConversation,
      );
    }),

  startConversation: (token, workspaceId, userIds) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeStartConversation({ userIds }));
      return yield* sendReadingRefusals(
        conversationsPath(workspaceId),
        jsonRequest("POST", body, bearer(token)),
        [noSuchWorkspace, noSuchMember],
        decodeOpenedConversation,
      );
    }),

  addConversationPeople: (token, workspaceId, channelId, userIds, history) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeAddConversationPeople({ userIds, history }));
      return yield* sendReadingRefusals(
        conversationPeoplePath(workspaceId, channelId),
        jsonRequest("POST", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel, noSuchMember],
        decodeOpenedConversation,
      );
    }),

  hideConversation: (token, workspaceId, channelId) =>
    sendReadingRefusals(
      hideConversationPath(workspaceId, channelId),
      bodylessJsonRequest("POST", bearer(token)),
      [noSuchWorkspace, noSuchChannel],
      decodeConversationHidden,
    ),
});
