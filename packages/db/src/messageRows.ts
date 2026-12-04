import { messagePageMaxLimit, SlackFile, threadExcerptLength } from "@zeke/shared";
import { writtenExcerptOf } from "@zeke/shared/mentionClaims";
import { maxReactionPeopleNamed } from "@zeke/shared/reactionEmoji";
import { fileKinds, mediaKinds } from "@zeke/shared/messageFileRules";
import { slackFileDownloadReasons } from "@zeke/shared/slackFiles";
import { canReadChannel } from "@zeke/shared/workspacePermissions";
import {
  and,
  asc,
  desc,
  eq,
  getColumns,
  inArray,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import { type Transaction, toDatabaseError } from "./Database.ts";
import { type ChannelAccess, type ChannelScope, NoChannelAccess } from "./channels.ts";
import { latestChangeOf, latestPositionOf, latestSequenceOf } from "./latestSequence.ts";
import { checkedLatestPosition, checkedPosition } from "./messagePositions.ts";
import {
  decodeLinkPreviews,
  type LinkPreviewDetails,
  linkPreviewsOf,
  storedLinkPreviewsOfRow,
} from "./linkPreviewRows.ts";
import { fileMediaOf } from "./messageFileRows.ts";
import type { MessageFileDetails } from "./messageFiles.ts";
import {
  isSlackDmChannel,
  type MessageKind,
  messageFiles,
  messageMentions,
  messageReactions,
  messages,
  type PeopleAddedEvent,
  type SlackLinkedEvent,
  slackChannels,
  slackFiles,
  slackLinks,
  slackMessages,
  slackOutbound,
  slackPeople,
  slackReactions,
  slackWorkspaces,
  type StoredMentions,
  threadReads,
  users,
} from "./schema.ts";

/**
 * Reading `messages` rows as messages: the columns every read selects, the
 * mapping of a row to a {@link ChannelMessage}, and the page reads. Shared
 * by `messages.ts` (sending, the channel's pages) and `threads.ts` (a
 * thread's pages), so a message reads the same whichever page holds it.
 * `index.ts` exports only the types.
 *
 * Every read here is scoped by the workspace id and the channel id of the
 * `ChannelAccess` it is given.
 */

/** Who wrote a message, with the name and picture their account has now. */
interface MessageAuthorDetails {
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
}

/**
 * The author of a message from Slack who is matched to no member
 * (`messages.slack_author_id` with no `author_user_id`): their Slack name,
 * whether they are a person or an app, their company when they are of
 * another company, and whether Zeke has their picture's address (never
 * the address itself: the desktop app's main process asks for it).
 */
export interface SlackAuthorDetails {
  readonly slackPersonId: string;
  readonly name: string;
  readonly kind: "person" | "app";
  readonly company: string | null;
  readonly hasPicture: boolean;
}

/**
 * What a row that is not a written message says: a conversation's
 * history line, with the added people's current names, or the line of a
 * Slack link to an existing channel (`slack-linked`, shown only by the
 * pages by position: {@link isShownInPositionsRow} in `schema.ts`).
 */
export type ChannelMessageEvent =
  | {
      readonly kind: "people-added";
      /** The added people whose accounts still exist, in the order they were added. */
      readonly people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
      readonly sharedHistory: boolean;
    }
  | {
      readonly kind: "slack-linked";
      /** The Slack channel's name when it was linked. */
      readonly slackChannelName: string;
      /** Auto-sync made the channel and its link (`slackAutoSync.ts`). */
      readonly automatic: boolean;
    };

/** One of a thread's recent repliers, with their name now: `null` for an account deleted since. */
export interface ThreadReplierDetails {
  readonly userId: string;
  readonly name: string | null;
  /** Only for someone only in Slack (`slack:` and their Slack person's id): whether they have a picture. */
  readonly hasPicture?: boolean;
}

/**
 * A thread's state, stored on its parent (see `messages` in `schema.ts`),
 * with what the person reading has seen of it (`threadReads.ts`).
 */
export interface ThreadSummaryDetails {
  /** 1 or more. */
  readonly replyCount: number;
  readonly lastReplyAt: Date;
  readonly lastReplySequence: number;
  /** The last different people who replied, newest first, at most `maxRecentRepliers`. */
  readonly recentRepliers: ReadonlyArray<ThreadReplierDetails>;
  /** Whether the reader follows the thread: they wrote its parent, or have a `thread_reads` row. */
  readonly following: boolean;
  /** The last reply sequence the reader has seen: 0 with no row. */
  readonly lastSeenSequence: number;
}

/** What marks a message as a reply in a thread. */
export interface MessageReplyDetails {
  readonly parentMessageId: string;
  readonly parentSequence: number;
  /** The parent's position (`messagePositions.ts`). */
  readonly parentPosition: number;
  /** The first `threadExcerptLength` characters (code points) of the parent's text. */
  readonly parentExcerpt: string;
  /** Whether the parent's text is longer than its excerpt. */
  readonly parentExcerptCut: boolean;
  /** Whether the reply also shows in the channel's main list. */
  readonly alsoInChannel: boolean;
  /** The parent's thread summary when the reply was read. */
  readonly thread: ThreadSummaryDetails;
}

/**
 * What a message mentions (`messages.mentions`), with the people's current
 * names: an account deleted since is left out.
 */
export interface ChannelMessageMentions {
  /**
   * The members it mentions, then (`slack`) the people only in Slack a
   * message from Slack mentions, by their Slack person's id and Slack name.
   */
  readonly people: ReadonlyArray<{
    readonly userId: string;
    readonly name: string;
    readonly slack?: true;
  }>;
  readonly channel: boolean;
  readonly here: boolean;
}

/**
 * One emoji's reactions on a message, as the person reading sees them:
 * how many reacted, whether the reader did, and up to
 * `maxReactionPeopleNamed` of the others (never the reader), in the order
 * they reacted, with their names now.
 */
export interface ChannelMessageReaction {
  readonly emoji: string;
  readonly count: number;
  readonly reacted: boolean;
  readonly people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
}

/** A message as the channel's history shows it. */
export interface ChannelMessage {
  readonly id: string;
  readonly channelId: string;
  /** Its place in the channel: 1, 2, 3 and on, with no gaps. */
  readonly sequence: number;
  /**
   * Its place in the channel by time (`messagePositions.ts`), checked to be
   * one JavaScript holds exactly.
   */
  readonly position: number;
  readonly clientMessageId: string;
  /** `null` when the account that wrote it no longer exists, or for someone only in Slack. */
  readonly author: MessageAuthorDetails | null;
  /** For a message from Slack by someone matched to no member, who; `null` otherwise. */
  readonly slackAuthor: SlackAuthorDetails | null;
  /**
   * For a message from Slack whose buttons or menus do not work in Zeke,
   * its Slack permalink; `null` otherwise.
   */
  readonly openInSlackUrl: string | null;
  /** Whether it came from a linked Slack channel (it has a Slack author); `false` once deleted. */
  readonly fromSlack: boolean;
  /** Whether the Slack history copy wrote it into its band (`slackHistory.ts`). */
  readonly slackHistory: boolean;
  /** Whether the Slack history copy wrote it, in its band or above it. */
  readonly copiedFromSlack: boolean;
  /**
   * Whether something the reader wrote here (the message, an edit, a
   * delete, a reaction) failed to reach Slack (`slack_outbound`).
   */
  readonly slackNotSent: boolean;
  /** Why, for the newest such failure (`slackNotSent.ts` in `@zeke/shared`); `null` for none. */
  readonly slackNotSentReason: string | null;
  /**
   * Whether something the reader tried again here (Try again) is still on
   * its way to Slack: a job of theirs with `retried_at` still to do.
   */
  readonly slackPending: boolean;
  /**
   * In an actively synced Slack DM, a Zeke message written after the DM was
   * linked by someone without a connected Slack account: kept quietly in Zeke
   * with no outbound job ("Only in Zeke"). Always `false` for messages from
   * Slack, messages with a Slack job, deleted messages, history lines, and
   * non-DM channels.
   */
  readonly onlyInZeke: boolean;
  /**
   * For a message from Slack, its Slack files not copied into Zeke
   * (`slackFiles.ts`), in order: `copying` while queued, `in-slack` when
   * left there. Empty for every other message and for a deleted one.
   */
  readonly slackFiles: ReadonlyArray<SlackFileDetails>;
  /** The Markdown exactly as it was sent. */
  readonly text: string;
  /** When it was saved, by Postgres' clock. */
  readonly createdAt: Date;
  /** `null` for a written message; for a history line, what it says (`text` is empty). */
  readonly event: ChannelMessageEvent | null;
  /** `null` unless the message is a parent with replies. */
  readonly thread: ThreadSummaryDetails | null;
  /** `null` unless the message is a reply. */
  readonly reply: MessageReplyDetails | null;
  /** `null` when it mentions nobody. */
  readonly mentions: ChannelMessageMentions | null;
  /** Whether it counts as a mention for the person reading (a `message_mentions` row). */
  readonly mentionsReader: boolean;
  /**
   * The change number of the edit that added the reader's mention row:
   * `null` when a send wrote it, or with no row.
   */
  readonly mentionChange: number | null;
  /** When its text was last edited, by Postgres' clock; `null` when never. */
  readonly editedAt: Date | null;
  /** Its place in the channel's changes to existing messages; `null` when never changed. */
  readonly change: number | null;
  /**
   * When it was deleted; `null` while it is not. A deleted message reads
   * with an empty text, no author and no mentions, and a deleted reply
   * with no `reply` either (see `messageDeletes.ts`).
   */
  readonly deletedAt: Date | null;
  /**
   * Its reactions, one per emoji, in order of first use (the earliest
   * reaction of each emoji still there, ties by the emoji); empty with none.
   */
  readonly reactions: ReadonlyArray<ChannelMessageReaction>;
  /** The files sent with it, in order: none for a message without and for a deleted one. */
  readonly files: ReadonlyArray<MessageFileDetails>;
  /**
   * How many files its original had, for a message of a copied history
   * (`historyCopy.ts`), which were not carried over: 0 for every other
   * message and for a deleted one.
   */
  readonly filesNotCopied: number;
  /**
   * Its link previews as the reader may see them (`linkPreviews.ts`): in
   * order, without the removed ones and those with nothing to show; empty
   * for a message with none, a deleted one, and in a workspace whose
   * switch is off.
   */
  readonly linkPreviews: ReadonlyArray<LinkPreviewDetails>;
  /**
   * Whether its author removed at least one of its link previews (a stored
   * preview of a page marked `removed`), whatever the workspace's switch:
   * false for a deleted message and a message from Slack.
   */
  readonly linkPreviewsRemoved: boolean;
}

/** A Slack file of a message from Slack that is not one of its own files. */
export interface SlackFileDetails {
  readonly position: number;
  readonly name: string;
  readonly size: number | null;
  readonly state: "copying" | "in-slack";
  /** Its Slack address for "Open in Slack", only one that opens Slack. */
  readonly link: string | null;
  /** Left in Slack for a reason that may be downloaded through Zeke (`slackFileDownloadReasons`). */
  readonly downloadable?: boolean;
  /** Why it stays in Slack (`slack_files.reason`), only for a file left there. */
  readonly reason?: string;
}

/**
 * One page of messages, in ascending order of sequence. See `MessagePage`
 * and `ThreadPage` in `@zeke/shared` for what `latestSequence` and
 * `hasMore` mean for each kind of page.
 */
export interface ChannelMessagePage {
  readonly messages: ReadonlyArray<ChannelMessage>;
  readonly latestSequence: number;
  /** The channel's latest change, read before the rows (see {@link readLatestPositions}). */
  readonly latestChange: number;
  /** For a page by position only: the channel's largest position, read before the rows. */
  readonly latestPosition?: number;
  readonly hasMore: boolean;
}

/** A reply's parent, joined to the reply in every read. */
const parents = alias(messages, "parents");
/** The reader's own `message_mentions` row of each message, by its primary key. */
const readerMentions = alias(messageMentions, "reader_mentions");

/**
 * The repliers a summary names (`recent_replier_ids`, newest first), each
 * with the name its account has now, as JSON: `[{ userId, name }]`, with a
 * `null` name for an account deleted since. Someone only in Slack is
 * `slack:` and their Slack person's id (`replierKeyOf` in `threads.ts`, as
 * reactions name them), named by their Slack name and with whether they
 * have a Slack picture (`hasPicture`, only on such a replier): an app that
 * does not know the form shows a name with no member behind it. One lookup in
 * `users`, or in `slack_people`, by its primary key per id,
 * `maxRecentRepliers` at most.
 */
const recentRepliersOf = (replierIds: SQLWrapper) => sql<unknown>`(
  select coalesce(
    json_agg(case when slack_replier.id is null
        then json_build_object('userId', named.user_id, 'name', replier.name)
        else json_build_object('userId', named.user_id, 'name', slack_replier.name,
          'hasPicture', slack_replier.image_url is not null) end
      order by named.position),
    '[]'::json)
  from unnest(${replierIds}) with ordinality as named(user_id, position)
  left join ${users} as replier on replier.id = named.user_id
  left join ${slackPeople} as slack_replier
    on slack_replier.id = case when named.user_id like 'slack:%'
      then substr(named.user_id, 7)::uuid end
)`;

/**
 * The last reply sequence `userId` has seen of the thread under
 * `parentMessageId`, or `null` when they have no row: one lookup by
 * `thread_reads`' primary key.
 */
const seenSequenceOf = (parentMessageId: SQLWrapper, userId: string) => sql`(
  select ${threadReads.lastSeenSequence} from ${threadReads}
  where ${threadReads.parentMessageId} = ${parentMessageId}
    and ${threadReads.userId} = ${userId}
)`;

/**
 * The reactions of message `messageId` as `readerId` sees them, as JSON:
 * `[{ emoji, count, reacted, people: [{ userId, name }] }]` in order of
 * first use, or `null` with none. Each part is a range of the primary key
 * `(message_id, emoji, user_id)`: the message's rows, grouped by emoji, and
 * for each emoji the first `maxReactionPeopleNamed` others by when they
 * reacted, chosen from `message_reactions` alone and limited there, and
 * only then joined to `users` for their names, each by its primary key (the
 * user's foreign key keeps a row's account there). So a read looks up at
 * most `maxReactionPeopleNamed` names per emoji, however many reacted.
 *
 * It still walks every reaction row of the message, twice: the count of
 * each emoji, and the top-N sort of each emoji's people, which with the
 * primary key's order is a pass over the same rows (an index on
 * `(message_id, emoji, created_at, user_id)` would make that one a ten-row
 * walk, but the count walks them all anyway, so it is not worth its writes
 * yet). A message with thousands of reactions costs thousands of index
 * entries per read; should such messages become common, the next step is a
 * count column kept under the channel lock, as a thread's `reply_count` is,
 * and that index.
 *
 * Reactions made in Slack are `slack_reactions`, read beside
 * `message_reactions` the same way (one more range of its primary key per
 * part, empty outside linked channels), leaving out those taken back
 * (`removed`). One counts as the member it names (`user_id`, the member
 * matched to its Slack person), named and counted as theirs; someone only
 * in Slack is named by their Slack name, with `slack:` and their Slack
 * person's id in place of a user id, never the reader. A member counts
 * once per emoji whatever holds their reaction: a message whose Slack
 * author was detached (a connection to another Slack workspace) is an
 * ordinary Zeke message, which takes Zeke's presses beside the Slack
 * reactions it kept, so the count is of distinct people and a member in
 * both tables is named once.
 */
const reactionsOf = (messageId: SQLWrapper, readerId: string) => sql<unknown>`(
  select json_agg(json_build_object(
      'emoji', grouped.emoji, 'count', grouped.count, 'reacted', grouped.reacted,
      'people', (
        select coalesce(
          json_agg(json_build_object(
              'userId', coalesce(first.user_id, 'slack:' || first.slack_person_id::text),
              'name', coalesce(person.name, slack_person.name))
            order by first.created_at, first.user_id, first.slack_person_id),
          '[]'::json)
        from (
          select other.user_id, null::uuid as slack_person_id, other.created_at
          from ${messageReactions} as other
          where other.message_id = ${messageId} and other.emoji = grouped.emoji
            and other.user_id <> ${readerId}
          union all
          select other.user_id,
            case when other.user_id is null then other.slack_person_id end,
            other.created_at
          from ${slackReactions} as other
          where other.message_id = ${messageId} and other.emoji = grouped.emoji
            and not other.removed
            and (other.user_id is null or other.user_id <> ${readerId})
            -- A member with this emoji in both tables is named once.
            and not exists (select 1 from ${messageReactions} as own
              where own.message_id = other.message_id and own.emoji = other.emoji
                and own.user_id = other.user_id)
          order by created_at, user_id, slack_person_id
          limit ${sql.raw(String(maxReactionPeopleNamed))}
        ) as first
        left join ${users} as person on person.id = first.user_id
        left join ${slackPeople} as slack_person on slack_person.id = first.slack_person_id
      ))
    order by grouped.first_at, grouped.emoji)
  from (
    select every_reaction.emoji, count(distinct every_reaction.who) as count,
      min(every_reaction.created_at) as first_at, bool_or(every_reaction.by_reader) as reacted
    from (
      select reaction.emoji, reaction.created_at, reaction.user_id as who,
        reaction.user_id = ${readerId} as by_reader
      from ${messageReactions} as reaction
      where reaction.message_id = ${messageId}
      union all
      select reaction.emoji, reaction.created_at,
        coalesce(reaction.user_id, 'slack:' || reaction.slack_person_id::text),
        coalesce(reaction.user_id = ${readerId}, false)
      from ${slackReactions} as reaction
      where reaction.message_id = ${messageId} and not reaction.removed
    ) as every_reaction
    group by every_reaction.emoji
  ) as grouped
)`;

/** The columns a read takes from the message's own row. */
const ownColumns = {
  id: messages.id,
  channelId: messages.channelId,
  sequence: messages.sequence,
  position: messages.position,
  clientMessageId: messages.clientMessageId,
  text: messages.text,
  createdAt: messages.createdAt,
  kind: messages.kind,
  event: messages.event,
  authorUserId: messages.authorUserId,
  replyCount: messages.replyCount,
  lastReplyAt: messages.lastReplyAt,
  lastReplySequence: messages.lastReplySequence,
  parentMessageId: messages.parentMessageId,
  alsoInChannel: messages.alsoInChannel,
  mentions: messages.mentions,
  recentReplierIds: messages.recentReplierIds,
  editedAt: messages.editedAt,
  change: messages.change,
  deletedAt: messages.deletedAt,
  fileCount: messages.fileCount,
  filesNotCopied: messages.filesNotCopied,
  slackAuthorId: messages.slackAuthorId,
  slackHistory: messages.slackHistory,
  copiedFromSlack: messages.copiedFromSlack,
  linkPreviews: messages.linkPreviews,
};

/** The excerpt's length as SQL: a constant, so it is written into the statement. */
const excerptLength = sql.raw(String(threadExcerptLength));

/** The reasons a Slack file left in Slack may be downloaded, as an SQL list of fixed words. */
const downloadReasons = sql.raw(
  `(${slackFileDownloadReasons.map((reason) => `'${reason}'`).join(", ")})`,
);

export interface MessageRow {
  readonly id: string;
  readonly channelId: string;
  readonly sequence: number;
  readonly position: number;
  readonly clientMessageId: string;
  readonly text: string;
  readonly createdAt: Date;
  readonly kind: MessageKind;
  /** Unchecked here: {@link decodeEvent} reads it by `kind`. */
  readonly event: unknown;
  readonly authorUserId: string | null;
  readonly authorName: string | null;
  readonly authorImage: string | null;
  readonly replyCount: number;
  readonly lastReplyAt: Date | null;
  readonly lastReplySequence: number | null;
  /** The repliers with their names now, unchecked; `null` with no reply. */
  readonly recentRepliers: unknown;
  /** The reader's seen position of the row's own thread; `null` with no row. */
  readonly seenSequence: number | null;
  readonly parentMessageId: string | null;
  readonly alsoInChannel: boolean;
  readonly parentSequence: number | null;
  readonly parentPosition: number | null;
  readonly parentExcerpt: string | null;
  readonly parentExcerptCut: boolean | null;
  readonly parentReplyCount: number | null;
  readonly parentLastReplyAt: Date | null;
  readonly parentLastReplySequence: number | null;
  readonly parentAuthorUserId: string | null;
  /** The parent's repliers with their names now, unchecked; `null` for no reply. */
  readonly parentRecentRepliers: unknown;
  /** The reader's seen position of the parent's thread; `null` with no row. */
  readonly parentSeenSequence: number | null;
  /** Unchecked here: {@link decodeMentions} reads it. */
  readonly mentions: unknown;
  /** The mentioned people with their names now, unchecked; `null` with no mention. */
  readonly mentionPeople: unknown;
  /**
   * The people only in Slack it mentions (`mentions.slackPeople`) with
   * their Slack names now, unchecked; `null` for a row naming none.
   */
  readonly slackMentionPeople: unknown;
  /** The same of the parent of a reply also in the main list, for its excerpt; `null` for none. */
  readonly parentSlackMentionPeople: unknown;
  readonly mentionsReader: boolean;
  readonly mentionChange: number | null;
  readonly editedAt: Date | null;
  readonly change: number | null;
  readonly deletedAt: Date | null;
  /** The reactions read with it ({@link reactionsOf}), unchecked; `null` with none. */
  readonly reactions: unknown;
  readonly fileCount: number;
  readonly filesNotCopied: number;
  /** The files with their details, unchecked; `null` for a row with none, or deleted. */
  readonly files: unknown;
  readonly slackAuthorId: string | null;
  /** The Slack author read with it, unchecked; `null` for a row not from Slack. */
  readonly slackAuthor: unknown;
  readonly openInSlackUrl: string | null;
  readonly slackHistory: boolean;
  readonly copiedFromSlack: boolean;
  readonly slackNotSentReason: string | null;
  readonly slackPending: boolean;
  readonly onlyInZeke: boolean;
  /** The Slack files read with it, unchecked; `null` for a row not from Slack, or with none. */
  readonly slackFiles: unknown;
  /** Its stored previews (`messages.link_previews`), unchecked; `null` for none. */
  readonly linkPreviews: unknown;
  /** Its previews as read ({@link linkPreviewsOf}), unchecked; `null` for none to read. */
  readonly linkPreviewsRead: unknown;
}

/**
 * What a `people-added` row holds in `event`, checked when it is read: the
 * column's type is only what TypeScript is told, and a row that does not
 * match is a defect, never a line that names nobody.
 */
const PeopleAddedEventRow = Schema.Struct({
  addedUserIds: Schema.Array(Schema.String),
  sharedHistory: Schema.Boolean,
});

const decodePeopleAddedEvent = Schema.decodeUnknownSync(PeopleAddedEventRow);

/** What a `slack-linked` row holds in `event`, checked as a history line's is. */
const SlackLinkedEventRow = Schema.Struct({
  slackChannelName: Schema.String,
  automatic: Schema.optionalKey(Schema.Literal(true)),
});

const decodeSlackLinkedEvent = Schema.decodeUnknownSync(SlackLinkedEventRow);

/**
 * What a row mentions, from `mentions` and the people read with it, checked
 * as an event is: a row that does not match is a defect.
 */
const StoredMentionsRow = Schema.Struct({
  userIds: Schema.Array(Schema.String),
  channel: Schema.Boolean,
  here: Schema.Boolean,
  slackPeople: Schema.optionalKey(Schema.Array(Schema.String)),
});

const MentionPeopleRow = Schema.Array(
  Schema.Struct({ userId: Schema.String, name: Schema.String }),
);

const ThreadRepliersRow = Schema.Array(
  Schema.Struct({
    userId: Schema.String,
    name: Schema.NullOr(Schema.String),
    hasPicture: Schema.optionalKey(Schema.Boolean),
  }),
);

const decodeThreadRepliers = Schema.decodeUnknownSync(ThreadRepliersRow);

const ReactionsRow = Schema.Array(
  Schema.Struct({
    emoji: Schema.String,
    count: Schema.Int,
    reacted: Schema.Boolean,
    people: Schema.Array(Schema.Struct({ userId: Schema.String, name: Schema.String })),
  }),
);

const decodeReactions = Schema.decodeUnknownSync(ReactionsRow);
const FilesRow = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    size: Schema.Number,
    kind: Schema.NullOr(Schema.Literals(fileKinds)),
    mediaKind: Schema.NullOr(Schema.Literals(mediaKinds)),
    width: Schema.NullOr(Schema.Number),
    height: Schema.NullOr(Schema.Number),
    durationMs: Schema.NullOr(Schema.Number),
    pageCount: Schema.NullOr(Schema.Number),
    hasPreview: Schema.Boolean,
  }),
);

