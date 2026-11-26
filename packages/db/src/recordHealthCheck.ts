import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, DatabaseError } from "./Database.ts";
import { healthChecks } from "./schema.ts";

/**
 * Records that `service` reached the database, and returns the time the
 * database stored.
 *
 * One statement writes and reads back: it upserts the service's row in
 * `health_checks` and returns it, so success proves both work.
 */
export const recordHealthCheck = Effect.fn("recordHealthCheck")(function* (service: string) {
  const { drizzle } = yield* Database;
  const rows = yield* drizzle
    .insert(healthChecks)
    .values({ service, checkedAt: sql`now()` })
    .onConflictDoUpdate({ target: healthChecks.service, set: { checkedAt: sql`now()` } })
    .returning({ checkedAt: healthChecks.checkedAt })
    .pipe(Effect.mapError((cause) => new DatabaseError({ cause })));
  const row = rows[0];
  if (row === undefined) {
    // An upsert with RETURNING always returns its row.
    return yield* new DatabaseError({ cause: new Error("The upsert returned no row") });
  }
  return row.checkedAt;
});
