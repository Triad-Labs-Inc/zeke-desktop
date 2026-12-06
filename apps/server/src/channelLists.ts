import type { ChannelOfMember, ConversationOfMember, WorkspaceMember } from "@zeke/db";
import { type Channel, ChannelList, type Conversation } from "@zeke/shared";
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
export const toChannel = (channel: ChannelOfMember): Channel => ({ _tag: "Channel", ...channel });

/** A conversation from `@zeke/db` as the `Conversation` Schema's value. */
export const toConversation = (conversation: ConversationOfMember): Conversation => ({
  _tag: "Conversation",
  id: conversation.id,
  people: conversation.people,
  ...(conversation.slackPeople.length === 0 ? {} : { slackPeople: conversation.slackPeople }),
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
        },
      }),
  lastEntryAt:
    conversation.lastEntryAt === null ? null : DateTime.fromDateUnsafe(conversation.lastEntryAt),
  isNotes: conversation.isNotes,
  isFavorite: conversation.isFavorite,
});

/**
 * Reads the member's channels and conversations, the two at once, then the
 * conversations they can reach that the list leaves out, and answers them
 * as their `ChannelList`.
 */
export const channelListResponse = (member: WorkspaceMember) =>
  Effect.gen(function* () {
    const conversationsService = yield* Conversations;
    const [channels, conversations] = yield* Effect.all(
      [(yield* Channels).list(member), conversationsService.list(member)],
      { concurrency: "unbounded" },
    );
    const unlisted = yield* conversationsService.unlisted(
      member,
      conversations.map((conversation) => conversation.id),
    );
    return yield* encodeChannelList(
      {
        _tag: "ChannelList",
        channels: channels.map(toChannel),
        conversations: conversations.map(toConversation),
        unlistedConversationIds: [...unlisted],
      },
      privateResponse,
    );
  });
