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
 * A person follows a thread when they wrote its parent or have a row:
 * they replied in it, or one of its replies named them (as Slack does;
 * `@channel` and `@here` make nobody follow). A
 * row moves only forward, and never past the thread's last reply:
 *
 * - a reply moves its author's row to itself, in the statement that
 *   counts it (`countReply` in `threads.ts`), so a person's own reply
 *   never shows as new to them;
 * - a reply that names someone by name gives them a row at 0, so they
 *   follow the thread and it is new to them (`countReply` too);
 * - an edit of a reply that newly names someone by name does the same
 *   (`followNamedInThread` in `threads.ts`), and leaves every row already
 *   there as it is;
 * - opening the thread moves the row of someone who follows it to what
 *   they saw ({@link markThreadRead}); opening alone follows nothing.
 *
 * Nothing is kept up to date for anyone else on a send: whether a thread
 * has news for someone is worked out when it is read, from the summary on
 * the parent and their row, joined by the row's primary key in the page's
 * one statement (`selectMessages` in `messageRows.ts`).
 */

/** What {@link markThreadRead} answers. */
export interface ThreadSeen {
  /** The thread's parent, its id as stored. */
  readonly parentMessageId: string;
  /** Whether the person follows the thread: only then was anything written. */
  readonly following: boolean;
  /** The seen position stored; 0 for someone who does not follow the thread. */
  readonly lastSeenSequence: number;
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
 * Only someone who follows the thread has a seen position: who wrote its
 * parent (their row is made on their first mark), or who has a row (they
 * replied in it, or a reply named them). Opening a thread does not follow
 * it: for anyone else nothing is written, and the answer says so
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
 * else. `countReply` takes rows of this thread only after the channel's
 * lock, and this takes no other lock, so the two cannot deadlock.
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
    const [row] = yield* drizzle
      .execute<{
        readonly parent_message_id: string;
        readonly last_seen_sequence: string | number | null;
      }>(
        sql`with parent as (
          select ${messages.workspaceId} as workspace_id, ${messages.channelId} as channel_id,
            ${messages.id} as id, ${messages.authorUserId} as author_user_id,
            coalesce(${messages.lastReplySequence}, 0) as last_reply_sequence
          from ${messages}
          where ${messages.workspaceId} = ${access.workspaceId}::uuid
            and ${messages.channelId} = ${access.channelId}::uuid
            and ${messages.id} = ${input.parentMessageId}::uuid
            and ${messages.kind} = 'text'
            and ${messages.parentMessageId} is null
            and ${isShownRow}
            and exists (
              select 1 from ${workspaceMembers}
              where ${workspaceMembers.workspaceId} = ${access.workspaceId}::uuid
                and ${workspaceMembers.userId} = ${access.userId}
                and ${activeMember}
            )
        ), saved as (
          insert into ${threadReads}
            (workspace_id, channel_id, parent_message_id, user_id, last_seen_sequence)
          select parent.workspace_id, parent.channel_id, parent.id, ${access.userId},
            least(${input.sequence}::bigint, parent.last_reply_sequence)
          from parent
          where parent.author_user_id = ${access.userId}
            or exists (
              select 1 from ${threadReads} as known
              where known.parent_message_id = parent.id and known.user_id = ${access.userId}
            )
          on conflict (parent_message_id, user_id) do update
            set last_seen_sequence = greatest(${threadReads.lastSeenSequence}, excluded.last_seen_sequence)
          returning last_seen_sequence
        )
        select parent.id as parent_message_id, saved.last_seen_sequence
        from parent left join saved on true`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new ParentMessageNotFound();
    }
    return {
      parentMessageId: row.parent_message_id,
      following: row.last_seen_sequence !== null,
      lastSeenSequence: row.last_seen_sequence === null ? 0 : Number(row.last_seen_sequence),
    };
  }).pipe(Effect.withSpan("markThreadRead"));
