import { isReactionEmoji, maxReactionsPerMessage } from "@zeke/shared/reactionEmoji";
import { canPostInChannel } from "@zeke/shared/workspacePermissions";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { type ChannelAccess, lockChannel, type NoChannelAccess } from "./channels.ts";
import { latestChangeOf } from "./latestSequence.ts";
import { type ChannelMessage, selectMessages, toChannelMessage } from "./messageRows.ts";
import { checkConversationPerson, type ConversationPersonGone } from "./messages.ts";
import { isNotDeleted, messageReactions, messages } from "./schema.ts";
import {
  type NotAWorkspaceMember,
  peopleOfKey,
  uuidShape,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Reactions on messages: one `message_reactions` row per message, emoji and
 * person (`schema.ts`).
 *
 * - Whoever may post where the message is may react to it and take their
 *   reaction back (`canPostInChannel`, and in a one-to-one the check a send
 *   makes of the other person): the same toggle both ways. A guest reacts
 *   where they post.
 * - One reaction per person per emoji per message (the primary key), and
 *   at most `maxReactionsPerMessage` different emoji on a message. Adding
 *   an emoji the message already carries is always allowed.
 * - A reaction changes the message: when a request adds or deletes a row,
 *   the message takes the channel's next change number under the channel's
 *   lock, as an edit does, touching nothing else (no text, `edited_at` or
 *   `edit_id`), so apps catch up the message, with its reactions, through
 *   the changed rows. A reaction on a reply stamps the reply alone. A
 *   request that changes nothing (adding a reaction already there, taking
 *   back one that is not) takes no number and tells nobody.
 * - A reaction never counts as unread or as a mention: nothing here writes
 *   a read position, a mention row or a sequence.
 * - Deleting a message deletes its reactions (`messageDeletes.ts`); a
 *   deleted message, also one still shown for its thread, takes none.
 * - A deleted account's reactions go through the user's foreign key
 *   cascade, which stamps no change number: apps that hold the message
 *   keep the old counts and names until they read it again for another
 *   reason (a newer change, a fresh page). Accepted: deleting an account
 *   is rare, and nothing else is wrong meanwhile.
 *
 * Reads carry each message's reactions in the page's one statement
 * (`reactionsOf` in `messageRows.ts`), naming ten people per emoji at
 * most. A read, and the count of different emoji under the channel lock
 * here, still walk every reaction row of the message: fine while
 * messages carry tens of reactions. Should messages with thousands become
 * common, the next step is a count column kept under the channel lock.
 *
 * Nothing here logs, or puts in an error, an emoji, an id or a name.
 */

/**
 * The message is not a message of this channel that may take a reaction:
 * an unknown id, an id that is not a uuid, another channel's or another
 * workspace's message, or a deleted one (also one still shown for its
 * thread). One error for all of them, as for an edit and a delete.
 */
export class ReactedMessageNotFound extends Schema.TaggedError<
  ReactedMessageNotFound,
  { readonly brand: unique symbol }
>()("ReactedMessageNotFound", {}) {}

/** The message is a conversation's history line, which takes no reaction. */
export class MessageNotReactable extends Schema.TaggedError<
  MessageNotReactable,
  { readonly brand: unique symbol }
>()("MessageNotReactable", {}) {}

/** A new emoji on a message that already carries `maxReactionsPerMessage` different ones. */
export class ReactionLimitReached extends Schema.TaggedError<
  ReactionLimitReached,
  { readonly brand: unique symbol }
>()("ReactionLimitReached", {}) {}

/** What {@link setReaction} answers. */
export interface ReactionSet {
  /** The message as it is now, with its reactions as the person sees them. */
  readonly message: ChannelMessage;
  /**
   * Whether a row was added or deleted, and so the message took a change
   * number (`message.change`): the room is told only then.
   */
  readonly changed: boolean;
}

/**
 * What the transaction needs to know of the message's reactions before it
 * writes: whether the person has this one, whether anyone has this emoji
 * on it, and how many different emoji it carries. One statement, each part
 * a range of the primary key `(message_id, emoji, user_id)`.
 */
const reactionFacts = (
  tx: Transaction,
  input: { readonly messageId: string; readonly emoji: string; readonly userId: string },
) =>
  tx
    .execute<{
      readonly mine: boolean;
      readonly emoji_used: boolean;
      readonly emoji_count: string | number;
    }>(
      sql`select
        exists (
          select 1 from ${messageReactions}
          where message_id = ${input.messageId}::uuid and emoji = ${input.emoji}
            and user_id = ${input.userId}
        ) as mine,
        exists (
          select 1 from ${messageReactions}
          where message_id = ${input.messageId}::uuid and emoji = ${input.emoji}
        ) as emoji_used,
        (
          select count(distinct emoji) from ${messageReactions}
          where message_id = ${input.messageId}::uuid
        ) as emoji_count`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => ({
        mine: row?.mine === true,
        emojiUsed: row?.emoji_used === true,
        emojiCount: Number(row?.emoji_count ?? 0),
      })),
    );

