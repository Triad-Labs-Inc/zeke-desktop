import { assert, describe, it } from "@effect/vitest";
import { newestMigrationOf } from "../src/productionDatabase.ts";

describe("newestMigrationOf", () => {
  it("names the newest migration by its timestamped folder", () => {
    assert.strictEqual(
      newestMigrationOf({
        "20261127184154_backfill_general_channels/migration.sql": "b",
        "20261128132427_backfill_notes_spaces/migration.sql": "c",
        "20261126173702_glamorous_champions/migration.sql": "a",
      }),
      "20261128132427_backfill_notes_spaces/migration.sql",
    );
  });

  it("says none before any migration", () => {
    assert.strictEqual(newestMigrationOf({}), "none");
  });
});
