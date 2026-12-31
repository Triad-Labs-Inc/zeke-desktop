import { inArray, sql } from "drizzle-orm";
import { assert } from "@effect/vitest";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { Context, Deferred, Effect, Exit, Fiber, Redacted, Schema, Scope } from "effect";
import { drizzleOf, inTransaction, toDatabaseError, type Transaction } from "../src/Database.ts";
import {
  type AgentConnection,
  agentPlacesSeen,
  Database,
  listWorkspacesForAgent,
  makeDatabase,
  setAgentConnectionAccess,
} from "../src/index.ts";
import { planTemplateDatabase } from "../src/prepareTestDatabase.ts";
import { users } from "../src/schema.ts";
import {
  deleteWorkspacesOfUserForTests,
  makeScopedDatabaseForTests,
  refuseDevelopmentDatabase,
  testDatabaseUrl,
  testDatabaseUrlFor,
} from "../src/testing.ts";

/**
 * Helpers for this package's tests against the real local Postgres, on the
 * test database (`testDatabaseUrl`), never the development one. Start it
 * first with `pnpm db:up`; the global setup creates and migrates the test
 * database.
 */

export const timeout = 10_000;

/** The committed Drizzle migration folders for `@zeke/db`. */
export const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));

/** Runs `use` with a `pg` client on `url`, closing it afterwards. */
export const withPgClient = <A>(url: string, use: (client: Client) => Promise<A>) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => {
      const client = new Client({ connectionString: refuseDevelopmentDatabase(url) });
      await client.connect();
      return client;
    }),
    (client) => Effect.promise(() => use(client)),
    (client) => Effect.promise(() => client.end()),
  );

/** Runs one SQL statement as the local superuser on the test database. */
export const runAdminSql = (statement: string) =>
  withPgClient(testDatabaseUrl, (client) => client.query(statement)).pipe(Effect.asVoid);

/**
 * Creates a fresh empty database for the length of `use` and drops it
 * afterwards (with any connection still open to it).
 */
