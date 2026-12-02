import { Drizzle } from "@alchemy.run/better-auth/Drizzle";
import { drizzle } from "drizzle-orm/node-postgres";
import { Effect } from "effect";
import { authAdapterConfig, openAuthPool } from "./authDatabase.ts";
import { refuseDevelopmentDatabase } from "./localTestDatabase.ts";
import { authRelations } from "./schema.ts";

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
  openAuthPool(refuseDevelopmentDatabase(url), 1).pipe(
    Effect.map((pool) =>
      Drizzle(drizzle({ client: pool, relations: authRelations }), authAdapterConfig),
    ),
  );
