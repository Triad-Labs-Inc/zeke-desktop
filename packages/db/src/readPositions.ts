import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { and, type AnyColumn, eq, exists, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ChannelAccess } from "./channels.ts";
import { latestSequenceOf } from "./latestSequence.ts";
import {
  channelMembers,
  isMainListRow,
  isNotDeleted,
  messages,
  workspaceMembers,
} from "./schema.ts";
import { activeMember, WorkspaceRoleNotAllowed } from "./workspaces.ts";

/**
 * Read positions: how far each person has read each channel they are in,
 * `channel_members.last_read_sequence`. A channel is unread for someone when
 * it has a written message past their position that someone else wrote.
 *
 * Unread is worked out when it is listed (`listChannelSequences` in
 * `messages.ts`), never kept up to date on a send: sending a message adds
 * no statement, no write and no round trip for anyone's read position.
 * Marking read ({@link markChannelRead}) moves a position
 * forward only, and never past the channel's latest sequence.
 *
 * Where a new row starts (see `channel_members` in `schema.ts`):
 *
 * - joining, being added to, or being put in "general": the channel's
 *   latest sequence at that moment (`latestSequenceOf`), read
 *   in the insert's own statement, so history from before is not new;
 * - creating a channel or a workspace: 0, which is the new channel's latest
 *   sequence;
 * - a conversation: 0, as everything in it is addressed to its people;
 *   when adding people copies a history, the last copied sequence.
 *
 * The count's `limit` bounds the rows that match, not the rows it walks
 * past: the person's own messages and history lines past their position
 * are read and skipped. A position that never moves would make that walk
 * the channel's whole history (the notes space, where nothing anyone else
 * writes ever counts). The desktop app keeps it short: it marks the
 * channel on screen read once its position trails what it has counted by
 * `markTrailingAfter` (`unreadLists.ts`), even with nothing unread. The
 * send path stays free of read positions.
 */

/**
 * How many messages of the channel are unread for the person whose
 * `channel_members` row the outer query reads, at most `unreadCountCap`:
 * the main-list rows (so a plain reply in a thread does not count, and
 * `messages_main_list_idx` serves it) that are written messages (a
 * history line does not count) and not deleted (no tombstone counts, not
 * even "This message was deleted.") with a sequence past their read
 * position, written by someone else. Tombstones are walked past, like the
 * person's own messages. A message whose author's account is gone (a null
 * author) counts as someone else's. A message the Slack history copy
 * wrote (`copied_from_slack`) never counts: history is never unread. The
 * `limit` keeps the count small however far behind the person is; copied
 * rows past the position are walked past, as tombstones are (someone
 * behind the band when a channel was linked walks its copied rows once,
 * until the desktop app marks the channel read).
 */
export const unreadCountOf = (row: {
  readonly workspaceId: AnyColumn;
  readonly channelId: AnyColumn;
  readonly userId: AnyColumn;
  readonly lastReadSequence: AnyColumn;
}) =>
  sql<number>`(select count(*) from (
    select 1 from ${messages}
    where ${messages.workspaceId} = ${row.workspaceId}
      and ${messages.channelId} = ${row.channelId}
      and ${isMainListRow}
      and ${messages.sequence} > ${row.lastReadSequence}
      and ${messages.kind} = 'text'
      and ${isNotDeleted}
      and not ${messages.copiedFromSlack}
      and ${messages.authorUserId} is distinct from ${row.userId}
    limit ${sql.raw(String(unreadCountCap))}
  ) as unread)`.mapWith(Number);

/**
 * Moves the person's read position in the channel `access` names forward to
 * `sequence`, in one statement, and answers the position stored: it never
 * moves back (an older mark from another computer changes nothing) and
 * never past the channel's latest sequence (a mark ahead of the channel is
 * cut down to it), so a later message is never taken for read.
 *
 * Only someone in the channel has a read position: someone who only sees a
 * public channel, or who left it, fails with {@link WorkspaceRoleNotAllowed},
 * the tag every refused channel action uses. The statement re-checks that
 * the person's member row is still active, so someone removed, or a guest
 * whose end date passed, since `access` was read fails the same way. It
 * locks only the person's own `channel_members` row, which no other write
 * locks before a member row (the lock order in `workspaces.ts`).
 *
 * `sequence` must be a whole number of 0 or more, which the server checks
 * first; another value is a defect here.
 */
export const markChannelRead = (
  access: ChannelAccess,
  sequence: number,
): Effect.Effect<number, WorkspaceRoleNotAllowed | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(sequence) || sequence < 0) {
      return yield* Effect.die(new Error("A read position must be a whole number of 0 or more."));
    }
    if (!access.isInChannel) {
      return yield* new WorkspaceRoleNotAllowed();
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
      .update(channelMembers)
      .set({
        lastReadSequence: sql`greatest(${channelMembers.lastReadSequence}, least(${sequence}::bigint, ${latestSequenceOf(access.workspaceId, access.channelId)}))`,
      })
      .where(
        and(
          eq(channelMembers.workspaceId, access.workspaceId),
          eq(channelMembers.channelId, access.channelId),
          eq(channelMembers.userId, access.userId),
          isStillMember,
        ),
      )
      .returning({ lastReadSequence: channelMembers.lastReadSequence })
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    return row.lastReadSequence;
  }).pipe(Effect.withSpan("markChannelRead"));
