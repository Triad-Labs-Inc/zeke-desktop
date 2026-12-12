import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf, toDatabaseError } from "../src/Database.ts";
import { Database, DatabaseError, isDeterministicDatabaseError } from "../src/index.ts";
import { jsonbSafe } from "../src/slack/slackInbox.ts";
import { constraintFailureForTests } from "../src/testing.ts";
import { atLocalDatabase, timeout } from "./testDatabase.ts";

describe("which database failures would fail the same way again", () => {
  it.effect(
    "a constraint and a data exception are; a lost connection is not",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          assert.isTrue(isDeterministicDatabaseError(yield* constraintFailureForTests));
          const drizzle = drizzleOf(yield* Database);
          // A NUL in jsonb: SQLSTATE 22P05, a data exception.
          const nul = yield* drizzle
            .execute(sql`select ${'"\\u0000"'}::jsonb`)
            .pipe(Effect.mapError(toDatabaseError), Effect.flip);
          assert.isTrue(isDeterministicDatabaseError(nul));
          // A tsvector past its 1 MB limit: SQLSTATE 54000.
          const huge = yield* drizzle
            .execute(
              sql`select to_tsvector('simple', string_agg(md5(i::text), ' ')) from generate_series(1, 60000) as i`,
            )
            .pipe(Effect.mapError(toDatabaseError), Effect.flip);
          assert.isTrue(isDeterministicDatabaseError(huge));
          assert.isFalse(
            isDeterministicDatabaseError(
              new DatabaseError({ reason: "connection", cause: new Error("no connection") }),
            ),
          );
          // A query that failed for another reason (a missing table) is not a data failure.
          const missing = yield* drizzle
            .execute(sql`select 1 from no_such_table_for_tests`)
            .pipe(Effect.mapError(toDatabaseError), Effect.flip);
          assert.isFalse(isDeterministicDatabaseError(missing));
        }),
      ),
    timeout,
  );

  it("makes a Slack payload one jsonb takes: no NUL, no lone surrogate, keys too", () => {
    assert.deepStrictEqual(
      jsonbSafe({ "k\u0000ey": ["a\u0000b", "\ud800x", 1, null, { nested: "\u0000" }] }),
      { key: ["ab", "�x", 1, null, { nested: "" }] },
    );
  });
});
