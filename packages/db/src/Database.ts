import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import * as PgClient from "@effect/sql-pg/PgClient";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { Cause, Context, Effect, Predicate, Redacted, Schema } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";

/**
 * The value behind a {@link Database}: an empty, frozen object. It has no
 * fields at runtime. The `private declare` brand exists only for TypeScript,
 * so that a plain `{}` cannot stand in for a handle.
 */
class DatabaseHandle {
  declare private readonly brand: never;
}

/**
 * The database, reached only through this package's operations. Code outside
 * the package builds one with {@link makeDatabase} and provides it to those
 * operations; it cannot run queries of its own. The handle is a
 * {@link DatabaseHandle} with no own properties: the Drizzle client is kept in
 * `drizzleClients` below, keyed by the handle, and that map is not exported.
 */
export class Database extends Context.Service<Database, DatabaseHandle>()("@zeke/db/Database") {}

/**
 * The Drizzle client for each handle {@link makeDatabase} built. Only this
 * module can read it, so holding a handle gives no way to the client. A
 * `WeakMap` lets a handle and its client be garbage collected together.
 */
const drizzleClients = new WeakMap<Database["Service"], EffectPgDatabase>();

/**
 * The Drizzle client behind a {@link Database}. For this package's
 * operations only: `index.ts` does not export it.
 *
 * A handle without a client was not built by {@link makeDatabase}; that is a
 * bug, so it throws (a defect when called inside an Effect).
 */
export const drizzleOf = (database: Database["Service"]): EffectPgDatabase => {
  const drizzle = drizzleClients.get(database);
  if (drizzle === undefined) {
    throw new Error("This Database handle was not built by makeDatabase.");
  }
  return drizzle;
};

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
 * Whether `error` is a query that broke the unique index or constraint
 * named `constraint`. An operation uses it to turn that one violation into
 * its own error (a channel name already in use, say) and let every other
 * failure stay a {@link DatabaseError}. The driver reports the violated
 * constraint by name as a `UniqueViolation` reason.
 */
export const isUniqueViolation = (error: DatabaseError, constraint: string) => {
  const query: unknown = error.cause;
  if (!Predicate.hasProperty(query, "cause")) {
    return false;
  }
  const driverError = Cause.isCause(query.cause) ? Cause.squash(query.cause) : query.cause;
  return (
    Predicate.hasProperty(driverError, "reason") &&
    Predicate.isTagged(driverError.reason, "UniqueViolation") &&
    Predicate.hasProperty(driverError.reason, "constraint") &&
    driverError.reason.constraint === constraint
  );
};

/**
 * Whether `error` is a statement Postgres refused for its data, which the
 * same statement would be refused for again: a constraint (SQLSTATE class
 * 23) or a data exception (class 22, such as a NUL in a text). A caller
 * that tries again later uses it to give up at once on those, and to keep
 * trying on everything else (a lost connection, a deadlock, a timeout).
 */
export const isDeterministicDatabaseError = (error: DatabaseError) => {
  if (error.reason !== "query") {
    return false;
  }
  const query: unknown = error.cause;
  if (!Predicate.hasProperty(query, "cause")) {
    return false;
  }
  const driverError = Cause.isCause(query.cause) ? Cause.squash(query.cause) : query.cause;
  if (!Predicate.hasProperty(driverError, "reason")) {
    return false;
  }
  const reason = driverError.reason;
  if (
    Predicate.isTagged(reason, "ConstraintError") ||
    Predicate.isTagged(reason, "UniqueViolation")
  ) {
    return true;
  }
  // A data exception is classified as unknown: its SQLSTATE is on the driver's own error.
  const pgError = Predicate.hasProperty(reason, "cause") ? reason.cause : undefined;
  return (
    Predicate.hasProperty(pgError, "code") &&
    typeof pgError.code === "string" &&
    pgError.code.startsWith("22")
  );
};

/** The `tx` a Drizzle transaction hands to its body. */
export type Transaction = Parameters<Parameters<EffectPgDatabase["transaction"]>[0]>[0];

/** How a transaction runs: its isolation level and access mode. */
export type TransactionConfig = Parameters<EffectPgDatabase["transaction"]>[1];

/**
 * Runs `body` in one transaction: it commits when `body` succeeds and rolls
 * back when it fails, whatever the error. The queries inside fail with a
 * {@link DatabaseError} already (map them with `toDatabaseError`); the
 * transaction itself fails with the driver's `SqlError` when it cannot begin
 * or commit, for example when no connection opens, and that becomes a
 * `DatabaseError` here too. `config` sets the isolation level; Postgres'
 * default, read committed, when it is left out.
 */
export const inTransaction = <A, E>(
  drizzle: EffectPgDatabase,
  body: (tx: Transaction) => Effect.Effect<A, E>,
  config?: TransactionConfig,
) =>
  drizzle
    .transaction(body, config)
    .pipe(Effect.catchTag("SqlError", (error) => Effect.fail(toDatabaseError({ cause: error }))));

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
    Effect.map((drizzle) => {
      const handle = Database.of(new DatabaseHandle());
      Object.freeze(handle);
      drizzleClients.set(handle, drizzle);
      return handle;
    }),
  );

/**
 * A {@link Database} over one pool that stays open for the caller's scope.
 * For tests only: exported through `@zeke/db/testing`.
 *
 * {@link makeDatabase}'s client opens its pool once per scope, which is once
 * per request in the Worker, as it must be. A route test runs every request
 * of the test through it, so each request opened a new Postgres connection:
 * a backend fork and a SCRAM handshake, thousands of times per run, which
 * cost Postgres as much CPU as the tests themselves. This one keeps the
 * same Drizzle client and settings over a single `@effect/sql-pg` pool.
 */
export const makeScopedDatabaseForTests = (url: string) =>
  Effect.gen(function* () {
    const client = yield* PgClient.make({ url: Redacted.make(url), prepare: false }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
    );
    const drizzle = yield* PgDrizzle.makeWithDefaults().pipe(
      Effect.provideService(PgClient.PgClient, client),
    );
    const handle = Database.of(new DatabaseHandle());
    Object.freeze(handle);
    drizzleClients.set(handle, drizzle);
    return handle;
  });
