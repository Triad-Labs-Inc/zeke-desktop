import { inboxMaxLimit, type InboxFilter, inboxReactorsNamed } from "@zeke/shared/inboxFilters";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import {
  type Branches,
  docCommentsBranch,
  docPublicLinksBranch,
  type InboxCursor,
  type InboxAskedKinds,
  inboxBranches,
  inboxPrelude,
  mentionsBranch,
  othersReactions,
  reactionsBranch,
  type SharedBranchCtes,
  unreadCountOf,
} from "./inboxBranches.ts";
import { docCommentItemJoin } from "./inboxDocComments.ts";
import { docPublicLinkItemJoin } from "./inboxDocPublicLinks.ts";
import { savedReminderItemJoin } from "./inboxSavedReminders.ts";
import { type InboxItemDetails, type InboxRow, isItemRow, toInboxItem } from "./inboxRows.ts";
import { channels, messages, slackPeople, users } from "./schema.ts";
import {
  exactTime,
  latestReplyJoin,
  messageAuthorJoin,
  messageColumns,
  placeColumns,
  threadColumns,
} from "./threadRowParts.ts";
import type { WorkspaceMember } from "./workspaces.ts";

/**
 * The Inbox: what concerns a person across a workspace, newest activity
 * first, with what they have read of it (`Inbox.ts` in `@zeke/shared`
 * says what each kind of item is). The branches that find the items, and
 * who sees what, are in `inboxBranches.ts`; marking items read is in
 * `inboxReads.ts`.
 *
 * Read state follows the person's own rows and never writes any of them:
 *
 * - a mention is read once their channel read position is at or past it
 *   (`channel_members.last_read_sequence`, as the sidebar's mention count
 *   reads it), or, for a reply, their seen position in its thread;
 * - a thread is read while it has no news for them (`threadHasNewReplies`
 *   over `thread_reads`, as the Threads view shows it);
 * - a doc comment is read up to its own `doc_comment_inbox_reads` row
 *   (`inboxDocComments.ts`); a doc public link once its owner marked it
 *   read (`doc_public_links.owner_read_at`, `docPublicLinks.ts`);
 * - a saved reminder by its own `saved_items.reminder_read_at`, which
 *   "Mark all as read" writes too (`inboxSavedReminders.ts` says why);
 * - any other item is read once marked read here (`inbox_item_reads`; a
 *   thread through its seen position) or when "Mark all as read" came at or after
 *   its activity (`inbox_reads`). Newer activity is unread again: a new
 *   reaction to a message, a new reply in a thread.
 *
 * So a reaction never counts as unread anywhere but here, and reading the
 * Inbox never moves a channel's read position.
 */

export type { InboxCursor, InboxAskedKinds } from "./inboxBranches.ts";
export type {
  InboxDocCommentDetails,
  InboxDocPublicLinkDetails,
  InboxItemDetails,
  InboxPlaceDetails,
} from "./inboxRows.ts";

/** A page of {@link listWorkspaceInbox}. */
export interface InboxPageDetails {
  readonly items: ReadonlyArray<InboxItemDetails>;
  readonly hasMore: boolean;
  /** The cursor of the next page; `null` on the last. */
  readonly nextBefore: InboxCursor | null;
  /** How many items of the whole Inbox are unread, up to `unreadCountCap`. */
  readonly unreadCount: number;
}

/** A cursor's item key as {@link listWorkspaceInbox} answers it: a kind and a uuid (a message's, a doc comment's or a doc's). */
export const inboxCursorItemKey =
  /^(mention|thread|reaction|doc_comment|doc_public_link|saved_reminder):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What {@link listWorkspaceInbox} is asked. */
export interface InboxQuery extends InboxAskedKinds {
  readonly filter: InboxFilter;
  readonly unreadsOnly: boolean;
  readonly before?: InboxCursor | undefined;
  readonly limit: number;
}

const branchesOf = (filter: InboxFilter, kinds: InboxAskedKinds): Branches => ({
  mentions: filter === "all" || filter === "mentions",
  threads: filter === "all" || filter === "threads",
  reactions: filter === "all" || filter === "reactions",
  docComments: !kinds.includeDocs
    ? false
    : filter === "all"
      ? "all"
      : filter === "mentions"
        ? "mentions"
        : false,
  docPublicLinks: kinds.includePublicDocLinks && filter === "all",
  savedReminders: kinds.includeSavedReminders && filter === "all",
});

/** How the message `msg` mentions the person, for a mention item. */
const mentionKindOf = (member: WorkspaceMember) => sql`case when page.kind = 'mention' then (
    case
      when msg.mentions -> 'userIds' @> jsonb_build_array(${member.userId}::text) then 'direct'
      when coalesce((msg.mentions ->> 'channel')::boolean, false) then 'channel'
      else 'here'
    end
  ) end`;

