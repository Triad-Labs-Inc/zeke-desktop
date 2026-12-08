import { followedThreadsMaxLimit, threadExcerptLength } from "@zeke/shared";
import { threadHasNewReplies } from "@zeke/shared/threadSummaries";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ConversationPersonDetails, ConversationSlackPersonDetails } from "./conversations.ts";
import {
  decodeSlackAuthor,
  decodeThreadRepliers,
  type MessageAuthorDetails,
  recentRepliersOf,
  type SlackAuthorDetails,
  slackAuthorJsonOf,
  slackMentionPeopleOf,
  type ThreadReplierDetails,
  writtenExcerptWith,
} from "./messageRowParts.ts";
import {
  channelMembers,
  channels,
  conversationPeople,
  conversationSlackPeople,
  isFollowableThreadRow,
  messages,
  slackPeople,
  threadReads,
  users,
  workspaceMembers,
} from "./schema.ts";
import { activeMember, uuidShape, type WorkspaceMember } from "./workspaces.ts";

/**
 * The threads a person follows across a workspace (the desktop app's
 * Threads view), newest last reply first.
 *
 * Who follows a thread is `threadReads.ts`' rule: a `thread_reads` row
 * that follows, or, with no row, being the parent's author. So the list
 * is two branches, each read through its own partial index and each cut
 * to the page before they meet:
 *
 * - the rows that follow (`thread_reads_following_idx`), each joined to
 *   its parent by the parent's primary key, then sorted: a person follows
 *   few enough threads per workspace for that;
 * - the person's own threads with no row (`messages_author_threads_idx`,
 *   walked backward from the cursor and stopped at the page's end), so a
 *   parent written before rows were kept for its author, or copied from
 *   Slack, needs no row.
 *
 * Only threads the person may read now are listed: of a channel or
 * conversation they are in, or, for anyone but a guest, of a public
 * channel (`canReadChannel`), and only while their member row is active,
 * all checked in the statement from our own rows. A parent that is
 * deleted, a reply, or a history line, and a message with no reply, is
 * never listed (`isFollowableThreadRow`).
 */

/** A followed thread's newest reply that is not deleted. */
export interface FollowedThreadReplyDetails {
  readonly messageId: string;
  readonly sequence: number;
  readonly author: MessageAuthorDetails | null;
  readonly slackAuthor: SlackAuthorDetails | null;
  readonly excerpt: string;
  readonly excerptCut: boolean;
  readonly createdAt: Date;
  readonly fileCount: number;
}

