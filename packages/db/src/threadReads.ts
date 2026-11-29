import { and, eq, exists, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ChannelAccess, NoChannelAccess } from "./channels.ts";
import { checkCanRead } from "./messageRows.ts";
import { messages, threadReads, workspaceMembers } from "./schema.ts";
import { ParentMessageNotFound } from "./threads.ts";
import { activeMember, uuidShape } from "./workspaces.ts";

/**
 * What each person has seen of the threads they follow: the
 * `thread_reads` rows (see `schema.ts`).
 *
 * A person follows a thread when they wrote its parent or have a row. A
 * row moves only forward, and never past the thread's last reply:
 *
 * - a reply moves its author's row to itself, in the statement that
 *   counts it (`countReply` in `threads.ts`), so a person's own reply
 *   never shows as new to them;
 * - opening the thread moves the person's row to what they saw
 *   ({@link markThreadRead}).
 *
 * Nothing is kept up to date for anyone else on a send: whether a thread
 * has news for someone is worked out when it is read, from the summary on
 * the parent and their row, joined by the row's primary key in the page's
 * one statement (`selectMessages` in `messageRows.ts`).
 */

/** What {@link markThreadRead} answers: the thread, and the seen position stored. */
export interface ThreadSeen {
  readonly parentMessageId: string;
  readonly lastSeenSequence: number;
}

/**
 * Moves the person's seen position in the thread of `parentMessageId`
 * forward to `sequence`, in one statement, and answers the position
 * stored. It never moves back (an older mark from another computer
 * changes nothing) and never past the thread's last reply sequence (a
 * mark ahead of the thread is cut down to it, 0 for a thread with no
 * reply yet), so a later reply is never taken for seen. A person with no
 * row gets one, and follows the thread from then on. The parent's id is
 * answered as stored, so a caller names it as every read does.
 *
 * Who may: whoever can read the channel (`canReadChannel`, else
 * {@link NoChannelAccess}), the same people who can open the thread,
 * including someone who only views a public channel: the row says only
 * what they have seen, and changes nothing for anyone else. A parent that
 * is not a message of this channel, or that is a reply or a history line,
 * fails with the one {@link ParentMessageNotFound}, as reading the thread
 * does. The statement re-checks that the person's member row is still
 * active; someone removed since `access` was read writes nothing and gets
 * that same answer, which tells them nothing they may not know.
 *
 * It takes one row lock, the person's own row of this thread, and nothing
 * else. `countReply` takes that row only after the channel's lock, and
 * this takes no other lock, so the two cannot deadlock.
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
    const isStillMember = exists(
      drizzle
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, access.workspaceId),
            eq(workspaceMembers.userId, access.userId),
            activeMember,
          ),
        ),
    );
    const [row] = yield* drizzle
      .insert(threadReads)
      .select(
        drizzle
          .select({
            workspaceId: messages.workspaceId,
            channelId: messages.channelId,
            parentMessageId: messages.id,
            userId: sql`${access.userId}`.as("user_id"),
            lastSeenSequence:
              sql`least(${input.sequence}::bigint, coalesce(${messages.lastReplySequence}, 0))`.as(
                "last_seen_sequence",
              ),
          })
          .from(messages)
          .where(
            and(
              eq(messages.workspaceId, access.workspaceId),
              eq(messages.channelId, access.channelId),
              eq(messages.id, input.parentMessageId),
              // A message that can have a thread: written, and not a reply.
              eq(messages.kind, "text"),
              isNull(messages.parentMessageId),
              isStillMember,
            ),
          ),
      )
      .onConflictDoUpdate({
        target: [threadReads.parentMessageId, threadReads.userId],
        set: {
          lastSeenSequence: sql`greatest(${threadReads.lastSeenSequence}, excluded.last_seen_sequence)`,
        },
      })
      .returning({
        parentMessageId: threadReads.parentMessageId,
        lastSeenSequence: threadReads.lastSeenSequence,
      })
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new ParentMessageNotFound();
    }
    return row;
  }).pipe(Effect.withSpan("markThreadRead"));
