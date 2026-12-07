import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { channels } from "./schema.ts";

/**
 * Sets a channel's `archived_at` (`null`: active again), with nothing else
 * written. For tests only (`testing.ts` exports it): nothing in shipped
 * code archives a channel yet. The table still refuses "general" and a
 * conversation.
 */
export const setChannelArchivedForTests = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly archivedAt: Date | null;
}): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(channels)
      .set({ archivedAt: input.archivedAt })
      .where(and(eq(channels.workspaceId, input.workspaceId), eq(channels.id, input.channelId)))
      .pipe(Effect.mapError(toDatabaseError));
  });
