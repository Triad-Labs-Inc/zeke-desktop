import { inArray } from "drizzle-orm";
import { Client } from "pg";
import { Context, Effect, Redacted } from "effect";
import { drizzleOf } from "../src/Database.ts";
import { Database, localDatabaseUrl, makeDatabase } from "../src/index.ts";
import { users } from "../src/schema.ts";
import { deleteWorkspacesOfUserForTests } from "../src/testing.ts";

/**
 * Helpers for this package's tests against the real local Postgres. Start
 * it and apply the migrations first: `pnpm db:up && pnpm db:migrate`.
 */

export const timeout = 10_000;

/**
 * The plan tests' budget: `rebuildUnreadIndexForTests` waits for every
 * older transaction of the shared database, which other packages' tests
 * keep busy while `pnpm check` runs them side by side.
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
) =>
  Effect.gen(function* () {
    const database = yield* makeDatabase(Effect.succeed(Redacted.make(url)));
    const insertedUsers: Array<string> = [];
    const cleanUp = Effect.suspend(() =>
      insertedUsers.length === 0 ? Effect.void : deleteUsers(...insertedUsers),
    ).pipe(Effect.orDie);
    return yield* effect.pipe(
      Effect.ensuring(cleanUp),
      Effect.provideService(InsertedUsers, insertedUsers),
      Effect.provideService(Database, database),
    );
    // The connection pool belongs to this scope and closes with it.
  }).pipe(Effect.scoped);

export const atLocalDatabase = <A, E>(effect: Effect.Effect<A, E, Database | InsertedUsers>) =>
  atDatabase(localDatabaseUrl, effect);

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

/** The advisory lock the plan tests take around rebuilding `messages_unread_idx`. */
const unreadIndexLock = 7_310_514;

/**
 * Rebuilds `messages_unread_idx` and refreshes the statistics of
 * `messages`, for a plan test: on a database other tests churn at the same
 * time the partial index grows bloated and the planner can take another.
 * `concurrently`, since a plain reindex blocks every write to `messages`
 * (it deadlocked a race test running beside it), and under one session
 * advisory lock, held on a connection of its own, so two test files never
 * rebuild it at once.
 */
export const rebuildUnreadIndexForTests = Effect.promise(async () => {
  const client = new Client({ connectionString: localDatabaseUrl });
  await client.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [unreadIndexLock]);
    try {
      // A concurrent reindex waits for older transactions while it holds the
      // table's lock, so an `analyze messages` elsewhere can deadlock with
      // it: Postgres ends one of them, and each side tries again.
      for (let attempt = 1; ; attempt += 1) {
        try {
          await client.query("reindex index concurrently messages_unread_idx");
          await client.query("analyze messages");
          break;
        } catch (error) {
          if (attempt >= 5) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
    } finally {
      await client.query("select pg_advisory_unlock($1)", [unreadIndexLock]);
    }
  } finally {
    await client.end();
  }
});
