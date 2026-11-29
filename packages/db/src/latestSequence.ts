import { type AnyColumn, sql } from "drizzle-orm";
import { messages } from "./schema.ts";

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
