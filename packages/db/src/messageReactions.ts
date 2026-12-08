import { customEmojiNameOfReaction } from "@zeke/shared/customEmojiNames";
import { isReaction, maxReactionsPerMessage } from "@zeke/shared/reactionEmoji";
import { canPostInChannel } from "@zeke/shared/workspacePermissions";
import { eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  type ChannelAccess,
  ChannelArchived,
  lockChannel,
  type NoChannelAccess,
} from "./channels.ts";
import { latestChangeOf } from "./latestSequence.ts";
import { type ChannelMessage, selectMessages, toChannelMessage } from "./messageRows.ts";
import { checkConversationPerson, type ConversationPersonGone } from "./messages.ts";
import { messageReactions, messages, slackReactions } from "./schema.ts";
import {
  type NotAWorkspaceMember,
  splitPeopleKey,
  uuidShape,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";
import {
  isInSlack,
  queueSlackJob,
  type SlackAccountNeeded,
  slackReactionAs,
  slackSyncOf,
} from "./slack/slackOutbound.ts";

/**
 * Reactions on messages: one `message_reactions` row per message, emoji and
 * person (`schema.ts`).
 *
 * - Whoever may post where the message is may react to it and take their
 *   reaction back (`canPostInChannel`, and in a one-to-one the check a send
 *   makes of the other person): the same toggle both ways. A guest reacts
 *   where they post.
 * - One reaction per person per emoji per message (the primary key), and
 *   at most `maxReactionsPerMessage` different emoji on a message, counting
 *   the reactions made in Slack (`slack_reactions`, not taken back) too. Adding
 *   an emoji the message already carries is always allowed. A reaction
 *   from Slack that would pass the limit is not kept (`setSlackReaction`):
 *   Slack allows more, and Zeke never shows more than the limit.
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
 * here (only when a reaction adds an emoji new to the message), still walk
 * every reaction row of the message: fine while messages carry tens of
 * reactions. Should messages with thousands become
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
>()("MessageNotReactable", { reason: Schema.Literals(["not-text"]) }) {}

/** A new emoji on a message that already carries `maxReactionsPerMessage` different ones. */
export class ReactionLimitReached extends Schema.TaggedError<
  ReactionLimitReached,
  { readonly brand: unique symbol }
>()("ReactionLimitReached", {}) {}

/**
 * A custom emoji's reaction (`:name:`) the message does not carry yet, of a
 * name the workspace has no emoji for: a reaction can be any emoji the
 * workspace has, and one already on the message (its emoji removed since),
 * never a name made up.
 */
export class ReactionEmojiUnknown extends Schema.TaggedError<
  ReactionEmojiUnknown,
  { readonly brand: unique symbol }
>()("ReactionEmojiUnknown", {}) {}

/** What {@link setReaction} answers. */
export interface ReactionSet {
  /**
   * The message as it is now, with its reactions as the person sees them,
   * read after the transaction committed: it may already show a later
   * change of someone else's (a newer change number, or a delete).
   */
  readonly message: ChannelMessage;
  /** Whether a row was added or deleted, and so the message took a change number. */
  readonly changed: boolean;
  /**
   * The change number this request gave the message, under the channel's
   * lock, or `null` when it changed nothing: the room is told only then,
   * with this number.
   */
  readonly change: number | null;
  /**
   * In a channel synced with Slack, the job that sets the reaction there
   * as the person (`slackOutbound.ts`); missing when nothing goes to Slack.
   */
  readonly slackJobId?: string;
}

/** The message and the person a reaction names. */
interface ReactionTarget {
  readonly messageId: string;
  readonly emoji: string;
  readonly userId: string;
  readonly on: boolean;
}

/**
 * The one read under the lock: the message (none when it is not a message
 * of this channel or was deleted), its kind, whether the person has this
 * reaction, whether anyone has this emoji on it, and, only for an add of
 * an emoji new to the message, how many different emoji it carries (a
 * `case` runs that subquery only then). Each reaction part is a range of
 * the primary key `(message_id, emoji, user_id)`, or of
 * `slack_reactions`' `(message_id, emoji, slack_person_id)`.
 */
const reactionFacts = (tx: Transaction, access: ChannelAccess, target: ReactionTarget) => {
  // A custom emoji's name, for whether the workspace has it (by the primary
  // key of `custom_emoji_names`) and whether Slack knows it.
  const customName = customEmojiNameOfReaction(target.emoji);
  // Reactions made in Slack (`slack_reactions`) count too: the message
  // shows them beside Zeke's.
  const emojiUsed = sql`exists (
    select 1 from ${messageReactions} as reaction
    where reaction.message_id = message.id and reaction.emoji = ${target.emoji}
    union all
    select 1 from ${slackReactions} as reaction
    where reaction.message_id = message.id and reaction.emoji = ${target.emoji}
      and not reaction.removed
  )`;
  return tx
    .execute<{
      readonly id: string;
      readonly kind: string;
      readonly from_slack: boolean;
      readonly mine: boolean;
      readonly emoji_used: boolean;
      readonly emoji_count: string | number | null;
      readonly custom: ReadonlyArray<boolean> | null;
    }>(
      sql`select message.id, message.kind,
        message.slack_author_id is not null as from_slack,
        exists (
          select 1 from ${messageReactions} as reaction
          where reaction.message_id = message.id and reaction.emoji = ${target.emoji}
            and reaction.user_id = ${target.userId}
        ) or exists (
          select 1 from ${slackReactions} as reaction
          where reaction.message_id = message.id and reaction.emoji = ${target.emoji}
            and reaction.user_id = ${target.userId} and not reaction.removed
        ) as mine,
        ${emojiUsed} as emoji_used,
        case when ${target.on} and not ${emojiUsed} then (
          select count(distinct every_reaction.emoji) from (
            select reaction.emoji from ${messageReactions} as reaction
            where reaction.message_id = message.id
            union all
            select reaction.emoji from ${slackReactions} as reaction
            where reaction.message_id = message.id and not reaction.removed
          ) as every_reaction
        ) end as emoji_count,
        ${
          // One value for a custom emoji: whether the workspace has a ready
          // emoji of that name, and whether Slack knows the name; both by
          // primary keys. `null` for a Unicode emoji.
          customName === null
            ? sql`null`
            : sql`array[
                exists (
                  select 1 from custom_emoji_names as name
                  join custom_emoji as emoji on emoji.id = name.emoji_id
                    and emoji.status = 'ready'
                  where name.workspace_id = ${access.workspaceId}::uuid
                    and name.name = ${customName}
                ),
                exists (
                  select 1 from slack_emoji_names as known
                  where known.workspace_id = ${access.workspaceId}::uuid
                    and known.name = ${customName}
                )
              ]`
        } as custom
      from ${messages} as message
      where message.workspace_id = ${access.workspaceId}::uuid
        and message.channel_id = ${access.channelId}::uuid
        and message.id = ${target.messageId}::uuid
        and message.deleted_at is null`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) =>
        row === undefined
          ? null
          : {
              kind: row.kind,
              fromSlack: row.from_slack,
              mine: row.mine,
              emojiUsed: row.emoji_used,
              emojiCount: row.emoji_count === null ? null : Number(row.emoji_count),
              custom:
                row.custom === null
                  ? null
                  : { known: row.custom[0] === true, inSlack: row.custom[1] === true },
            },
      ),
    );
};

