import {
  channelLabel,
  decodeSearchCursor,
  dmLabel,
  encodeSearchCursor,
  searchHitRow,
  zekeSearchPageSize,
} from "@zeke/shared/agentWorkspaceReading";
import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import type { SearchMessageHit } from "@zeke/shared/Server";
import { searchMaxAuthorUserIdLength, searchMaxQueryLength } from "@zeke/shared/searchQuery";
import { Effect } from "effect";
import { z } from "zod";
import {
  type AgentConversation,
  closedDmsHint,
  defineAgentTool,
  givenText,
  refuseCall,
} from "../agentTool.ts";

const placeOf = (
  { channelId: id, channelKind, channelName }: SearchMessageHit,
  opened: ReadonlyMap<string, AgentConversation>,
  viewerId: string,
) => {
  if (channelKind === "channel") {
    return { id, kind: "channel", name: channelLabel({ name: channelName ?? "" }) };
  }
  const conversation = opened.get(id);
  // Closed since the search found it.
  return conversation === undefined
    ? undefined
    : { id, kind: "dm", name: dmLabel(conversation, viewerId) };
};

export const searchMessages = defineAgentTool({
  name: "search_messages",
  title: "Search messages",
  description:
    "Find messages by the words in them, newest first, in the channels the person is in and the DMs they opened to you. Give `query`, `from`, or both. Each hit is an excerpt: read more with read_channel, giving the hit's `channel.id` and `thread`.",
  needs: "read",
  names: { channel: "optional" },
  input: {
    query: givenText(searchMaxQueryLength)
      .optional()
      .describe("Plain words. A message must hold every one."),
    from: givenText(searchMaxAuthorUserIdLength)
      .optional()
      .describe("Only what this person wrote: their ID, from list_members."),
    limit: z
      .int()
      .min(1)
      .max(zekeSearchPageSize.max)
      .default(zekeSearchPageSize.usual)
      .describe("How many to give at most."),
    cursor: givenText(2_000).optional().describe("The `next` of the answer before."),
  },
  run: ({ workspace, reads, channel }, { query, from, limit, cursor }) =>
    Effect.gen(function* () {
      if (query === undefined && from === undefined) {
        return yield* refuseCall("Give `query`, `from`, or both.");
      }
      const start = cursor === undefined ? undefined : decodeSearchCursor(cursor);
      if (start === null || (start !== undefined && !reads.isCursorOf("messages", start))) {
        return yield* refuseCall("Pass `cursor` as the answer before gave it, or start without.");
      }
      const { hits, nextCursor } = yield* reads.search(workspace, {
        text: query ?? "",
        channel: channel?.channel,
        authorUserId: from,
        limit,
        cursor: start,
      });
      const mentioned = new Set(hits.flatMap(({ excerpt }) => mentionClaimsOf(excerpt).userIds));
      const [names, opened] = yield* Effect.all(
        [
          reads.names(workspace, [...mentioned]),
          hits.some(({ channelKind }) => channelKind === "conversation")
            ? reads.conversations(workspace)
            : Effect.succeed(new Map<string, AgentConversation>()),
        ],
        { concurrency: 2 },
      );
      return {
        messages: hits.flatMap((hit) => {
          const place = placeOf(hit, opened, workspace.member.userId);
          return place === undefined ? [] : [{ channel: place, ...searchHitRow(hit, names) }];
        }),
        ...(nextCursor === null ? {} : { next: encodeSearchCursor(nextCursor) }),
        ...(hits.length === 0
          ? { hint: `Nothing was found. ${closedDmsHint(workspace.connection)}` }
          : {}),
      };
    }),
});
