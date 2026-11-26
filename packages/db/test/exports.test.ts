import { assert, describe, it } from "@effect/vitest";
import * as publicApi from "../src/index.ts";

describe("@zeke/db exports", () => {
  // Tables, the Drizzle clients and the `pg` pool stay inside the package
  // (AGENTS.md design decision 1). Exporting one, even by accident, changes
  // this list and fails here: decide on purpose, then update it.
  it("exports exactly the intended operations and nothing else", () => {
    assert.deepStrictEqual(Object.keys(publicApi).toSorted(), [
      "Database",
      "DatabaseError",
      "checkDatabase",
      "localDatabase",
      "localDatabaseUrl",
      "makeAuthDatabase",
      "makeDatabase",
    ]);
  });
});
