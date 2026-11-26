import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Context, Effect, Schema } from "effect";
import type { Redacted } from "effect";

/**
 * The database the rest of the code reaches only through this package's
 * operations. Code outside the package treats it as an opaque handle: it
 * builds one with {@link makeDatabase} and provides it, and never reads
 * `drizzle` itself.
 */
export class Database extends Context.Service<
  Database,
  {
    readonly drizzle: EffectPgDatabase;
  }
>()("@zeke/db/Database") {}

/** Any failure of a database operation: connecting, a query, or a timeout in the driver. */
export class DatabaseError extends Schema.TaggedError<DatabaseError>()("DatabaseError", {
  cause: Schema.Defect(),
}) {}

/**
 * Builds the {@link Database} for a Postgres connection string.
 *
 * Building it does not connect. A Worker's sockets belong to the request
 * that opened them, so Alchemy's Drizzle helper opens the connection pool on
 * the first query of each request (or of each `Effect.scoped` block) and
 * closes it when that request ends. That is why this is an effect that
 * yields the service, run once when the Worker starts, and not a Layer that
 * would own one pool for the Worker's whole life.
 *
 * The connection string is an effect too, because the Worker reads its
 * Hyperdrive connection string from its environment only while handling a
 * request.
 *
 * Named prepared statements are turned off: Hyperdrive pools connections in
 * transaction mode, so a later query can reach a database session that never
 * prepared them.
 */
export const makeDatabase = <E, R>(connectionString: Effect.Effect<Redacted.Redacted, E, R>) =>
  Drizzle.Postgres(connectionString, { client: { prepare: false } }).pipe(
    Effect.map((drizzle) => Database.of({ drizzle })),
  );