const decodeFiles = Schema.decodeUnknownSync(FilesRow);

const SlackAuthorRow = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["person", "app"]),
  company: Schema.NullOr(Schema.String),
  hasPicture: Schema.Boolean,
});

const decodeSlackAuthor = Schema.decodeUnknownSync(SlackAuthorRow);

/** A row's Slack files, checked when read with the wire's own Schema. */
/** A Slack file as the page's statement reads it: `reason` is `null` but for a file left in Slack. */
const SlackFileRow = Schema.Struct({
  ...SlackFile.fields,
  reason: Schema.NullOr(Schema.String),
});

const decodeSlackFileRows = Schema.decodeUnknownSync(Schema.Array(SlackFileRow));

const decodeSlackFiles = (value: unknown): ReadonlyArray<SlackFileDetails> =>
  decodeSlackFileRows(value).map(({ reason, ...file }) =>
    reason === null ? file : { ...file, reason },
  );

const decodeStoredMentions = Schema.decodeUnknownSync(StoredMentionsRow);
const decodeMentionPeople = Schema.decodeUnknownSync(MentionPeopleRow);

/** The mentions of `row`, with the names read with it; `null` with none. */
const decodeMentions = (row: MessageRow): ChannelMessageMentions | null => {
  if (row.mentions === null) {
    return null;
  }
  const stored = decodeStoredMentions(row.mentions);
  const inSlack = decodeMentionPeople(row.slackMentionPeople ?? []);
  return {
    people: [
      ...decodeMentionPeople(row.mentionPeople ?? []),
      ...inSlack.map((person) => ({ ...person, slack: true as const })),
    ],
    channel: stored.channel,
    here: stored.here,
  };
};

