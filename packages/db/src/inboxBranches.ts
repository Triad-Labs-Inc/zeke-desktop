import type { DocKind } from "@zeke/shared/docRules";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { sql, type SQL } from "drizzle-orm";
import {
  commentableDocsOf,
  docCommentNewestEventAt,
  docCommentUnread,
} from "./inboxDocComments.ts";
import { isInboxReminder, isUnreadReminder, savedReminderJoins } from "./inboxSavedReminders.ts";
import {
  docComments,
  docPublicLinks,
  docs,
  inboxItemReads,
  inboxReads,
  isChangedOwnRow,
  messageMentions,
  messageReactions,
  messages,
  savedItems,
  slackPeople,
  slackReactions,
  threadReads,
} from "./schema.ts";
import {
  activeMemberCte,
  followedThreadBranches,
  hasNewReplies,
  placeJoins,
  readablePlace,
} from "./threadRowParts.ts";
import type { WorkspaceMember } from "./workspaces.ts";

/**
 * The branches of the Inbox's statement (`inbox.ts`), one per kind of
 * item, each answering the same columns for the page and the unread
 * count: `kind`, `id` (the message: a mention, a thread's parent, the
 * reacted message, or the saved one; the comment for a doc comment),
 * `activity_at`, `item_key`, `is_unread` and `seen` (a thread's seen position, else 0).
 *
 * Each branch reads from the person's own rows through its own index and
 * is cut to the page before they meet:
 *
 * - mentions: their `message_mentions` rows (`message_mentions_count_idx`,
 *   by person), each joined to its message by its primary key;
 * - threads: the Threads view's two branches (`followedThreadBranches`),
 *   with a reply by someone else;
 * - reactions: their own messages that took a change
 *   (`messages_author_changed_idx`), each with the newest reaction of
 *   someone else, read through the reactions' primary keys;
 * - doc comments: the comments on the docs they have `comment` or `edit`
 *   on now, each with its newest event that concerns them
 *   (`inboxDocComments.ts`, which says who a comment concerns);
 * - doc public links: the public links someone else turned on of docs
 *   they own (`docPublicLinks.ts`), by `enabled_at`;
 * - saved reminders: their own saved messages whose reminder has fired
 *   (`saved_items_reminded_idx`), by when it did. They asked for these, so
 *   `savedItemReach` alone decides, and a muted channel or their own
 *   message shows too (`inboxSavedReminders.ts`).
 *
 * Every other branch keeps only the channels the person may read now
 * (`readablePlace`), not muted (`channel_members.notify` `nothing`), and
 * only while their member row is active (`me`, empty otherwise). Never a deleted message, a history
 * line, or the person's own message (a reaction item is about their own
 * message, and never counts their own reaction). A doc comment item never
 * counts the person's own comment or reply, and never reaches a viewer.
 */

/** Which branches a request reads. */
export interface Branches {
  readonly mentions: boolean;
  readonly threads: boolean;
  readonly reactions: boolean;
  /** Doc comment items: every event that concerns the person, only mentions, or none. */
  readonly docComments: "all" | "mentions" | false;
  /** Doc public link items: links someone else turned on of the person's own docs. */
  readonly docPublicLinks: boolean;
  /** Saved reminder items: the person's saved messages whose reminder has fired. */
  readonly savedReminders: boolean;
}

/**
 * Where a page continues: its last item's activity time as Postgres
 * stores it (ISO 8601 in UTC, to the microsecond) and its key.
 */
export interface InboxCursor {
  readonly activityAt: string;
  readonly itemKey: string;
}

export interface BranchFilters {
  readonly member: WorkspaceMember;
  readonly before: InboxCursor | undefined;
  readonly unreadsOnly: boolean;
  readonly limit: number | undefined;
}

/**
 * `me` (the person's active member row, with their role), `mark` (their
 * "Mark all as read" time, `-infinity` with none), `has_slack` (whether
 * the workspace has any `slack_people` row, so non-Slack workspaces skip
 * `slack_reactions`), and optionally `commentable_docs` (materialized once
 * across page + unread count).
 */
