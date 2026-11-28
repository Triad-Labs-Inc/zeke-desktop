import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Logger, Ref } from "effect";
import { makeCoalesced } from "../src/main/live/coalesced.ts";
import { settle } from "./accountsFakes.ts";

/** `coalesced` (`src/main/live/coalesced.ts`), which `Live` runs every load after a notice through. */

const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 10; index += 1) yield* settle;
});

describe("coalesced", () => {
  it.effect("runs once more after a run that is out, however often it was asked", () =>
    Effect.gen(function* () {
      const coalesced = yield* makeCoalesced(yield* Effect.scope);
      const runs = yield* Ref.make(0);
      const gate = yield* Deferred.make<void>();
      const work = Ref.update(runs, (count) => count + 1).pipe(
        Effect.andThen(Deferred.await(gate)),
      );
      for (let index = 0; index < 5; index += 1) yield* coalesced("load", work);
      yield* settleALot;
      assert.strictEqual(yield* Ref.get(runs), 1);
      yield* Deferred.succeed(gate, undefined);
      yield* settleALot;
      assert.strictEqual(yield* Ref.get(runs), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("runs again after a run that ended in a defect, and logs a fixed sentence", () =>
    Effect.gen(function* () {
      const logLines: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      const runs = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const coalesced = yield* makeCoalesced(yield* Effect.scope);
        const work = Ref.updateAndGet(runs, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            count === 1 ? Effect.die(new Error("secret-token-in-a-defect")) : Effect.void,
          ),
        );
        yield* coalesced("load", work);
        yield* settleALot;
        yield* coalesced("load", work);
        yield* settleALot;
      }).pipe(Effect.scoped, Effect.provide(Logger.layer([collectLogs])));
      assert.strictEqual(yield* Ref.get(runs), 2);
      assert.lengthOf(logLines, 1);
      assert.include(logLines[0], "A load after a live notice failed unexpectedly.");
      assert.notInclude(logLines[0], "secret-token-in-a-defect");
    }),
  );
});
