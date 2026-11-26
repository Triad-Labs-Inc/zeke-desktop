import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Duration, Effect } from "effect";
import { DatabaseHealth } from "../DatabaseHealth.ts";
import { healthChecks } from "./schema.ts";

/**
 * A slow database is reported as unreachable rather than holding the health
 * request open. Connecting has its own, shorter limit in the driver.
 */
const checkTimeout = Duration.seconds(10);

/**
 * The health check for a Postgres database reached through Drizzle.
 *
 * One statement writes and reads back: it upserts the server's row in
 * `health_checks` and returns it. Any failure becomes `unreachable`; the
 * error goes to the log, never into the response.
 */
export const makeDrizzleDatabaseHealth = (db: EffectPgDatabase): DatabaseHealth["Service"] => ({
  // Built inside `Effect.gen` so every check runs a fresh statement.
  check: Effect.gen(function* () {
    yield* db
      .insert(healthChecks)
      .values({ service: "server", checkedAt: sql`now()` })
      .onConflictDoUpdate({ target: healthChecks.service, set: { checkedAt: sql`now()` } })
      .returning();
    return "ok" as const;
  }).pipe(
    Effect.timeout(checkTimeout),
    Effect.catch((error) =>
      Effect.logWarning("The database health check failed", error).pipe(
        Effect.as("unreachable" as const),
      ),
    ),
  ),
});