/**
 * The one write under the lock: inserts (`on`) or deletes the person's
 * row and gives the message the channel's latest change plus 1, in one
 * statement, answering that change. The insert takes `created_at` from
 * `clock_timestamp()`, the time under the lock, never the column's
 * default `now()`, the transaction's start: a reaction whose transaction
 * started first but took the lock second would otherwise sort before the
 * one that went first, and a pill could jump.
 */
const writeReaction = (tx: Transaction, access: ChannelAccess, target: ReactionTarget) => {
  // The common table expressions that write, ending with `written`, one
  // row per row changed (Postgres takes data-modifying ones at the top
  // level only).
  const written = target.on
    ? sql`written as (
        insert into ${messageReactions}
          (workspace_id, channel_id, message_id, emoji, user_id, created_at)
        values (${access.workspaceId}::uuid, ${access.channelId}::uuid,
          ${target.messageId}::uuid, ${target.emoji}, ${target.userId}, clock_timestamp())
        returning 1
      )`
    : // Theirs may be a press in Zeke or one made in Slack, counting as them:
      // taking it back takes back either (a Slack row stays, removed).
      sql`taken_back as (
          delete from ${messageReactions}
          where message_id = ${target.messageId}::uuid and emoji = ${target.emoji}
            and user_id = ${target.userId}
          returning 1
        ), taken_back_in_slack as (
          update ${slackReactions} set removed = true
          where message_id = ${target.messageId}::uuid and emoji = ${target.emoji}
            and user_id = ${target.userId} and not removed
          returning 1
        ), written as (
          select 1 from taken_back union all select 1 from taken_back_in_slack
        )`;
  return tx
    .execute<{ readonly change: string | number }>(
      sql`with ${written}
        update ${messages}
        set change = ${latestChangeOf(access.workspaceId, access.channelId)} + 1
        where ${messages.workspaceId} = ${access.workspaceId}::uuid
          and ${messages.channelId} = ${access.channelId}::uuid
          and ${messages.id} = ${target.messageId}::uuid
          and exists (select 1 from written)
        returning ${messages.change} as change`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.flatMap(([row]) =>
        row === undefined
          ? // The facts were read under the same lock, which every reaction takes.
            Effect.die(new Error("A reaction's write found nothing to change."))
          : Effect.succeed(Number(row.change)),
      ),
    );
};

