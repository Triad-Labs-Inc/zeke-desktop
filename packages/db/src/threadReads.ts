import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ChannelAccess, NoChannelAccess } from "./channels.ts";
import { checkCanRead } from "./messageRows.ts";
import { isShownRow, messages, threadReads, workspaceMembers } from "./schema.ts";
import { ParentMessageNotFound } from "./threads.ts";
import { activeMember, uuidShape } from "./workspaces.ts";

/**
 * What each person has seen of the threads they follow: the
 * `thread_reads` rows (see `schema.ts`).
 *
 * A person follows a thread when their row says so (`following`), or,
 * with no row, when they wrote its parent. A row is made, following, when
 * they reply in the thread, when one of its replies names them (as Slack
 * does; `@channel` and `@here` make nobody follow), when they follow it,
 * and on the first mark of the parent's author. Unfollowing keeps the row
 * with `following` false: a later mention by name leaves it so, and only
 * their own reply or a follow turns it back on. The seen position moves
 * only forward, and never past the thread's last reply:
 *
 * - a reply moves its author's row to itself, in the statement that
 *   counts it (`countReply` in `threads.ts`), so a person's own reply
 *   never shows as new to them;
 * - a reply that names someone by name gives them a row at 0 when they
 *   have none, so they follow the thread and it is new to them
 *   (`countReply` too);
 * - an edit of a reply that newly names someone by name does the same
 *   (`followNamedInThread` in `threads.ts`), and leaves every row already
 *   there as it is;
 * - opening the thread moves the row of someone who follows it to what
 *   they saw ({@link markThreadRead}); opening alone follows nothing;
 * - following moves the row to the thread's last reply, so nothing
 *   already there shows as new ({@link setThreadFollow}).
 *
 * Nothing is kept up to date for anyone else on a send: whether a thread
 * has news for someone is worked out when it is read, from the summary on
 * the parent and their row, joined by the row's primary key in the page's
 * one statement (`selectMessages` in `messageRows.ts`).
 *
 * Locks: `countReply` takes the channel's lock, then rows of this table.
 * {@link markThreadRead} and {@link setThreadFollow} take one row lock
 * each, the person's own row of the thread, and nothing else, so neither
 * can deadlock with a reply.
 */

/** What {@link markThreadRead} and {@link setThreadFollow} answer. */
export interface ThreadSeen {
  /** The thread's parent, its id as stored. */
  readonly parentMessageId: string;
  /** Whether the person follows the thread now. */
  readonly following: boolean;
  /** The seen position stored; 0 for someone who does not follow the thread. */
  readonly lastSeenSequence: number;
}

/**
 * The thread parent `parentMessageId` names in `access`'s channel, as a
 * `with` part named `parent`: a written message of the channel, not a
 * reply, that pages show (a hidden tombstone names nothing), read only
 * while the person's member row is still active. Empty otherwise, which
 * both writers answer with {@link ParentMessageNotFound}: someone removed
 * since `access` was read learns nothing they may not know.
 */
const threadParent = (access: ChannelAccess, parentMessageId: string) => sql`parent as (
  select ${messages.workspaceId} as workspace_id, ${messages.channelId} as channel_id,
    ${messages.id} as id, ${messages.authorUserId} as author_user_id,
    coalesce(${messages.lastReplySequence}, 0) as last_reply_sequence
  from ${messages}
  where ${messages.workspaceId} = ${access.workspaceId}::uuid
    and ${messages.channelId} = ${access.channelId}::uuid
    and ${messages.id} = ${parentMessageId}::uuid
    and ${messages.kind} = 'text'
    and ${messages.parentMessageId} is null
    and ${isShownRow}
    and exists (
      select 1 from ${workspaceMembers}
      where ${workspaceMembers.workspaceId} = ${access.workspaceId}::uuid
        and ${workspaceMembers.userId} = ${access.userId}
        and ${activeMember}
    )
)`;

/** One answer row of {@link markThreadRead} and {@link setThreadFollow}. */
interface SavedRow {
  readonly parent_message_id: string;
  /** `null` when nothing was written. */
  readonly following: boolean | null;
  readonly last_seen_sequence: string | number | null;
}

/**
 * Moves the person's seen position in the thread of `parentMessageId`
 * forward to `sequence`, in one statement, and answers the position
 * stored. It never moves back (an older mark from another computer
 * changes nothing) and never past the thread's last reply sequence (a
 * mark ahead of the thread is cut down to it, 0 for a thread with no
 * reply yet), so a later reply is never taken for seen. The parent's id
 * is answered as stored, so a caller names it as every read does.
 *
 * Only someone who follows the thread has a seen position: whose row
 * follows it (they replied in it, a reply named them, or they followed
 * it), or who wrote its parent and has no row (it is made on their first
 * mark). Opening a thread does not follow it: for anyone else, also
 * someone who unfollowed it, nothing is written, and the answer says so
 * (`following: false`, position 0).
 *
 * Who may: whoever can read the channel (`canReadChannel`, else
 * {@link NoChannelAccess}), the same people who can open the thread,
 * including someone who only views a public channel. A parent that is not
 * a message of this channel, that is a reply or a history line, or a
 * hidden tombstone (`isShownRow`), fails with the one
 * {@link ParentMessageNotFound}, as reading the thread does.
 * The statement re-checks that the person's member row is still active;
 * someone removed since `access` was read writes nothing and gets that
 * same answer, which tells them nothing they may not know.
 *
 * It takes one row lock, the person's own row of this thread, and nothing
 * else (see this module's comment on locks).
 *
 * `sequence` must be a whole number of 0 or more, which the server checks
 * first; another value is a defect here.
 */
