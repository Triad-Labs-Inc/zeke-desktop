import * as Cloudflare from "@alchemy.run/cloudflare";
import { makeDatabase } from "@zeke/db";
import { ProviderMode } from "alchemy";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import { Effect } from "effect";
import { DatabaseHealth } from "./DatabaseHealth.ts";
import { databaseBindingName, DatabaseHyperdrive } from "./DatabaseHyperdrive.ts";
import { handleRequest } from "./handleRequest.ts";

/**
 * Whether this Worker uses the local Postgres. Only the Worker that
 * `alchemy dev` runs on this machine does. Deployed stages have none until
 * PlanetScale Postgres behind Hyperdrive arrives at launch (issue #10).
 *
 * The Worker's setup runs twice: once while Alchemy plans the Stack, and
 * again inside the running Worker. Neither answer comes from a Config value,
 * because the Stack's secret store and the shell environment both feed
 * Config, and a stray `ALCHEMY_DEV` there must not give a deployed stage a
 * local database.
 */
const usesLocalDatabase = Effect.gen(function* () {
  // Alchemy's bundler sets this flag to true in the Worker it builds.
  // oxlint-disable-next-line no-underscore-dangle -- the name is Alchemy's
  if (globalThis.__ALCHEMY_RUNTIME__) {
    // Inside the running Worker. The plan below bound the Hyperdrive
    // connection only to a local Worker, so the binding is the answer.
    const env = yield* WorkerEnvironment;
    return env[databaseBindingName] !== undefined;
  }
  // While planning. A Worker runs locally only under `alchemy dev`: the CLI
  // command plans with `dev: true`, which makes the default provider mode
  // `local`. `alchemy plan` and `alchemy deploy` plan with it `live`. This is
  // the same rule Alchemy's Hyperdrive binding uses to decide whether to
  // hand the Worker its `dev` origin.
  const server = yield* Cloudflare.Worker;
  const mode = server.Mode ?? (yield* ProviderMode.defaultProviderMode);
  return mode === "local";
});

/** The health check over the local Postgres, reached through Hyperdrive. */
const makeLocalDatabaseHealth = Effect.gen(function* () {
  const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(DatabaseHyperdrive);
  const database = yield* makeDatabase(hyperdrive.connectionString);
  return DatabaseHealth.fromDatabase(database);
});

/**
 * The Cloudflare Worker. The Stack in `alchemy.run.ts` deploys it; Alchemy
 * bundles this file (`main`) as the Worker's entry point.
 */
export default class Server extends Cloudflare.Worker<Server>()(
  "Server",
  {
    main: import.meta.url,
    // A fixed local address, because sign-in will need an exact redirect
    // URL. `strictPort` fails `alchemy dev` when 1337 is taken, in place of
    // quietly moving to the next free port.
    dev: { port: 1337, strictPort: true },
  },
  Effect.gen(function* () {
    // Without a database the Stack neither declares nor binds the Hyperdrive
    // resource, and `/health` reports `database: "none"`.
    const databaseHealth = (yield* usesLocalDatabase)
      ? yield* makeLocalDatabaseHealth
      : DatabaseHealth.none;

    return {
      fetch: handleRequest.pipe(Effect.provideService(DatabaseHealth, databaseHealth)),
    };
  }).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding)),
) {}