/**
 * Adds (`on: true`) or takes back (`on: false`) the person's reaction
 * `emoji` on message `messageId` in the channel `access` names, in one
 * transaction, and answers the message as it is after it.
 *
 * The transaction starts with `lockChannel`, as a send, an edit and a
 * delete do: the person's member row, then the channel row. A person no
 * longer in the workspace fails with {@link NotAWorkspaceMember}, one who
 * can no longer see the channel with {@link NoChannelAccess}. Then one
 * statement reads the facts ({@link reactionFacts}), checked in this order:
 *
 * 1. a message that is not a message of this channel, or that was deleted,
 *    fails with {@link ReactedMessageNotFound};
 * 2. a history line fails with {@link MessageNotReactable};
 * 3. someone who may not post there (they only view a public channel, or
 *    left it) fails with {@link WorkspaceRoleNotAllowed}, and in a
 *    one-to-one whose other person left the workspace with
 *    {@link ConversationPersonGone}, as a send does (one more statement,
 *    in a one-to-one only);
 * 3b. in a channel synced with Slack (`slackOutbound.ts`), adding one
 *    needs the person's own connected Slack account
 *    ({@link SlackAccountNeeded}), checked after step 4, but where the
 *    Zeke Sync bot posts for them (`slackBot`) it changes Zeke only, with
 *    no job (`slackReactionAs`); taking their own back needs none, and
 *    changes Zeke only; a message from Slack takes their reaction as any
 *    other;
 * 4. adding a reaction the person has, or taking back one they do not,
 *    changes nothing (`changed: false`);
 * 5. a new emoji on a message with `maxReactionsPerMessage` different ones
 *    fails with {@link ReactionLimitReached}: exact, since every reaction
 *    reads and writes under the same channel lock.
 *
 * "The person has it" counts their reaction made in Slack too (a
 * `slack_reactions` row counting as them): taking it back marks that row
 * removed, so one person never shows twice. In a synced channel a change
 * then inserts its job to Slack, for a message in Slack.
 *
 * Otherwise one statement writes the row and stamps the message
 * ({@link writeReaction}). So the channel's lock is held for the three
 * statements of `lockChannel`, the facts and the write (and the
 * conversation check in a one-to-one); the message is read back after the
 * commit, outside the lock, so no send waits behind that read.
 *
 * 5b. a custom emoji (`:name:`) new to the message whose name the
 *    workspace has no ready emoji for fails with {@link ReactionEmojiUnknown}
 *    (checked before the limit); one the message carries already may be
 *    added whatever became of its emoji, so it counts with the others.
 *    Taking one back is always allowed. In a synced channel a custom
 *    emoji's change goes to Slack only by a name Slack knows
 *    (`slack_emoji_names`, kept when the emoji is removed in Zeke); a
 *    Zeke-only one stays in Zeke.
 *
 * `emoji` must already be canonical (`reactionOf`, which the server
 * checks first): anything else is a bug in the caller, and a defect.
 */