export const withEmptyDatabase = <A, E, R>(
  prefix: string,
  use: (url: string) => Effect.Effect<A, E, R>,
) => {
  const name = `${prefix}${crypto.randomUUID().replaceAll("-", "")}`;
  return Effect.acquireUseRelease(
    runAdminSql(`CREATE DATABASE "${name}" STRATEGY WAL_LOG`).pipe(
      Effect.andThen(runAdminSql(`ALTER DATABASE "${name}" SET synchronous_commit = off`)),
      Effect.as(testDatabaseUrlFor(name)),
    ),
    use,
    () => runAdminSql(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`),
  );
};

/**
 * The plan tests' budget: {@link atPlanDatabase} creates a database and
 * applies every migration before the test starts, which takes a few seconds
 * on CI while the other packages' tests share its few CPUs.
 */
export const planTestTimeout = 60_000;

/** The ids of the users {@link insertUser} inserted during one {@link atDatabase}. */
class InsertedUsers extends Context.Service<InsertedUsers, Array<string>>()(
  "@zeke/db/test/InsertedUsers",
) {}

/**
 * Builds the database at `url` and provides it to `effect`. Every user
 * `effect` inserts with {@link insertUser} is deleted afterwards, with their
 * workspaces, also when `effect` fails or an assertion in it throws.
 */
export const atDatabase = <A, E>(
  url: string,
  effect: Effect.Effect<A, E, Database | InsertedUsers>,
) => provideDatabase(url, effect, { deleteUsers: true });

/** {@link atDatabase} on the test database of the local Postgres, sharing one pool per file. */
export const atLocalDatabase = <A, E>(effect: Effect.Effect<A, E, Database | InsertedUsers>) =>
  provideSharedLocalDatabase(effect);

/**
 * Runs `effect` on a database dedicated to this Vitest worker: lazily cloned
 * once per worker from the pre-migrated {@link planTemplateDatabase}
 * (`STRATEGY WAL_LOG`, avoiding global Postgres checkpoints that stall
 * concurrent `@zeke/db` and `@zeke/server` suites) and truncated cleanly
 * before each test. `globalSetup`'s teardown drops every worker plan database
 * created by the run.
 *
 * Tests that mutate DDL (e.g. dropping a constraint) or run `cluster` must use
 * {@link atDisposablePlanDatabase} instead, since `TRUNCATE` resets rows only.
 */
export const atPlanDatabase = <A, E>(effect: Effect.Effect<A, E, Database | InsertedUsers>) =>
  Effect.gen(function* () {
    const { database, truncateSql } = yield* getWorkerPlanDatabase();
    yield* drizzleOf(database).execute(sql.raw(truncateSql));
    const insertedUsers: Array<string> = [];
    return yield* effect.pipe(
      Effect.provideService(InsertedUsers, insertedUsers),
      Effect.provideService(Database, database),
    );
  });

/**
 * Runs `effect` on a one-off `STRATEGY WAL_LOG` clone of
 * {@link planTemplateDatabase} that is dropped afterwards. Use this when a
 * test alters schema/constraints (e.g. `ALTER TABLE ... DROP CONSTRAINT`) so
 * the worker's reusable plan database keeps the exact migrated schema.
 */
export const atDisposablePlanDatabase = <A, E>(
  effect: Effect.Effect<A, E, Database | InsertedUsers>,
) => {
  const name = `${planDatabasePrefix}${Date.now()}_${crypto.randomUUID().replaceAll("-", "")}`;
  const url = testDatabaseUrlFor(name);
  return Effect.acquireUseRelease(
    Effect.promise(async () => {
      staleDropped ??= dropStalePlanDatabases();
      await staleDropped;
      await clonePlanDatabase(name);
    }),
    () => provideDatabase(url, effect, { deleteUsers: false }),
    () =>
      Effect.promise(async () => {
        const client = new Client({ connectionString: testDatabaseUrlFor("postgres") });
        await client.connect();
        try {
          await client.query(`drop database if exists "${name}" with (force)`);
        } finally {
          await client.end();
        }
      }),
  );
};

/**
 * `vacuum (analyze)` of the whole plan database: fresh statistics of every
 * table, and the visibility maps index-only scans read, right before a plan
 * test explains. Analyzing only the table a test wrote is not enough: a
 * table never analyzed is planned from a guess, and whether autovacuum has
 * analyzed a new database's tables by then is up to its timing. Only in
 * {@link atPlanDatabase}: on the shared database it would wait for every
 * other test.
 */
export const analyzePlanDatabase = Effect.gen(function* () {
  yield* drizzleOf(yield* Database).execute(sql`vacuum (analyze)`);
});

/** A node of an `explain (analyze, format json)` plan, with what the plan tests read. */
export interface PlanNode {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly "Index Name"?: string;
  readonly "Actual Rows"?: number;
  readonly "Actual Loops"?: number;
  readonly "Rows Removed by Filter"?: number;
  readonly Plans?: ReadonlyArray<PlanNode>;
}
const PlanNode: Schema.Codec<PlanNode> = Schema.Struct({
  "Node Type": Schema.String,
  "Relation Name": Schema.optionalKey(Schema.String),
  "Index Name": Schema.optionalKey(Schema.String),
  "Actual Rows": Schema.optionalKey(Schema.Finite),
  "Actual Loops": Schema.optionalKey(Schema.Finite),
  "Rows Removed by Filter": Schema.optionalKey(Schema.Finite),
  Plans: Schema.optionalKey(Schema.Array(Schema.suspend(() => PlanNode))),
});

/** The rows of one `explain (analyze, format json)`: one plan. */
export const decodeExplained = Schema.decodeUnknownSync(
  Schema.Tuple([
    Schema.Struct({ "QUERY PLAN": Schema.Tuple([Schema.Struct({ Plan: PlanNode })]) }),
  ]),
);

/** Every node of a plan, depth first. */
export const planNodes = (node: PlanNode): ReadonlyArray<PlanNode> => [
  node,
  ...(node.Plans ?? []).flatMap(planNodes),
];

/**
 * The rows a scan read over all its loops, kept or filtered out: an index
 * scan that walks every doc reads thousands, however it is named.
 */
export const rowsVisited = (scan: PlanNode) =>
  ((scan["Actual Rows"] ?? 0) + (scan["Rows Removed by Filter"] ?? 0)) *
  (scan["Actual Loops"] ?? 1);

const planDatabasePrefix = "zeke_plan_";

let staleDropped: Promise<void> | undefined;

/**
 * Drops stale plan databases left behind by killed runs (older timestamped
 * `zeke_plan_<ms>_<id>` names over an hour old).
 */
const dropStalePlanDatabases = async () => {
  const client = new Client({ connectionString: testDatabaseUrl });
  await client.connect();
  try {
    const result = await client.query<{ datname: string }>(
      "select datname from pg_database where datname like 'zeke\\_plan\\_%'",
    );
    const anHourAgo = Date.now() - 60 * 60_000;
    for (const { datname } of result.rows) {
      const made = /^zeke_plan_(\d+)_[0-9a-f_]+$/.exec(datname)?.[1];
      if (made !== undefined && Number(made) < anHourAgo) {
        await client.query(`drop database if exists "${datname}" with (force)`).catch(() => {});
      }
    }
  } finally {
    await client.end();
  }
};

/**
 * Clones {@link planTemplateDatabase} under an advisory lock so parallel
 * Vitest workers never collide with `source database is being accessed`.
 * Uses `STRATEGY WAL_LOG` to avoid forcing global Postgres checkpoints.
 */
const clonePlanDatabase = async (name: string) => {
  const client = new Client({ connectionString: testDatabaseUrlFor("postgres") });
  await client.connect();
  try {
    await client.query("select pg_advisory_lock(hashtext('zeke plan template'))");
    await client.query(
      `create database "${name}" template "${planTemplateDatabase}" strategy wal_log`,
    );
    await client.query(`alter database "${name}" set synchronous_commit = off`);
  } finally {
    await client.end();
  }
};

interface WorkerPlanDatabase {
  readonly scope: Scope.Closeable;
  readonly name: string;
  readonly database: Database["Service"];
  readonly truncateSql: string;
}

let workerPlan: Promise<WorkerPlanDatabase> | null = null;

const getWorkerPlanDatabase = () =>
  Effect.suspend(() => {
    if (workerPlan === null) {
      workerPlan = (async (): Promise<WorkerPlanDatabase> => {
        staleDropped ??= dropStalePlanDatabases();
        await staleDropped;
        const runId = process.env["ZEKE_PLAN_RUN_ID"] ?? `${Date.now()}`;
        const name = `${planDatabasePrefix}${runId}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
        await clonePlanDatabase(name);
        const url = testDatabaseUrlFor(name);
        const scope = Scope.makeUnsafe();
        try {
          const database = await Effect.runPromise(
            makeScopedDatabaseForTests(url).pipe(Scope.provide(scope)),
          );
          const tablesResult = await Effect.runPromise(
            drizzleOf(database).execute(
              sql`select tablename from pg_tables where schemaname = 'public' order by tablename`,
            ),
          );
          const tableNames = tablesResult.rows.flatMap((row) =>
            typeof row["tablename"] === "string" ? [`"public"."${row["tablename"]}"`] : [],
          );
          const truncateSql =
            tableNames.length === 0
              ? "select 1"
              : `truncate table ${tableNames.join(", ")} restart identity cascade`;
          return { scope, name, database, truncateSql };
        } catch (error) {
          await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => undefined);
          throw error;
        }
      })().catch((error) => {
        workerPlan = null;
        throw error;
      });
    }
    const current = workerPlan;
    return Effect.promise(() => current);
  });

