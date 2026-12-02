import { runMigrations, withPgExecutor } from "@alchemy.run/sql/Migrations";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Effect } from "effect";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { createWorkspace, listWorkspacesOf } from "../src/index.ts";
import { refuseDevelopmentDatabase, testDatabaseUrl } from "../src/testing.ts";
import { atDatabase, insertUser } from "./testDatabase.ts";

/**
 * A deploy of the `prod` stage applies the committed migrations with
 * Alchemy's runner (`@alchemy.run/sql`), not drizzle-kit, as a temporary
 * PlanetScale role (see `apps/server/src/productionDatabase.ts`). These
 * tests run that same runner, with a plain `pg` client in place of the
 * PlanetScale role, on an empty database, and check that it builds exactly
 * the schema `drizzle-kit migrate` builds, and that the server's role,
 * which may read and write but not change the schema, can work in it.
 *
 * They need the local Postgres (`pnpm db:up`), and create and drop their
 * own databases and role on it, so they never touch the test database's
 * tables, nor the development database.
 */

const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));

/** The test database's URL with another database name, user or password. */
const localUrlWith = (change: { database?: string; user?: string; password?: string }) => {
  const url = new URL(testDatabaseUrl);
  if (change.database !== undefined) url.pathname = `/${change.database}`;
  if (change.user !== undefined) url.username = change.user;
  if (change.password !== undefined) url.password = change.password;
  return url.toString();
};

/** Runs `use` with a `pg` client on `url`, closing it afterwards. */
const withClient = <A>(url: string, use: (client: Client) => Promise<A>) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => {
      const client = new Client({ connectionString: refuseDevelopmentDatabase(url) });
      await client.connect();
      return client;
    }),
    (client) => Effect.promise(() => use(client)),
    (client) => Effect.promise(() => client.end()),
  );

/** Runs SQL as the local superuser, on the test database. */
const asAdmin = (statement: string) =>
  withClient(testDatabaseUrl, (client) => client.query(statement)).pipe(Effect.asVoid);

/**
 * A fresh, empty database for the length of `use`, dropped afterwards
 * (with any connection still open to it).
 */
const withEmptyDatabase = <A, E, R>(use: (url: string) => Effect.Effect<A, E, R>) => {
  const name = `zeke_migrations_${crypto.randomUUID().replaceAll("-", "")}`;
  return Effect.acquireUseRelease(
    asAdmin(`CREATE DATABASE "${name}"`).pipe(Effect.as(localUrlWith({ database: name }))),
    use,
    () => asAdmin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`),
  );
};

/** Applies the committed migrations the way a `prod` deploy does. */
const migrateLikeAlchemy = (url: string) =>
  runMigrations({
    input: { dir: migrationsFolder },
    stamped: {},
    withExecutor: (apply) => withPgExecutor({ connectionString: url }, apply),
    // Alchemy's runner reads the files through Effect's file system, which
    // the Alchemy CLI provides from Node on a deploy, as here.
    // @effect-diagnostics-next-line unstableApiUsage:off
  }).pipe(Effect.provide(NodeServices.layer));

/** Applies the committed migrations the way `pnpm db:migrate` does. */
const migrateLikeDrizzleKit = (url: string) =>
  withClient(url, async (client) => {
    await migrate(drizzle({ client }), { migrationsFolder });
  });

/**
 * Everything the migrations create in the `public` schema, as sorted text:
 * columns, enums, indexes and constraints. The runners' own bookkeeping
 * tables are left out: Alchemy's is `public.__alchemy_migrations`,
 * drizzle's lives in the `drizzle` schema.
 */
const schemaOf = (url: string) =>
  withClient(url, async (client) => {
    const queries = [
      `SELECT table_name, column_name, ordinal_position, data_type, udt_name,
              is_nullable, column_default, character_maximum_length
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name <> '__alchemy_migrations'`,
      `SELECT t.typname, e.enumlabel, e.enumsortorder
         FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
         JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'`,
      `SELECT tablename, indexname, indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename <> '__alchemy_migrations'`,
      `SELECT c.conrelid::regclass::text AS table_name, c.conname, c.contype,
              pg_get_constraintdef(c.oid) AS definition
         FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
        WHERE n.nspname = 'public' AND c.conrelid::regclass::text <> '__alchemy_migrations'`,
    ];
    const rows: Array<string> = [];
    for (const query of queries) {
      const result = await client.query(query);
      rows.push(...result.rows.map((row) => JSON.stringify(row)));
    }
    return rows.toSorted();
  });

const appliedByAlchemy = (url: string) =>
  withClient(url, async (client) => {
    const result = await client.query<{ name: string }>(
      "SELECT name FROM __alchemy_migrations ORDER BY name",
    );
    return result.rows.map((row) => row.name);
  });

/** The committed migration folders, as both runners name them. */
const committedMigrations = Effect.promise(async () =>
  (await readdir(migrationsFolder, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted(),
);

const timeout = 60_000;

describe("the committed migrations under Alchemy's runner", () => {
  it.live(
    "build on an empty database the schema drizzle-kit builds, once",
    () =>
      withEmptyDatabase((alchemyUrl) =>
        withEmptyDatabase((drizzleUrl) =>
          Effect.gen(function* () {
            yield* migrateLikeAlchemy(alchemyUrl);
            yield* migrateLikeDrizzleKit(drizzleUrl);

            const built = yield* schemaOf(alchemyUrl);
            assert.isAbove(built.length, 0);
            assert.deepStrictEqual(built, yield* schemaOf(drizzleUrl));

            const committed = yield* committedMigrations;
            assert.deepStrictEqual(yield* appliedByAlchemy(alchemyUrl), committed);

            // A second deploy applies nothing and changes nothing.
            yield* migrateLikeAlchemy(alchemyUrl);
            assert.deepStrictEqual(yield* appliedByAlchemy(alchemyUrl), committed);
            assert.deepStrictEqual(yield* schemaOf(alchemyUrl), built);
          }),
        ),
      ),
    timeout,
  );

  it.live(
    "leave a schema the server's read-and-write role can work in",
    () =>
      withEmptyDatabase((url) => {
        const role = `zeke_server_${crypto.randomUUID().replaceAll("-", "")}`;
        const password = crypto.randomUUID();
        const createRole = asAdmin(
          `CREATE ROLE "${role}" LOGIN PASSWORD '${password}' IN ROLE pg_read_all_data, pg_write_all_data`,
        );
        const dropRole = asAdmin(`DROP ROLE IF EXISTS "${role}"`);
        const asServer = localUrlWith({
          database: new URL(url).pathname.slice(1),
          user: role,
          password,
        });
        return Effect.acquireUseRelease(
          migrateLikeAlchemy(url).pipe(Effect.andThen(createRole)),
          () =>
            atDatabase(
              asServer,
              Effect.gen(function* () {
                // Creating a workspace writes, and locks, rows in most
                // tables: the workspace, its owner, "general" and its
                // member, and the owner's notes.
                const ada = yield* insertUser("Ada");
                yield* createWorkspace({ name: "Analytical Engines", userId: ada });
                const listed = yield* listWorkspacesOf(ada);
                assert.deepStrictEqual(
                  listed.map((workspace) => workspace.name),
                  ["Analytical Engines"],
                );
              }),
            ),
          // The role owns nothing, so it can go before its database.
          () => dropRole,
        );
      }),
    timeout,
  );
});