export const inboxPrelude = (
  member: WorkspaceMember,
  options: Pick<InboxAskedKinds, "includeDocs" | "docKinds">,
) => {
  const parts: Array<SQL> = [
    activeMemberCte(member),
    sql`mark as materialized (
      select coalesce((
        select ${inboxReads.markedAllReadAt} from ${inboxReads}
        where ${inboxReads.workspaceId} = ${member.workspaceId}::uuid
          and ${inboxReads.userId} = ${member.userId}
      ), '-infinity'::timestamptz) as at
    )`,
    sql`has_slack as materialized (
      select exists (
        select 1 from ${slackPeople}
        where ${slackPeople.workspaceId} = ${member.workspaceId}::uuid
      ) as has
    )`,
  ];
  if (options.includeDocs) {
    parts.push(
      sql`commentable_docs as materialized (${commentableDocsOf(member, options.docKinds)})`,
    );
  }
  return sql.join(parts, sql`, `);
};

/** The person may read the channel now and has not muted it. */
const placeAllowed = sql`${readablePlace} and own.notify is distinct from 'nothing'`;

/** An item key's text, compared and ordered byte by byte whatever the database's collation. */
const keyOf = (kind: string, id: SQL) => sql`(${kind} || ':' || ${id}::text) collate "C"`;

/** Rows past the cursor, or every one with no cursor. */
export const pastInboxCursor = (activityAt: SQL, itemKey: SQL, before: InboxCursor | undefined) =>
  before === undefined
    ? sql``
    : sql`and (${activityAt}, ${itemKey}) < (${before.activityAt}::timestamptz, ${before.itemKey}::text collate "C")`;

const onlyUnread = (filters: BranchFilters, isUnread: SQL) =>
  filters.unreadsOnly ? sql`and ${isUnread}` : sql``;

const orderAndLimit = (activityAt: SQL, limit: number | undefined) =>
  limit === undefined ? sql`` : sql`order by ${activityAt} desc, item_key desc limit ${limit}`;

/** The mentions of the person. */
export const mentionsBranch = (filters: BranchFilters) => {
  const { member } = filters;
  const isUnread = sql`(${messages.sequence} > coalesce(own.last_read_sequence, 0)
    and ${messages.createdAt} > mark.at
    and not exists (
      select 1 from ${inboxItemReads} as item_read
      where item_read.message_id = ${messages.id} and item_read.user_id = ${member.userId}
        and item_read.kind = 'mention'
    )
    and not (${messages.parentMessageId} is not null and exists (
      select 1 from ${threadReads} as seen_thread
      where seen_thread.parent_message_id = ${messages.parentMessageId}
        and seen_thread.user_id = ${member.userId}
        and seen_thread.last_seen_sequence >= ${messages.sequence}
    )))`;
  const itemKey = keyOf("mention", sql`${messages.id}`);
  return sql`(
    select 'mention' as kind, ${messages.id} as id, ${messages.createdAt} as activity_at,
      ${itemKey} as item_key, ${isUnread} as is_unread, 0::bigint as seen
    from me
    cross join mark
    cross join ${messageMentions}
    join ${messages}
      on ${messages.id} = ${messageMentions.messageId}
      and ${messages.channelId} = ${messageMentions.channelId}
    ${placeJoins(member)}
    where ${messageMentions.userId} = ${member.userId}
      and ${messageMentions.workspaceId} = ${member.workspaceId}::uuid
      and ${messages.workspaceId} = ${member.workspaceId}::uuid
      and ${messages.deletedAt} is null
      and ${messages.kind} = 'text'
      and ${messages.authorUserId} is distinct from ${member.userId}
      and ${placeAllowed}
      ${pastInboxCursor(sql`${messages.createdAt}`, itemKey, filters.before)}
      ${onlyUnread(filters, isUnread)}
    ${orderAndLimit(sql`${messages.createdAt}`, filters.limit)}
  )`;
};

