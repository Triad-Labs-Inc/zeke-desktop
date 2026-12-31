import {
  type AgentWorkspace,
  type ChannelMessage,
  findSentMessage,
  type MentionRowsWritten,
} from "@zeke/db";
import { Effect } from "effect";
import type { SendAsAgent } from "../messageSending.ts";
import { agentLabelOf } from "./appIdentity.ts";
import type { ReachedChannel } from "./agentTool.ts";

/** What a tool that sends may use (`agentTool.ts` hands it over). */
export interface AgentSendingDeps {
  /** Whether a connection, by its id, may send another message now. */
  readonly allowsSend: (connectionId: string) => Effect.Effect<boolean>;
  readonly sendAsAgent: SendAsAgent;
}

export interface TextToSend {
  readonly text: string;
  /** The message whose thread it goes to. */
  readonly thread: string | undefined;
}

export interface SentByAgent {
  readonly message: ChannelMessage;
  /** Whether an earlier call with the same id had sent it. */
  readonly alreadySent: boolean;
  /** Who it counts as a mention for; `null` when nobody, or when it was sent before. */
  readonly mentioned: MentionRowsWritten | null;
}

/**
 * The id a message is saved under, by which the send finds the one it saved
 * before. It is made from the connection and the channel too, and is of
 * another version than the ids of Zeke's apps, so the same `callId` elsewhere
 * is another message.
 */
export const clientMessageIdOf = (connectionId: string, channelId: string, callId: string) =>
  Effect.promise(async () => {
    const asked = new TextEncoder().encode(JSON.stringify([connectionId, channelId, callId]));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", asked)).slice(0, 16);
    const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
    // Version 8, made in a way of one's own (RFC 9562).
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
  });

/** Whether an earlier call with this `callId` sent its message, deleted since or not. */
export const wasSentBefore = (
  { connection }: AgentWorkspace,
  { channel: { access } }: ReachedChannel,
  callId: string,
) =>
  clientMessageIdOf(connection.id, access.channelId, callId).pipe(
    Effect.flatMap((clientMessageId) => findSentMessage(access, clientMessageId)),
    Effect.map((message) => message !== null),
  );

export const sendWith = (
  { sendAsAgent }: AgentSendingDeps,
  workspace: AgentWorkspace,
  { channel }: ReachedChannel,
  callId: string,
  { text, thread }: TextToSend,
) =>
  Effect.gen(function* () {
    const { connection } = workspace;
    const sent = yield* sendAsAgent(workspace, channel, {
      clientMessageId: yield* clientMessageIdOf(connection.id, channel.access.channelId, callId),
      text,
      reply: thread === undefined ? null : { parentMessageId: thread, alsoInChannel: false },
      sentByAgent: agentLabelOf(connection.app),
    });
    const said: SentByAgent = {
      message: sent.message,
      alreadySent: !sent.inserted,
      mentioned: sent.mentionRows,
    };
    return said;
  });
