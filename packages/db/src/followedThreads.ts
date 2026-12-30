import { followedThreadsMaxLimit } from "@zeke/shared/Server";
import { threadHasNewReplies } from "@zeke/shared/threadSummaries";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { channels, messages } from "./schema.ts";
import {
  activeMemberCte,
  followedThreadBranches,
  hasNewReplies,
  latestReplyJoin,
  messageAuthorJoin,
  messageColumns,
  type PlaceDetails,
  placeColumns,
  placeOf,
  type PlaceRow,
  threadColumns,
  type ThreadPreviewDetails,
  threadPreviewOf,
  type ThreadReplyDetails,
  type ThreadRow,
} from "./threadRowParts.ts";
import { uuidShape, type WorkspaceMember } from "./workspaces.ts";

/**
 * The threads a person follows across a workspace (the desktop app's
 * Threads view), newest last reply first: the two branches of
 * `followedThreadBranches` (`threadRowParts.ts`, which says who follows
 * a thread and who may read it), each cut to the page before they meet,
 * all checked in the statement from our own rows, and only while the
 * person's member row is active.
 */

/** A followed thread's newest reply that is not deleted. */
export type FollowedThreadReplyDetails = ThreadReplyDetails;

/** One thread the person follows, with what the list shows of it. */
export interface FollowedThreadDetails extends PlaceDetails, ThreadPreviewDetails {
  readonly following: true;
  /** `threadHasNewReplies` for the person. */
  readonly hasNew: boolean;
}

/**
 * Where a page continues: its last thread's last reply time, as Postgres
 * stores it (ISO 8601 in UTC, to the microsecond, which a `Date` would
 * cut, and the order is by the stored time), and its parent's id.
 */
export interface FollowedThreadsCursor {
  readonly lastReplyAt: string;
  readonly parentMessageId: string;
}

/** What {@link listFollowedThreads} is asked. */
export interface FollowedThreadsQuery {
  readonly unreadsOnly: boolean;
  readonly before?: FollowedThreadsCursor | undefined;
  readonly limit: number;
}

/** A page of {@link listFollowedThreads}. */
export interface FollowedThreadPage {
  readonly threads: ReadonlyArray<FollowedThreadDetails>;
  readonly hasMore: boolean;
  /** Whether any thread the person follows in the workspace has news for them. */
  readonly hasUnread: boolean;
  /** The cursor of the next page; `null` on the last. */
  readonly nextBefore: FollowedThreadsCursor | null;
}

/** Both branches, as `id`, `last_reply_at` and `seen`. */
const followedBranches = (
  member: WorkspaceMember,
  filters: {
    readonly before: FollowedThreadsCursor | undefined;
    readonly unreadsOnly: boolean;
    readonly limit: number;
  },
) =>
  followedThreadBranches({
    member,
    columns: (seen) =>
      sql`${messages.id} as id, ${messages.lastReplyAt} as last_reply_at, ${seen} as seen`,
    alsoFrom: sql``,
    where: (seen) => sql`
      ${
        filters.before === undefined
          ? sql``
          : sql`and (${messages.lastReplyAt}, ${messages.id}) < (${filters.before.lastReplyAt}::timestamptz, ${filters.before.parentMessageId}::uuid)`
      }
      ${filters.unreadsOnly ? sql`and ${hasNewReplies(member, seen)}` : sql``}`,
    orderBy: sql`${messages.lastReplyAt} desc, ${messages.id} desc`,
    limit: filters.limit,
  });

/**
 * The statement of {@link listFollowedThreads}, exported for the plan
 * test: the person's active member row (`me`), the page (both branches,
 * one past the limit to tell whether more follow), whether any followed
 * thread has news (each branch stopping at its first), and what each
 * thread of the page shows, its newest shown reply through
 * `messages_thread_idx`.
 */