/**
 * The followed threads with a reply by someone else (among their recent
 * repliers), each unread over its `seen` while `threadHasNewReplies` and
 * no "Mark all as read" since its last reply.
 */
export const threadsBranches = (filters: BranchFilters & { readonly limit: number }) => {
  const { member } = filters;
  const itemKey = keyOf("thread", sql`${messages.id}`);
  const isUnread = (seen: SQL) => sql`(${hasNewReplies(member, seen)}
    and ${messages.lastReplyAt} > mark.at)`;
  const { byRow, asAuthor } = followedThreadBranches({
    member,
    columns: (seen) => sql`'thread' as kind, ${messages.id} as id,
      ${messages.lastReplyAt} as activity_at, ${itemKey} as item_key,
      ${isUnread(seen)} as is_unread, ${seen} as seen`,
    alsoFrom: sql`cross join mark`,
    where: (seen) => sql`and not (${messages.recentReplierIds} <@ array[${member.userId}::text])
      and own.notify is distinct from 'nothing'
      ${pastInboxCursor(sql`${messages.lastReplyAt}`, itemKey, filters.before)}
      ${onlyUnread(filters, isUnread(seen))}`,
    orderBy: sql`${messages.lastReplyAt} desc, item_key desc`,
    limit: filters.limit,
  });
  return [byRow, asAuthor];
};

/**
 * Everyone else's reactions to message `messageId` that are not taken
 * back: `emoji`, `created_at`, and `who` (a member's user id, or `slack:`
 * and the Slack person's id for someone only in Slack), as reactions name
 * people. A member with a reaction in both tables is two rows of one
 * `who`; readers count distinct people.
 *
 * A Slack reaction counts only once a live event set it (`event_ts`): a
 * copy of a channel's history (`slack/slackHistory.ts`) writes its reactions
 * with none and `created_at` at the copy, so months-old reactions would
 * otherwise top the Inbox as new.
 */
export const othersReactions = (messageId: SQL, member: WorkspaceMember) => sql`(
  select reaction.emoji, reaction.created_at, reaction.user_id as who
  from ${messageReactions} as reaction
  where reaction.message_id = ${messageId} and reaction.user_id <> ${member.userId}
  union all
  select reaction.emoji, reaction.created_at,
    coalesce(reaction.user_id, 'slack:' || reaction.slack_person_id::text) as who
  from ${slackReactions} as reaction
  where (select has from has_slack)
    and reaction.message_id = ${messageId} and not reaction.removed
    and reaction.event_ts is not null
    and (reaction.user_id is null or reaction.user_id <> ${member.userId})
)`;

/** Other people's reactions to the person's own messages, one item per message. */
export const reactionsBranch = (filters: BranchFilters) => {
  const { member } = filters;
  const isUnread = sql`(newest.at > mark.at
    and not exists (
      select 1 from ${inboxItemReads} as item_read
      where item_read.message_id = ${messages.id} and item_read.user_id = ${member.userId}
        and item_read.kind = 'reaction' and item_read.read_at >= newest.at
    ))`;
  const itemKey = keyOf("reaction", sql`${messages.id}`);
  return sql`(
    select 'reaction' as kind, ${messages.id} as id, newest.at as activity_at,
      ${itemKey} as item_key, ${isUnread} as is_unread, 0::bigint as seen
    from me
    cross join mark
    cross join ${messages}
    ${placeJoins(member)}
    cross join lateral (
      select greatest(
        (select max(reaction.created_at) from ${messageReactions} as reaction
          where reaction.message_id = ${messages.id} and reaction.user_id <> ${member.userId}),
        case when (select has from has_slack) then (
          select max(reaction.created_at) from ${slackReactions} as reaction
          where reaction.message_id = ${messages.id} and not reaction.removed
            and reaction.event_ts is not null
            and (reaction.user_id is null or reaction.user_id <> ${member.userId})
        ) end
      ) as at
    ) as newest
    where ${messages.workspaceId} = ${member.workspaceId}::uuid
      and ${messages.authorUserId} = ${member.userId}
      and ${isChangedOwnRow}
      and newest.at is not null
      and ${placeAllowed}
      ${pastInboxCursor(sql`newest.at`, itemKey, filters.before)}
      ${onlyUnread(filters, isUnread)}
    ${orderAndLimit(sql`newest.at`, filters.limit)}
  )`;
};

