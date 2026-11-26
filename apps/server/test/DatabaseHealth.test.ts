import { assert, describe, it } from "@effect/vitest";
import { localDatabase, localDatabaseUrl, makeDatabase } from "@zeke/db";
import { Effect, Redacted } from "effect";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";

/**
 * `DatabaseHealth.fromDatabase` against the real local Postgres, so these
 * tests fail when it is down. Start it and apply the migrations first:
 * `pnpm db:up && pnpm db:migrate`. They run on the real clock (`it.live`).
 */

/** Runs one health check against the database at `url`. */
const checkDatabaseAt = (url: string) =>
  Effect.gen(function* () {
    const database = yield* makeDatabase(Effect.succeed(Redacted.make(url)));
    return yield* DatabaseHealth.fromDatabase(database).check;
  }).pipe(Effect.scoped);

describe("DatabaseHealth.fromDatabase", () => {
  it.live(
    "reports ok when the database answers",
    () =>
      Effect.gen(function* () {
        const status = yield* checkDatabaseAt(localDatabaseUrl);
        assert.strictEqual(status, "ok");
      }),
    10_000,
  );

  it.live(
    "reports unreachable, without failing, when nothing listens",
    () =>
      Effect.gen(function* () {
        // Port 1 on this machine refuses connections.
        const closedPortUrl = localDatabaseUrl.replace(`:${localDatabase.port}/`, ":1/");
        const status = yield* checkDatabaseAt(closedPortUrl);
        assert.strictEqual(status, "unreachable");
      }),
    10_000,
  );
});