let sharedLocal: {
  readonly scope: Scope.Closeable;
  readonly database: Promise<Database["Service"]>;
} | null = null;

const getSharedLocalDatabase = () =>
  Effect.suspend(() => {
    if (sharedLocal === null) {
      const scope = Scope.makeUnsafe();
      const database = Effect.runPromise(
        makeScopedDatabaseForTests(testDatabaseUrl).pipe(Scope.provide(scope)),
      ).catch((error) => {
        if (sharedLocal?.scope === scope) {
          sharedLocal = null;
        }
        return Effect.runPromise(Scope.close(scope, Exit.void)).then(() => Promise.reject(error));
      });
      sharedLocal = { scope, database };
    }
    const current = sharedLocal;
    return Effect.promise(() => current.database);
  });

/** Closes the per-file shared pool used by {@link atLocalDatabase}. */
export const closeSharedLocalDatabase = async () => {
  const current = sharedLocal;
  sharedLocal = null;
  if (current !== null) {
    await current.database.catch(() => undefined);
    await Effect.runPromise(Scope.close(current.scope, Exit.void));
  }
};

const provideSharedLocalDatabase = <A, E>(effect: Effect.Effect<A, E, Database | InsertedUsers>) =>
  Effect.gen(function* () {
    const database = yield* getSharedLocalDatabase();
    const insertedUsers: Array<string> = [];
    const cleanUp = Effect.suspend(() =>
      insertedUsers.length === 0 ? Effect.void : deleteUsers(...insertedUsers),
    ).pipe(Effect.orDie);
    return yield* effect.pipe(
      Effect.ensuring(cleanUp),
      Effect.provideService(InsertedUsers, insertedUsers),
      Effect.provideService(Database, database),
    );
  });

