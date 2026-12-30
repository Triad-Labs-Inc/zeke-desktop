import * as Cloudflare from "@alchemy.run/cloudflare";
import type { PropsInput } from "alchemy";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import { Effect, Predicate, Redacted } from "effect";

/**
 * The Worker's Hyperdrive connection to its database. Which database, and
 * so which props, is decided in `serverDatabase.ts`, the only caller.
 */

/** The name of the Worker's Hyperdrive binding: the connection's logical id. */
const databaseBindingName = "Database";

/** What a Hyperdrive connection is declared with. */
export type ConnectionProps = PropsInput<Cloudflare.Hyperdrive.Props>;

/**
 * The local Worker's connection, to the Postgres in `docker-compose.yml`.
 * Under `alchemy dev`, Alchemy creates no Hyperdrive configuration in
 * Cloudflare: the local Worker connects straight to the `dev` origin. Only
 * a local Worker declares this connection, so `origin`, which the type
 * requires, never reaches Cloudflare. Loaded dynamically so the Worker's
 * entry bundle never pulls in `@zeke/db`.
 */
export const loadLocalConnection: Effect.Effect<ConnectionProps> = Effect.promise(async () => {
  const { localDatabase } = await import("@zeke/db/localDatabase");
  const localOrigin = {
    scheme: "postgres",
    host: localDatabase.host,
    port: localDatabase.port,
    database: localDatabase.database,
    user: localDatabase.user,
    password: Redacted.make(localDatabase.password),
  } as const;
  return {
    origin: localOrigin,
    // The local container has no TLS.
    dev: { ...localOrigin, sslmode: "disable" },
  };
});

/**
 * While Alchemy plans the Stack only: declares the Hyperdrive connection,
 * binds it to the Worker, and returns its connection string.
 */
export const connectWith = (props: ConnectionProps) =>
  Effect.gen(function* () {
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(
      Cloudflare.Hyperdrive.Connection(databaseBindingName, props),
    );
    // Returned unrun: it reads the connection string per request.
    // @effect-diagnostics-next-line returnEffectInGen:off
    return hyperdrive.connectionString;
  });

/**
 * Inside the running Worker only: the connection string from the binding
 * the plan attached, read on every request as Alchemy's `Connect` does:
 * Hyperdrive's host and password hold only for the current invocation. The
 * connection's props, and so PlanetScale's, are never needed there, which
 * is why this does not declare the connection.
 */
export const connectionStringFromBinding = Effect.gen(function* () {
  const binding: unknown = (yield* WorkerEnvironment)[databaseBindingName];
  // Returned unrun: it reads the connection string per request.
  // @effect-diagnostics-next-line returnEffectInGen:off
  return Effect.sync(() => {
    const connectionString = Predicate.hasProperty(binding, "connectionString")
      ? binding.connectionString
      : undefined;
    if (!Predicate.isString(connectionString)) {
      throw new Error(`The Worker has no Hyperdrive binding named ${databaseBindingName}.`);
    }
    return Redacted.make(connectionString);
  });
});