/** The comments on docs the person may comment on, by their newest event that concerns them. */
export const docCommentsBranch = (filters: BranchFilters, mentionsOnly: boolean) => {
  const { member } = filters;
  const comment = sql`${docComments}`;
  const isUnread = docCommentUnread(member.userId, comment, sql`newest.at`);
  const itemKey = keyOf("doc_comment", sql`${docComments.id}`);
  return sql`(
    select 'doc_comment' as kind, ${docComments.id} as id, newest.at as activity_at,
      ${itemKey} as item_key, ${isUnread} as is_unread, 0::bigint as seen
    from me
    cross join mark
    cross join commentable_docs as doc
    join ${docComments}
      on ${docComments.workspaceId} = ${member.workspaceId}::uuid
      and ${docComments.docId} = doc.id
    cross join lateral ${docCommentNewestEventAt(member.userId, comment, sql`doc.owner_id`, mentionsOnly)} as newest
    where newest.at is not null
      ${pastInboxCursor(sql`newest.at`, itemKey, filters.before)}
      ${onlyUnread(filters, isUnread)}
    ${orderAndLimit(sql`newest.at`, filters.limit)}
  )`;
};

/**
 * The public links someone else turned on of the person's own docs, each
 * unread until the owner marked it read (`owner_read_at`) or "Mark all as
 * read" came, at or after `enabled_at`.
 */
export const docPublicLinksBranch = (filters: BranchFilters) => {
  const { member } = filters;
  const isUnread = sql`((${docPublicLinks.ownerReadAt} is null
      or ${docPublicLinks.ownerReadAt} < ${docPublicLinks.enabledAt})
    and ${docPublicLinks.enabledAt} > mark.at)`;
  const itemKey = keyOf("doc_public_link", sql`${docPublicLinks.docId}`);
  return sql`(
    select 'doc_public_link' as kind, ${docPublicLinks.docId} as id,
      ${docPublicLinks.enabledAt} as activity_at, ${itemKey} as item_key,
      ${isUnread} as is_unread, 0::bigint as seen
    from me
    cross join mark
    cross join ${docs}
    join ${docPublicLinks}
      on ${docPublicLinks.docId} = ${docs.id}
      and ${docPublicLinks.workspaceId} = ${docs.workspaceId}
    where ${docs.workspaceId} = ${member.workspaceId}::uuid
      and ${docs.ownerId} = ${member.userId}
      and ${docPublicLinks.enabledByUserId} <> ${member.userId}
      ${pastInboxCursor(sql`${docPublicLinks.enabledAt}`, itemKey, filters.before)}
      ${onlyUnread(filters, isUnread)}
    ${orderAndLimit(sql`${docPublicLinks.enabledAt}`, filters.limit)}
  )`;
};

/** The person's saved messages whose reminder has fired, by when it did. */
const savedRemindersBranch = (filters: BranchFilters) => {
  const { member } = filters;
  const firedAt = sql`reminder.reminded_at`;
  const itemKey = keyOf("saved_reminder", sql`reminder.message_id`);
  return sql`(
    select 'saved_reminder' as kind, reminder.message_id as id, ${firedAt} as activity_at,
      ${itemKey} as item_key, ${isUnreadReminder} as is_unread, 0::bigint as seen
    from ${savedItems} as reminder
    ${savedReminderJoins}
    where reminder.workspace_id = ${member.workspaceId}::uuid
      and reminder.user_id = ${member.userId}
      and ${isInboxReminder}
      ${pastInboxCursor(firedAt, itemKey, filters.before)}
      ${onlyUnread(filters, isUnreadReminder)}
    ${orderAndLimit(firedAt, filters.limit)}
  )`;
};

