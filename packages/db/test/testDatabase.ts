import { inArray, sql } from "drizzle-orm";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { Context, Effect, Exit, Redacted, Schema, Scope } from "effect";
import { drizzleOf } from "../src/Database.ts";
import { Database, makeDatabase } from "../src/index.ts";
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
    runAdminSql(`CREATE DATABASE "${name}"`).pipe(Effect.as(testDatabaseUrlFor(name))),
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
 * Runs `effect` on a database of its own: cloned from the pre-migrated
 * {@link planTemplateDatabase} (`STRATEGY FILE_COPY`, ~20ms vs running all
 * Drizzle migrations per test) and dropped afterwards (`with (force)`), also
 * when `effect` fails or an assertion in it throws. A run that was killed
 * leaves its databases behind: the first plan test of each worker drops those
 * over an hour old ({@link dropStalePlanDatabases}).
 *
 * For plan tests. On the shared database every other test file inserts and
 * deletes rows while a plan test runs, so its indexes bloat and its
 * statistics lag, and the planner can choose another plan than a fresh
 * database would: the plan tests flaked under `pnpm check`. Here nothing
 * else writes, and a plan test calls {@link analyzePlanDatabase} before it
 * explains.
 */
export const atPlanDatabase = <A, E>(effect: Effect.Effect<A, E, Database | InsertedUsers>) => {
  // Its creation time is in its name, for dropStalePlanDatabases.
  const name = `${planDatabasePrefix}${Date.now()}_${crypto.randomUUID().replaceAll("-", "")}`;
  const url = testDatabaseUrlFor(name);
  return Effect.acquireUseRelease(
    Effect.promise(async () => {
      staleDropped ??= dropStalePlanDatabases();
      await staleDropped;
      await clonePlanDatabase(name);
    }),
    // The whole database goes afterwards: no user needs deleting first.
    () => provideDatabase(url, effect, { deleteUsers: false }),
    () => Effect.promise(() => asAdmin(`drop database if exists "${name}" with (force)`)),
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
 * Drops the plan databases a killed run left: only names of the form
 * `zeke_plan_<milliseconds>_<id>` whose time is over an hour ago, so a run
 * beside this one keeps its own, and nothing else on the server is touched.
 * A drop that fails (another worker dropping the same one) is left to the
 * next run.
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
      const made = /^zeke_plan_(\d+)_[0-9a-f]{32}$/.exec(datname)?.[1];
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
 */
const clonePlanDatabase = async (name: string) => {
  const client = new Client({ connectionString: testDatabaseUrlFor("postgres") });
  await client.connect();
  try {
    await client.query("select pg_advisory_lock(hashtext('zeke plan template'))");
    await client.query(
      `create database "${name}" template "${planTemplateDatabase}" strategy file_copy`,
    );
  } finally {
    await client.end();
  }
};

/** Runs one statement as the local superuser, on the maintenance database. */
const asAdmin = async (statement: string) => {
  const client = new Client({ connectionString: testDatabaseUrlFor("postgres") });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
};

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