/** A reaction item's emoji, people named, and count of people. */
const reactionsOf = (member: WorkspaceMember) => {
  const others = othersReactions(sql`msg.id`, member);
  return sql`left join lateral (
    with other as materialized (
      select r.* from ${others} as r where page.kind = 'reaction'
    )
    select
      (select coalesce(json_agg(json_build_object('emoji', grouped.emoji, 'count', grouped.count)
          order by grouped.first_at, grouped.emoji), '[]'::json)
        from (
          select other.emoji, count(distinct other.who) as count, min(other.created_at) as first_at
          from other
          group by other.emoji
        ) as grouped) as emojis,
      (select coalesce(json_agg(json_build_object('userId', named.who, 'name', named.name)
          order by named.at desc, named.who), '[]'::json)
        from (
          select reactor.who, reactor.at, coalesce(person.name, slack_person.name) as name
          from (
            select other.who, max(other.created_at) as at
            from other
            group by other.who
          ) as reactor
          left join ${users} as person on person.id = reactor.who
          left join ${slackPeople} as slack_person on slack_person.id = case
            when reactor.who like 'slack:%' then substr(reactor.who, 7)::uuid end
          where coalesce(person.name, slack_person.name) is not null
          order by reactor.at desc, reactor.who
          limit ${sql.raw(String(inboxReactorsNamed))}
        ) as named) as reactors,
      (select count(distinct other.who) from other) as total_reactors
    where page.kind = 'reaction'
  ) as reacted on true`;
};

/**
 * The statement of {@link listWorkspaceInbox}, exported for the plan
 * test: the person's active member row and "Mark all as read" time, the
 * page (the branches `filter` names, one past the limit to tell whether
 * more follow), the whole Inbox's unread count, and what each item of the
 * page shows.
 */
export const inboxStatement = (member: WorkspaceMember, input: InboxQuery) => {
  const limit = input.limit + 1;
  const prelude = inboxPrelude(member, input);
  const msg = sql`msg`;
  const isThread = sql`page.kind = 'thread'`;

  const ctes: Array<SQL> = [prelude];
  if (input.filter === "all" && input.unreadsOnly && input.before === undefined) {
    // The page and unread count read the exact same unread pool once.
    const poolLimit = Math.max(limit, unreadCountCap);
    const allBranches = inboxBranches(branchesOf("all", input), {
      member,
      before: undefined,
      unreadsOnly: true,
      limit: poolLimit,
    });
    ctes.push(
      sql`unread_pool as materialized (select picked.* from (${allBranches}) as picked)`,
      sql`page as (select * from unread_pool order by activity_at desc, item_key desc limit ${limit})`,
      sql`counted as (select least((select count(*) from unread_pool), ${unreadCountCap}) as unread_count)`,
    );
  } else {
    // Branches without an activity_at index already scan their full set for
    // the page and compute is_unread; materializing them once avoids running
    // the same scans a second time inside unreadCountOf.
    const pageBranches = branchesOf(input.filter, input);
    const canShare = !input.unreadsOnly || input.before === undefined;
    const sharedFilters = {
      member,
      before: undefined,
      unreadsOnly: input.unreadsOnly,
      limit: input.unreadsOnly ? Math.max(limit, unreadCountCap) : undefined,
    };
    const shared: {
      mentions?: string;
      reactions?: string;
      docComments?: string;
      docPublicLinks?: string;
    } = {};
    if (canShare && pageBranches.mentions) {
      shared.mentions = "shared_mentions";
      ctes.push(sql`shared_mentions as materialized ${mentionsBranch(sharedFilters)}`);
    }
    if (canShare && pageBranches.reactions) {
      shared.reactions = "shared_reactions";
      ctes.push(sql`shared_reactions as materialized ${reactionsBranch(sharedFilters)}`);
    }
    if (canShare && pageBranches.docComments === "all") {
      shared.docComments = "shared_doc_comments";
      ctes.push(
        sql`shared_doc_comments as materialized ${docCommentsBranch(sharedFilters, false)}`,
      );
    }
    if (canShare && pageBranches.docPublicLinks) {
      shared.docPublicLinks = "shared_doc_public_links";
      ctes.push(
        sql`shared_doc_public_links as materialized ${docPublicLinksBranch(sharedFilters)}`,
      );
    }
    const sharedCtes: SharedBranchCtes = shared;
    const branches = inboxBranches(
      pageBranches,
      {
        member,
        before: input.before,
        unreadsOnly: input.unreadsOnly,
        limit,
      },
      sharedCtes,
    );
    ctes.push(
      sql`page as (
        select picked.* from (${branches}) as picked
        order by picked.activity_at desc, picked.item_key desc
        limit ${limit}
      )`,
      sql`counted as (
        select ${unreadCountOf(member, input, sharedCtes)} as unread_count
      )`,
    );
  }

  return sql`with ${sql.join(ctes, sql`, `)}
  select counted.unread_count, item.*
  from counted
  left join (
    select
      page.kind, page.id as message_id, page.is_unread, page.seen as last_seen_sequence,
      page.item_key, ${exactTime(sql`page.activity_at`)} as activity_at,
      ${placeColumns}, msg.parent_message_id,
      ${messageColumns(msg, member.workspaceId)},
      ${mentionKindOf(member)} as mention_kind,
      ${threadColumns(msg, member.workspaceId, isThread)},
      reacted.emojis, reacted.reactors, reacted.total_reactors,
      doc_item.doc_id, doc_item.doc_title, doc_item.doc_quote, doc_item.doc_reply_count,
      doc_item.doc_author_id, doc_item.doc_author_name, doc_item.doc_author_image,
      doc_item.doc_excerpt, doc_item.doc_excerpt_cut, doc_item.doc_reason,
      link_item.link_doc_id, link_item.link_doc_title, link_item.link_by_id,
      link_item.link_by_name, link_item.link_by_image,
      reminder_item.saved_item_id, reminder_item.saved_doc_card
    from page
    left join ${messages} as msg
      on msg.id = page.id and page.kind not in ('doc_comment', 'doc_public_link')
    left join ${channels} as place
      on place.id = msg.channel_id and place.workspace_id = msg.workspace_id
    ${messageAuthorJoin(msg)}
    ${latestReplyJoin(msg, isThread)}
    ${reactionsOf(member)}
    ${docCommentItemJoin(member, input.filter === "mentions")}
    ${docPublicLinkItemJoin(member)}
    ${savedReminderItemJoin(member)}
  ) as item on true
  order by item.activity_at desc, item.item_key desc`;
};

