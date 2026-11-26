import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import { ALCHEMY_DEV } from "alchemy";
import { Effect } from "effect";
import { DatabaseHealth } from "./DatabaseHealth.ts";
import { DatabaseHyperdrive } from "./db/DatabaseHyperdrive.ts";
import { makeDrizzleDatabaseHealth } from "./db/drizzleDatabaseHealth.ts";
import { handleRequest } from "./handleRequest.ts";

/** The health check over the local Postgres, through Hyperdrive and Drizzle. */
const makeLocalDatabaseHealth = Effect.gen(function* () {
  const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(DatabaseHyperdrive);
  // Hyperdrive pools connections in transaction mode, so named prepared
  // statements are turned off: a later query can reach a database session
  // that never prepared them.
  const db = yield* Drizzle.Postgres(hyperdrive.connectionString, { client: { prepare: false } });
  return makeDrizzleDatabaseHealth(db);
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
    // Only `alchemy dev` has a database: the local Postgres. Deployed stages
    // have none until PlanetScale Postgres behind Hyperdrive arrives at
    // launch (issue #10), so they report `database: "none"`.
    //
    // `ALCHEMY_DEV` is a Config. `alchemy dev` sets it, which also binds it
    // to the local Worker, so the Worker makes the same choice when it
    // starts. Under `alchemy plan` and `alchemy deploy` it is unset and
    // reads as false: the Hyperdrive resource is never reached, so the Stack
    // neither declares it nor binds it.
    const databaseHealth = (yield* ALCHEMY_DEV)
      ? yield* makeLocalDatabaseHealth
      : DatabaseHealth.none;

    return {
      fetch: handleRequest.pipe(Effect.provideService(DatabaseHealth, databaseHealth)),
    };
  }).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding)),
) {}
