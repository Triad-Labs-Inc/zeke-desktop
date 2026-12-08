import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Transaction, toDatabaseError } from "./Database.ts";
import { latestChangeOf } from "./latestSequence.ts";
import { channels, messages } from "./schema.ts";

/**
 * The channel lock (step 2 of the lock order in the header of
 * `slackConnections.ts`) and the change stamp, for the writes no member
 * makes (`slackAuthors.ts`, `slackOutbound.ts`, `slackFiles.ts`), which
 * have no `ChannelAccess` for `lockChannel`.
 */

/** Locks a channel's row and answers its visibility, `null` when it is gone. */
export const lockChannelRow = (tx: Transaction, workspaceId: string, channelId: string) =>
  tx
    .select({ visibility: channels.visibility })
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
    .for("update")
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row?.visibility ?? null),
    );

/**
 * Locks several channels' rows in `id` order, the order every write that
 * holds two takes them in, and answers the ids still there.
 */
export const lockChannelRows = (
  tx: Transaction,
  workspaceId: string,
  channelIds: ReadonlyArray<string>,
) =>
  tx
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), inArray(channels.id, [...channelIds])))
    .orderBy(asc(channels.id))
    .for("update")
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => new Set(rows.map((row) => row.id))),
    );

/**
 * Gives message `messageId` the channel's next change, under the channel's
 * lock (taken first), and answers it, `null` for a message no longer there
 * (or, with `onlyShown`, one deleted): the change catch-up of every app
 * reads it again.
 */
export const stampMessage = (
  tx: Transaction,
  place: { readonly workspaceId: string; readonly channelId: string; readonly messageId: string },
  options: { readonly onlyShown: boolean } = { onlyShown: false },
) =>
  tx
    .update(messages)
    .set({ change: sql`${latestChangeOf(place.workspaceId, place.channelId)} + 1` })
    .where(
      and(
        eq(messages.workspaceId, place.workspaceId),
        eq(messages.channelId, place.channelId),
        eq(messages.id, place.messageId),
        options.onlyShown ? isNull(messages.deletedAt) : undefined,
      ),
    )
    .returning({ change: messages.change })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row?.change ?? null),
    );