/**
 * What `row` mentions as stored (`messages.mentions`), the ids as the send
 * or the last edit resolved them: `null` with no mention. For an edit,
 * which needs what the message counted before, not the names shown.
 */
export const storedMentionsOf = (row: MessageRow): StoredMentions | null =>
  row.mentions === null ? null : decodeStoredMentions(row.mentions);

/** What a row says besides its text: `null` for a written message, by its `kind`. */
type DecodedEvent =
  | { readonly kind: "people-added"; readonly event: PeopleAddedEvent }
  | { readonly kind: "slack-linked"; readonly event: SlackLinkedEvent }
  | null;

/**
 * The event of `row`, decoded by its kind. Every kind has its case, so a
 * new one fails to compile here until it is read; a kind this code does
 * not know (a row a newer server wrote) is a defect, never an empty
 * message from a person.
 */
const decodeEvent = (row: MessageRow): DecodedEvent => {
  const kind = row.kind;
  switch (kind) {
    case "text":
      return null;
    case "people-added":
      return { kind, event: decodePeopleAddedEvent(row.event) };
    case "slack-linked":
      return { kind, event: decodeSlackLinkedEvent(row.event) };
    default:
      return unknownKind(kind);
  }
};

/** The end of {@link decodeEvent}'s switch: `never` for every kind TypeScript knows. */
const unknownKind = (_kind: never): never => {
  throw new Error("A message row has a kind this server cannot read.");
};

