import { and, eq } from "drizzle-orm";
import { type Duration, Effect } from "effect";
import { type AgentWorkspace, lockAgentWorkspace } from "./agentConnections.ts";
import type { AgentChannel } from "./agentReach.ts";
import { NoChannelAccess } from "./channels.ts";
import { toDatabaseError, type Transaction } from "./Database.ts";
import { type MessageToSend, sendMessageChecked } from "./messages.ts";
import { agentConnectionConversations } from "./schema.ts";

/**
 * `sendMessage` for a connected agent, as its person. In the send's own
 * transaction it checks again that the agent may send there, and holds that
 * until the message is in: nothing lands after the person turned sending off,
 * disconnected the agent, closed the conversation to it or left, or after an
 * admin turned agents off.
 *
 * It waits for its locks for `waitAtMost`. What comes after them has no limit:
 * one that ran out while the message is saved would call it not sent, and
 * nobody would be told of it.
 *
 * Without files or a draft: an agent has neither.
 */
export const sendMessageAsAgent = (
  workspace: AgentWorkspace,
  { access, kind }: AgentChannel,
  input: Omit<MessageToSend, "fileIds" | "draftId"> & {
    readonly sentByAgent: string;
    readonly waitAtMost: Duration.Input;
  },
) => {
  const { connection, member } = workspace;
  if (access.workspaceId !== member.workspaceId || access.userId !== member.userId) {
    return Effect.fail(new NoChannelAccess());
  }
  const checkPlace = (tx: Transaction, isInChannel: boolean) =>
    Effect.gen(function* () {
      yield* lockAgentWorkspace(tx, workspace, "canSend");
      // Of a public channel they left, too: the person could still read it, the agent can't.
      if (!isInChannel) {
        return yield* Effect.fail(new NoChannelAccess());
      }
      if (kind === "channel") {
        return yield* Effect.void;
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
      return yield* opened.length === 0 ? Effect.fail(new NoChannelAccess()) : Effect.void;
    });
  return sendMessageChecked(access, input, (tx, locking) =>
    locking.pipe(
      Effect.tap(({ actor }) => checkPlace(tx, actor.isInChannel)),
      Effect.timeout(input.waitAtMost),
    ),
  ).pipe(Effect.withSpan("sendMessageAsAgent"));
};
