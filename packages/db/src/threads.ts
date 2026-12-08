import { and, eq, lt, lte, sql, type SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { maxRecentRepliers } from "@zeke/shared/threadSummaries";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import type { ChannelAccess, ChannelScope, NoChannelAccess } from "./channels.ts";
import {
  type ChannelMessage,
  checkCanRead,
  checkPageRequest,
  readLatestChange,
  readLatestSequence,
  readLatestSequenceAndPosition,
  type PageBy,
  readPage,
  selectMessages,
  toChannelMessage,
} from "./messageRows.ts";
import { channelMembers, isShownRow, type MessageKind, messages, threadReads } from "./schema.ts";
import { uuidShape } from "./workspaces.ts";

/**
 * Threads: a reply is a `messages` row whose `parent_message_id` names a
 * written message of the same channel that is not itself a reply, one
 * level deep (see `messages` in `schema.ts`). A reply is sent through
 * `sendMessage` in `messages.ts`, which calls {@link findReplyParent} and
 * {@link countReply} under the channel's lock; this module reads a
 * thread's pages. What each person has seen of a thread is in
 * `threadReads.ts`. Whoever can read the channel can read its threads: there
 * is no second access rule.
 */

/**
 * The message named as a thread's parent is not a message of this channel:
 * an unknown id, an id that is not a uuid, or another channel's or another
 * workspace's message, which must be told apart from nothing. Reading a
 * thread fails the same for a reply or a history line, which have none.
 */
export class ParentMessageNotFound extends Schema.TaggedError<
  ParentMessageNotFound,
  { readonly brand: unique symbol }
>()("ParentMessageNotFound", {}) {}

/** The parent of a new reply is itself a reply, or a history line. */
export class ReplyNotAllowed extends Schema.TaggedError<
  ReplyNotAllowed,
  { readonly brand: unique symbol }
>()("ReplyNotAllowed", {}) {}

/** One page of a thread: its parent with its summary now, and replies in ascending order. */
export interface ThreadPageOfChannel {
  readonly parent: ChannelMessage;
  readonly replies: ReadonlyArray<ChannelMessage>;
  /** The channel's latest sequence, read before the replies. */
  readonly latestSequence: number;
  /** The channel's latest change, read before the parent and the replies. */
  readonly latestChange: number;
  /** Asked by position only: the channel's largest position, read with the latest sequence. */
  readonly latestPosition?: number;
  /** Whether older replies exist before the first of this page. */
  readonly hasMore: boolean;
}

/** Whether a row can have a thread: a written message that is not a reply. */
const canHaveThread = (row: { readonly kind: MessageKind; readonly parentMessageId: unknown }) =>
  row.kind === "text" && row.parentMessageId === null;

/**
 * The message `messageId` names in the channel `access` names, as pages
 * show it ({@link isShownRow}: a hidden tombstone names nothing), or
 * `undefined`. An id that is not a uuid names nothing, rather than making
 * Postgres fail on it.
 */
const findShownMessageRow = (
  db: EffectPgDatabase | Transaction,
  access: ChannelScope,
  messageId: string,
) =>
  uuidShape.test(messageId)
    ? selectMessages(db, access, and(eq(messages.id, messageId), isShownRow)).pipe(
        Effect.mapError(toDatabaseError),
        Effect.map(([row]) => row),
      )
    : Effect.undefined;

/**
 * The parent a new reply names, read in the send's transaction after it
 * locked the channel: {@link ParentMessageNotFound} when it is not a
 * message of this channel, or a hidden tombstone (a deleted message with
 * no reply left: its thread is gone), {@link ReplyNotAllowed} when it is a
 * reply or a history line. A deleted parent whose thread lives on takes
 * replies. Answers its id.
 */
export const findReplyParent = (tx: Transaction, access: ChannelScope, parentMessageId: string) =>
  Effect.gen(function* () {
    const row = yield* findShownMessageRow(tx, access, parentMessageId);
    if (row === undefined) {
      return yield* new ParentMessageNotFound();
    }
    if (!canHaveThread(row)) {
      return yield* new ReplyNotAllowed();
    }
    return row.id;
  });

/**
 * The parent a reply from Slack names (`sendSlackMessage` in
 * `slackMessages.ts`), read in its transaction after the channel's lock.
 * As {@link findReplyParent}, but a hidden tombstone takes the reply too:
 * Slack keeps the thread, and Zeke deletes each message by its own age
 * ("Keep messages", `messageRetention.ts`) or by a delete, so a young reply
 * of a parent deleted in Zeke is kept under "This message was deleted.".
 * `hidden` says the parent was hidden until now: its count makes it shown
 * (`isShownRow`), and the writer stamps it so apps read it again.
 */
export const findSlackReplyParent = (
  tx: Transaction,
  access: ChannelScope,
  parentMessageId: string,
) =>
  Effect.gen(function* () {
    if (!uuidShape.test(parentMessageId)) {
      return yield* new ParentMessageNotFound();
    }
    const [row] = yield* tx
      .select({
        id: messages.id,
        kind: messages.kind,
        parentMessageId: messages.parentMessageId,
        hidden: sql<boolean>`not ${isShownRow}`,
      })
      .from(messages)
      .where(
        and(
          eq(messages.id, parentMessageId),
          eq(messages.workspaceId, access.workspaceId),
          eq(messages.channelId, access.channelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new ParentMessageNotFound();
    }
    if (!canHaveThread(row)) {
      return yield* new ReplyNotAllowed();
    }
    return { id: row.id, hidden: row.hidden };
  });

/**
 * How a reply's author is named among a thread's recent repliers, as SQL
 * over the reply's row `reply`: its member's user id, else `slack:` and
 * its Slack person's id (someone only in Slack), else `null` (an account
 * deleted since). Reads name a `slack:` replier by their Slack name
 * (`recentRepliersOf` in `messageRows.ts`).
 */
export const replierKeyOf = (reply: SQL) =>
  sql`coalesce(${reply}.author_user_id, 'slack:' || ${reply}.slack_author_id::text)`;

/**
 * Counts the reply `replyId`, just inserted, on its parent, and keeps who
 * follows the thread, in one statement:
 *
 * - one more reply, the reply's own time and sequence as the last, and
 *   its author at the front of the recent repliers (moved there if
 *   already in the list, which keeps at most `maxRecentRepliers`
 *   different people, newest first);
 * - the author's `thread_reads` row set to the reply's sequence, or moved
 *   forward to it, so their own reply is never new to them, and following
 *   the thread again if they had stopped (replying is joining in);
 * - a reply from Slack whose author is matched to no member
 *   (`author_user_id` null) is named among the recent repliers as
 *   `slack:` and its Slack person's id ({@link replierKeyOf}, the form
 *   reactions use, which no user id takes), and follows nothing: only
 *   members follow;
 * - with `namedUserIds` (the people the reply mentions by name, as the
 *   send resolved them, at most `maxMentionedPeople`), a row at 0 for
 *   each of them who is in the channel and has none yet, so they follow
 *   the thread and it shows "New" for them: nothing they have seen covers
 *   the reply that named them. Someone with a row is left as they are, so
 *   whoever chose to stop following is not made to follow again by a
 *   mention. `@channel` and `@here` make nobody follow.
 *
 * Call it only in the reply's transaction, after it locked the channel:
 * every send to the channel takes that lock, so replies to one parent take
 * turns and the count and the list are exact. The time is copied in
 * Postgres, not through JavaScript, whose dates would cut its
 * microseconds. The update is a data-modifying `with` part, so the inserts
 * read exactly the parent it counted, and the statement answers a row only
 * when the parent was counted. The named people's insert is a part of its
 * own, written only when someone is named, and never touches the author's
 * row, which the last part writes: one statement may not change a row twice.
 */
export const countReply = (
  tx: Transaction,
  access: ChannelScope,
  replyId: string,
  namedUserIds: ReadonlyArray<string>,
  /** `false` for a reply from Slack by someone matched to no member: it has no author to follow. */
  authorIsMember = true,
) =>
  tx
    .execute<{ readonly parent_message_id: string }>(
      sql`with counted as (
        update ${messages} as parent
        set reply_count = parent.reply_count + 1,
          last_reply_at = reply.created_at,
          last_reply_sequence = reply.sequence,
          recent_replier_ids = case when ${replierKeyOf(sql`reply`)} is null
            then parent.recent_replier_ids
            else (array_prepend(
              ${replierKeyOf(sql`reply`)},
              array_remove(parent.recent_replier_ids, ${replierKeyOf(sql`reply`)})
            ))[1:${sql.raw(String(maxRecentRepliers))}] end
        from ${messages} as reply
        where reply.id = ${replyId}::uuid
          and parent.workspace_id = ${access.workspaceId}::uuid
          and parent.channel_id = ${access.channelId}::uuid
          and parent.id = reply.parent_message_id
          and parent.channel_id = reply.channel_id
        returning parent.workspace_id, parent.channel_id, parent.id,
          reply.author_user_id, reply.sequence
      )${namedUserIds.length === 0 ? sql`` : namedFollowers(namedUserIds)}
      insert into ${threadReads}
        (workspace_id, channel_id, parent_message_id, user_id, last_seen_sequence)
      select workspace_id, channel_id, id, author_user_id, sequence from counted
      where author_user_id is not null
      on conflict (parent_message_id, user_id) do update
        set last_seen_sequence = greatest(${threadReads.lastSeenSequence}, excluded.last_seen_sequence),
          following = true
      returning parent_message_id`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.flatMap((counted) =>
        // The send found the parent in this channel, under the same lock.
        // A reply of someone only in Slack has no member to follow it.
        counted.length === (authorIsMember ? 1 : 0)
          ? Effect.void
          : Effect.die(new Error("A reply's parent was not counted.")),
      ),
    );

/**
 * The part of {@link countReply} that makes the people a reply names
 * follow its thread: those of `namedUserIds` in the channel
 * (`channel_members` by its primary key), but the author, with no row yet.
 */
const namedFollowers = (namedUserIds: ReadonlyArray<string>) => sql`, named as (
        insert into ${threadReads}
          (workspace_id, channel_id, parent_message_id, user_id, last_seen_sequence)
        select counted.workspace_id, counted.channel_id, counted.id, member.user_id, 0
        from counted
        join ${channelMembers} as member
          on member.workspace_id = counted.workspace_id
          and member.channel_id = counted.channel_id
        where member.user_id in (${sql.join(
          namedUserIds.map((userId) => sql`${userId}`),
          sql`, `,
        )})
          and member.user_id is distinct from counted.author_user_id
        on conflict (parent_message_id, user_id) do nothing
      )`;

/**
 * Makes the people an edited reply newly names by name (`namedUserIds`,
 * as the edit resolved them, at most `maxMentionedPeople`) follow its
 * thread, in one statement, exactly as {@link countReply} does for the
 * people a new reply names: a `thread_reads` row at 0 for each of them who
 * is in the channel now, but the reply's author, and has none yet. A row
 * already there is left as it is (`on conflict do nothing`), so nobody's
 * seen position moves, someone who follows the thread already sees
 * nothing new because of the edit, and someone who stopped following it
 * stays so. For someone who did not follow it, the
 * thread shows "New" as it would had the reply named them when it was
 * sent: nothing they have seen covers it. `@channel` and `@here` make
 * nobody follow. Call it in the edit's transaction, after it locked the
 * channel, with the reply's parent.
 */
export const followNamedInThread = (
  tx: Transaction,
  access: ChannelScope,
  input: {
    readonly parentMessageId: string;
    /** `null` for someone only in Slack. */
    readonly authorUserId: string | null;
    readonly namedUserIds: ReadonlyArray<string>;
  },
) =>
  input.namedUserIds.length === 0
    ? Effect.void
    : tx
        .execute(
          sql`insert into ${threadReads}
            (workspace_id, channel_id, parent_message_id, user_id, last_seen_sequence)
          select member.workspace_id, member.channel_id, ${input.parentMessageId}::uuid,
            member.user_id, 0
          from ${channelMembers} as member
          where member.workspace_id = ${access.workspaceId}::uuid
            and member.channel_id = ${access.channelId}::uuid
            and member.user_id in (${sql.join(
              input.namedUserIds.map((userId) => sql`${userId}`),
              sql`, `,
            )})
            and member.user_id is distinct from ${input.authorUserId}::text
          on conflict (parent_message_id, user_id) do nothing`,
        )
        .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * The rows of a thread's page: the replies to `parentMessageId` at or
 * below the channel's `latestSequence` and, for an older page, before
 * `before`, but the deleted ones ({@link isShownRow}). Served by
 * `messages_thread_idx`.
 */
export const threadPageFilter = (input: {
  readonly parentMessageId: string;
  readonly before: number | undefined;
  readonly latestSequence: number;
}) =>
  and(
    eq(messages.parentMessageId, input.parentMessageId),
    isShownRow,
    lte(messages.sequence, input.latestSequence),
    input.before === undefined ? undefined : lt(messages.sequence, input.before),
  );

/**
 * The page of at most `limit` replies in the thread of `parentMessageId`
 * just before sequence `before`, or the newest replies when `before` is
 * `undefined`, in ascending order, with the parent.
 *
 * Who may: `canReadChannel`, else {@link NoChannelAccess}, so someone who
 * only views a public channel reads its threads. A parent that is not a
 * message of this channel, that is a reply or a history line, or a hidden
 * tombstone, fails with the one {@link ParentMessageNotFound}. `limit`
 * must be 1 to `messagePageMaxLimit`.
 *
 * The channel's latest change is read first, before the parent. The
 * parent is read before the latest sequence, so the latest sequence is
 * never less than the parent's; the replies are read last, up to it, so
 * the page holds every reply of the thread from its first reply up to the
 * latest sequence. The parent's summary may then be older than a reply on
 * the page, which carries the newer one: clients keep the summary with the
 * larger `lastReplySequence`.
 *
 * By position (`by: "position"`, the desktop app from 0.1.7) the page is
 * the same, still by sequence (a thread keeps its sequence cursor), and
 * also answers the channel's largest position, read in the latest
 * sequence's statement.
 */
export const listThreadReplies = (
  access: ChannelAccess,
  input: {
    readonly parentMessageId: string;
    readonly before: number | undefined;
    readonly limit: number;
    readonly by?: PageBy;
  },
): Effect.Effect<
  ThreadPageOfChannel,
  NoChannelAccess | ParentMessageNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* checkPageRequest(input.limit, input.before);
    yield* checkCanRead(access);
    const drizzle = drizzleOf(yield* Database);
    // Before the parent, so the parent and the replies are at least as
    // fresh as the change the page reports.
    const latestChange = yield* readLatestChange(drizzle, access);
    const parentRow = yield* findShownMessageRow(drizzle, access, input.parentMessageId);
    if (parentRow === undefined || !canHaveThread(parentRow)) {
      return yield* new ParentMessageNotFound();
    }
    const latest =
      input.by === "position"
        ? yield* readLatestSequenceAndPosition(drizzle, access)
        : { latestSequence: yield* readLatestSequence(drizzle, access) };
    const { latestSequence } = latest;
    const page = yield* readPage(drizzle, access, {
      filter: threadPageFilter({
        parentMessageId: parentRow.id,
        before: input.before,
        latestSequence,
      }),
      order: "descending",
      limit: input.limit,
      latestSequence,
      latestChange,
      threadParentId: parentRow.id,
    });
    return {
      parent: yield* toChannelMessage(drizzle, access, parentRow),
      replies: page.messages,
      latestSequence,
      latestChange,
      ...("latestPosition" in latest ? { latestPosition: latest.latestPosition } : {}),
      hasMore: page.hasMore,
    };
  }).pipe(Effect.withSpan("listThreadReplies"));
