import type { ChannelMessage, SentMessage } from "@zeke/db";
import { Context, Effect } from "effect";
import type { MessagePushJob, PushWork, ReactionPushJob } from "./push/pushJobs.ts";
import type { Rooms } from "./Rooms.ts";

/**
 * Mobile pushes, as the writes start them: after a committed send or
 * reaction, a job of ids goes to the push queue (`push/pushQueue.ts`),
 * whose consumer decides who hears it from Postgres
 * (`push/pushService.ts`). Never fails, and never delays the answer.
 * `Server.ts` builds it over the queue; tests provide their own.
 */

/** Where a write happened: from a `ChannelAccess`, or a Slack message's place. */
interface PushPlace {
  readonly workspaceId: string;
  readonly channelId: string;
}

/**
 * The job of a message just saved, when it is new: the channel's latest
 * and not deleted, as the room's notice says (`tellChannelMessage`), so a
 * client's retry answered with an older message pushes nothing again.
 */
export const messagePushJobOf = (
  place: PushPlace,
  sent: SentMessage,
): MessagePushJob | undefined =>
  sent.message.sequence === sent.latestSequence && sent.message.deletedAt === null
    ? {
        kind: "message",
        workspaceId: place.workspaceId,
        channelId: place.channelId,
        messageId: sent.message.id,
      }
    : undefined;

/**
 * The job of a reaction just set, when the author would hear of it, as
 * the room's notice decides (`tellReactionChanged`): added, by someone
 * with an account who is not the author, to a message not deleted.
 */
export const reactionPushJobOf = (
  place: PushPlace & { readonly userId: string | null },
  reaction: {
    readonly emoji: string;
    readonly added: boolean;
    readonly message: ChannelMessage;
  },
): ReactionPushJob | undefined => {
  const authorUserId = reaction.message.author?.userId;
  const reactorUserId = place.userId;
  return reaction.added &&
    reactorUserId !== null &&
    authorUserId !== undefined &&
    authorUserId !== reactorUserId &&
    reaction.message.deletedAt === null
    ? {
        kind: "reaction",
        workspaceId: place.workspaceId,
        channelId: place.channelId,
        messageId: reaction.message.id,
        reactorUserId,
        emoji: reaction.emoji,
      }
    : undefined;
};

export class Push extends Context.Service<
  Push,
  {
    /** A message was sent: queues its push job, if it is new ({@link messagePushJobOf}). */
    readonly messageSent: (place: PushPlace, sent: SentMessage) => Effect.Effect<void>;
    /** A reaction was set: queues its push job, if it tells the author ({@link reactionPushJobOf}). */
    readonly reactionChanged: (
      place: PushPlace & { readonly userId: string | null },
      reaction: {
        readonly emoji: string;
        readonly added: boolean;
        readonly message: ChannelMessage;
      },
    ) => Effect.Effect<void>;
  }
>()("@zeke/server/Push") {
  /** For a server without the push queue: nothing is queued. */
  static readonly none = Push.of({
    messageSent: () => Effect.void,
    reactionChanged: () => Effect.void,
  });

  /** Queues jobs to `work` after the current request (`Rooms.inBackground`). */
  static readonly make = (work: PushWork, inBackground: Rooms["Service"]["inBackground"]) => {
    const enqueue = (job: MessagePushJob | ReactionPushJob | undefined) =>
      job === undefined ? Effect.void : inBackground(work.enqueue([job]));
    return Push.of({
      messageSent: (place, sent) => enqueue(messagePushJobOf(place, sent)),
      reactionChanged: (place, reaction) => enqueue(reactionPushJobOf(place, reaction)),
    });
  };
}