const provideDatabase = <A, E>(
  url: string,
  effect: Effect.Effect<A, E, Database | InsertedUsers>,
  options: { readonly deleteUsers: boolean },
) =>
  Effect.gen(function* () {
    const database = yield* makeDatabase(
      Effect.succeed(Redacted.make(refuseDevelopmentDatabase(url))),
    );
    const insertedUsers: Array<string> = [];
    const cleanUp = Effect.suspend(() =>
      !options.deleteUsers || insertedUsers.length === 0
        ? Effect.void
        : deleteUsers(...insertedUsers),
    ).pipe(Effect.orDie);
    return yield* effect.pipe(
      Effect.ensuring(cleanUp),
      Effect.provideService(InsertedUsers, insertedUsers),
      Effect.provideService(Database, database),
    );
    // The connection pool belongs to this scope and closes with it.
  }).pipe(Effect.scoped);

/**
 * Inserts a user straight into `users`, as the foreign keys need one. The
 * server's tests create users through Better Auth; this package has no
 * Better Auth. The surrounding {@link atDatabase} deletes the user. Its
 * email is verified unless `emailVerified` says otherwise.
 */
export const insertUser = (name: string, options: { readonly emailVerified?: boolean } = {}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const id = `test-${crypto.randomUUID()}`;
    yield* drizzle.insert(users).values({
      id,
      name,
      email: `${name.toLowerCase()}-${id}@test.invalid`,
      // Google's sign-in gives a verified email; a test may say otherwise.
      emailVerified: options.emailVerified ?? true,
    });
    (yield* InsertedUsers).push(id);
    return id;
  });

/** Deletes test users and every workspace they created or belong to. */
const deleteUsers = (...userIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const userId of userIds) {
      yield* deleteWorkspacesOfUserForTests(userId);
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle.delete(users).where(inArray(users.id, [...userIds]));
  });

/**
 * Runs `write` in a transaction of its own, starts `other`, waits until that
 * one is blocked by it, then runs `then` in the first and commits.
 */
export const whileBlocked = <A, E>(
  write: (tx: Transaction) => Effect.Effect<unknown, unknown>,
  other: Effect.Effect<A, E, Database>,
  then: (tx: Transaction) => Effect.Effect<unknown, unknown> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const holding = yield* Deferred.make<number>();
    const goOn = yield* Deferred.make<void>();
    const holder = yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* write(tx);
        const { rows } = yield* tx.execute<{ readonly pid: number }>(
          sql`select pg_backend_pid()::int as pid`,
        );
        yield* Deferred.succeed(holding, rows[0]?.pid ?? 0);
        yield* Deferred.await(goOn);
        yield* then(tx);
      }).pipe(Effect.orDie),
    ).pipe(Effect.forkChild);
    const pid = yield* Deferred.await(holding);
    const waiting = yield* other.pipe(Effect.exit, Effect.forkChild);
    const isBlocked = drizzle
      .execute(
        sql`select 1 from pg_stat_activity
          where datname = current_database() and ${pid}::int = any(pg_blocking_pids(pid))`,
      )
      .pipe(
        Effect.map((result) => result.rows.length > 0),
        Effect.mapError(toDatabaseError),
      );
    let blocked = yield* isBlocked;
    for (let tries = 0; !blocked && tries < 300; tries += 1) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
      blocked = yield* isBlocked;
    }
    assert.isTrue(blocked);
    yield* Deferred.succeed(goOn, undefined);
    yield* Fiber.join(holder);
    return yield* yield* Fiber.join(waiting);
  });

/** Turns sending or editing on from a screen that is up to date. */
export const turnOn = (
  connection: AgentConnection,
  access: { readonly canSend?: true; readonly canEdit?: true },
) =>
  Effect.gen(function* () {
    const { userId } = connection;
    const shown = yield* listWorkspacesForAgent({ userId, connection });
    return yield* setAgentConnectionAccess(connection, {
      ...access,
      placesSeen: agentPlacesSeen(connection, shown),
    });
  });