/** A thread's summary as a row reads it, for its parent or for a reply's parent. */
interface SummaryColumns {
  readonly replyCount: number;
  readonly lastReplyAt: Date | null;
  readonly lastReplySequence: number | null;
  readonly recentRepliers: unknown;
  /** Who wrote the parent, to tell whether the reader follows the thread. */
  readonly parentAuthorUserId: string | null;
  readonly seenSequence: number | null;
}

/**
 * A thread summary from its columns, for the person `readerId`: `null`
 * with no reply. The `messages_thread_summary_check` constraint sets the
 * last reply exactly when there is a reply, so a count without it is a
 * defect. The reader follows the thread when they wrote its parent or
 * have a row (`threadReads.ts`).
 */
const toSummary = (columns: SummaryColumns, readerId: string): ThreadSummaryDetails | null => {
  const { replyCount, lastReplyAt, lastReplySequence } = columns;
  if (replyCount === 0) {
    return null;
  }
  if (lastReplyAt === null || lastReplySequence === null) {
    throw new Error("A thread summary is missing its last reply.");
  }
  return {
    replyCount,
    lastReplyAt,
    lastReplySequence,
    recentRepliers: decodeThreadRepliers(columns.recentRepliers ?? []),
    following: columns.parentAuthorUserId === readerId || columns.seenSequence !== null,
    lastSeenSequence: columns.seenSequence ?? 0,
  };
};

