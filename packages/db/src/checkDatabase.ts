import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { healthChecks } from "./schema.ts";

/**
 * Checks that the database answers and that its migrations are applied, and
 * writes nothing.
 *
 * It reads at most one row of `health_checks`, a table the migrations
 * create: an empty result still succeeds, and a missing table fails with a
 * `query` {@link DatabaseError}. Reading keeps concurrent health probes from
 * contending on a row.
 */
export const checkDatabase: Effect.Effect<void, DatabaseError, Database> = Effect.gen(function* () {
  const drizzle = drizzleOf(yield* Database);
  yield* drizzle
    .select({ service: healthChecks.service })
    .from(healthChecks)
    .limit(1)
    .pipe(Effect.mapError(toDatabaseError));
}).pipe(Effect.withSpan("checkDatabase"));