export const markThreadRead = (
  access: ChannelAccess,
  input: { readonly parentMessageId: string; readonly sequence: number },
): Effect.Effect<ThreadSeen, NoChannelAccess | ParentMessageNotFound | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(input.sequence) || input.sequence < 0) {
      return yield* Effect.die(new Error("A seen position must be a whole number of 0 or more."));
    }
    yield* checkCanRead(access);
    if (!uuidShape.test(input.parentMessageId)) {
      return yield* new ParentMessageNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    // The parent first, then the write for a follower only, then the
    // parent with what was written: one statement, so "no such thread" and
    // "not following" are told apart without a second round trip.
    // A follower's row moves; a row that stopped following is left, also
    // one an unfollow committed after this statement's snapshot (the
    // conflict's `where`), so a mark never follows again.
    const [row] = yield* drizzle
      .execute<SavedRow>(
        sql`with ${threadParent(access, input.parentMessageId)}, saved as (
          insert into ${threadReads}
            (workspace_id, channel_id, parent_message_id, user_id, last_seen_sequence)
          select parent.workspace_id, parent.channel_id, parent.id, ${access.userId},
            least(${input.sequence}::bigint, parent.last_reply_sequence)
          from parent
          where coalesce(
            (select known.following from ${threadReads} as known
              where known.parent_message_id = parent.id and known.user_id = ${access.userId}),
            parent.author_user_id = ${access.userId}
          )
          on conflict (parent_message_id, user_id) do update
            set last_seen_sequence = greatest(${threadReads.lastSeenSequence}, excluded.last_seen_sequence)
            where ${threadReads.following}
          returning following, last_seen_sequence
        )
        select parent.id as parent_message_id, saved.following, saved.last_seen_sequence
        from parent left join saved on true`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return yield* toThreadSeen(row);
  }).pipe(Effect.withSpan("markThreadRead"));

/** The answer of one statement of this module: no row when there is no such parent. */
const toThreadSeen = (row: SavedRow | undefined) =>
  row === undefined
    ? Effect.fail(new ParentMessageNotFound())
    : Effect.succeed<ThreadSeen>(
        row.following === true
          ? {
              parentMessageId: row.parent_message_id,
              following: true,
              lastSeenSequence: Number(row.last_seen_sequence ?? 0),
            }
          : { parentMessageId: row.parent_message_id, following: false, lastSeenSequence: 0 },
      );

/**
 * Follows (`following: true`) or unfollows the thread of
 * `parentMessageId` for the person, in one statement, and answers what
 * is stored. Idempotent: asking twice stores the same.
 *
 * - Following stores a row that follows, with the seen position moved
 *   forward to the thread's last reply (0 with none yet): nothing already
 *   there shows as new, and later replies will.
 * - Unfollowing stores a row that does not follow, also for the parent's
 *   author (who follows with no row), and keeps the seen position as it
 *   was; the answer says 0, as for anyone who does not follow.
 *
 * Who may: as {@link markThreadRead}, whoever can read the channel, so
 * someone who only views a public channel can follow its threads; the
 * same {@link ParentMessageNotFound} for anything but a thread parent of
 * this channel that pages show, and the same re-check of the member row.
 * It takes one row lock, the person's own row of this thread.
 */
export const setThreadFollow = (
  access: ChannelAccess,
  input: { readonly parentMessageId: string; readonly following: boolean },
): Effect.Effect<ThreadSeen, NoChannelAccess | ParentMessageNotFound | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* checkCanRead(access);
    if (!uuidShape.test(input.parentMessageId)) {
      return yield* new ParentMessageNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    const onConflict = input.following
      ? sql`following = true,
          last_seen_sequence = greatest(${threadReads.lastSeenSequence}, excluded.last_seen_sequence)`
      : sql`following = false`;
    // Unfollowing a thread the person never followed (neither the parent's
    // author nor holding a row) writes nothing, so a later `@name` mention
    // still auto-follows instead of hitting a stale opt-out row.
    const shouldWrite = input.following
      ? sql``
      : sql`where parent.author_user_id = ${access.userId}
            or exists (
              select 1 from ${threadReads} as known
              where known.parent_message_id = parent.id and known.user_id = ${access.userId}
            )`;
    const [row] = yield* drizzle
      .execute<SavedRow>(
        sql`with ${threadParent(access, input.parentMessageId)}, saved as (
          insert into ${threadReads}
            (workspace_id, channel_id, parent_message_id, user_id, last_seen_sequence, following)
          select parent.workspace_id, parent.channel_id, parent.id, ${access.userId},
            parent.last_reply_sequence, ${input.following}::boolean
          from parent
          ${shouldWrite}
          on conflict (parent_message_id, user_id) do update set ${onConflict}
          returning following, last_seen_sequence
        )
        select parent.id as parent_message_id, saved.following, saved.last_seen_sequence
        from parent left join saved on true`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return yield* toThreadSeen(row);
  }).pipe(Effect.withSpan("setThreadFollow"));
