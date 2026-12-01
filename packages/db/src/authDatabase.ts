import type { Database as AuthDatabase } from "@alchemy.run/better-auth";
import { Drizzle } from "@alchemy.run/better-auth/Drizzle";
import type { RuntimeContext } from "alchemy";
import { drizzle } from "drizzle-orm/node-postgres";
import { Effect, type Layer, Redacted } from "effect";
import { Pool } from "pg";
import { authRelations, authTables } from "./schema.ts";

/**
 * Better Auth's database: the Layer that `BetterAuth` from
 * `@alchemy.run/better-auth` takes its storage from, over the auth tables
 * in `schema.ts` and nothing else.
 *
 * Why it lives here: this package is the only code that talks to Postgres
 * (AGENTS.md design decision 1). Better Auth is Promise-based and its Drizzle
 * adapter needs a plain `pg` client, so it cannot use our Effect client from
 * `makeDatabase`. This function builds that second client inside the
 * package. The tables, the pool and the Drizzle instance are never exported:
 * code outside gets only this opaque Layer, and Better Auth can reach only
 * the four auth tables through it.
 *
 * The pool is opened per request and closed when the request ends, because
 * a Worker's sockets belong to the request that opened them. Alchemy runs
 * the inner effect once per request (and per `Effect.scoped` block in
 * tests), the first time Better Auth is used in it; `acquireRelease` ends
 * the pool when that scope closes. One request needs one connection, so the
 * pool holds at most one.
 *
 * The connection string is an effect for the same reason as in
 * `makeDatabase`: the Worker can read its Hyperdrive connection string only
 * while handling a request.
 */
export const makeAuthDatabase = (
  connectionString: Effect.Effect<Redacted.Redacted, never, RuntimeContext>,
): Layer.Layer<AuthDatabase> =>
  Drizzle(
    Effect.gen(function* () {
      const url = yield* connectionString;
      const pool = yield* openAuthPool(Redacted.value(url), 1);
      return drizzle({ client: pool, relations: authRelations });
    }),
    authAdapterConfig,
  );

/**
 * Better Auth's database for tests: the same Layer over one pool that stays
 * open for the caller's scope, in place of one pool per request. Every
 * request of a route test signs in through Better Auth, and a new
 * connection per request made Postgres fork a backend and run a SCRAM
 * handshake thousands of times per run. For tests only: exported through
 * `@zeke/db/testing`.
 */
export const makeScopedAuthDatabaseForTests = (url: string) =>
  // One connection, as a request has: a route that needed two at once
  // would hang here as it would in the Worker.
  openAuthPool(url, 1).pipe(
    Effect.map((pool) =>
      Drizzle(drizzle({ client: pool, relations: authRelations }), authAdapterConfig),
    ),
  );

const authAdapterConfig = { provider: "pg", schema: authTables, usePlural: true } as const;

/** A `pg` pool of at most `max` connections, ended when the scope closes. */
const openAuthPool = (url: string, max: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const openedPool = new Pool({ connectionString: url, max });
      // `pg` emits `error` when an idle connection drops. The query that
      // needed it fails on its own; without a listener the event would
      // crash the process.
      openedPool.on("error", () => {});
      return openedPool;
    }),
    (openedPool) => Effect.promise(() => openedPool.end()),
  );
