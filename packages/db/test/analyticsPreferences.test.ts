import { assert, describe, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf } from "../src/Database.ts";
import { findAnalyticsEnabled, saveAnalyticsEnabled } from "../src/index.ts";
import { analyticsPreferences, users } from "../src/schema.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

describe("a person's analytics preference", () => {
  it.live(
    "is on with no row, saved for that person alone, and deleted with them",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          assert.isTrue(yield* findAnalyticsEnabled(ada));

          yield* saveAnalyticsEnabled(ada, false);
          yield* saveAnalyticsEnabled(ada, false);
          assert.isFalse(yield* findAnalyticsEnabled(ada));
          assert.isTrue(yield* findAnalyticsEnabled(grace));

          yield* saveAnalyticsEnabled(ada, true);
          assert.isTrue(yield* findAnalyticsEnabled(ada));

          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.delete(users).where(eq(users.id, ada));
          const rows = yield* drizzle
            .select()
            .from(analyticsPreferences)
            .where(eq(analyticsPreferences.userId, ada));
          assert.deepStrictEqual(rows, []);
        }),
      ),
    timeout,
  );
});