/**
 * The reply mark of `row`, or `null` when it is not a reply. The parent
 * foreign key keeps the joined parent there, and a reply's own transaction
 * counted it on the parent, so a reply without a parent or a summary is a
 * defect.
 */
const toReply = (row: MessageRow, readerId: string): MessageReplyDetails | null => {
  if (row.parentMessageId === null) {
    return null;
  }
  const thread = toSummary(
    {
      replyCount: row.parentReplyCount ?? 0,
      lastReplyAt: row.parentLastReplyAt,
      lastReplySequence: row.parentLastReplySequence,
      recentRepliers: row.parentRecentRepliers,
      parentAuthorUserId: row.parentAuthorUserId,
      seenSequence: row.parentSeenSequence,
    },
    readerId,
  );
  if (
    row.parentSequence === null ||
    row.parentPosition === null ||
    row.parentExcerpt === null ||
    row.parentExcerptCut === null ||
    thread === null
  ) {
    throw new Error("A reply was read without its parent's thread.");
  }
  return {
    parentMessageId: row.parentMessageId,
    parentSequence: row.parentSequence,
    parentPosition: row.parentPosition,
    // Postgres cut it (`left()`); someone only in Slack the parent names
    // is written by name (`writtenExcerptOf`), the one rule of an excerpt.
    parentExcerpt:
      row.parentSlackMentionPeople === null
        ? row.parentExcerpt
        : writtenExcerptOf(
            row.parentExcerpt,
            new Map(
              decodeMentionPeople(row.parentSlackMentionPeople).map(
                (person) => [person.userId, person.name] as const,
              ),
            ),
          ).excerpt,
    parentExcerptCut: row.parentExcerptCut,
    alsoInChannel: row.alsoInChannel,
    thread,
  };
};

/**
 * `rows` as messages, each history line with the names its people's
 * accounts have now, read in one query. An account deleted since is simply
 * left out of the line.
 */
export const toChannelMessages = (
  db: EffectPgDatabase | Transaction,
  access: ChannelScope,
  rows: ReadonlyArray<MessageRow>,
) =>
  Effect.gen(function* () {
    // Every position a read answers is one JavaScript holds exactly: past
    // 2^53 the read dies rather than answer a rounded number.
    for (const row of rows) {
      yield* checkedPosition(row.position);
      if (row.parentPosition !== null) {
        yield* checkedPosition(row.parentPosition);
      }
    }
    const events = rows.map(decodeEvent);
    const namedUserIds = [
      ...new Set(
        events.flatMap((decoded) =>
          decoded?.kind === "people-added" ? decoded.event.addedUserIds : [],
        ),
      ),
    ];
    const names = new Map<string, string>();
    if (namedUserIds.length > 0) {
      const found = yield* db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(inArray(users.id, namedUserIds))
        .pipe(Effect.mapError(toDatabaseError));
      for (const user of found) {
        names.set(user.id, user.name);
      }
    }
    return rows.map((row, index): ChannelMessage => {
      const decoded = events[index] ?? null;
      // A tombstone answers no text, mentions or edit, whatever its row
      // holds: a Worker from before deleting, running during a rollback,
      // may let its author edit it, and that text must never be served.
      const deleted = row.deletedAt !== null;
      return {
        id: row.id,
        channelId: row.channelId,
        sequence: row.sequence,
        position: row.position,
        clientMessageId: row.clientMessageId,
        // The foreign key sets the author to null when their user is deleted, so
        // an author id always has its `users` row; the second check is for
        // TypeScript, since a left join can give a null name. A deleted
        // message names nobody: the row keeps its author only for the
        // thread's followers and a send's retry (`messageDeletes.ts`).
        author:
          row.authorUserId === null || row.authorName === null || deleted
            ? null
            : { userId: row.authorUserId, name: row.authorName, image: row.authorImage },
        text: deleted ? "" : row.text,
        createdAt: row.createdAt,
        event:
          decoded === null
            ? null
            : decoded.kind === "slack-linked"
              ? {
                  kind: "slack-linked",
                  slackChannelName: decoded.event.slackChannelName,
                  automatic: decoded.event.automatic === true,
                }
              : {
                  kind: "people-added",
                  people: decoded.event.addedUserIds.flatMap((userId) => {
                    const name = names.get(userId);
                    return name === undefined ? [] : [{ userId, name }];
                  }),
                  sharedHistory: decoded.event.sharedHistory,
                },
        thread: toSummary(
          {
            replyCount: row.replyCount,
            lastReplyAt: row.lastReplyAt,
            lastReplySequence: row.lastReplySequence,
            recentRepliers: row.recentRepliers,
            parentAuthorUserId: row.authorUserId,
            seenSequence: row.seenSequence,
          },
          access.userId,
        ),
        // A deleted reply is read only to be dropped: its thread may be gone
        // with it, and its parent is read beside it with the new summary.
        reply: row.deletedAt === null ? toReply(row, access.userId) : null,
        mentions: deleted ? null : decodeMentions(row),
        mentionsReader: deleted ? false : row.mentionsReader,
        mentionChange: row.mentionChange,
        editedAt: deleted ? null : row.editedAt,
        change: row.change,
        deletedAt: row.deletedAt,
        // A deleted message has none: its delete deleted them.
        reactions: row.reactions === null || deleted ? [] : decodeReactions(row.reactions),
        files:
          deleted || row.files === null
            ? []
            : decodeFiles(row.files).map(({ mediaKind, durationMs, pageCount, ...file }) => ({
                ...file,
                media: fileMediaOf({ mediaKind, durationMs, pageCount }),
              })),
        filesNotCopied: deleted ? 0 : row.filesNotCopied,
        slackAuthor:
          deleted ||
          row.authorUserId !== null ||
          row.slackAuthorId === null ||
          row.slackAuthor === null
            ? null
            : { slackPersonId: row.slackAuthorId, ...decodeSlackAuthor(row.slackAuthor) },
        openInSlackUrl: deleted ? null : row.openInSlackUrl,
        fromSlack: !deleted && row.slackAuthorId !== null,
        slackHistory: row.slackHistory,
        copiedFromSlack: row.copiedFromSlack,
        // Kept on a tombstone too: a delete that did not reach Slack is the
        // author's to see, with Try again.
        slackNotSent: row.slackNotSentReason !== null,
        slackNotSentReason: row.slackNotSentReason,
        slackPending: row.slackPending,
        onlyInZeke: row.onlyInZeke,
        slackFiles: deleted || row.slackFiles === null ? [] : decodeSlackFiles(row.slackFiles),
        linkPreviews: deleted ? [] : decodeLinkPreviews(row.linkPreviewsRead),
        linkPreviewsRemoved:
          !deleted &&
          row.slackAuthorId === null &&
          (storedLinkPreviewsOfRow(row.linkPreviews) ?? []).some(
            (preview) => preview.source === "page" && preview.removed === true,
          ),
      };
    });
  });

