import type {
  ChannelOfMember,
  ConversationOfMember,
  ConversationSlackPersonDetails,
  WorkspaceMember,
} from "@zeke/db";
import {
  type Channel,
  ChannelList,
  type Conversation,
  type ConversationSlackPerson,
} from "@zeke/shared/Server";
import { DateTime, Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Channels } from "./Channels.ts";
import { Conversations } from "./Conversations.ts";
import { privateResponse } from "./jsonRoutes.ts";

/**
 * The person's own `ChannelList`: their channels and the conversations in
 * their list, in one answer. `GET channels` and joining or leaving a
 * channel answer it, and the conversation routes answer a conversation as
 * `toConversation` writes it, so it lives here, apart from both route
 * files.
 */

const encodeChannelList = HttpServerResponse.schemaJson(ChannelList);

/** A channel from `@zeke/db` as the `Channel` Schema's value. */
export const toChannel = ({ archivedAt, createdAt, ...channel }: ChannelOfMember): Channel => ({
  _tag: "Channel",
  ...channel,
  archivedAt: archivedAt === null ? null : DateTime.fromDateUnsafe(archivedAt),
  createdAt: DateTime.fromDateUnsafe(createdAt),
});

/** Serializes `@zeke/db`'s Slack-only conversation people for the wire, omitting `hasPicture` and `inactive` when `false`. */
export const wireConversationSlackPeople = (
  people: ReadonlyArray<ConversationSlackPersonDetails>,
): ReadonlyArray<ConversationSlackPerson> =>
  people.map(({ hasPicture, inactive, ...person }) => ({
    ...person,
    ...(hasPicture ? { hasPicture: true } : {}),
    ...(inactive ? { inactive: true } : {}),
  }));

/** A conversation from `@zeke/db` as the `Conversation` Schema's value. */
export const toConversation = (conversation: ConversationOfMember): Conversation => ({
  _tag: "Conversation",
  id: conversation.id,
  people: conversation.people,
  ...(conversation.slackPeople.length === 0
    ? {}
    : { slackPeople: wireConversationSlackPeople(conversation.slackPeople) }),
  ...(conversation.slack === null
    ? {}
    : {
        slack: {
          kind: conversation.slack.kind,
          external: conversation.slack.external,
          broughtInByUserId: conversation.slack.broughtInByUserId,
          broughtInByName: conversation.slack.broughtInByName,
          linkedAt: DateTime.fromDateUnsafe(conversation.slack.linkedAt),
          ...(conversation.slack.history === null ? {} : { history: conversation.slack.history }),
          outbound: conversation.slack.outbound,
          ...(conversation.slack.canStop ? { canStop: true as const } : {}),
        },
      }),
  ...(conversation.slackStopped ? { slackStopped: true as const } : {}),
  lastEntryAt:
    conversation.lastEntryAt === null ? null : DateTime.fromDateUnsafe(conversation.lastEntryAt),
  isNotes: conversation.isNotes,
  isFavorite: conversation.isFavorite,
  lastEntryPreview: conversation.lastEntryPreview,
  pinnedCount: conversation.pinnedCount,
});

/**
 * Reads the member's channels and the conversations they can reach, the
 * two at once, and answers them as their `ChannelList`: the conversations
 * in their list, and those out of it (hidden), both as ids
 * (`unlistedConversationIds`) and in full for the DMs list
 * (`hiddenConversations`). One read of the conversations, so none is in
 * both or in neither.
 */
export const channelListResponse = (member: WorkspaceMember) =>
  Effect.gen(function* () {
    const [channels, directory] = yield* Effect.all(
      [(yield* Channels).list(member), (yield* Conversations).directory(member)],
      { concurrency: "unbounded" },
    );
    return yield* encodeChannelList(
      {
        _tag: "ChannelList",
        channels: channels.map(toChannel),
        conversations: directory.listed.map(toConversation),
        unlistedConversationIds: directory.hidden.map((conversation) => conversation.id),
        hiddenConversations: directory.hidden.map(toConversation),
        agentSendSupported: true,
      },
      privateResponse,
    );
  });