export const followedThreadsStatement = (member: WorkspaceMember, input: FollowedThreadsQuery) => {
  const limit = input.limit + 1;
  const page = followedBranches(member, {
    before: input.before,
    unreadsOnly: input.unreadsOnly,
    limit,
  });
  const unread = followedBranches(member, { before: undefined, unreadsOnly: true, limit: 1 });
  const parent = sql`parent`;
  return sql`with ${activeMemberCte(member)}, page as (
    select followed.id, followed.seen from (
      ${page.byRow}
      union all
      ${page.asAuthor}
    ) as followed
    order by followed.last_reply_at desc, followed.id desc
    limit ${limit}
  ), flags as (
    select exists ${unread.byRow} or exists ${unread.asAuthor} as has_unread
  )
  select flags.has_unread, item.*
  from flags
  left join (
    select
      parent.id as parent_message_id, ${placeColumns},
      ${messageColumns(parent, member.workspaceId)},
      ${threadColumns(parent, member.workspaceId)},
      page.seen as last_seen_sequence
    from page
    join ${messages} as parent on parent.id = page.id
    join ${channels} as place
      on place.id = parent.channel_id and place.workspace_id = parent.workspace_id
    ${messageAuthorJoin(parent)}
    ${latestReplyJoin(parent)}
  ) as item on true
  order by item.last_reply_at desc, item.parent_message_id desc`;
};

/** The single row returned when the page is empty: `has_unread` alone. */
interface FlagRow {
  readonly has_unread: boolean;
  readonly parent_message_id: null;
}

/** One followed-thread row of {@link followedThreadsStatement}, as the driver answers it. */
interface ItemRow extends PlaceRow, ThreadRow {
  readonly has_unread: boolean;
  readonly parent_message_id: string;
}

type FollowedThreadRow = FlagRow | ItemRow;

const isItemRow = (row: FollowedThreadRow): row is ItemRow => row.parent_message_id !== null;

const toFollowedThread = (row: ItemRow, userId: string): FollowedThreadDetails => {
  const thread = threadPreviewOf(row, row.parent_message_id);
  return {
    ...placeOf(row),
    ...thread,
    following: true,
    hasNew: threadHasNewReplies({ following: true, ...thread }, userId),
  };
};

/**
 * A page of at most `limit` threads `member` follows in their workspace,
 * newest last reply first (the parent's id breaking ties), after `before`
 * (the `nextBefore` of the page before) or from the newest. With
 * `unreadsOnly`, only the threads with news for them
 * (`threadHasNewReplies`). `hasUnread` is whether any followed thread has
 * news, whatever the page or filter. One statement; see this module's
 * comment for who sees what.
 *
 * `limit` must be 1 to `followedThreadsMaxLimit`, and `before` hold a
 * time of `isUtcInstantText`'s form and a uuid, which the server checks
 * first; another value is a defect here.
 */
export const listFollowedThreads = (
  member: WorkspaceMember,
  input: FollowedThreadsQuery,
): Effect.Effect<FollowedThreadPage, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > followedThreadsMaxLimit ||
      (input.before !== undefined &&
        (!isUtcInstantText(input.before.lastReplyAt) ||
          !uuidShape.test(input.before.parentMessageId)))
    ) {
      return yield* Effect.die(
        new Error(
          `A page of followed threads takes a limit of 1 to ${followedThreadsMaxLimit} and a whole cursor.`,
        ),
      );
    }
    const drizzle = drizzleOf(yield* Database);
    const result = yield* drizzle
      .execute<FollowedThreadRow>(followedThreadsStatement(member, input), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    const rows = [...result].filter(isItemRow);
    const hasMore = rows.length > input.limit;
    const kept = hasMore ? rows.slice(0, input.limit) : rows;
    const last = kept.at(-1);
    return {
      threads: kept.map((row) => toFollowedThread(row, member.userId)),
      hasMore,
      hasUnread: result[0]?.has_unread === true,
      nextBefore:
        hasMore && last !== undefined
          ? { lastReplyAt: last.last_reply_at, parentMessageId: last.parent_message_id }
          : null,
    };
  }).pipe(Effect.withSpan("listFollowedThreads"));
