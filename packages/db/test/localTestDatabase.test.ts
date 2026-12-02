import { assert, describe, it } from "@effect/vitest";
import { Cause, Effect, Exit } from "effect";
import { localDatabase, localDatabaseUrl } from "../src/index.ts";
import { appliedMigrationsMatch } from "../src/prepareTestDatabase.ts";
import {
  refuseDevelopmentDatabase,
  testDatabase,
  testDatabaseUrl,
  testDatabaseUrlFor,
} from "../src/testing.ts";
import { atDatabase } from "./testDatabase.ts";

/** The development database's name, on port 1, which refuses connections. */
const closedPortDevelopmentUrl = localDatabaseUrl.replace(`:${localDatabase.port}/`, ":1/");

describe("the test database", () => {
  it("is not the development database", () => {
    assert.notStrictEqual(testDatabase.database, localDatabase.database);
    assert.strictEqual(refuseDevelopmentDatabase(testDatabaseUrl), testDatabaseUrl);
  });

  it("refuses the development database, by name or by default", () => {
    // Without a database name, Postgres connects to the one named after the user.
    for (const url of [localDatabaseUrl, testDatabaseUrlFor("")]) {
      assert.throws(() => refuseDevelopmentDatabase(url), /must not connect to the development/);
    }
  });

  it("refuses a URL of another protocol, whose database it cannot read", () => {
    assert.throws(
      () => refuseDevelopmentDatabase("socket:/run/pg?db=zeke_desktop"),
      /^Tests connect with a postgres:\/\/ or postgresql:\/\/ URL, not a socket one\./,
    );
  });

  it("refuses a connection string that is not a URL, without quoting it", () => {
    assert.throws(
      () => refuseDevelopmentDatabase("host=127.0.0.1 password=secret"),
      /^Tests connect with a postgres:\/\/ URL[^]*cannot be checked/,
    );
  });

  it.effect("stops a test helper before it connects", () =>
    Effect.gen(function* () {
      let ran = false;
      const exit = yield* Effect.exit(
        atDatabase(
          closedPortDevelopmentUrl,
          Effect.sync(() => {
            ran = true;
          }),
        ),
      );
      assert.isFalse(ran);
      assert.include(
        Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "succeeded",
        "must not connect to the development database",
      );
    }),
  );
});

describe("the test database's applied migrations", () => {
  const local = [
    { name: "0001_first", hash: "a" },
    { name: "0002_second", hash: "b" },
  ];

  it("match when each is in the folder with its hash, new ones still to apply", () => {
    assert.isTrue(appliedMigrationsMatch([], local));
    assert.isTrue(appliedMigrationsMatch([{ name: "0001_first", hash: "a" }], local));
    assert.isTrue(appliedMigrationsMatch(local, local));
  });

  it("do not match after an edit, a regeneration or a switch to a branch without one", () => {
    assert.isFalse(appliedMigrationsMatch([{ name: "0001_first", hash: "edited" }], local));
    assert.isFalse(
      appliedMigrationsMatch([...local, { name: "0003_elsewhere", hash: "c" }], local),
    );
    assert.isFalse(appliedMigrationsMatch([{ name: null, hash: "a" }], local));
  });
});