/** One row as a message; see {@link toChannelMessages}. */
export const toChannelMessage = (
  db: EffectPgDatabase | Transaction,
  access: ChannelScope,
  row: MessageRow,
) =>
  toChannelMessages(db, access, [row]).pipe(
    Effect.flatMap(([message]) =>
      message === undefined
        ? Effect.die(new Error("A message row was lost while reading it."))
        : Effect.succeed(message),
    ),
  );

/**
 * How a page bounds its rows: which way it reads, by which column
 * (`sequence` when left out; `change` for the rows changed after a
 * number; `position` for a page by position), and how many rows at most.
 */
interface PageBound {
  readonly order: PageOrder;
  readonly limit: number;
  readonly by?: PageColumn;
}

/**
 * How a page of the channel is read: by `sequence` (every app; the
 * answer the desktop 0.1.6 reads, kept exactly as it was), or by
 * `position` (the desktop app from 0.1.7: `messagePositions.ts`), whose
 * pages also show the line of a Slack link to an existing channel
 * ({@link isShownInPositionsRow}) and answer the channel's largest
 * position.
 */
export type PageBy = "sequence" | "position";

/**
 * The column a page is ordered by: a {@link PageBy}, or `change` for the
 * rows changed after a number.
 */
export type PageColumn = PageBy | "change";

const inOrder = (order: PageOrder, column: SQLWrapper) =>
  order === "ascending" ? asc(column) : desc(column);

/** The column of `table` (`messages`, or the page's subquery) that `by` orders by. */
const columnBy = (
  table: {
    readonly sequence: SQLWrapper;
    readonly change: SQLWrapper;
    readonly position: SQLWrapper;
  },
  by: PageColumn | undefined,
): SQLWrapper =>
  by === "change" ? table.change : by === "position" ? table.position : table.sequence;

/**
 * The people only in Slack a row mentions (`mentions.slackPeople`), with
 * their Slack names now, as JSON: only a row from Slack names any, so this
 * never runs for the rest (the `case`). Each by `slack_people`'s primary
 * key, in the order they were mentioned; one forgotten since drops out, as
 * a deleted account does. This workspace's Slack people by id, none
 * forgotten, as the Slack writer (`slackPeopleAmong` in `mentions.ts`) and
 * the way back to Slack (`findSlackMentionedSlackPeople` in
 * `slackOutbound.ts`) take them.
 */
const slackMentionPeopleOf = (mentions: SQLWrapper, workspaceId: string) =>
  sql<unknown>`case when ${mentions} -> 'slackPeople' is null then null else (
    select coalesce(
      json_agg(json_build_object('userId', mentioned.id, 'name', mentioned.name)
        order by named.position),
      '[]'::json)
    from jsonb_array_elements_text(${mentions} -> 'slackPeople')
      with ordinality as named(person_id, position)
    join ${slackPeople} as mentioned on mentioned.id = named.person_id::uuid
      and mentioned.workspace_id = ${workspaceId}::uuid
      and mentioned.forgotten_at is null
  ) end`;

/**
 * When `channelId` has an active Slack DM link with DM sync allowed, its
 * `linked_at` timestamp; `null` for named channels and unlinked conversations.
 * Uncorrelated, so Postgres evaluates it once per page as an InitPlan through
 * `slack_links_active_channel_idx` and the primary keys of `slack_workspaces`
 * and `slack_channels`.
 */
const activeDmLinkedAt = (workspaceId: string, channelId: string) => sql`(
  select ${slackLinks.linkedAt}
  from ${slackLinks}
  join ${slackWorkspaces}
    on ${slackWorkspaces.workspaceId} = ${slackLinks.workspaceId}
      and ${slackWorkspaces.status} = 'connected'
      and ${slackWorkspaces.allowDmSync}
  join ${slackChannels}
    on ${slackChannels.workspaceId} = ${slackLinks.workspaceId}
      and ${slackChannels.slackChannelId} = ${slackLinks.slackChannelId}
      and ${isSlackDmChannel}
      and not ${slackChannels.gone}
      and not ${slackChannels.isDeleted}
      and not ${slackChannels.isArchived}
  where ${slackLinks.workspaceId} = ${workspaceId}::uuid
    and ${slackLinks.channelId} = ${channelId}::uuid
    and ${slackLinks.status} = 'active'
  limit 1
)`;

/**
 * The messages of the channel `access` names that match `filter`, each with
 * its author and, for a reply, its parent: at most `bound.limit` of them,
 * in `bound.order` of sequence, when a bound is given.
 *
 * The rows are chosen from `messages` alone first, bounded there, and the
 * author and the parent are joined to those rows only: the limit applies
 * before the joins, so a page reads its rows through the index its filter
 * names (`messages_main_list_idx`, `messages_thread_idx`) whatever Postgres
 * guesses about the joins. Left joins, so a message whose author's account
 * was deleted is still read, with no author. `left()` and `char_length()`
 * count characters, so the excerpt never ends in half of one.
 *
 * Mentions are read in the same statement, for the page's rows only: the
 * people a row mentions with their current names (`users` by its primary
 * key, in the order they were mentioned; a deleted account drops out), and
 * whether the row counts as a mention for the person reading, `access`'s,
 * with the change of the edit that added it (their `message_mentions` row,
 * one left join by its primary key). No extra round trip per page,
 * and no query per message.
 *
 * So are the reactions ({@link reactionsOf}): for each of the page's rows,
 * one range of `message_reactions`' primary key, after the limit, so a
 * message with no reaction costs one index probe that finds nothing.
 * So are the link previews, for a row that has some (`link_previews`,
 * {@link linkPreviewsOf}): the workspace's row of each link by its primary
 * key, and the workspace's switch once per statement. A row with none
 * reads nothing more.
 * So are the files, for a row the send attached some to (`file_count`)
 * and that is not deleted: its `ready` files in order, through
 * `message_files_message_idx`, at most `maxFilesPerMessage` per row. A row
 * with none reads nothing more.
 *
 * So are the threads: for a parent with replies, and for a reply's parent,
 * the recent repliers with their current names ({@link recentRepliersOf})
 * and the reader's seen position (`thread_reads` by its primary key,
 * {@link seenSequenceOf}), each only for a row whose thread has a reply.
 */
