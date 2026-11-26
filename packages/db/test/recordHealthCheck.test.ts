import { assert, describe, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import {
  Database,
  DatabaseError,
  localDatabase,
  localDatabaseUrl,
  makeDatabase,
  recordHealthCheck,
} from "../src/index.ts";

/**
 * These tests use the real local Postgres, so they fail when it is down. Start
 * it and apply the migrations first: `pnpm db:up && pnpm db:migrate`. CI runs
 * the same Postgres as a service. They run on the real clock (`it.live`).
 */

/** Runs `recordHealthCheck` against the database at `url`. */
const recordHealthCheckAt = (url: string, service: string) =>
  Effect.gen(function* () {
    const database = yield* makeDatabase(Effect.succeed(Redacted.make(url)));
    return yield* recordHealthCheck(service).pipe(Effect.provideService(Database, database));
    // The connection pool belongs to this scope and closes with it.
  }).pipe(Effect.scoped);

describe("recordHealthCheck", () => {
  it.live(
    "upserts the service's row and returns the time the database stored",
    () =>
      Effect.gen(function* () {
        const first = yield* recordHealthCheckAt(localDatabaseUrl, "db-test");
        assert.isAbove(first.getTime(), Date.now() - 60_000);

        // The second check updates the same row rather than failing on the
        // primary key.
        const second = yield* recordHealthCheckAt(localDatabaseUrl, "db-test");
        assert.isAtLeast(second.getTime(), first.getTime());
      }),
    10_000,
  );

  it.live(
    "fails with a DatabaseError when nothing listens",
    () =>
      Effect.gen(function* () {
        // Port 1 on this machine refuses connections.
        const closedPortUrl = localDatabaseUrl.replace(`:${localDatabase.port}/`, ":1/");
        const error = yield* Effect.flip(recordHealthCheckAt(closedPortUrl, "db-test"));
        assert.instanceOf(error, DatabaseError);
      }),
    10_000,
  );
});
