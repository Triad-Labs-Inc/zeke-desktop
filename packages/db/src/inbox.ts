import { inboxMaxLimit, type InboxFilter, inboxReactorsNamed } from "@zeke/shared/inboxFilters";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import {
  type Branches,
  type InboxCursor,
  inboxBranches,
  inboxPrelude,
  othersReactions,
  unreadCountOf,
} from "./inboxBranches.ts";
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
 * - any item is read once marked read here (`inbox_item_reads`; a thread
 *   through its seen position) or when "Mark all as read" came at or after
 *   its activity (`inbox_reads`). Newer activity is unread again: a new
 *   reaction to a message, a new reply in a thread.
 *
 * So a reaction never counts as unread anywhere but here, and reading the
 * Inbox never moves a channel's read position.
 */

export type { InboxCursor } from "./inboxBranches.ts";
export type { InboxItemDetails, InboxPlaceDetails } from "./inboxRows.ts";

/** A page of {@link listWorkspaceInbox}. */
export interface InboxPageDetails {
  readonly items: ReadonlyArray<InboxItemDetails>;
  readonly hasMore: boolean;
  /** The cursor of the next page; `null` on the last. */
  readonly nextBefore: InboxCursor | null;
  /** How many items of the whole Inbox are unread, up to `unreadCountCap`. */
  readonly unreadCount: number;
}

/** A cursor's item key as {@link listWorkspaceInbox} answers it: a kind and a uuid. */
export const inboxCursorItemKey =
  /^(mention|thread|reaction):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What {@link listWorkspaceInbox} is asked. */
export interface InboxQuery {
  readonly filter: InboxFilter;
  readonly unreadsOnly: boolean;
  readonly before?: InboxCursor | undefined;
  readonly limit: number;
}

const branchesOf = (filter: InboxFilter): Branches => ({
  mentions: filter === "all" || filter === "mentions",
  threads: filter === "all" || filter === "threads",
  reactions: filter === "all" || filter === "reactions",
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
    select
      (select coalesce(json_agg(json_build_object('emoji', grouped.emoji, 'count', grouped.count)
          order by grouped.first_at, grouped.emoji), '[]'::json)
        from (
          select other.emoji, count(distinct other.who) as count, min(other.created_at) as first_at
          from ${others} as other
          group by other.emoji
        ) as grouped) as emojis,
      (select coalesce(json_agg(json_build_object('userId', named.who, 'name', named.name)
          order by named.at desc, named.who), '[]'::json)
        from (
          select reactor.who, reactor.at, coalesce(person.name, slack_person.name) as name
          from (
            select other.who, max(other.created_at) as at
            from ${others} as other
            group by other.who
          ) as reactor
          left join ${users} as person on person.id = reactor.who
          left join ${slackPeople} as slack_person on slack_person.id = case
            when reactor.who like 'slack:%' then substr(reactor.who, 7)::uuid end
          where coalesce(person.name, slack_person.name) is not null
          order by reactor.at desc, reactor.who
          limit ${sql.raw(String(inboxReactorsNamed))}
        ) as named) as reactors,
      (select count(distinct other.who) from ${others} as other) as total_reactors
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
  const branches = inboxBranches(branchesOf(input.filter), {
    member,
    before: input.before,
    unreadsOnly: input.unreadsOnly,
    limit,
  });
  const msg = sql`msg`;
  const isThread = sql`page.kind = 'thread'`;
  return sql`with ${inboxPrelude(member)}, page as (
    select picked.* from (${branches}) as picked
    order by picked.activity_at desc, picked.item_key desc
    limit ${limit}
  ), counted as (
    select ${unreadCountOf(member)} as unread_count
  )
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
      reacted.emojis, reacted.reactors, reacted.total_reactors
    from page
    join ${messages} as msg on msg.id = page.id
    join ${channels} as place
      on place.id = msg.channel_id and place.workspace_id = msg.workspace_id
    ${messageAuthorJoin(msg)}
    ${latestReplyJoin(msg, isThread)}
    ${reactionsOf(member)}
  ) as item on true
  order by item.activity_at desc, item.item_key desc`;
};

/**
 * The statement of {@link countInboxUnread}: the whole Inbox's unread
 * count for the person, up to `unreadCountCap`.
 */
const unreadCountStatement = (member: WorkspaceMember) =>
  sql`with ${inboxPrelude(member)} select ${unreadCountOf(member)} as unread_count`;

/**
 * A page of at most `limit` items of `member`'s Inbox in their workspace,
 * newest activity first (the item's key breaking ties), after `before`
 * (the `nextBefore` of the page before) or from the newest. `filter`
 * keeps one kind; with `unreadsOnly`, only the unread items.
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

/** How many items of `member`'s whole Inbox are unread, up to `unreadCountCap`. */
export const countInboxUnread = (
  member: WorkspaceMember,
): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly unread_count: string | number }>(unreadCountStatement(member), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    return Number(row?.unread_count ?? 0);
  }).pipe(Effect.withSpan("countInboxUnread"));
