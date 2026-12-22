import { assert, describe, it } from "@effect/vitest";
import { Cause, Effect } from "effect";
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

  it.effect(
    "reports each sweep's failure and defect to onCause without skipping later sweeps",
    () =>
      Effect.gen(function* () {
        const ran: Array<string> = [];
        const reported: Array<Cause.Cause<unknown>> = [];
        yield* runSweepsApart(
          [
            Effect.sync(() => ran.push("files")).pipe(Effect.andThen(Effect.fail("broken"))),
            Effect.sync(() => ran.push("slack")).pipe(Effect.andThen(Effect.die("defect"))),
            Effect.sync(() => ran.push("last")),
          ],
          (cause) =>
            Effect.sync(() => {
              reported.push(cause);
            }),
        );
        assert.deepStrictEqual(ran, ["files", "slack", "last"]);
        assert.strictEqual(reported.length, 2);
        assert.isTrue(Cause.hasFails(reported[0]!));
        assert.isTrue(Cause.hasDies(reported[1]!));
      }),
  );
});