/**
 * Adds (`on: true`) or takes back (`on: false`) the person's reaction
 * `emoji` on message `messageId` in the channel `access` names, in one
 * transaction, and answers the message as it is now.
 *
 * The transaction starts with `lockChannel`, as a send, an edit and a
 * delete do: the person's member row, then the channel row. A person no
 * longer in the workspace fails with {@link NotAWorkspaceMember}, one who
 * can no longer see the channel with {@link NoChannelAccess}. Then, in this
 * order:
 *
 * 1. a message that is not a message of this channel, or that was deleted,
 *    fails with {@link ReactedMessageNotFound};
 * 2. a history line fails with {@link MessageNotReactable};
 * 3. someone who may not post there (they only view a public channel, or
 *    left it) fails with {@link WorkspaceRoleNotAllowed}, and in a
 *    one-to-one whose other person left the workspace with
 *    {@link ConversationPersonGone}, as a send does;
 * 4. adding a reaction the person has, or taking back one they do not,
 *    changes nothing (`changed: false`);
 * 5. a new emoji on a message with `maxReactionsPerMessage` different ones
 *    fails with {@link ReactionLimitReached}.
 *
 * Otherwise the row is inserted or deleted and the message takes the
 * channel's latest change plus 1 (`latestChangeOf`), under the lock.
 *
 * `emoji` must already be canonical (`reactionEmojiOf`, which the server
 * checks first): anything else is a bug in the caller, and a defect.
 */
export const setReaction = (
  access: ChannelAccess,
  input: { readonly messageId: string; readonly emoji: string; readonly on: boolean },
): Effect.Effect<
  ReactionSet,
  | NotAWorkspaceMember
  | NoChannelAccess
  | ReactedMessageNotFound
  | MessageNotReactable
  | WorkspaceRoleNotAllowed
  | ConversationPersonGone
  | ReactionLimitReached
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!isReactionEmoji(input.emoji)) {
      return yield* Effect.die(new Error("A reaction takes one emoji in its canonical form."));
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (!uuidShape.test(input.messageId)) {
          return yield* new ReactedMessageNotFound();
        }
        const [row] = yield* tx
          .select({ id: messages.id, kind: messages.kind })
          .from(messages)
          .where(
            and(
              eq(messages.workspaceId, access.workspaceId),
              eq(messages.channelId, access.channelId),
              eq(messages.id, input.messageId),
              isNotDeleted,
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return yield* new ReactedMessageNotFound();
        }
        if (row.kind !== "text") {
          return yield* new MessageNotReactable();
        }
        if (!canPostInChannel({ isInChannel: actor.isInChannel })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (channel.peopleKey !== null) {
          yield* checkConversationPerson(tx, access, peopleOfKey(channel.peopleKey));
        }
        const facts = yield* reactionFacts(tx, {
          messageId: row.id,
          emoji: input.emoji,
          userId: actor.userId,
        });
        const changed = input.on ? !facts.mine : facts.mine;
        if (changed && input.on) {
          if (!facts.emojiUsed && facts.emojiCount >= maxReactionsPerMessage) {
            return yield* new ReactionLimitReached();
          }
          yield* tx
            .insert(messageReactions)
            .values({
              workspaceId: access.workspaceId,
              channelId: access.channelId,
              messageId: row.id,
              emoji: input.emoji,
              userId: actor.userId,
            })
            .pipe(Effect.mapError(toDatabaseError));
        }
        if (changed && !input.on) {
          yield* tx
            .delete(messageReactions)
            .where(
              and(
                eq(messageReactions.messageId, row.id),
                eq(messageReactions.emoji, input.emoji),
                eq(messageReactions.userId, actor.userId),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        if (changed) {
          yield* tx
            .update(messages)
            .set({ change: sql`${latestChangeOf(access.workspaceId, access.channelId)} + 1` })
            .where(
              and(
                eq(messages.workspaceId, access.workspaceId),
                eq(messages.channelId, access.channelId),
                eq(messages.id, row.id),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        const [saved] = yield* selectMessages(tx, access, eq(messages.id, row.id)).pipe(
          Effect.mapError(toDatabaseError),
        );
        if (saved === undefined) {
          // The row was read under the channel's lock, and nothing removes a row.
          return yield* Effect.die(new Error("A message vanished inside its reaction."));
        }
        return { message: yield* toChannelMessage(tx, access, saved), changed };
      }),
    );
  }).pipe(Effect.withSpan("setReaction"));
