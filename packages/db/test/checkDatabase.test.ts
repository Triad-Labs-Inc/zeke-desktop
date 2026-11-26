import { assert, describe, it } from "@effect/vitest";
import { eq, sql } from "drizzle-orm";
import { Effect, Redacted } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  checkDatabase,
  Database,
  DatabaseError,
  localDatabase,
  localDatabaseUrl,
  makeDatabase,
} from "../src/index.ts";
import { healthChecks } from "../src/schema.ts";

/**
 * These tests use the real local Postgres, so they fail when it is down. Start
 * it and apply the migrations first: `pnpm db:up && pnpm db:migrate`. CI runs
 * the same Postgres as a service. They run on the real clock (`it.live`).
 */

/** Port 1 on this machine refuses connections. */
const closedPortUrl = localDatabaseUrl.replace(`:${localDatabase.port}/`, ":1/");

/**
 * The local database, but looking for tables in a schema that does not
 * exist, so `health_checks` is missing as if the migrations never ran.
 */
const missingTablesUrl = `${localDatabaseUrl}&options=${encodeURIComponent("-c search_path=zeke_missing")}`;

/** Builds the database at `url` and provides it to `effect`. */
const atDatabase = <A, E>(url: string, effect: Effect.Effect<A, E, Database>) =>
  Effect.gen(function* () {
    const database = yield* makeDatabase(Effect.succeed(Redacted.make(url)));
    return yield* effect.pipe(Effect.provideService(Database, database));
    // The connection pool belongs to this scope and closes with it.
  }).pipe(Effect.scoped);

describe("checkDatabase", () => {
  it.live(
    "succeeds when the database answers and the migrations are applied",
    () => atDatabase(localDatabaseUrl, checkDatabase),
    10_000,
  );

  it.live(
    "fails with a connection DatabaseError when nothing listens",
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(atDatabase(closedPortUrl, checkDatabase));
        assert.instanceOf(error, DatabaseError);
        assert.strictEqual(error.reason, "connection");
      }),
    10_000,
  );

  it.live(
    "fails with a query DatabaseError when the table is missing",
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(atDatabase(missingTablesUrl, checkDatabase));
        assert.instanceOf(error, DatabaseError);
        assert.strictEqual(error.reason, "query");
      }),
    10_000,
  );
});

describe("health_checks", () => {
  it.live(
    "stores a write and reads it back",
    () =>
      atDatabase(
        localDatabaseUrl,
        Effect.gen(function* () {
          const drizzle = drizzleOf(yield* Database);
          const service = "db-test";
          const oldTime = new Date("2000-01-01T00:00:00Z");

          // Start from a known old value, whether or not the row exists.
          yield* drizzle
            .insert(healthChecks)
            .values({ service, checkedAt: oldTime })
            .onConflictDoUpdate({ target: healthChecks.service, set: { checkedAt: oldTime } });

          // An upsert of an existing row must change it, not leave it as it was.
          yield* drizzle
            .insert(healthChecks)
            .values({ service, checkedAt: sql`now()` })
            .onConflictDoUpdate({ target: healthChecks.service, set: { checkedAt: sql`now()` } });

          const rows = yield* drizzle
            .select({ checkedAt: healthChecks.checkedAt })
            .from(healthChecks)
            .where(eq(healthChecks.service, service));
          assert.strictEqual(rows.length, 1);
          assert.isAbove(rows[0]!.checkedAt.getTime(), Date.now() - 60_000);
        }),
      ),
    10_000,
  );
});