/**
 * The statement of {@link countInboxUnread}: the whole Inbox's unread
 * count for the person, up to `unreadCountCap`.
 */
const unreadCountStatement = (member: WorkspaceMember, kinds: InboxAskedKinds) =>
  sql`with ${inboxPrelude(member, kinds)} select ${unreadCountOf(member, kinds)} as unread_count`;

/**
 * A page of at most `limit` items of `member`'s Inbox in their workspace,
 * newest activity first (the item's key breaking ties), after `before`
 * (the `nextBefore` of the page before) or from the newest. `filter`
 * keeps one kind; with `unreadsOnly`, only the unread items; doc comment
 * items only with `includeDocs`, doc public link items only with
 * `includePublicDocLinks` and saved reminder items only with
 * `includeSavedReminders`, in the page and the count.
 * `unreadCount` is the whole Inbox's, whatever the page or filter. One
 * statement; see `inboxBranches.ts` for who sees what.
 *
 * `limit` must be 1 to `inboxMaxLimit`, and `before` hold a time of
 * `isUtcInstantText`'s form and a key of {@link inboxCursorItemKey}'s,
 * which the server checks first; another value is a defect here.
 */
export const listWorkspaceInbox = (
  member: WorkspaceMember,
  input: InboxQuery,
): Effect.Effect<InboxPageDetails, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > inboxMaxLimit ||
      (input.before !== undefined &&
        (!isUtcInstantText(input.before.activityAt) ||
          !inboxCursorItemKey.test(input.before.itemKey)))
    ) {
      return yield* Effect.die(
        new Error(`A page of the Inbox takes a limit of 1 to ${inboxMaxLimit} and a whole cursor.`),
      );
    }
    const drizzle = drizzleOf(yield* Database);
    const result = yield* drizzle
      .execute<InboxRow>(inboxStatement(member, input), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    const rows = [...result].filter(isItemRow);
    const hasMore = rows.length > input.limit;
    const kept = hasMore ? rows.slice(0, input.limit) : rows;
    const last = kept.at(-1);
    return {
      items: kept.map(toInboxItem),
      hasMore,
      nextBefore:
        hasMore && last !== undefined
          ? { activityAt: last.activity_at, itemKey: last.item_key }
          : null,
      unreadCount: Number(result[0]?.unread_count ?? 0),
    };
  }).pipe(Effect.withSpan("listWorkspaceInbox"));

/**
 * How many items of `member`'s whole Inbox are unread, up to
 * `unreadCountCap`; doc comments only with `includeDocs`, doc public
 * links only with `includePublicDocLinks`, saved reminders only with
 * `includeSavedReminders`.
 */
export const countInboxUnread = (
  member: WorkspaceMember,
  kinds: InboxAskedKinds,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly unread_count: string | number }>(
        unreadCountStatement(member, kinds),
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return Number(row?.unread_count ?? 0);
  }).pipe(Effect.withSpan("countInboxUnread"));
