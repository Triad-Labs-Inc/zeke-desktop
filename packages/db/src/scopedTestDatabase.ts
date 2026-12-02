// @effect-diagnostics unstableApiUsage:off
// The same `@effect/sql-pg` client `makeDatabase` builds through Alchemy,
// which Effect marks unstable.

import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { Effect, Redacted } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { databaseOver } from "./Database.ts";
import { refuseDevelopmentDatabase } from "./localTestDatabase.ts";

/**
 * A `Database` over one pool that stays open for the caller's scope. For
 * tests only: exported through `@zeke/db/testing`.
 *
 * `makeDatabase`'s client opens its pool once per scope, which is once per
 * request in the Worker, as it must be. A route test runs every request of
 * the test through it, so each request opened a new Postgres connection: a
 * backend fork and a SCRAM handshake, thousands of times per run, which
 * cost Postgres as much CPU as the tests themselves. This one keeps the
 * same Drizzle client and settings over a single `@effect/sql-pg` pool.
 */
export const makeScopedDatabaseForTests = (url: string) =>
  Effect.gen(function* () {
    const client = yield* PgClient.make({
      url: Redacted.make(refuseDevelopmentDatabase(url)),
      prepare: false,
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));
    const drizzle = yield* PgDrizzle.makeWithDefaults().pipe(
      Effect.provideService(PgClient.PgClient, client),
    );
    return databaseOver(drizzle);
  });
