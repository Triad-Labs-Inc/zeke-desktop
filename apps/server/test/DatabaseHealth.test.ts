import { assert, describe, it } from "@effect/vitest";
import { makeDatabase } from "@zeke/db";
import { refuseDevelopmentDatabase, testDatabase, testDatabaseUrl } from "@zeke/db/testing";
import { Effect, Logger, Redacted } from "effect";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";

/**
 * `DatabaseHealth.fromDatabase` against the test database of the real local
 * Postgres, so these tests fail when it is down. Start it first:
 * `pnpm db:up`. They run on the real clock (`it.live`).
 */

/**
 * Runs one health check against the database at `url`, and returns its
 * status with every log line it wrote, each as JSON with its cause.
 */
const checkDatabaseAt = (url: string) =>
  Effect.gen(function* () {
    const logLines: Array<string> = [];
    const collectLogs = Logger.make((options) => {
      logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
    });
    const database = yield* makeDatabase(
      Effect.succeed(Redacted.make(refuseDevelopmentDatabase(url))),
    );
    const status = yield* DatabaseHealth.fromDatabase(database).check.pipe(
      Effect.provide(Logger.layer([collectLogs])),
    );
    return { status, logLines };
  }).pipe(Effect.scoped);

describe("DatabaseHealth.fromDatabase", () => {
  it.live(
    "reports ok when the database answers",
    () =>
      Effect.gen(function* () {
        const { status, logLines } = yield* checkDatabaseAt(testDatabaseUrl);
        assert.strictEqual(status, "ok");
        assert.deepStrictEqual(logLines, []);
      }),
    10_000,
  );

  it.live(
    "reports unreachable, without failing, when nothing listens",
    () =>
      Effect.gen(function* () {
        // Port 1 on this machine refuses connections.
        const closedPortUrl = testDatabaseUrl.replace(`:${testDatabase.port}/`, ":1/");
        const { status, logLines } = yield* checkDatabaseAt(closedPortUrl);
        assert.strictEqual(status, "unreachable");

        // One line with the category, and nothing from the query or the
        // connection string.
        assert.strictEqual(logLines.length, 1);
        const logLine = logLines[0] ?? "";
        assert.include(logLine, "The database health check failed: connection failed");
        assert.notInclude(logLine.toLowerCase(), "select");
        assert.notInclude(logLine, "health_checks");
        assert.notInclude(logLine, testDatabase.password);
      }),
    10_000,
  );

  it.effect("keeps the Drizzle client out of reach of code outside @zeke/db", () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase(Effect.succeed(Redacted.make(testDatabaseUrl)));
      // @ts-expect-error The Database handle has no `drizzle` property to read.
      assert.isUndefined(database.drizzle);
      // Nothing to find at runtime either: no own keys, strings or symbols.
      assert.deepStrictEqual(Reflect.ownKeys(database), []);
      // Its prototype holds only the constructor.
      assert.deepStrictEqual(Reflect.ownKeys(Reflect.getPrototypeOf(database) ?? {}), [
        "constructor",
      ]);
    }),
  );
});
