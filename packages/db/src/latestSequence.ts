import { type AnyColumn, sql } from "drizzle-orm";
import { isChangedRow, messages } from "./schema.ts";

/**
 * The latest sequence of one channel: 0 when it has no entry yet. Its
 * `workspaceId` and `channelId` are columns of an outer query (a
 * correlated subquery), or plain ids as an insert's or an update's
 * values. Read from the end of the `(channel_id, sequence)` unique index,
 * one row.
 *
 * Its own module, importing only the schema, since the channel writes in
 * `workspaces.ts` and `channels.ts`, the lists in `conversationLists.ts`
 * and `messages.ts`, and `readPositions.ts` all use it.
 */
export const latestSequenceOf = (workspaceId: AnyColumn | string, channelId: AnyColumn | string) =>
  sql<number>`coalesce((
    select max(${messages.sequence}) from ${messages}
    where ${messages.workspaceId} = ${workspaceId}
      and ${messages.channelId} = ${channelId}
  ), 0)`.mapWith(Number);

/**
 * The latest change to an existing message of one channel (see `change` on
 * `messages` in `schema.ts`): 0 when none of its messages has changed yet.
 * Called like {@link latestSequenceOf}, and read from the end of the
 * partial `messages_channel_id_change_idx`, one row: its condition is
 * repeated word for word (`isChangedRow`) so the index serves it.
 */
export const latestChangeOf = (workspaceId: AnyColumn | string, channelId: AnyColumn | string) =>
  sql<number>`coalesce((
    select max(${messages.change}) from ${messages}
    where ${messages.workspaceId} = ${workspaceId}
      and ${messages.channelId} = ${channelId}
      and ${isChangedRow}
  ), 0)`.mapWith(Number);

/**
 * The largest position of one channel's messages (`messagePositions.ts`):
 * 0 when it has none. Called like {@link latestSequenceOf}, and read from
 * the end of `messages_channel_id_position_key`, one row. Zeke's rows
 * take positions under the channel's lock, rising, so every Zeke row at or
 * below it was committed when it is read; a copied row can still land
 * below it later (its notice says so, `copied`).
 *
 * Answered as text, so the caller checks it is one JavaScript holds
 * exactly (`checkedPosition`) before it becomes a number. The writers'
 * probe is the same one (`largestPositionStatement` in
 * `messagePositions.ts`), as a statement of its own.
 */
export const latestPositionOf = (workspaceId: AnyColumn | string, channelId: AnyColumn | string) =>
  sql<string>`coalesce((
    select max(${messages.position}) from ${messages}
    where ${messages.workspaceId} = ${workspaceId}
      and ${messages.channelId} = ${channelId}
  ), 0)::text`;
