import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Cause, Context, Effect, Predicate, Schema } from "effect";
import type { Redacted } from "effect";

/**
 * The key the Drizzle client is stored under. It is not exported from
 * `index.ts`, so code outside this package cannot name it, and TypeScript
 * gives that code no property to read: the client stays reachable only
 * through {@link drizzleOf}, which this package's operations use.
 */
const drizzleClient = Symbol("@zeke/db/drizzleClient");

/**
 * The database, reached only through this package's operations. Code outside
 * the package builds one with {@link makeDatabase} and provides it to those
 * operations; it cannot run queries of its own, because the Drizzle client
 * sits under a key it cannot name (see `drizzleClient` above).
 */
export class Database extends Context.Service<
  Database,
  {
    readonly [drizzleClient]: EffectPgDatabase;
  }
>()("@zeke/db/Database") {}

/**
 * The Drizzle client inside a {@link Database}. For this package's
 * operations only: `index.ts` does not export it.
 */
export const drizzleOf = (database: Database["Service"]): EffectPgDatabase =>
  database[drizzleClient];

/**
 * What went wrong, as a category that is safe to log:
 *
 * - `connection`: no connection was opened (nothing listens, or the login
 *   was refused).
 * - `query`: connected, but the statement failed (for example a missing
 *   table, because the migrations were not applied).
 */
export const DatabaseErrorReason = Schema.Literals(["connection", "query"]);

export type DatabaseErrorReason = typeof DatabaseErrorReason.Type;

/**
 * Any failure of a database operation. Log `reason`, never `cause`: the
 * cause holds the SQL text and the driver's error.
 */
export class DatabaseError extends Schema.TaggedError<
  DatabaseError,
  { readonly brand: unique symbol }
>()("DatabaseError", {
  reason: DatabaseErrorReason,
  cause: Schema.Defect(),
}) {}

/**
 * Wraps a failed Drizzle query as a {@link DatabaseError}.
 *
 * Drizzle fails with an `EffectDrizzleQueryError` whose `cause` is an Effect
 * `Cause` holding the driver's `SqlError`. The driver's `reason` is tagged
 * `ConnectionError` or `AuthenticationError` when it could not connect or log
 * in; anything else happened after connecting.
 */
export const toDatabaseError = (error: { readonly cause: unknown }): DatabaseError => {
  const driverError = Cause.isCause(error.cause) ? Cause.squash(error.cause) : error.cause;
  const failedToConnect =
    Predicate.hasProperty(driverError, "reason") &&
    (Predicate.isTagged(driverError.reason, "ConnectionError") ||
      Predicate.isTagged(driverError.reason, "AuthenticationError"));
  return new DatabaseError({ reason: failedToConnect ? "connection" : "query", cause: error });
};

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
    Effect.map((drizzle) => Database.of({ [drizzleClient]: drizzle })),
  );