export const selectMessages = (
  db: EffectPgDatabase | Transaction,
  access: ChannelScope,
  filter: SQL | undefined,
  bound?: PageBound,
  /**
   * For a thread's page, whose rows all have this one parent: its
   * repliers and the reader's seen position are read once for the page
   * (subqueries that do not depend on the row, which Postgres runs once),
   * not once per reply.
   */
  threadParentId?: string,
) => {
  const rows = db
    .select(ownColumns)
    .from(messages)
    .where(
      and(
        eq(messages.workspaceId, access.workspaceId),
        eq(messages.channelId, access.channelId),
        filter,
      ),
    )
    .$dynamic();
  const chosen =
    bound === undefined
      ? rows
      : rows.orderBy(inOrder(bound.order, columnBy(messages, bound.by))).limit(bound.limit);
  const page = chosen.as("page");
  const query = db
    .select({
      ...getColumns(page),
      authorName: users.name,
      authorImage: users.image,
      // Only a row from Slack has either: each one lookup by a primary or
      // unique key, never run for the rest (the `case`).
      slackAuthor: sql<unknown>`case when ${page.slackAuthorId} is null then null else (
        select json_build_object(
          'name', author.name, 'kind', author.kind,
          'company', case when author.is_external then author.company_name end,
          'hasPicture', author.image_url is not null)
        from ${slackPeople} as author
        where author.id = ${page.slackAuthorId}
      ) end`,
      openInSlackUrl: sql<string | null>`case when ${page.slackAuthorId} is null then null else (
        select mapped.open_in_slack_url from ${slackMessages} as mapped
        where mapped.message_id = ${page.id}
      ) end`,
      // One range of `slack_outbound_message_idx` per row, which finds
      // nothing for a message no job to Slack ever named: why the reader's
      // newest job of it that failed did.
      slackNotSentReason: sql<string | null>`(
        select job.failure from ${slackOutbound} as job
        where job.message_id = ${page.id} and job.user_id = ${access.userId}
          and job.state = 'failed'
        order by job.created_at desc
        limit 1
      )`,
      // The same range again, which finds nothing for a message no job
      // to Slack ever named.
      slackPending: sql<boolean>`exists (
        select 1 from ${slackOutbound} as job
        where job.message_id = ${page.id} and job.user_id = ${access.userId}
          and job.retried_at is not null
          and job.state in ('queued', 'posting', 'unknown')
      )`,
      // Uncorrelated InitPlan: one index probe per page via
      // `slack_links_active_channel_idx`; for named channels and unlinked
      // conversations it yields null so neither `not exists` runs.
      onlyInZeke: sql<boolean>`case
        when ${page.kind} = 'text'
          and ${page.deletedAt} is null
          and ${page.slackAuthorId} is null
          and ${page.createdAt} >= ${activeDmLinkedAt(access.workspaceId, access.channelId)}
        then not exists (
          select 1 from ${slackMessages} as mapped
          where mapped.message_id = ${page.id}
        ) and not exists (
          select 1 from ${slackOutbound} as job
          where job.message_id = ${page.id}
            and job.kind = 'post'
        )
        else false
      end`,
      // Only a row from Slack has Slack files: one range of the primary key
      // of `slack_files`, never run for the rest (the `case`).
      slackFiles: sql<unknown>`case when ${page.slackAuthorId} is null or ${page.deletedAt} is not null then null else (
        select json_agg(json_build_object(
            'position', shown.position, 'name', shown.name, 'size', shown.size,
            'state', case when shown.state = 'queued' then 'copying' else 'in-slack' end,
            'link', shown.link,
            'downloadable', shown.state = 'in-slack' and shown.reason in ${downloadReasons},
            'reason', case when shown.state = 'in-slack' then shown.reason end)
          order by shown.position)
        from ${slackFiles} as shown
        where shown.message_id = ${page.id} and shown.state <> 'copied'
      ) end`,
      parentSequence: parents.sequence,
      parentPosition: parents.position,
      parentExcerpt: sql<string | null>`left(${parents.text}, ${excerptLength})`,
      parentExcerptCut: sql<boolean | null>`char_length(${parents.text}) > ${excerptLength}`,
      parentReplyCount: parents.replyCount,
      parentLastReplyAt: parents.lastReplyAt,
      parentLastReplySequence: parents.lastReplySequence,
      parentAuthorUserId: parents.authorUserId,
      recentRepliers: sql<unknown>`case when ${page.replyCount} > 0 then ${recentRepliersOf(page.recentReplierIds)} end`,
      seenSequence: sql<
        number | null
      >`case when ${page.replyCount} > 0 then ${seenSequenceOf(page.id, access.userId)} end`.mapWith(
        Number,
      ),
      ...(threadParentId === undefined
        ? {
            parentRecentRepliers: sql<unknown>`case when ${parents.replyCount} > 0 then ${recentRepliersOf(parents.recentReplierIds)} end`,
            parentSeenSequence: sql<
              number | null
            >`case when ${parents.replyCount} > 0 then ${seenSequenceOf(parents.id, access.userId)} end`.mapWith(
              Number,
            ),
          }
        : {
            parentRecentRepliers: sql<unknown>`(
              select case when thread_parent.reply_count > 0
                then ${recentRepliersOf(sql`thread_parent.recent_replier_ids`)} end
              from ${messages} as thread_parent
              where thread_parent.id = ${threadParentId}::uuid
                and thread_parent.channel_id = ${access.channelId}::uuid
            )`,
            parentSeenSequence: sql<number | null>`${seenSequenceOf(
              sql`${threadParentId}::uuid`,
              access.userId,
            )}`.mapWith(Number),
          }),
      mentionPeople: sql<unknown>`case when ${page.mentions} is null then null else (
        select coalesce(
          json_agg(json_build_object('userId', mentioned.id, 'name', mentioned.name)
            order by named.position),
          '[]'::json)
        from jsonb_array_elements_text(${page.mentions} -> 'userIds')
          with ordinality as named(user_id, position)
        join ${users} as mentioned on mentioned.id = named.user_id
      ) end`,
      slackMentionPeople: slackMentionPeopleOf(page.mentions, access.workspaceId),
      // For the excerpt of a reply also in the main list, the only one drawn:
      // its parent's (`writtenExcerptOf`).
      parentSlackMentionPeople: sql<unknown>`case when ${page.alsoInChannel} then ${slackMentionPeopleOf(parents.mentions, access.workspaceId)} end`,
      mentionsReader: sql<boolean>`${readerMentions.messageId} is not null`,
      mentionChange: readerMentions.change,
      reactions: reactionsOf(page.id, access.userId),
      linkPreviewsRead: linkPreviewsOf(page, access.workspaceId),
      files: sql<unknown>`case when ${page.fileCount} > 0 and ${page.deletedAt} is null then (
        select coalesce(
          json_agg(json_build_object(
            'id', sent.id, 'name', sent.name, 'size', sent.size, 'kind', sent.kind,
            'mediaKind', sent.media_kind, 'width', sent.width, 'height', sent.height,
            'durationMs', sent.duration_ms, 'pageCount', sent.page_count,
            'hasPreview', sent.preview_size is not null)
            order by sent.position),
          '[]'::json)
        from ${messageFiles} as sent
        where sent.message_id = ${page.id} and sent.status = 'ready'
      ) end`,
    })
    .from(page)
    .leftJoin(users, eq(users.id, page.authorUserId))
    .leftJoin(
      readerMentions,
      and(eq(readerMentions.messageId, page.id), eq(readerMentions.userId, access.userId)),
    )
    .leftJoin(
      parents,
      and(eq(parents.id, page.parentMessageId), eq(parents.channelId, page.channelId)),
    )
    .$dynamic();
  // The order inside the bound does not survive the joins.
  return bound === undefined
    ? query
    : query.orderBy(inOrder(bound.order, columnBy(page, bound.by)));
};

/**
 * The channel's latest sequence: 0 when it has no message. Inside a write
 * that holds the channel's lock it is also the number of its entries, since
 * sequences have no gaps.
 *
 * Every sequence up to it was committed when it is read: a send commits
 * before the next send to the channel can take the lock and a number. So a
 * page read afterwards with `sequence <= latest` holds every row it should
 * up to there, which is why the page reads read it first.
 */
export const readLatestSequence = (db: EffectPgDatabase | Transaction, access: ChannelScope) =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select({ latest: sql`coalesce(max(${messages.sequence}), 0)`.mapWith(Number) })
      .from(messages)
      .where(
        and(eq(messages.workspaceId, access.workspaceId), eq(messages.channelId, access.channelId)),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row?.latest ?? 0;
  });

