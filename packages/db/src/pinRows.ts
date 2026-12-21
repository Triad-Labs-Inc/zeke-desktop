import { sql, type SQL } from "drizzle-orm";
import { channelCutoffOf } from "./messageRetention.ts";
import { messages, pinnedMessages } from "./schema.ts";

/**
 * The parts of a statement that read pins, shared by the pins themselves
 * (`pins.ts`), the channel and conversation lists' `pinnedCount`
 * (`channelReads.ts`, `conversations.ts`) and a page's `pinned` state
 * (`messageRows.ts`). One rule everywhere: a pin is shown only while its
 * message is not deleted and the channel still keeps it ("Keep messages",
 * by Postgres' clock), so a count, a list and the limit always agree.
 */

/**
 * Whether the joined `messages` row (named `message`) is one a pin or a
 * saved item shows: not deleted, and not past `cutoff` (the channel's
 * cutoff now, null when it keeps everything).
 */
export const liveKeptMessage = (message: SQL, cutoff: SQL) =>
  sql`${message}.deleted_at is null and ${message}.created_at >= coalesce(${cutoff}, '-infinity'::timestamptz)`;

/**
 * How many pins channel `channelId` shows now, as a scalar subquery over
 * `pinned_messages_channel_pinned_at_idx` and the messages' primary key:
 * `channelChoice` and `workspaceChoice` are its "Keep messages" choices,
 * as SQL the outer statement reads.
 */
export const shownPinCountOf = (channelId: SQL, channelChoice: SQL, workspaceChoice: SQL) =>
  sql<number>`(
    select count(*)::int from ${pinnedMessages} as counted_pin
    join ${messages} as counted_message
      on counted_message.id = counted_pin.message_id
      and counted_message.channel_id = counted_pin.channel_id
    where counted_pin.channel_id = ${channelId}
      and ${liveKeptMessage(sql`counted_message`, channelCutoffOf(channelChoice, workspaceChoice))}
  )`;
