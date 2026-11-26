import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import { Effect } from "effect";

/**
 * THROWAWAY first-days check, not product code. Delete it once the real
 * database exists.
 *
 * It answers one question: does PlanetScale Postgres, reached from a Worker
 * through Hyperdrive with Drizzle, work the way Alchemy documents? It follows
 * Alchemy's `cloudflare-planetscale-postgres-drizzle` example:
 *
 *   1. `Drizzle.Schema` generates migration SQL from `schema.ts` when the
 *      schema changed since the last migration in `migrations/`.
 *   2. The branch applies pending migrations from that folder.
 *   3. The role is the login Hyperdrive uses.
 *
 * Every PlanetScale resource here is live, also under `alchemy dev`, so the
 * Stack leaves this check out of local dev (see `alchemy.run.ts`).
 *
 * Paths are relative to the repository root, where `alchemy` runs.
 */
export const CheckPlanetscale = Effect.gen(function* () {
  const schema = yield* Drizzle.Schema("CheckSchema", {
    schema: "./apps/server/src/checks/db/schema.ts",
    out: "./apps/server/src/checks/db/migrations",
  });

  // The smallest production size, on one node. Without `replicas: 0`
  // PlanetScale adds two replicas for high availability, which triples the
  // price. `replicas` can only be set when the database is created.
  const database = yield* Planetscale.PostgresDatabase("CheckDatabase", {
    region: { slug: "us-east" },
    clusterSize: "PS_5",
    replicas: 0,
  });

  // A development branch: PS_DEV is PlanetScale's size for non-production
  // branches. Each branch is its own cluster and is billed separately.
  const branch = yield* Planetscale.PostgresBranch("CheckBranch", {
    database,
    clusterSize: "PS_DEV",
    migrations: schema,
  });

  const role = yield* Planetscale.PostgresRole("CheckRole", {
    database,
    branch,
    inheritedRoles: ["postgres"],
  });

  return { database, branch, role };
});

export const CheckHyperdrive = Effect.gen(function* () {
  const { role } = yield* CheckPlanetscale;
  return yield* Cloudflare.Hyperdrive.Connection("CheckHyperdrive", {
    origin: role.origin,
    caching: { disabled: true },
  });
});
