import {
  channelRow,
  dmLabel,
  pageOf,
  zekeWorkspacePageSize,
} from "@zeke/shared/agentWorkspaceReading";
import { conversationCompanyOf } from "@zeke/shared/conversationTitles";
import { cleanThreadLabel } from "@zeke/shared/agentText";
import type { Channel } from "@zeke/shared/Server";
import { Effect } from "effect";
import { z } from "zod";
import {
  type AgentConversation,
  closedDmsHint,
  defineAgentTool,
  givenText,
  refuseCall,
} from "../agentTool.ts";

/** A channel as an answer shows it, with who else reads it. */
export const channelOf = (channel: Channel) => {
  // Its link opens only in Zeke's own windows.
  const { markdownLink: _markdownLink, ...row } = channelRow(channel);
  const slack = channel.slack ?? null;
  return {
    ...row,
    ...(slack === null ? {} : { alsoInSlack: true }),
    ...(slack?.shared === true ? { anotherCompanyReadsIt: true } : {}),
  };
};

export const dmOf = (conversation: AgentConversation, viewerId: string) => {
  const companies = conversationCompanyOf(conversation.slackPeople);
  const hasOutsiders =
    conversation.slack?.external === true ||
    conversation.slackPeople.some(({ external }) => external);
  return {
    id: conversation.id,
    kind: "dm" as const,
    name: dmLabel(conversation, viewerId),
    isPrivate: true,
    ...(conversation.slack === null ? {} : { alsoInSlack: true }),
    ...(hasOutsiders ? { anotherCompanyReadsIt: true } : {}),
    ...(companies === null ? {} : { companies: cleanThreadLabel(companies, "another company") }),
  };
};

export const listChannels = defineAgentTool({
  name: "list_channels",
  title: "List channels",
  description:
    "List the channels the person is in, and the DMs they opened to you, with their IDs. `kind` tells a DM from a channel. `anotherCompanyReadsIt` means that people of another company read it through Slack. Nothing said in them is here: use read_channel or search_messages.",
  needs: "read",
  input: {
    limit: z
      .int()
      .min(1)
      .max(zekeWorkspacePageSize.max)
      .default(zekeWorkspacePageSize.usual)
      .describe("How many to give at most."),
    cursor: givenText(100).optional().describe("The `next` of the answer before."),
  },
  run: ({ workspace, reads }, { limit, cursor }) =>
    Effect.gen(function* () {
      const { channels, conversations } = yield* reads.channels(workspace);
      const page = pageOf(
        [
          ...channels.map(channelOf),
          ...conversations.map((each) => dmOf(each, workspace.member.userId)),
        ],
        { limit, ...(cursor === undefined ? {} : { cursor }) },
      );
      if (page === undefined) {
        return yield* refuseCall("Pass `cursor` as the answer before gave it, or start without.");
      }
      return {
        channels: page.shown,
        ...page.next,
        ...(conversations.length === 0 ? { hint: closedDmsHint(workspace.connection) } : {}),
      };
    }),
});