/** The channel's latest sequence and latest change, read together. */
export interface LatestPositions {
  readonly latestSequence: number;
  readonly latestChange: number;
}

/** {@link LatestPositions} with the channel's largest position, for a page by position. */
export interface LatestPositionsByPosition extends LatestPositions {
  readonly latestPosition: number;
}

/**
 * The channel's latest sequence ({@link readLatestSequence}) and latest
 * change (`latestChangeOf`), in one statement, each one row from the end of
 * its index. A page reads them before its rows: a change, like a send,
 * commits before the next change to the channel can take the lock and a
 * number, so every change up to the latest one read was committed, and
 * rows read afterwards are at least as fresh as it.
 */
export const readLatestPositions = (db: EffectPgDatabase | Transaction, access: ChannelScope) =>
  Effect.gen(function* () {
    const [row] = yield* db
      .execute<{
        readonly latest_sequence: string | number;
        readonly latest_change: string | number;
      }>(
        sql`select ${latestSequenceOf(access.workspaceId, access.channelId)} as latest_sequence,
          ${latestChangeOf(access.workspaceId, access.channelId)} as latest_change`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return {
      latestSequence: Number(row?.latest_sequence ?? 0),
      latestChange: Number(row?.latest_change ?? 0),
    } satisfies LatestPositions;
  });

/**
 * The statement of {@link readLatestPositionsByPosition}: the latest
 * sequence, the latest change and the largest position (`latestPositionOf`),
 * each one row from the end of its index. Its own function so a test can
 * `EXPLAIN` it.
 */
export const latestPositionsStatement = (access: ChannelScope) =>
  sql`select ${latestSequenceOf(access.workspaceId, access.channelId)} as latest_sequence,
    ${latestChangeOf(access.workspaceId, access.channelId)} as latest_change,
    ${latestPositionOf(access.workspaceId, access.channelId)} as latest_position`;

/**
 * {@link readLatestPositions} and the channel's largest position, in the
 * same one statement, for a page by position: read before its rows, as
 * the latest sequence is, so the newest page by position holds every
 * Zeke row up to it (Zeke's rows take positions under the channel's lock,
 * rising). The position is checked to be one JavaScript holds exactly.
 */
export const readLatestPositionsByPosition = (
  db: EffectPgDatabase | Transaction,
  access: ChannelScope,
) =>
  Effect.gen(function* () {
    const [row] = yield* db
      .execute<{
        readonly latest_sequence: string | number;
        readonly latest_change: string | number;
        readonly latest_position: string;
      }>(latestPositionsStatement(access), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    return {
      latestSequence: Number(row?.latest_sequence ?? 0),
      latestChange: Number(row?.latest_change ?? 0),
      latestPosition: yield* checkedLatestPosition(row?.latest_position ?? "0"),
    } satisfies LatestPositionsByPosition;
  });

/**
 * The channel's latest sequence and largest position, in one statement:
 * for a thread page by position, which reads its latest change before
 * its parent and these after it.
 */
export const readLatestSequenceAndPosition = (
  db: EffectPgDatabase | Transaction,
  access: ChannelScope,
) =>
  Effect.gen(function* () {
    const [row] = yield* db
      .execute<{ readonly latest_sequence: string | number; readonly latest_position: string }>(
        sql`select ${latestSequenceOf(access.workspaceId, access.channelId)} as latest_sequence,
          ${latestPositionOf(access.workspaceId, access.channelId)} as latest_position`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return {
      latestSequence: Number(row?.latest_sequence ?? 0),
      latestPosition: yield* checkedLatestPosition(row?.latest_position ?? "0"),
    };
  });

/** The channel's latest change alone; see {@link readLatestPositions}. */
export const readLatestChange = (db: EffectPgDatabase | Transaction, access: ChannelScope) =>
  Effect.gen(function* () {
    const [row] = yield* db
      .execute<{ readonly latest_change: string | number }>(
        sql`select ${latestChangeOf(access.workspaceId, access.channelId)} as latest_change`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return Number(row?.latest_change ?? 0);
  });

/**
 * The bound on a page, held here as well as in the server's query check,
 * since this package is the one access layer: no caller can make Postgres
 * return an unbounded page. The server refuses a bad `limit` with a 400
 * first, so reaching this is a bug, and it is a defect.
 */
export const checkPageRequest = (limit: number, sequence: number | undefined) =>
  Number.isSafeInteger(limit) &&
  limit >= 1 &&
  limit <= messagePageMaxLimit &&
  (sequence === undefined || Number.isSafeInteger(sequence))
    ? Effect.void
    : Effect.die(
        new Error(
          `A page of messages takes a whole-number limit of 1 to ${messagePageMaxLimit} and a whole-number sequence.`,
        ),
      );

/** Refuses a person `canReadChannel` does not allow, with the channel check's one error. */
export const checkCanRead = (access: ChannelAccess) =>
  canReadChannel({
    role: access.role,
    visibility: access.visibility,
    isInChannel: access.isInChannel,
  })
    ? Effect.void
    : Effect.fail(new NoChannelAccess());

/** Which way a page is read from its starting point. */
export type PageOrder = "ascending" | "descending";

/**
 * The query of a page: the rows matching `filter`, in `order` of sequence,
 * one past `limit` to tell whether there are more. Its own function so a
 * test can `EXPLAIN` exactly what {@link readPage} runs.
 */
export const pageQuery = (
  db: EffectPgDatabase | Transaction,
  access: ChannelScope,
  input: {
    readonly filter: SQL | undefined;
    readonly order: PageOrder;
    readonly limit: number;
    /** The column the page is ordered by: `sequence` when left out. */
    readonly by?: PageBy;
    /** For a thread's page: its parent (see {@link selectMessages}). */
    readonly threadParentId?: string;
  },
) =>
  selectMessages(
    db,
    access,
    input.filter,
    { order: input.order, limit: input.limit + 1, by: input.by ?? "sequence" },
    input.threadParentId,
  );

/**
 * The page {@link pageQuery} reads: at most `limit` messages in ascending
 * order of sequence (of position, for a page by position), and whether the
 * extra row was there. `latestSequence` is the caller's, read before the
 * rows, and `filter` keeps every row at or below it (see
 * {@link readLatestSequence}).
 */
export const readPage = (
  db: EffectPgDatabase,
  access: ChannelScope,
  input: {
    readonly filter: SQL | undefined;
    readonly order: PageOrder;
    readonly limit: number;
    readonly latestSequence: number;
    readonly latestChange: number;
    /** For a page by position: the channel's largest position, read before the rows. */
    readonly latestPosition?: number;
    readonly by?: PageBy;
    readonly threadParentId?: string;
  },
) =>
  Effect.gen(function* () {
    const rows = yield* pageQuery(db, access, input).pipe(Effect.mapError(toDatabaseError));
    const pageRows = rows.slice(0, input.limit);
    const ascending = input.order === "ascending" ? pageRows : pageRows.toReversed();
    return {
      messages: yield* toChannelMessages(db, access, ascending),
      latestSequence: input.latestSequence,
      latestChange: input.latestChange,
      ...(input.latestPosition === undefined ? {} : { latestPosition: input.latestPosition }),
      hasMore: rows.length > input.limit,
    } satisfies ChannelMessagePage;
  });