export const setReaction = (
  access: ChannelAccess,
  input: {
    readonly messageId: string;
    readonly emoji: string;
    readonly on: boolean;
    /** `SLACK_BOT=on`: a reaction of someone without an account stays in Zeke where the bot posts for them. */
    readonly slackBot?: boolean;
  },
): Effect.Effect<
  ReactionSet,
  | NotAWorkspaceMember
  | NoChannelAccess
  | ChannelArchived
  | ReactedMessageNotFound
  | MessageNotReactable
  | WorkspaceRoleNotAllowed
  | ConversationPersonGone
  | ReactionLimitReached
  | ReactionEmojiUnknown
  | SlackAccountNeeded
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!isReaction(input.emoji)) {
      return yield* Effect.die(new Error("A reaction takes one emoji in its canonical form."));
    }
    const drizzle = drizzleOf(yield* Database);
    const written = yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { actor, channel } = yield* lockChannel(tx, access, []);
        if (!uuidShape.test(input.messageId)) {
          return yield* new ReactedMessageNotFound();
        }
        const target: ReactionTarget = { ...input, userId: actor.userId };
        const facts = yield* reactionFacts(tx, access, target);
        if (facts === null) {
          return yield* new ReactedMessageNotFound();
        }
        if (facts.kind !== "text") {
          return yield* new MessageNotReactable({ reason: "not-text" });
        }
        if (channel.isArchived) {
          return yield* new ChannelArchived();
        }
        if (!canPostInChannel({ isInChannel: actor.isInChannel, isArchived: channel.isArchived })) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const sync = yield* slackSyncOf(tx, access, { botOn: input.slackBot === true });
        if (channel.peopleKey !== null && sync === undefined) {
          yield* checkConversationPerson(tx, access, splitPeopleKey(channel.peopleKey));
        }
        const changed = input.on ? !facts.mine : facts.mine;
        if (!changed) {
          return null;
        }
        if (input.on && facts.custom?.known === false && !facts.emojiUsed) {
          return yield* new ReactionEmojiUnknown();
        }
        // Taking one's own reaction back needs no Slack account: it changes
        // Zeke only (Slack keeps theirs until they connect and change it
        // there). Adding one needs it, but where Zeke Sync posts for them it
        // stays in Zeke: the bot never reacts.
        // A custom emoji goes to Slack by a name Slack knows, whatever became
        // of it in Zeke since, so taking one back reaches Slack too; any
        // other stays in Zeke and needs no account.
        const goesToSlack = facts.custom === null || facts.custom.inSlack;
        const reactAs =
          sync === undefined || !goesToSlack ? null : yield* slackReactionAs(sync, input.on);
        if (input.on && !facts.emojiUsed && (facts.emojiCount ?? 0) >= maxReactionsPerMessage) {
          return yield* new ReactionLimitReached();
        }
        const change = yield* writeReaction(tx, access, target);
        const reactsInSlack =
          sync !== undefined &&
          reactAs !== null &&
          (facts.fromSlack || (yield* isInSlack(tx, access, input.messageId)));
        const slackJobId = reactsInSlack
          ? yield* queueSlackJob(tx, access, sync, {
              messageId: input.messageId,
              as: reactAs,
              kind: "reaction",
              emoji: input.emoji,
            })
          : undefined;
        return { change, slackJobId };
      }),
    );
    const [saved] = yield* selectMessages(drizzle, access, eq(messages.id, input.messageId)).pipe(
      Effect.mapError(toDatabaseError),
    );
    if (saved === undefined) {
      // Only the deletion of its channel or workspace deletes a message
      // row, which no operation does yet.
      return yield* new ReactedMessageNotFound();
    }
    const set: ReactionSet = {
      message: yield* toChannelMessage(drizzle, access, saved),
      changed: written !== null,
      change: written?.change ?? null,
      ...(written?.slackJobId === undefined ? {} : { slackJobId: written.slackJobId }),
    };
    return set;
  }).pipe(Effect.withSpan("setReaction"));
