import { inArray } from "drizzle-orm";
import { Effect, Redacted } from "effect";
import { drizzleOf } from "../src/Database.ts";
import { Database, localDatabaseUrl, makeDatabase } from "../src/index.ts";
import { users } from "../src/schema.ts";
import { deleteWorkspacesOfUserForTests } from "../src/testing.ts";

/**
 * Helpers for this package's tests against the real local Postgres. Start
 * it and apply the migrations first: `pnpm db:up && pnpm db:migrate`.
 */

export const timeout = 10_000;

/** Builds the database at `url` and provides it to `effect`. */
export const atDatabase = <A, E>(url: string, effect: Effect.Effect<A, E, Database>) =>
  Effect.gen(function* () {
    const database = yield* makeDatabase(Effect.succeed(Redacted.make(url)));
    return yield* effect.pipe(Effect.provideService(Database, database));
    // The connection pool belongs to this scope and closes with it.
  }).pipe(Effect.scoped);

export const atLocalDatabase = <A, E>(effect: Effect.Effect<A, E, Database>) =>
  atDatabase(localDatabaseUrl, effect);

/**
 * Inserts a user straight into `users`, as the foreign keys need one. The
 * server's tests create users through Better Auth; this package has no
 * Better Auth.
 */
export const insertUser = (name: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const id = `test-${crypto.randomUUID()}`;
    yield* drizzle
      .insert(users)
      .values({ id, name, email: `${name.toLowerCase()}-${id}@test.invalid` });
    return id;
  });

/** Deletes test users and every workspace they created or belong to. */
export const deleteUsers = (...userIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const userId of userIds) {
      yield* deleteWorkspacesOfUserForTests(userId);
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle.delete(users).where(inArray(users.id, [...userIds]));
  });
