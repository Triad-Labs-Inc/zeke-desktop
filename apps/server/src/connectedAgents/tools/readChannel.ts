import { cleanThreadLabel } from "@zeke/shared/agentText";
import {
  readMessages,
  readNewerMessages,
  readReplies,
  zekeMessagePageSize,
} from "@zeke/shared/agentWorkspaceReading";
import { type Message, messagePageMaxLimit } from "@zeke/shared/Server";
import { Effect } from "effect";
import { z } from "zod";
import {
  type AgentReads,
  defineAgentTool,
  givenText,
  type ReachedChannel,
  refuseCall,
} from "../agentTool.ts";

/** A page after a position holds every reply, so a busy thread can fill one with nothing to show. */
const maxNewerPages = 5;

const readNewer = (reads: AgentReads, { channel }: ReachedChannel, after: number, limit: number) =>
  Effect.gen(function* () {
    const messages: Array<Message & { readonly position: number }> = [];
    let reached = after;
    let hasMore = true;
    for (let page = 0; page < maxNewerPages && hasMore && messages.length < limit; page += 1) {
      const next = yield* reads.messagesAfter(channel, {
        after: reached,
        limit: messagePageMaxLimit,
      });
      messages.push(...next.messages.filter(({ reply }) => reply === null || reply.alsoInChannel));
      const last = next.messages.at(-1)?.position;
      hasMore = next.hasMore && last !== undefined;
      reached = last ?? reached;
    }
    return { messages, hasMore, reached };
  });

/** Each row with the agent that sent it as its author, when one did. */
const withAgents = <Row extends { readonly id: string }>(
  rows: ReadonlyArray<Row>,
  messages: ReadonlyArray<Message>,
) => {
  const agents = new Map(messages.map(({ id, sentByAgent }) => [id, sentByAgent]));
  return rows.map((row) => {
    const agent = agents.get(row.id);
    return agent === undefined ? row : { ...row, sentByAgent: cleanThreadLabel(agent, "an agent") };
  });
};

const position = z.int().min(0);

export const readChannel = defineAgentTool({
  name: "read_channel",
  title: "Read a channel",
  description:
    "Read what was said in a channel the person is in, or in a DM they opened to you: the newest messages unless you ask for others, each page oldest first. Give `thread` to read one message with its replies. `older` and `newer` in the answer hold what to add for the pages around it. Reading marks nothing as read for the person.",
  needs: "read",
  names: { channel: "required" },
  input: {
    thread: givenText(100)
      .optional()
      .describe("A message's ID: that message and its replies, the newest replies first."),
    before: position.optional().describe("Only what is older: a `before` an answer gave you."),
    after: position
      .optional()
      .describe("Only what is newer: an `after` an answer gave you. Not with `thread`."),
    limit: z
      .int()
      .min(1)
      .max(zekeMessagePageSize.max)
      .default(zekeMessagePageSize.usual)
      .describe("How many messages to give at most."),
  },
  run: ({ reads, channel: reached }, { thread, before, after, limit }) =>
    Effect.gen(function* () {
      if (after !== undefined && (before !== undefined || thread !== undefined)) {
        return yield* refuseCall("Pass `after` alone, without `before` or `thread`.");
      }
      const { id, kind, name } = reached.place;
      const channel = { id, kind, name };
      if (thread !== undefined) {
        const page = yield* reads.thread(reached.channel, {
          parentMessageId: thread,
          before,
          limit,
        });
        if (page === undefined) {
          return yield* refuseCall(
            "There is no message with that ID in this channel that starts a thread.",
          );
        }
        const read = readReplies(reached.place, page);
        const [message] = withAgents([read.message], [page.parent]);
        return { ...read, channel, message, replies: withAgents(read.replies, page.replies) };
      }
      if (after !== undefined) {
        const newer = yield* readNewer(reads, reached, after, limit);
        const read = readNewerMessages(reached.place, newer, limit);
        return { ...read, channel, messages: withAgents(read.messages, newer.messages) };
      }
      const page = yield* reads.messagesBefore(reached.channel, { before, limit });
      const read = readMessages(reached.place, page, before);
      return { ...read, channel, messages: withAgents(read.messages, page.messages) };
    }),
});
