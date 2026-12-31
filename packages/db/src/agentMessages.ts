import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { type AgentWorkspace, lockAgentWorkspace } from "./agentConnections.ts";
import type { AgentChannel } from "./agentReach.ts";
import { NoChannelAccess } from "./channels.ts";
import { toDatabaseError } from "./Database.ts";
import { type MessageToSend, sendMessageChecked } from "./messages.ts";
import { agentConnectionConversations } from "./schema.ts";

/**
 * `sendMessage` for a connected agent, as its person. In the send's own
 * transaction it checks again that the agent may send there, and holds that
 * until the message is in: nothing lands after the person turned sending off,
 * disconnected the agent, closed the conversation to it or left, or after an
 * admin turned agents off.
 *
 * Without files or a draft: an agent has neither.
 */
export const sendMessageAsAgent = (
  workspace: AgentWorkspace,
  { access, kind }: AgentChannel,
  input: Omit<MessageToSend, "fileIds" | "draftId"> & { readonly sentByAgent: string },
) => {
  const { connection, member } = workspace;
  if (access.workspaceId !== member.workspaceId || access.userId !== member.userId) {
    return Effect.fail(new NoChannelAccess());
  }
  return sendMessageChecked(access, input, (tx) =>
    Effect.gen(function* () {
      yield* lockAgentWorkspace(tx, workspace, "canSend");
      if (kind === "channel") {
        return;
      }
      const opened = yield* tx
        .select({ channelId: agentConnectionConversations.channelId })
        .from(agentConnectionConversations)
        .where(
          and(
            eq(agentConnectionConversations.connectionId, connection.id),
            eq(agentConnectionConversations.channelId, access.channelId),
            eq(agentConnectionConversations.userId, access.userId),
          ),
        )
        .for("key share")
        .pipe(Effect.mapError(toDatabaseError));
      yield* opened.length === 0 ? Effect.fail(new NoChannelAccess()) : Effect.void;
    }),
  ).pipe(Effect.withSpan("sendMessageAsAgent"));
};
