import { assert, describe, it } from "@effect/vitest";
import { HealthReport } from "@zeke/shared";
import { DateTime, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { makeHealthReport } from "../src/main/healthReport.ts";

describe("makeHealthReport", () => {
  it.effect("reports the desktop as ok, with no database, encoded for IPC", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 10, 26, 12, 0, 0));

      const encoded = yield* makeHealthReport;
      assert.deepStrictEqual(encoded, {
        _tag: "HealthReport",
        service: "desktop",
        status: "ok",
        database: "none",
        checkedAt: "2026-11-26T12:00:00.000Z",
      });

      // The window receives this plain object; it must decode with the shared Schema.
      const decoded = yield* Schema.decodeEffect(HealthReport)(encoded);
      assert.strictEqual(DateTime.toEpochMillis(decoded.checkedAt), Date.UTC(2026, 10, 26, 12));
    }),
  );
});
