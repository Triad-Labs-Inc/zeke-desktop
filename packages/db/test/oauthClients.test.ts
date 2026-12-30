import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { drizzleOf, inTransaction, toDatabaseError, type Transaction } from "../src/Database.ts";
import { Database, sweepUnapprovedOAuthClients } from "../src/index.ts";
import { sweepUnapprovedOAuthClientsWith } from "../src/oauthClients.ts";
import { oauthConsents } from "../src/schema.ts";
import {
  ageOAuthClientForTests,
  approveOAuthClientForTests,
  readOAuthClientForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

const id = (what: string) => `${what}-${crypto.randomUUID()}`;

/** A person's approval, as Better Auth stores it. */
const approve = (on: Pick<Transaction, "insert">, clientId: string, userId: string) =>
  on
    .insert(oauthConsents)
    .values({
      id: id("consent"),
      clientId,
      userId,
      scopes: ["read"],
      createdAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

describe("sweepUnapprovedOAuthClients", () => {
  it.effect(
    "deletes week-old apps nobody approved, and no other",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const forgotten = id("forgotten");
          const recent = id("recent");
          yield* ageOAuthClientForTests(forgotten, 24 * 7 + 1);
          yield* ageOAuthClientForTests(recent, 24 * 7 - 1);
          const approved = yield* Effect.forEach(
            ["consent", "refresh", "access"] as const,
            (kind) =>
              Effect.gen(function* () {
                const clientId = id(kind);
                yield* ageOAuthClientForTests(clientId, 24 * 90);
                yield* approveOAuthClientForTests(clientId, ada, kind);
                return clientId;
              }),
          );

          assert.isAtLeast(yield* sweepUnapprovedOAuthClients, 1);

          assert.isUndefined(yield* readOAuthClientForTests(forgotten));
          for (const kept of [recent, ...approved]) {
            assert.isDefined(yield* readOAuthClientForTests(kept), kept);
          }
        }),
      ),
    timeout,
  );

  it.effect(
    "looks again once it holds an app, and sees an approval it had missed",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const clientId = id("missed");
          yield* ageOAuthClientForTests(clientId, 24 * 90);
          yield* sweepUnapprovedOAuthClientsWith((tx) => approve(tx, clientId, ada));
          assert.isDefined(yield* readOAuthClientForTests(clientId));
        }),
      ),
    timeout,
  );

  it.live(
    "never deletes an approval another connection is making",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const drizzle = drizzleOf(yield* Database);
          const ada = yield* insertUser("Ada");
          const [first, second] = [id("first"), id("second")];
          yield* ageOAuthClientForTests(first, 24 * 90);
          yield* ageOAuthClientForTests(second, 24 * 90);

          // The first approval is written, not committed, when the sweep starts.
          const written = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const approvingFirst = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* approve(tx, first, ada);
              yield* Deferred.succeed(written, undefined);
              yield* Deferred.await(release);
            }),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(written);

          // The second starts while the sweep holds its app: it waits, then fails.
          const locked = yield* Deferred.make<number>();
          const seenWaiting = yield* Deferred.make<void>();
          const sweeping = yield* sweepUnapprovedOAuthClientsWith((tx) =>
            Effect.gen(function* () {
              const { rows } = yield* tx
                .execute<{ readonly pid: number }>(sql`select pg_backend_pid()::int as pid`)
                .pipe(Effect.mapError(toDatabaseError));
              yield* Deferred.succeed(locked, rows[0]?.pid ?? 0);
              yield* Deferred.await(seenWaiting);
            }),
          ).pipe(Effect.forkChild);
          const sweepPid = yield* Deferred.await(locked);
          const approvingSecond = yield* approve(drizzle, second, ada).pipe(
            Effect.exit,
            Effect.forkChild,
          );
          const waits = drizzle
            .execute(
              sql`select 1 from pg_stat_activity
                where datname = current_database()
                  and ${sweepPid}::int = any(pg_blocking_pids(pid))`,
            )
            .pipe(
              Effect.map((result) => result.rows.length > 0),
              Effect.mapError(toDatabaseError),
            );
          let waiting = yield* waits;
          for (let tries = 0; !waiting && tries < 200; tries++) {
            yield* Effect.sleep("10 millis");
            waiting = yield* waits;
          }
          yield* Deferred.succeed(seenWaiting, undefined);
          assert.isTrue(waiting, "the approval waits for the sweep");
          yield* Fiber.join(sweeping);
          assert.isTrue(Exit.isFailure(yield* Fiber.join(approvingSecond)));
          assert.isUndefined(yield* readOAuthClientForTests(second));

          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(approvingFirst);
          assert.isDefined(yield* readOAuthClientForTests(first));
        }),
      ),
    timeout,
  );
});