/** One thread the person follows, with what the list shows of it. */
export interface FollowedThreadDetails {
  readonly channelId: string;
  readonly channelKind: "channel" | "conversation";
  /** `null` for a conversation. */
  readonly channelName: string | null;
  readonly channelVisibility: "public" | "private";
  /** A conversation's people, as `ConversationOfMember` has them; empty for a channel. */
  readonly people: ReadonlyArray<ConversationPersonDetails>;
  /** A conversation's people only in Slack; empty for a channel. */
  readonly slackPeople: ReadonlyArray<ConversationSlackPersonDetails>;
  readonly parentMessageId: string;
  readonly parentSequence: number;
  readonly parentAuthor: MessageAuthorDetails | null;
  readonly parentSlackAuthor: SlackAuthorDetails | null;
  readonly parentExcerpt: string;
  readonly parentExcerptCut: boolean;
  readonly parentCreatedAt: Date;
  readonly parentFileCount: number;
  readonly replyCount: number;
  readonly lastReplyAt: Date;
  readonly lastReplySequence: number;
  /** What the person has seen: 0 for a parent's author with no row. */
  readonly lastSeenSequence: number;
  readonly following: true;
  /** `threadHasNewReplies` for the person. */
  readonly hasNew: boolean;
  readonly recentRepliers: ReadonlyArray<ThreadReplierDetails>;
  /** `null` only when no reply is shown. */
  readonly latestReply: FollowedThreadReplyDetails | null;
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

/** A page of {@link listFollowedThreads}. */
export interface FollowedThreadPage {
  readonly threads: ReadonlyArray<FollowedThreadDetails>;
  readonly hasMore: boolean;
  /** Whether any thread the person follows in the workspace has news for them. */
  readonly hasUnread: boolean;
  /** The cursor of the next page; `null` on the last. */
  readonly nextBefore: FollowedThreadsCursor | null;
}

/**
 * The cursor's time as {@link listFollowedThreads} answers it: ISO 8601
 * in UTC with six fractional digits. The server checks the query against
 * it; it parses as a `Date`, cut to the millisecond.
 */
export const followedThreadsCursorTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

const excerptLength = sql.raw(String(threadExcerptLength));

/** A stored time as the exact text a cursor carries. */
const exactTime = (time: SQL) =>
  sql`to_char(${time} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

interface Filters {
  readonly member: WorkspaceMember;
  readonly before: FollowedThreadsCursor | undefined;
  readonly unreadsOnly: boolean;
  readonly limit: number;
}

/**
 * Whether the person may read the channel of the `messages` row now: in
 * it (`channel_members` by its primary key), or a public channel and
 * they are no guest (`me.role`, read in the statement).
 */
const readableChannel = (member: WorkspaceMember) => sql`exists (
  select 1 from ${channels}
  where ${channels.id} = ${messages.channelId}
    and ${channels.workspaceId} = ${member.workspaceId}::uuid
    and (
      exists (
        select 1 from ${channelMembers}
        where ${channelMembers.channelId} = ${channels.id}
          and ${channelMembers.userId} = ${member.userId}
          and ${channelMembers.workspaceId} = ${member.workspaceId}::uuid
      )
      or (${channels.kind} = 'channel' and ${channels.visibility} = 'public' and me.role <> 'guest')
    )
)`;

/** The `messages` row's thread past the cursor, or every one with no cursor. */
const pastCursor = (before: FollowedThreadsCursor | undefined) =>
  before === undefined
    ? sql``
    : sql`and (${messages.lastReplyAt}, ${messages.id}) < (${before.lastReplyAt}::timestamptz, ${before.parentMessageId}::uuid)`;

/**
 * `threadHasNewReplies` in SQL, over the `messages` row and `seen`: a
 * reply past what was seen, and the newest replier someone else (an
 * account deleted since, or nobody named, counts as someone else).
 */
const hasNewReplies = (member: WorkspaceMember, seen: SQLWrapper) =>
  sql`${messages.lastReplySequence} > ${seen} and ${messages.recentReplierIds}[1] is distinct from ${member.userId}::text`;

/** The followed threads with a row that follows: `id`, `last_reply_at`, `seen`. */
const followedByRow = (filters: Filters) => sql`(
  select ${messages.id} as id, ${messages.lastReplyAt} as last_reply_at,
    ${threadReads.lastSeenSequence} as seen
  from me
  cross join ${threadReads}
  join ${messages}
    on ${messages.id} = ${threadReads.parentMessageId}
    and ${messages.channelId} = ${threadReads.channelId}
  where ${threadReads.workspaceId} = ${filters.member.workspaceId}::uuid
    and ${threadReads.userId} = ${filters.member.userId}
    and ${threadReads.following}
    and ${messages.workspaceId} = ${filters.member.workspaceId}::uuid
    and ${isFollowableThreadRow}
    and ${readableChannel(filters.member)}
    ${pastCursor(filters.before)}
    ${filters.unreadsOnly ? sql`and ${hasNewReplies(filters.member, threadReads.lastSeenSequence)}` : sql``}
  order by ${messages.lastReplyAt} desc, ${messages.id} desc
  limit ${filters.limit}
)`;

/** The person's own threads with no row, which they follow as the parent's author. */
const followedAsAuthor = (filters: Filters) => sql`(
  select ${messages.id} as id, ${messages.lastReplyAt} as last_reply_at, 0::bigint as seen
  from me
  cross join ${messages}
  where ${messages.workspaceId} = ${filters.member.workspaceId}::uuid
    and ${messages.authorUserId} = ${filters.member.userId}
    and ${isFollowableThreadRow}
    and not exists (
      select 1 from ${threadReads}
      where ${threadReads.parentMessageId} = ${messages.id}
        and ${threadReads.userId} = ${filters.member.userId}
    )
    and ${readableChannel(filters.member)}
    ${pastCursor(filters.before)}
    ${filters.unreadsOnly ? sql`and ${hasNewReplies(filters.member, sql`0`)}` : sql``}
  order by ${messages.lastReplyAt} desc, ${messages.id} desc
  limit ${filters.limit}
)`;

/**
 * The statement of {@link listFollowedThreads}, exported for the plan
 * test: the person's active member row (`me`), the page (both branches,
 * one past the limit to tell whether more follow), whether any followed
 * thread has news (each branch stopping at its first), and what each
 * thread of the page shows, its newest shown reply through
 * `messages_thread_idx`.
 */
export const followedThreadsStatement = (
  member: WorkspaceMember,
  input: {
    readonly unreadsOnly: boolean;
    readonly before?: FollowedThreadsCursor | undefined;
    readonly limit: number;
  },
) => {
  const page: Filters = {
    member,
    before: input.before,
    unreadsOnly: input.unreadsOnly,
    limit: input.limit + 1,
  };
  const unread: Filters = { member, before: undefined, unreadsOnly: true, limit: 1 };
  return sql`with me as materialized (
    select ${workspaceMembers.role} as role from ${workspaceMembers}
    where ${workspaceMembers.workspaceId} = ${member.workspaceId}::uuid
      and ${workspaceMembers.userId} = ${member.userId}
      and ${activeMember}
  ), page as (
    select followed.id, followed.seen from (
      ${followedByRow(page)}
      union all
      ${followedAsAuthor(page)}
    ) as followed
    order by followed.last_reply_at desc, followed.id desc
    limit ${page.limit}
  ), flags as (
    select exists ${followedByRow(unread)} or exists ${followedAsAuthor(unread)} as has_unread
  )
  select flags.has_unread, item.*
  from flags
  left join (
    select
      parent.id as parent_message_id, parent.channel_id, place.kind as channel_kind,
      place.name as channel_name, place.visibility as channel_visibility,
      case when place.kind = 'conversation' then (
        select coalesce(json_agg(json_build_object(
            'userId', person.user_id, 'name', account.name, 'image', account.image,
            'isInWorkspace', exists (
              select 1 from ${workspaceMembers}
              where ${workspaceMembers.workspaceId} = person.workspace_id
                and ${workspaceMembers.userId} = person.user_id
                and ${activeMember}
            ))
            order by account.name, person.user_id), '[]'::json)
        from ${conversationPeople} as person
        join ${users} as account on account.id = person.user_id
        where person.channel_id = place.id
      ) else '[]'::json end as people,
      case when place.kind = 'conversation' then (
        select coalesce(json_agg(json_build_object(
            'id', slack_person.id, 'name', slack_person.name,
            'external', slack_person.is_external, 'company', slack_person.company_name)
            order by slack_person.name, slack_person.id), '[]'::json)
        from ${conversationSlackPeople} as participant
        join ${slackPeople} as slack_person on slack_person.id = participant.slack_person_id
        where participant.channel_id = place.id
      ) else '[]'::json end as slack_people,
      parent.sequence as parent_sequence,
      parent.author_user_id as parent_author_user_id,
      parent_author.name as parent_author_name, parent_author.image as parent_author_image,
      case when parent.author_user_id is null
        then ${slackAuthorJsonOf(sql`parent.slack_author_id`)} end as parent_slack_author,
      left(parent.text, ${excerptLength}) as parent_excerpt,
      char_length(parent.text) > ${excerptLength} as parent_excerpt_cut,
      ${slackMentionPeopleOf(sql`parent.mentions`, member.workspaceId)} as parent_slack_mention_people,
      ${exactTime(sql`parent.created_at`)} as parent_created_at,
      parent.file_count as parent_file_count,
      parent.reply_count, ${exactTime(sql`parent.last_reply_at`)} as last_reply_at,
      parent.last_reply_sequence, page.seen as last_seen_sequence,
      ${recentRepliersOf(sql`parent.recent_replier_ids`)} as recent_repliers,
      latest.id as latest_id, latest.sequence as latest_sequence,
      latest.author_user_id as latest_author_user_id,
      latest_author.name as latest_author_name, latest_author.image as latest_author_image,
      case when latest.author_user_id is null
        then ${slackAuthorJsonOf(sql`latest.slack_author_id`)} end as latest_slack_author,
      left(latest.text, ${excerptLength}) as latest_excerpt,
      char_length(latest.text) > ${excerptLength} as latest_excerpt_cut,
      ${slackMentionPeopleOf(sql`latest.mentions`, member.workspaceId)} as latest_slack_mention_people,
      ${exactTime(sql`latest.created_at`)} as latest_created_at,
      latest.file_count as latest_file_count
    from page
    join ${messages} as parent on parent.id = page.id
    join ${channels} as place
      on place.id = parent.channel_id and place.workspace_id = parent.workspace_id
    left join ${users} as parent_author on parent_author.id = parent.author_user_id
    left join lateral (
      select reply.id, reply.sequence, reply.author_user_id, reply.slack_author_id,
        reply.text, reply.mentions, reply.created_at, reply.file_count
      from ${messages} as reply
      where reply.parent_message_id = parent.id
        and reply.channel_id = parent.channel_id
        and reply.deleted_at is null
      order by reply.sequence desc
      limit 1
    ) as latest on true
    left join ${users} as latest_author on latest_author.id = latest.author_user_id
  ) as item on true
  order by item.last_reply_at desc, item.parent_message_id desc`;
};

const PeopleJson = Schema.Array(
  Schema.Struct({
    userId: Schema.String,
    name: Schema.String,
    image: Schema.NullOr(Schema.String),
    isInWorkspace: Schema.Boolean,
  }),
);

const SlackPeopleJson = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    external: Schema.Boolean,
    company: Schema.NullOr(Schema.String),
  }),
);

const decodePeople = Schema.decodeUnknownSync(PeopleJson);
const decodeSlackPeople = Schema.decodeUnknownSync(SlackPeopleJson);

/** The single row returned when the page is empty: `has_unread` alone. */
interface FlagRow {
  readonly has_unread: boolean;
  readonly parent_message_id: null;
}

/** One followed-thread row of {@link followedThreadsStatement}, as the driver answers it. */
interface ItemRow {
  readonly has_unread: boolean;
  readonly parent_message_id: string;
  readonly channel_id: string;
  readonly channel_kind: "channel" | "conversation";
  readonly channel_name: string | null;
  readonly channel_visibility: "public" | "private";
  readonly people: unknown;
  readonly slack_people: unknown;
  readonly parent_sequence: string | number;
  readonly parent_author_user_id: string | null;
  readonly parent_author_name: string | null;
  readonly parent_author_image: string | null;
  readonly parent_slack_author: unknown;
  readonly parent_excerpt: string;
  readonly parent_excerpt_cut: boolean;
  readonly parent_slack_mention_people: unknown;
  readonly parent_created_at: string;
  readonly parent_file_count: number;
  readonly reply_count: number;
  readonly last_reply_at: string;
  readonly last_reply_sequence: string | number;
  readonly last_seen_sequence: string | number;
  readonly recent_repliers: unknown;
  readonly latest_id: string | null;
  readonly latest_sequence: string | number | null;
  readonly latest_author_user_id: string | null;
  readonly latest_author_name: string | null;
  readonly latest_author_image: string | null;
  readonly latest_slack_author: unknown;
  readonly latest_excerpt: string | null;
  readonly latest_excerpt_cut: boolean | null;
  readonly latest_slack_mention_people: unknown;
  readonly latest_created_at: string | null;
  readonly latest_file_count: number | null;
}

type FollowedThreadRow = FlagRow | ItemRow;

const isItemRow = (row: FollowedThreadRow): row is ItemRow => row.parent_message_id !== null;

/** A member's name and picture now, `null` for no member or a deleted account. */
const authorOf = (
  userId: string | null,
  name: string | null,
  image: string | null,
): MessageAuthorDetails | null =>
  userId === null || name === null ? null : { userId, name, image };

const toLatestReply = (row: ItemRow): FollowedThreadReplyDetails | null =>
  row.latest_id === null ||
  row.latest_sequence === null ||
  row.latest_excerpt === null ||
  row.latest_created_at === null
    ? null
    : {
        messageId: row.latest_id,
        sequence: Number(row.latest_sequence),
        author: authorOf(
          row.latest_author_user_id,
          row.latest_author_name,
          row.latest_author_image,
        ),
        slackAuthor: decodeSlackAuthor(row.latest_slack_author),
        excerpt: writtenExcerptWith(row.latest_excerpt, row.latest_slack_mention_people),
        excerptCut: row.latest_excerpt_cut === true,
        createdAt: new Date(row.latest_created_at),
        fileCount: row.latest_file_count ?? 0,
      };

const toFollowedThread = (row: ItemRow, userId: string): FollowedThreadDetails => {
  const lastReplySequence = Number(row.last_reply_sequence);
  const lastSeenSequence = Number(row.last_seen_sequence);
  const recentRepliers = decodeThreadRepliers(row.recent_repliers ?? []);
  return {
    channelId: row.channel_id,
    channelKind: row.channel_kind,
    channelName: row.channel_name,
    channelVisibility: row.channel_visibility,
    people: decodePeople(row.people),
    slackPeople: decodeSlackPeople(row.slack_people),
    parentMessageId: row.parent_message_id,
    parentSequence: Number(row.parent_sequence),
    parentAuthor: authorOf(
      row.parent_author_user_id,
      row.parent_author_name,
      row.parent_author_image,
    ),
    parentSlackAuthor: decodeSlackAuthor(row.parent_slack_author),
    parentExcerpt: writtenExcerptWith(row.parent_excerpt, row.parent_slack_mention_people),
    parentExcerptCut: row.parent_excerpt_cut,
    parentCreatedAt: new Date(row.parent_created_at),
    parentFileCount: row.parent_file_count,
    replyCount: row.reply_count,
    lastReplyAt: new Date(row.last_reply_at),
    lastReplySequence,
    lastSeenSequence,
    following: true,
    hasNew: threadHasNewReplies(
      { following: true, lastReplySequence, lastSeenSequence, recentRepliers },
      userId,
    ),
    recentRepliers,
    latestReply: toLatestReply(row),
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
 * time in {@link followedThreadsCursorTime}'s form and a uuid, which the
 * server checks first; another value is a defect here.
 */
export const listFollowedThreads = (
  member: WorkspaceMember,
  input: {
    readonly unreadsOnly: boolean;
    readonly before?: FollowedThreadsCursor | undefined;
    readonly limit: number;
  },
): Effect.Effect<FollowedThreadPage, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > followedThreadsMaxLimit ||
      (input.before !== undefined &&
        (!followedThreadsCursorTime.test(input.before.lastReplyAt) ||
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
