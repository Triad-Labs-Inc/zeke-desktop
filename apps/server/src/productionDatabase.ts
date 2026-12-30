import * as Planetscale from "@alchemy.run/planetscale";
import { RemovalPolicy } from "alchemy";
import * as Output from "alchemy/Output";
import { Effect } from "effect";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The production database: PlanetScale Postgres, reached by the `prod`
 * Worker through Hyperdrive. Only `connectServerDatabase` in
 * `serverDatabase.ts` loads this file, and only while Alchemy plans the
 * `prod` stage, so neither PlanetScale's code nor these Node imports end
 * up in the Worker's bundle, and `alchemy dev` never needs PlanetScale
 * credentials.
 */

/**
 * Where the database runs and how big it is: the smallest size, a single
 * node with no replicas (about $5 a month). PlanetScale cannot move a
 * database: changing the region, the replicas or the CPU architecture
 * REPLACES it, which Alchemy refuses here (the explicit `name` and
 * `RemovalPolicy.protect()` below). Change the size in place with
 * `productionDatabaseSize`. See `docs/operations/production-deploy.md`.
 * The Worker is placed next to this region by `productionWorkerPlacement`
 * in `serverDatabase.ts`: change the two together.
 */
const productionDatabaseRegion = "us-east";
const productionDatabaseSize = "PS_5";

/**
 * The most connections Hyperdrive opens to the database. PlanetScale does
 * not document how many direct connections the smallest size accepts, so
 * this stays well below any likely limit and leaves room for the
 * short-lived role a deploy migrates with. Hyperdrive pools the Worker's
 * connections itself, which is why it uses the direct port, not
 * PlanetScale's pooler.
 */
const originConnectionLimit = 10;

/**
 * The committed migrations, as a path relative to the directory the deploy
 * runs in (the repository root in the deploy workflow). Relative, because
 * Alchemy stores the path in its state and compares it on every plan: an
 * absolute path would differ between computers and plan a needless update.
 */
const migrationsFolder = () =>
  path.relative(
    process.cwd(),
    fileURLToPath(new URL("../../../packages/db/migrations", import.meta.url)),
  );

/**
 * The newest migration a set of applied-migration hashes names, keyed as
 * Alchemy keys them (`<folder>/migration.sql`), or `none`. Folder names
 * start with their timestamp, so the last in sort order is the newest.
 */
export const newestMigrationOf = (hashes: Readonly<Record<string, string>>): string =>
  Object.keys(hashes).toSorted().at(-1) ?? "none";

/**
 * Declares the database and the server's role on it, and returns what the
 * Hyperdrive connection needs plus the newest applied migration.
 *
 * - Alchemy applies `packages/db/migrations` on deploy, from the computer
 *   that runs it, each migration in its own transaction with its row in
 *   Alchemy's `__alchemy_migrations` table (`@alchemy.run/sql`), as a
 *   temporary PlanetScale role that inherits `postgres`. A failed
 *   migration fails the deploy. History is forward-only: never edit or
 *   delete a committed migration.
 * - The server's role can read and write every table and sequence
 *   (`pg_read_all_data`, `pg_write_all_data`), not change the schema: that
 *   is the migrations' job. The migrations create only tables, indexes and
 *   constraints, which those two roles cover, and the `btree_gin` extension,
 *   which every role may use.
 * - Hyperdrive caching is off: Postgres is the source of truth for every
 *   permission check, and a read right after a write must see it.
 */
export const declareProductionDatabase = Effect.gen(function* () {
  const database = yield* Planetscale.PostgresDatabase("ProductionDatabase", {
    name: "zeke-desktop",
    region: { slug: productionDatabaseRegion },
    clusterSize: productionDatabaseSize,
    replicas: 0,
    deletionProtection: true,
    migrations: migrationsFolder(),
  }).pipe(RemovalPolicy.protect());
  const role = yield* Planetscale.PostgresRole("ProductionServerRole", {
    database,
    inheritedRoles: ["pg_read_all_data", "pg_write_all_data"],
  });
  return {
    connection: {
      origin: role.origin,
      caching: { disabled: true },
      originConnectionLimit,
    },
    newestMigration: Output.map(database.migrationsHashes, newestMigrationOf),
  };
});
