import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import { assert, describe, it } from "@effect/vitest";
import { eq, sql } from "drizzle-orm";
import { Effect, Redacted } from "effect";
import { makeDrizzleDatabaseHealth } from "../src/db/drizzleDatabaseHealth.ts";
import { localDatabase, localDatabaseUrl } from "../src/db/localDatabase.ts";
import { healthChecks } from "../src/db/schema.ts";

/**
 * These tests use the real local Postgres. Start it and apply the migrations
 * first: `pnpm db:up && pnpm db:migrate`. CI runs the same Postgres as a
 * service. They run on the real clock (`it.live`), so the driver's connect
 * limit and the check's timeout are real.
 */

/** Drizzle over the same helper the Worker uses, with a short connect limit. */
const openDatabase = (url: string) =>
  Drizzle.Postgres(Effect.succeed(Redacted.make(url)), {
    client: { prepare: false, connectTimeout: "2 seconds" },
  });

describe("makeDrizzleDatabaseHealth", () => {
  it.live(
    "writes the server's health_checks row and reports ok",
    () =>
      Effect.gen(function* () {
        const db = yield* openDatabase(localDatabaseUrl);
        const yearAgo = sql`now() - interval '1 year'`;
        // Start from an old timestamp, so the check must move it forward.
        yield* db
          .insert(healthChecks)
          .values({ service: "server", checkedAt: yearAgo })
          .onConflictDoUpdate({ target: healthChecks.service, set: { checkedAt: yearAgo } });

        const status = yield* makeDrizzleDatabaseHealth(db).check;
        assert.strictEqual(status, "ok");

        const rows = yield* db
          .select()
          .from(healthChecks)
          .where(eq(healthChecks.service, "server"));
        assert.strictEqual(rows.length, 1);
        const checkedAt = rows[0]?.checkedAt.getTime() ?? 0;
        assert.isAbove(checkedAt, Date.now() - 60_000);
      }).pipe(Effect.scoped),
    10_000,
  );

  it.live(
    "reports unreachable, without failing, when nothing listens",
    () =>
      Effect.gen(function* () {
        // Port 1 on this machine refuses connections.
        const closedPortUrl = localDatabaseUrl.replace(`:${localDatabase.port}/`, ":1/");
        const db = yield* openDatabase(closedPortUrl);

        const status = yield* makeDrizzleDatabaseHealth(db).check;
        assert.strictEqual(status, "unreachable");
      }).pipe(Effect.scoped),
    10_000,
  );
});
