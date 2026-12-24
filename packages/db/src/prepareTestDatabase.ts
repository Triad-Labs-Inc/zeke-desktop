import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import {
  refuseDevelopmentDatabase,
  testDatabase,
  testDatabaseUrl,
  testDatabaseUrlFor,
} from "./localTestDatabase.ts";

const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));

interface Migration {
  readonly name: string | null;
  readonly hash: string;
}

/**
 * Whether a database that applied `applied` can be migrated forward to
 * `local`: every applied migration is still in the folder, with the same
 * hash. Drizzle's migrator matches by name only, so it would skip an
 * edited, regenerated or switched-away migration and leave a schema that
 * no longer matches the folder.
 */
export const appliedMigrationsMatch = (
  applied: ReadonlyArray<Migration>,
  local: ReadonlyArray<Migration>,
) => {
  const localHashes = new Map(local.map((migration) => [migration.name, migration.hash]));
  return applied.every(
    (migration) => migration.name !== null && localHashes.get(migration.name) === migration.hash,
  );
};

/** What `url` has applied, or nothing when it has no drizzle table yet. */
const appliedMigrations = async (url: string) => {
  const client = new Client({ connectionString: refuseDevelopmentDatabase(url) });
  await client.connect();
  try {
    const table = await client.query<{ exists: boolean }>(
      "select to_regclass('drizzle.__drizzle_migrations') is not null as exists",
    );
    if (table.rows[0]?.exists !== true) {
      return [];
    }
    const result = await client.query<Migration>(
      "select name, hash from drizzle.__drizzle_migrations",
    );
    return result.rows;
  } finally {
    await client.end();
  }
};

/**
 * Clean, zero-row, fully-migrated template database cloned by `atPlanDatabase`
 * (`CREATE DATABASE ... TEMPLATE zeke_plan_template STRATEGY FILE_COPY`) so
 * plan tests don't re-run all Drizzle migrations on every test.
 */
export const planTemplateDatabase = "zeke_plan_template";

/**
 * Creates the test database (`testDatabase`) on the local Postgres if it is
 * missing, and applies every committed migration it lacks with drizzle's
 * migrator, as `pnpm db:migrate` does for the development database. When
 * it holds a migration this folder does not, or one whose file changed
 * since (every worktree on the machine shares it), it is dropped and made
 * again first. The Vitest `globalSetup` of each package whose tests use
 * Postgres runs it before any test. For tests only: exported through
 * `@zeke/db/testing`.
 *
 * It creates the database from the server's `postgres` maintenance
 * database, and holds an advisory lock there throughout, so the packages'
 * test runs, which start side by side, prepare it one at a time.
 */
export const prepareTestDatabase = async () => {
  const name = testDatabase.database;
  const admin = new Client({ connectionString: testDatabaseUrlFor("postgres") });
  await admin.connect();
  try {
    await admin.query("select pg_advisory_lock(hashtext('zeke test database'))");
    const existing = await admin.query("select 1 from pg_database where datname = $1", [name]);
    let exists = existing.rowCount !== 0;
    if (
      exists &&
      !appliedMigrationsMatch(
        await appliedMigrations(testDatabaseUrl),
        readMigrationFiles({ migrationsFolder }),
      )
    ) {
      // Only ever the test database.
      if (name !== "zeke_desktop_test") {
        throw new Error("Refusing to drop a database other than zeke_desktop_test.");
      }
      await admin.query(`drop database "${name}" with (force)`);
      exists = false;
    }
    if (name !== "zeke_desktop_test") {
      throw new Error("Refusing to configure a database other than zeke_desktop_test.");
    }
    if (!exists) {
      await admin.query(`create database "${name}"`);
    }
    // Disposable test database only: skip per-commit WAL fsyncs that stall local Docker VMs.
    await admin.query(`alter database "${name}" set synchronous_commit = off`);
    const client = new Client({ connectionString: refuseDevelopmentDatabase(testDatabaseUrl) });
    await client.connect();
    try {
      await migrate(drizzle({ client }), { migrationsFolder });
    } finally {
      await client.end();
    }
  } finally {
    // Ending the session releases the lock.
    await admin.end();
  }
};

/**
 * Prepares {@link planTemplateDatabase} once per `packages/db` test run: an
 * empty, fully-migrated, `vacuum (analyze)`'d database with no open sessions
 * so `atPlanDatabase` can clone it in ~20ms instead of re-running every
 * Drizzle migration.
 */
export const preparePlanTemplateDatabase = async () => {
  const name = planTemplateDatabase;
  const templateUrl = testDatabaseUrlFor(name);
  const local = readMigrationFiles({ migrationsFolder });
  const admin = new Client({ connectionString: testDatabaseUrlFor("postgres") });
  await admin.connect();
  try {
    await admin.query("select pg_advisory_lock(hashtext('zeke plan template'))");
    const existing = await admin.query("select 1 from pg_database where datname = $1", [name]);
    let exists = existing.rowCount !== 0;
    let applied: ReadonlyArray<Migration> = [];
    if (exists) {
      applied = await appliedMigrations(templateUrl);
      if (!appliedMigrationsMatch(applied, local)) {
        await admin.query(`drop database "${name}" with (force)`);
        exists = false;
        applied = [];
      }
    }
    if (name !== "zeke_plan_template") {
      throw new Error("Refusing to configure a database other than zeke_plan_template.");
    }
    if (!exists) {
      await admin.query(`create database "${name}"`);
    }
    await admin.query(`alter database "${name}" set synchronous_commit = off`);
    if (!exists || applied.length !== local.length) {
      const client = new Client({ connectionString: refuseDevelopmentDatabase(templateUrl) });
      await client.connect();
      try {
        await migrate(drizzle({ client }), { migrationsFolder });
        await client.query("vacuum (analyze)");
      } finally {
        await client.end();
      }
    }
  } finally {
    await admin.end();
  }
};
