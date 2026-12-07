import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ChannelAccess, NoChannelAccess } from "./channels.ts";
import { checkCanRead } from "./messageRows.ts";
import {
  inboxItemReads,
  inboxReads,
  messageMentions,
  messages,
  workspaceMembers,
} from "./schema.ts";
import { markThreadRead, type ThreadSeen } from "./threadReads.ts";
import { activeMember, uuidShape, type WorkspaceMember } from "./workspaces.ts";

/**
 * Marking Inbox items read (`inbox.ts` says what read means). Each writes
 * the person's own rows only, in one statement, and re-checks that their
 * member row is still active:
 *
 * - a mention: its `inbox_item_reads` row (`mention`);
 * - a reaction item: its `inbox_item_reads` row (`reaction`), read up to
 *   Postgres' time now, so a later reaction is unread again. Never a read
 *   position: a reaction never counts as unread anywhere else;
 * - a thread: the person's seen position in it, as opening it does
 *   (`markThreadRead`), so the Threads view clears too;
 * - "Mark all as read": the workspace's `inbox_reads` time, Postgres'
 *   `now()`, never moved back. It writes nothing per item, so it costs one
 *   row whatever the Inbox holds, and later activity is unread again. The
 *   Threads view keeps its own "New" until the threads are opened.
 *
 * Each takes only the person's own row locks (and the key-share locks of
 * its foreign keys), so none waits on a send, a reaction or another
 * person.
 */

/**
 * The item is not one of the person's in this channel: an id that is not
 * a uuid, not a message of the channel, deleted, a history line, a
 * message that does not mention them (a mention), not theirs (a
 * reaction item), or not a thread parent (a thread). One error for all.
 */
export class InboxItemNotFound extends Schema.TaggedError<
  InboxItemNotFound,
  { readonly brand: unique symbol }
>()("InboxItemNotFound", {}) {}

/** The person's member row is no longer active (removed, or their guest access ended). */
export class InboxMemberGone extends Schema.TaggedError<
  InboxMemberGone,
  { readonly brand: unique symbol }
>()("InboxMemberGone", {}) {}

/** What {@link markInboxItemRead} marks. */
export type InboxItemToRead =
  | { readonly kind: "mention" | "reaction"; readonly messageId: string }
  | {
      readonly kind: "thread";
      readonly messageId: string;
      /** The last reply the person saw; the thread's last reply when left out. */
      readonly lastReplySequence?: number | undefined;
    };

/** What {@link markInboxItemRead} answers: the message's id as stored, and a thread's seen position. */
export interface InboxItemMarked {
  readonly messageId: string;
  /** For a thread: what `markThreadRead` stored; `undefined` for any other kind. */
  readonly thread: ThreadSeen | undefined;
}

/** Whether the person's member row of `access` is still active, in the statement. */
const stillMember = (workspaceId: string, userId: string) => sql`exists (
  select 1 from ${workspaceMembers}
  where ${workspaceMembers.workspaceId} = ${workspaceId}::uuid
    and ${workspaceMembers.userId} = ${userId}
    and ${activeMember}
)`;

/**
 * Marks one Inbox item read for the person, in the channel `access` names.
 * Whoever can read the channel may (`canReadChannel`, else
 * {@link NoChannelAccess}). An item that is not theirs here fails with
 * {@link InboxItemNotFound}. Marking twice stores the same.
 *
 * A thread's `lastReplySequence` must be a whole number of 0 or more,
 * which the server checks first; another value is a defect here.
 */
export const markInboxItemRead = (
  access: ChannelAccess,
  item: InboxItemToRead,
): Effect.Effect<InboxItemMarked, NoChannelAccess | InboxItemNotFound | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* checkCanRead(access);
    if (!uuidShape.test(item.messageId)) {
      return yield* new InboxItemNotFound();
    }
    if (item.kind === "thread") {
      const seen = yield* markThreadRead(access, {
        parentMessageId: item.messageId,
        sequence: item.lastReplySequence ?? Number.MAX_SAFE_INTEGER,
      }).pipe(Effect.catchTag("ParentMessageNotFound", () => Effect.fail(new InboxItemNotFound())));
      return { messageId: seen.parentMessageId, thread: seen };
    }
    const isTheirs =
      item.kind === "mention"
        ? sql`exists (
            select 1 from ${messageMentions}
            where ${messageMentions.messageId} = ${messages.id}
              and ${messageMentions.userId} = ${access.userId}
          )`
        : sql`${messages.authorUserId} = ${access.userId}`;
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly message_id: string }>(
        sql`insert into ${inboxItemReads}
            (workspace_id, channel_id, message_id, user_id, kind, read_at)
          select ${messages.workspaceId}, ${messages.channelId}, ${messages.id},
            ${access.userId}, ${item.kind}, now()
          from ${messages}
          where ${messages.id} = ${item.messageId}::uuid
            and ${messages.channelId} = ${access.channelId}::uuid
            and ${messages.workspaceId} = ${access.workspaceId}::uuid
            and ${messages.deletedAt} is null
            and ${messages.kind} = 'text'
            and ${isTheirs}
            and ${stillMember(access.workspaceId, access.userId)}
          on conflict (message_id, user_id, kind) do update
            set read_at = greatest(${inboxItemReads.readAt}, excluded.read_at)
          returning message_id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new InboxItemNotFound();
    }
    return { messageId: row.message_id, thread: undefined };
  }).pipe(Effect.withSpan("markInboxItemRead"));

/**
 * "Mark all as read" in `member`'s Inbox: stores Postgres' time now as
 * their workspace's mark (never moving an earlier mark later than a later
 * one), so every item with activity until then reads as read, and answers
 * the mark as stored, to the microsecond. A member row no longer active
 * writes nothing and fails with {@link InboxMemberGone}.
 */
export const markAllInboxRead = (
  member: WorkspaceMember,
): Effect.Effect<{ readonly markedAllReadAt: Date }, InboxMemberGone | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly marked_all_read_at: string }>(
        sql`insert into ${inboxReads} (workspace_id, user_id, marked_all_read_at)
          select ${member.workspaceId}::uuid, ${member.userId}, now()
          where ${stillMember(member.workspaceId, member.userId)}
          on conflict (workspace_id, user_id) do update
            set marked_all_read_at = greatest(${inboxReads.markedAllReadAt}, excluded.marked_all_read_at)
          returning to_char(marked_all_read_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
            as marked_all_read_at`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new InboxMemberGone();
    }
    return { markedAllReadAt: new Date(row.marked_all_read_at) };
  }).pipe(Effect.withSpan("markAllInboxRead"));
