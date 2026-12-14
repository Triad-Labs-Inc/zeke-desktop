import { assert, describe, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { checkDatabase, Database, DatabaseError, makeDatabase } from "../src/index.ts";
import { refuseDevelopmentDatabase, testDatabase, testDatabaseUrl } from "../src/testing.ts";

/**
 * These tests use the test database of the real local Postgres, so they fail
 * when it is down. Start it first: `pnpm db:up`. CI runs the same Postgres as
 * a service. They run on the real clock (`it.live`).
 */

/** Port 1 on this machine refuses connections. */
const closedPortUrl = testDatabaseUrl.replace(`:${testDatabase.port}/`, ":1/");

/**
 * The test database, but looking for tables in a schema that does not
 * exist, so `health_checks` is missing as if the migrations never ran.
 */
const missingTablesUrl = `${testDatabaseUrl}&options=${encodeURIComponent("-c search_path=zeke_missing")}`;

/** Builds the database at `url` and provides it to `effect`. */
const atDatabase = <A, E>(url: string, effect: Effect.Effect<A, E, Database>) =>
  Effect.gen(function* () {
    const database = yield* makeDatabase(
      Effect.succeed(Redacted.make(refuseDevelopmentDatabase(url))),
    );
    return yield* effect.pipe(Effect.provideService(Database, database));
    // The connection pool belongs to this scope and closes with it.
  }).pipe(Effect.scoped);

describe("checkDatabase", () => {
  it.live(
    "succeeds when the database answers and the migrations are applied",
    () => atDatabase(testDatabaseUrl, checkDatabase),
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
