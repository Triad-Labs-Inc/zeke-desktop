import { threadExcerptLength } from "@zeke/shared/messageText";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { Schema } from "effect";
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
  isMentionableSlackPerson,
  messages,
  slackPeople,
  threadReads,
  users,
  workspaceMembers,
} from "./schema.ts";
import { activeMember, type WorkspaceMember } from "./workspaces.ts";

/**
 * The parts of a statement that lists messages across a workspace, shared
 * by the Threads view (`followedThreads.ts`) and the Inbox (`inbox.ts`):
 * the person's member row, who may read a channel, the followed threads'
 * two branches, and what a row shows of a place, a message and a thread,
 * each projection next to its decoder so both lists show the same.
 */

export const excerptLength = sql.raw(String(threadExcerptLength));

/** A stored time as the exact text a cursor carries (ISO 8601 in UTC, to the microsecond). */
export const exactTime = (time: SQLWrapper) =>
  sql`to_char(${time} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * `me`: the person's member row with their role, only while it is active
 * (empty otherwise, so every branch reading from it is empty too).
 */
export const activeMemberCte = (member: WorkspaceMember) => sql`me as materialized (
    select ${workspaceMembers.role} as role from ${workspaceMembers}
    where ${workspaceMembers.workspaceId} = ${member.workspaceId}::uuid
      and ${workspaceMembers.userId} = ${member.userId}
      and ${activeMember}
  )`;

/**
 * The `messages` row's channel: joins `place` (the channel) and `own`
 * (the person's `channel_members` row, if any), each by its primary key,
 * for {@link readablePlace} and the branch's own checks.
 */
export const placeJoins = (member: WorkspaceMember) => sql`
  join ${channels} as place
    on place.id = ${messages.channelId} and place.workspace_id = ${member.workspaceId}::uuid
  left join ${channelMembers} as own
    on own.channel_id = place.id and own.user_id = ${member.userId}
      and own.workspace_id = ${member.workspaceId}::uuid`;

/**
 * Whether the person may read `place` now (`canReadChannel`): in it, or a
 * public channel and they are no guest (`me.role`).
 */
export const readablePlace = sql`(own.user_id is not null
    or (place.kind = 'channel' and place.visibility = 'public' and me.role <> 'guest'))`;

/**
 * `threadHasNewReplies` in SQL, over the `messages` row and `seen`: a
 * reply past what was seen, and the newest replier someone else (an
 * account deleted since, or nobody named, counts as someone else).
 */
export const hasNewReplies = (member: WorkspaceMember, seen: SQLWrapper) =>
  sql`(${messages.lastReplySequence} > ${seen}
    and ${messages.recentReplierIds}[1] is distinct from ${member.userId}::text)`;

/** What a statement puts in both branches of {@link followedThreadBranches}. */
export interface FollowedBranchParts {
  readonly member: WorkspaceMember;
  /** The select list, over `seen` (the person's seen position; 0 with no row). */
  readonly columns: (seen: SQL) => SQL;
  /** What the branch reads besides `me` and the thread, as `cross join …`; may be empty. */
  readonly alsoFrom: SQL;
  /** More conditions, each starting with `and`, over `seen`; may be empty. */
  readonly where: (seen: SQL) => SQL;
  readonly orderBy: SQL;
  readonly limit: number;
}

/**
 * The threads a person follows, as `threadReads.ts` decides it: a
 * `thread_reads` row that follows, or, with no row, being the parent's
 * author. Two branches, each read through its own partial index and each
 * cut to `limit` before they meet:
 *
 * - `byRow`: the rows that follow (`thread_reads_following_idx`), each
 *   joined to its parent by the parent's primary key, then sorted: a
 *   person follows few enough threads per workspace for that;
 * - `asAuthor`: the person's own threads with no row
 *   (`messages_author_threads_idx`, walked backward and stopped at the
 *   page's end), so a parent written before rows were kept for its author,
 *   or copied from Slack, needs no row.
 *
 * Each keeps only a thread that is followable (`isFollowableThreadRow`:
 * a parent, not deleted, with a reply) in a channel the person may read
 * now ({@link readablePlace}), and reads `me` and `place`/`own`
 * ({@link placeJoins}).
 */
export const followedThreadBranches = (parts: FollowedBranchParts) => {
  const { member } = parts;
  const rowSeen = sql`${threadReads.lastSeenSequence}`;
  const noRowSeen = sql`0::bigint`;
  const byRow = sql`(
    select ${parts.columns(rowSeen)}
    from me
    ${parts.alsoFrom}
    cross join ${threadReads}
    join ${messages}
      on ${messages.id} = ${threadReads.parentMessageId}
      and ${messages.channelId} = ${threadReads.channelId}
    ${placeJoins(member)}
    where ${threadReads.workspaceId} = ${member.workspaceId}::uuid
      and ${threadReads.userId} = ${member.userId}
      and ${threadReads.following}
      and ${messages.workspaceId} = ${member.workspaceId}::uuid
      and ${isFollowableThreadRow}
      and ${readablePlace}
      ${parts.where(rowSeen)}
    order by ${parts.orderBy}
    limit ${parts.limit}
  )`;
  const asAuthor = sql`(
    select ${parts.columns(noRowSeen)}
    from me
    ${parts.alsoFrom}
    cross join ${messages}
    ${placeJoins(member)}
    where ${messages.workspaceId} = ${member.workspaceId}::uuid
      and ${messages.authorUserId} = ${member.userId}
      and ${isFollowableThreadRow}
      and not exists (
        select 1 from ${threadReads}
        where ${threadReads.parentMessageId} = ${messages.id}
          and ${threadReads.userId} = ${member.userId}
      )
      and ${readablePlace}
      ${parts.where(noRowSeen)}
    order by ${parts.orderBy}
    limit ${parts.limit}
  )`;
  return { byRow, asAuthor };
};

/** A conversation's people, as `ConversationOfMember` has them; `[]` for a channel. */
const peopleOf = sql`case when place.kind = 'conversation' then (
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
  ) else '[]'::json end`;

/** A conversation's people only in Slack; `[]` for a channel. */
const slackPeopleOf = sql`case when place.kind = 'conversation' then (
    select coalesce(json_agg(json_build_object(
        'id', ${slackPeople.id}, 'name', ${slackPeople.name},
        'external', ${slackPeople.isExternal}, 'company', ${slackPeople.companyName},
        'hasPicture', ${slackPeople.imageUrl} is not null,
        'inactive', not ${isMentionableSlackPerson})
        order by ${slackPeople.name}, ${slackPeople.id}), '[]'::json)
    from ${conversationSlackPeople} as participant
    join ${slackPeople} on ${slackPeople.id} = participant.slack_person_id
    where participant.channel_id = place.id
  ) else '[]'::json end`;

/** Where a thread or an Inbox item is. */
export interface PlaceDetails {
  readonly channelId: string;
  readonly channelKind: "channel" | "conversation";
  /** `null` for a conversation. */
  readonly channelName: string | null;
  readonly channelVisibility: "public" | "private";
  /** A conversation's people, as `ConversationOfMember` has them; empty for a channel. */
  readonly people: ReadonlyArray<ConversationPersonDetails>;
  /** A conversation's people only in Slack; empty for a channel. */
  readonly slackPeople: ReadonlyArray<ConversationSlackPersonDetails>;
}

/** The columns of {@link PlaceDetails}, over `place` (the `channels` row). */
export const placeColumns = sql`place.id as channel_id, place.kind as channel_kind,
  place.name as channel_name, place.visibility as channel_visibility,
  ${peopleOf} as people, ${slackPeopleOf} as slack_people`;

/** {@link placeColumns} as the driver answers them. */
export interface PlaceRow {
  readonly channel_id: string;
  readonly channel_kind: "channel" | "conversation";
  readonly channel_name: string | null;
  readonly channel_visibility: "public" | "private";
  readonly people: unknown;
  readonly slack_people: unknown;
}

export const decodePeople = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      userId: Schema.String,
      name: Schema.String,
      image: Schema.NullOr(Schema.String),
      isInWorkspace: Schema.Boolean,
    }),
  ),
);

export const decodeSlackPeople = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      external: Schema.Boolean,
      company: Schema.NullOr(Schema.String),
      hasPicture: Schema.Boolean,
      inactive: Schema.Boolean,
    }),
  ),
);

export const placeOf = (row: PlaceRow): PlaceDetails => ({
  channelId: row.channel_id,
  channelKind: row.channel_kind,
  channelName: row.channel_name,
  channelVisibility: row.channel_visibility,
  people: decodePeople(row.people),
  slackPeople: decodeSlackPeople(row.slack_people),
});

/**
 * A message's sequence, author (Zeke member or Slack author) and time,
 * over `message` (a `messages` row's alias) and `author`
 * ({@link messageAuthorJoin}). Shared by `messageColumns` and workspace
 * search (`search.ts`).
 */
export const messageAuthorColumns = (message: SQL) => sql`
  ${message}.sequence, ${message}.author_user_id,
  author.name as author_name, author.image as author_image,
  case when ${message}.author_user_id is null
    then ${slackAuthorJsonOf(sql`${message}.slack_author_id`)} end as slack_author,
  ${exactTime(sql`${message}.created_at`)} as created_at`;

/**
 * A message's own columns, over `message` (a `messages` row's alias) and
 * `author` (its member author, {@link messageAuthorJoin}).
 */
export const messageColumns = (message: SQL, workspaceId: string) => sql`
  ${messageAuthorColumns(message)},
  left(${message}.text, ${excerptLength}) as excerpt,
  char_length(${message}.text) > ${excerptLength} as excerpt_cut,
  ${slackMentionPeopleOf(sql`${message}.mentions`, workspaceId)} as slack_mention_people,
  ${message}.file_count`;

/** `author`, the member who wrote `message`, for {@link messageAuthorColumns}. */
export const messageAuthorJoin = (message: SQL) =>
  sql`left join ${users} as author on author.id = ${message}.author_user_id`;

/** {@link messageAuthorColumns} as the driver answers them. */
export interface MessageAuthorRow {
  readonly sequence: string | number;
  readonly author_user_id: string | null;
  readonly author_name: string | null;
  readonly author_image: string | null;
  readonly slack_author: unknown;
  readonly created_at: string;
}

/** {@link messageColumns} as the driver answers them. */
export interface MessageRow extends MessageAuthorRow {
  readonly excerpt: string;
  readonly excerpt_cut: boolean;
  readonly slack_mention_people: unknown;
  readonly file_count: number;
}

/** A member's name and picture now, `null` for no member or a deleted account. */
export const authorOf = (
  userId: string | null,
  name: string | null,
  image: string | null,
): MessageAuthorDetails | null =>
  userId === null || name === null ? null : { userId, name, image };

/** The author, sequence and time decoded from {@link MessageAuthorRow}. */
export const messageAuthorOf = (row: MessageAuthorRow) => ({
  sequence: Number(row.sequence),
  author: authorOf(row.author_user_id, row.author_name, row.author_image),
  slackAuthor: decodeSlackAuthor(row.slack_author),
  createdAt: new Date(row.created_at),
});

/** What a list shows of a message. */
export interface MessageShownDetails {
  readonly sequence: number;
  readonly author: MessageAuthorDetails | null;
  readonly slackAuthor: SlackAuthorDetails | null;
  readonly excerpt: string;
  readonly excerptCut: boolean;
  readonly createdAt: Date;
  readonly fileCount: number;
}

export const messageShownOf = (row: MessageRow): MessageShownDetails => ({
  ...messageAuthorOf(row),
  excerpt: writtenExcerptWith(row.excerpt, row.slack_mention_people),
  excerptCut: row.excerpt_cut,
  fileCount: row.file_count,
});

/** A thread's newest reply that is not deleted. */
export interface ThreadReplyDetails extends MessageShownDetails {
  readonly messageId: string;
}

/**
 * A thread's summary over `parent` (a `messages` row's alias, the parent)
 * and its newest reply that is not deleted (`latest`, joined by
 * {@link latestReplyJoin}). With `when`, only for the rows it holds for.
 */
export const threadColumns = (parent: SQL, workspaceId: string, when?: SQL) => sql`
  ${parent}.reply_count, ${exactTime(sql`${parent}.last_reply_at`)} as last_reply_at,
  ${parent}.last_reply_sequence,
  ${
    when === undefined
      ? recentRepliersOf(sql`${parent}.recent_replier_ids`)
      : sql`case when ${when} then ${recentRepliersOf(sql`${parent}.recent_replier_ids`)} end`
  } as recent_repliers,
  latest.id as latest_id, latest.sequence as latest_sequence,
  latest.author_user_id as latest_author_user_id,
  latest_author.name as latest_author_name, latest_author.image as latest_author_image,
  case when latest.author_user_id is null
    then ${slackAuthorJsonOf(sql`latest.slack_author_id`)} end as latest_slack_author,
  left(latest.text, ${excerptLength}) as latest_excerpt,
  char_length(latest.text) > ${excerptLength} as latest_excerpt_cut,
  ${slackMentionPeopleOf(sql`latest.mentions`, workspaceId)} as latest_slack_mention_people,
  ${exactTime(sql`latest.created_at`)} as latest_created_at,
  latest.file_count as latest_file_count`;

/**
 * `latest`, `parent`'s newest reply that is not deleted, through
 * `messages_thread_idx`, and `latest_author`, its member author. With
 * `when`, only for the rows it holds for.
 */
export const latestReplyJoin = (parent: SQL, when: SQL = sql`true`) => sql`left join lateral (
    select reply.id, reply.sequence, reply.author_user_id, reply.slack_author_id,
      reply.text, reply.mentions, reply.created_at, reply.file_count
    from ${messages} as reply
    where ${when}
      and reply.parent_message_id = ${parent}.id
      and reply.channel_id = ${parent}.channel_id
      and reply.deleted_at is null
    order by reply.sequence desc
    limit 1
  ) as latest on true
  left join ${users} as latest_author on latest_author.id = latest.author_user_id`;

/** {@link threadColumns} (and the person's `last_seen_sequence`) as the driver answers them. */
export interface ThreadRow extends MessageRow {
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

/** A row's value that the statement never answers as `null`; `null` is a defect. */
export const present = <A>(value: A | null, column: string): A => {
  if (value === null) {
    throw new Error(`The statement answered no ${column}.`);
  }
  return value;
};

/** `latest`'s columns of `row` as its reply; `null` only with no reply shown. */
export const latestReplyOf = (row: ThreadRow): ThreadReplyDetails | null =>
  row.latest_id === null
    ? null
    : {
        messageId: row.latest_id,
        ...messageShownOf({
          sequence: present(row.latest_sequence, "latest_sequence"),
          author_user_id: row.latest_author_user_id,
          author_name: row.latest_author_name,
          author_image: row.latest_author_image,
          slack_author: row.latest_slack_author,
          excerpt: present(row.latest_excerpt, "latest_excerpt"),
          excerpt_cut: present(row.latest_excerpt_cut, "latest_excerpt_cut"),
          slack_mention_people: row.latest_slack_mention_people,
          created_at: present(row.latest_created_at, "latest_created_at"),
          file_count: present(row.latest_file_count, "latest_file_count"),
        }),
      };

/**
 * What both the Threads view and the Inbox show of a thread: its parent,
 * its summary as `ThreadSummary` has it, what the person has seen, and
 * its newest reply.
 */
export interface ThreadPreviewDetails {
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
  readonly recentRepliers: ReadonlyArray<ThreadReplierDetails>;
  /** `null` only when no reply is shown. */
  readonly latestReply: ThreadReplyDetails | null;
}

/** The thread whose parent is `parentMessageId`, from its {@link ThreadRow}. */
export const threadPreviewOf = (row: ThreadRow, parentMessageId: string): ThreadPreviewDetails => {
  const parent = messageShownOf(row);
  return {
    parentMessageId,
    parentSequence: parent.sequence,
    parentAuthor: parent.author,
    parentSlackAuthor: parent.slackAuthor,
    parentExcerpt: parent.excerpt,
    parentExcerptCut: parent.excerptCut,
    parentCreatedAt: parent.createdAt,
    parentFileCount: parent.fileCount,
    replyCount: row.reply_count,
    lastReplyAt: new Date(row.last_reply_at),
    lastReplySequence: Number(row.last_reply_sequence),
    lastSeenSequence: Number(row.last_seen_sequence),
    recentRepliers: decodeThreadRepliers(row.recent_repliers),
    latestReply: latestReplyOf(row),
  };
};
