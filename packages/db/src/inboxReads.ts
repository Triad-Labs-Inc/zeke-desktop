import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { ChannelAccess, NoChannelAccess } from "./channels.ts";
import { isInboxReminder, isUnreadReminder, savedReminderJoins } from "./inboxSavedReminders.ts";
import { checkCanRead } from "./messageRows.ts";
import {
  inboxItemReads,
  inboxReads,
  messageMentions,
  messages,
  savedItems,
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
 * - a saved reminder: the saved item's `reminder_read_at`, so the next
 *   time its reminder fires it is unread again;
 * - "Mark all as read": the workspace's `inbox_reads` time, Postgres'
 *   `now()`, never moved back. It writes nothing per item, except for the
 *   few unread saved reminders, and later activity is unread again. The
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
 * reaction item), not a thread parent (a thread), or not saved with a
 * reminder that has fired (a saved reminder). One error for all.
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
      readonly kind: "saved_reminder";
      readonly messageId: string;
      /** When the reminder the person saw fired, to the millisecond; the last one when left out. */
      readonly remindedAt?: Date | undefined;
    }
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
 * Marks the person's saved reminder of `messageId` read, if it still is the
 * one they saw (`remindedAt`): one that fired since stays unread. Answers
 * its message's id, or no row when it is no item of theirs there.
 */
const markReminderRead = (
  access: ChannelAccess,
  messageId: string,
  remindedAt: Date | undefined,
) => sql`
  update ${savedItems} as marked set reminder_read_at = case
      when ${remindedAt === undefined}::boolean
        or date_trunc('milliseconds', marked.reminded_at) = ${remindedAt?.toISOString() ?? null}::timestamptz
      then marked.reminded_at
      else marked.reminder_read_at end
  where marked.workspace_id = ${access.workspaceId}::uuid
    and marked.user_id = ${access.userId}
    and marked.channel_id = ${access.channelId}::uuid
    and marked.message_id = ${messageId}::uuid
    and exists (
      select 1 from ${savedItems} as reminder
      ${savedReminderJoins}
      where reminder.id = marked.id and ${isInboxReminder}
    )
  returning marked.message_id`;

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
        item.kind === "saved_reminder"
          ? markReminderRead(access, item.messageId, item.remindedAt)
          : sql`insert into ${inboxItemReads}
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
 *
 * The saved reminders this statement sees unread are marked one by one: one
 * that fires beside it stays unread. A row locked meanwhile is skipped:
 * whoever holds it is taking the reminder out of the Inbox (or reading it
 * too), so nothing is left unread by it. Waiting would deadlock with the
 * deletes that cascade here, which lock the person's `workspace_members`,
 * `inbox_reads` and `saved_items` rows in an order of their own.
 */
export const markAllInboxRead = (
  member: WorkspaceMember,
): Effect.Effect<{ readonly markedAllReadAt: Date }, InboxMemberGone | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly marked_all_read_at: string }>(
        sql`with unread as (
            select reminder.id from ${savedItems} as reminder
            ${savedReminderJoins}
            where reminder.workspace_id = ${member.workspaceId}::uuid
              and reminder.user_id = ${member.userId}
              and ${isInboxReminder} and ${isUnreadReminder}
            for update of reminder skip locked
          ), marked_reminders as (
            update ${savedItems} as marked set reminder_read_at = marked.reminded_at
            from unread where marked.id = unread.id
          )
          insert into ${inboxReads} (workspace_id, user_id, marked_all_read_at)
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
