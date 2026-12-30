import { type AnyColumn, type SQL, sql } from "drizzle-orm";
import { isChangedRow, messages } from "./schema.ts";

/**
 * The largest `column` of one channel's messages, null for none: one row
 * from the end of the `(channel_id, column)` index. `condition` repeats a
 * partial index's condition word for word.
 *
 * The workspace is checked on the row found, outside the one-row read, and
 * must stay there. Beside the channel's condition (as `max` had it, or an
 * `order by ... limit 1`) Postgres takes the two as independent, expects
 * about one row, sees no gain in stopping at the first, and reads the
 * channel's whole history. The check loses no row: `messages_channel_fkey`
 * holds every message to its channel's workspace.
 */
const largestInChannel = (
  column: AnyColumn,
  workspaceId: AnyColumn | string,
  channelId: AnyColumn | string,
  condition?: SQL,
) =>
  sql`(
    select latest.value from (
      select ${messages.workspaceId} as workspace_id, ${column} as value from ${messages}
      where ${messages.channelId} = ${channelId}${condition === undefined ? sql`` : sql` and ${condition}`}
      order by ${column} desc
      limit 1
    ) as latest
    where latest.workspace_id = ${workspaceId}
  )`;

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
  sql<number>`coalesce(${largestInChannel(messages.sequence, workspaceId, channelId)}, 0)`.mapWith(
    Number,
  );

/**
 * The latest change to an existing message of one channel (see `change` on
 * `messages` in `schema.ts`): 0 when none of its messages has changed yet.
 * Called like {@link latestSequenceOf}, and read from the end of the
 * partial `messages_channel_id_change_idx`, one row: its condition is
 * repeated word for word (`isChangedRow`) so the index serves it.
 */
export const latestChangeOf = (workspaceId: AnyColumn | string, channelId: AnyColumn | string) =>
  sql<number>`coalesce(${largestInChannel(messages.change, workspaceId, channelId, isChangedRow)}, 0)`.mapWith(
    Number,
  );

/**
 * The largest position of one channel's messages (`messagePositions.ts`):
 * 0 when it has none. Called like {@link latestSequenceOf}, and read from
 * the end of `messages_channel_id_position_key`, one row. Zeke's rows
 * take positions under the channel's lock, rising, so every Zeke row at or
 * below it was committed when it is read; a copied row can still land
 * below it later (its notice says so, `copied`).
 *
 * Answered as text, so the caller checks it is one JavaScript holds
 * exactly (`checkedPosition`) before it becomes a number. The writers in
 * `messagePositions.ts` read it too.
 */
export const latestPositionOf = (workspaceId: AnyColumn | string, channelId: AnyColumn | string) =>
  sql<string>`coalesce(${largestInChannel(messages.position, workspaceId, channelId)}, 0)::text`;
