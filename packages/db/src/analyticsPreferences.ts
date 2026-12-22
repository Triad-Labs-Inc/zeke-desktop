import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { analyticsPreferences } from "./schema.ts";

/**
 * Whether the server may record product analytics about a person, for every
 * workspace and device of theirs. It belongs to the account, so it takes the
 * person's user id from the session, as `notificationSettings.ts` does.
 */

/** Whether `userId` allows product analytics: yes until they turned it off. */
export const findAnalyticsEnabled = (
  userId: string,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ enabled: analyticsPreferences.enabled })
      .from(analyticsPreferences)
      .where(eq(analyticsPreferences.userId, userId))
      .pipe(Effect.mapError(toDatabaseError));
    return row?.enabled ?? true;
  }).pipe(Effect.withSpan("findAnalyticsEnabled"));

/** Saves the person's choice; of two saves at once the later one stays. */
export const saveAnalyticsEnabled = (
  userId: string,
  enabled: boolean,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .insert(analyticsPreferences)
      .values({ userId, enabled })
      .onConflictDoUpdate({
        target: analyticsPreferences.userId,
        set: { enabled, updatedAt: sql`now()` },
      })
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("saveAnalyticsEnabled"));
