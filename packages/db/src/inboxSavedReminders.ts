import { sql } from "drizzle-orm";
import { savedItems } from "./schema.ts";
import { savedItemReach } from "./savedItems.ts";
import type { WorkspaceMember } from "./workspaces.ts";

/**
 * The Inbox's saved reminder items (`inbox.ts`, `inboxBranches.ts`): a
 * message the person saved whose reminder has fired, until they complete,
 * archive or remove it or set a new reminder (`savedItems.ts`). Who sees
 * one is `savedItemReach`'s rule, as in the list of saved messages.
 *
 * An item is read once its `reminder_read_at` is the `reminded_at` it
 * shows, never by comparing times with "Mark all as read": a reminder is
 * stamped when its claim starts and seen only once that commits, so one
 * firing beside a mark can have the earlier time without anyone having
 * seen it. Marking (`inboxReads.ts`) stores the `reminded_at` it saw.
 */

const reach = savedItemReach({
  item: "reminder",
  message: "reminded_message",
  place: "reminded_place",
  kept: "reminded_kept",
  own: "reminded_own",
  member: "reminded_member",
});

/** What a reminder's reach reads, for a statement over `saved_items as reminder`. */
export const savedReminderJoins = reach.joins;

/** Whether the `saved_items` row `reminder` is an Inbox item: fired, still to do, and in reach. */
export const isInboxReminder = sql`(reminder.status = 'in_progress'
  and reminder.reminded_at is not null
  and ${reach.readable})`;

/** Whether `reminder` fired since the person last read it. */
export const isUnreadReminder = sql`(reminder.reminder_read_at is distinct from reminder.reminded_at)`;

/**
 * What a saved reminder item of the page (`page`, whose message is `msg`)
 * shows besides its message, as `reminder_item`: the saved item's id, and
 * a doc card's event. `null` columns on any other kind of item.
 */
export const savedReminderItemJoin = (member: WorkspaceMember) => sql`left join lateral (
    select reminder.id as saved_item_id,
      case when msg.kind = 'doc-shared' then msg.event end as saved_doc_card
    from ${savedItems} as reminder
    where page.kind = 'saved_reminder' and reminder.message_id = page.id
      and reminder.workspace_id = ${member.workspaceId}::uuid
      and reminder.user_id = ${member.userId}
  ) as reminder_item on true`;
