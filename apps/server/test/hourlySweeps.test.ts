import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { runSweepsApart } from "../src/hourlySweeps.ts";

describe("the hourly sweeps", () => {
  it.effect("each run whatever the one before did: failed, died or worked", () =>
    Effect.gen(function* () {
      const ran: Array<string> = [];
      yield* runSweepsApart([
        Effect.sync(() => ran.push("files")).pipe(Effect.andThen(Effect.fail("broken"))),
        Effect.sync(() => ran.push("slack")).pipe(Effect.andThen(Effect.die("defect"))),
        Effect.sync(() => ran.push("last")),
      ]);
      assert.deepStrictEqual(ran, ["files", "slack", "last"]);
    }),
  );
});
