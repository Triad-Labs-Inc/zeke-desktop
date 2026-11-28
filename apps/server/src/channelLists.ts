import type { ChannelOfMember, ConversationOfMember, WorkspaceMember } from "@zeke/db";
import { type Channel, ChannelList, type Conversation } from "@zeke/shared";
import { DateTime, Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Channels } from "./Channels.ts";
import { Conversations } from "./Conversations.ts";
import { privateResponse } from "./jsonRoutes.ts";

/**
 * The person's own `ChannelList`: their channels and the conversations in
 * their list, in one answer. `GET channels`, joining or leaving a channel,
 * and hiding a conversation answer it, so it lives here, apart from both
 * route files.
 */

const encodeChannelList = HttpServerResponse.schemaJson(ChannelList);

/** A channel from `@zeke/db` as the `Channel` Schema's value. */
export const toChannel = (channel: ChannelOfMember): Channel => ({ _tag: "Channel", ...channel });

/** A conversation from `@zeke/db` as the `Conversation` Schema's value. */
export const toConversation = (conversation: ConversationOfMember): Conversation => ({
  _tag: "Conversation",
  id: conversation.id,
  people: conversation.people,
  lastEntryAt:
    conversation.lastEntryAt === null ? null : DateTime.fromDateUnsafe(conversation.lastEntryAt),
});

/** Reads the member's channels and conversations, and answers them as their `ChannelList`. */
export const channelListResponse = (member: WorkspaceMember) =>
  Effect.gen(function* () {
    const channels = yield* (yield* Channels).list(member);
    const conversations = yield* (yield* Conversations).list(member);
    return yield* encodeChannelList(
      {
        _tag: "ChannelList",
        channels: channels.map(toChannel),
        conversations: conversations.map(toConversation),
      },
      privateResponse,
    );
  });