/** Optional materialized branch CTEs shared between a page and its unread count. */
export interface SharedBranchCtes {
  readonly mentions?: string;
  readonly reactions?: string;
  readonly docComments?: string;
  readonly docPublicLinks?: string;
}

const fromSharedBranch = (
  cteName: string,
  filters: Pick<BranchFilters, "before" | "unreadsOnly" | "limit">,
) => {
  const conditions: Array<SQL> = [];
  if (filters.before !== undefined) {
    conditions.push(
      sql`(row.activity_at, row.item_key) < (${filters.before.activityAt}::timestamptz, ${filters.before.itemKey}::text collate "C")`,
    );
  }
  if (filters.unreadsOnly) {
    conditions.push(sql`row.is_unread`);
  }
  const where = conditions.length === 0 ? sql`` : sql`where ${sql.join(conditions, sql` and `)}`;
  const order =
    filters.limit === undefined
      ? sql``
      : sql`order by row.activity_at desc, row.item_key desc limit ${filters.limit}`;
  return sql`(select row.* from ${sql.raw(cteName)} as row ${where} ${order})`;
};

/** The branches `which` names, as one `union all`, each cut to `filters.limit`. */
export const inboxBranches = (
  which: Branches,
  filters: BranchFilters & { readonly limit: number },
  shared?: SharedBranchCtes,
) => {
  const parts: Array<SQL> = [];
  if (which.mentions) {
    parts.push(
      shared?.mentions !== undefined
        ? fromSharedBranch(shared.mentions, filters)
        : mentionsBranch(filters),
    );
  }
  if (which.threads) {
    parts.push(...threadsBranches(filters));
  }
  if (which.reactions) {
    parts.push(
      shared?.reactions !== undefined
        ? fromSharedBranch(shared.reactions, filters)
        : reactionsBranch(filters),
    );
  }
  if (which.docComments !== false) {
    parts.push(
      which.docComments === "all" && shared?.docComments !== undefined
        ? fromSharedBranch(shared.docComments, filters)
        : docCommentsBranch(filters, which.docComments === "mentions"),
    );
  }
  if (which.docPublicLinks) {
    parts.push(
      shared?.docPublicLinks !== undefined
        ? fromSharedBranch(shared.docPublicLinks, filters)
        : docPublicLinksBranch(filters),
    );
  }
  if (which.savedReminders) {
    parts.push(savedRemindersBranch(filters));
  }
  return sql.join(parts, sql` union all `);
};

/**
 * Which of the newer kinds of item a client can show. Each came to the Inbox
 * after builds that decode it strictly, so each is asked for on its own:
 * doc comments with `includeDocs`, doc public links with
 * `includePublicDocLinks`, saved reminders with `includeSavedReminders`.
 * A doc comment shows only on a doc of `docKinds`, the kinds the client can open (`parseDocKinds`).
 */
export interface InboxAskedKinds {
  readonly includeDocs: boolean;
  readonly includePublicDocLinks: boolean;
  readonly includeSavedReminders: boolean;
  readonly docKinds: ReadonlyArray<DocKind>;
}

/**
 * How many items of the whole Inbox are unread, up to `unreadCountCap`:
 * each branch stops at the cap, and the count at the cap too. The newer
 * kinds count only when `kinds` asks for them, so a client that cannot show
 * them is never left with an unread count it cannot clear.
 */
export const unreadCountOf = (
  member: WorkspaceMember,
  kinds: InboxAskedKinds,
  shared?: SharedBranchCtes,
) => sql`(
  select count(*) from (
    select 1 from (${inboxBranches(
      {
        mentions: true,
        threads: true,
        reactions: true,
        docComments: kinds.includeDocs ? "all" : false,
        docPublicLinks: kinds.includePublicDocLinks,
        savedReminders: kinds.includeSavedReminders,
      },
      {
        member,
        before: undefined,
        unreadsOnly: true,
        limit: unreadCountCap,
      },
      shared,
    )}) as unread
    limit ${unreadCountCap}
  ) as counted
)`;
