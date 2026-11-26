import { assert, describe, it } from "@effect/vitest";
import { DateTime, Effect, Exit, Schema } from "effect";
import { HealthReport } from "../src/index.ts";

const decode = Schema.decodeUnknownEffect(HealthReport);
const encode = Schema.encodeEffect(HealthReport);

describe("HealthReport", () => {
  it.effect("decodes the encoded form and encodes it back unchanged", () =>
    Effect.gen(function* () {
      const encoded = {
        _tag: "HealthReport",
        service: "server",
        status: "ok",
        database: "ok",
        checkedAt: "2026-01-02T03:04:05.000Z",
      };

      const report = yield* decode(encoded);
      assert.strictEqual(report.service, "server");
      assert.isTrue(DateTime.isDateTime(report.checkedAt));
      assert.strictEqual(DateTime.toEpochMillis(report.checkedAt), Date.UTC(2026, 0, 2, 3, 4, 5));

      assert.deepStrictEqual(yield* encode(report), encoded);
    }),
  );

  it.effect("rejects an unknown service", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        decode({
          _tag: "HealthReport",
          service: "mainframe",
          status: "ok",
          database: "none",
          checkedAt: "2026-01-02T03:04:05.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
    }),
  );

  it.effect("rejects an unknown database status", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        decode({
          _tag: "HealthReport",
          service: "server",
          status: "ok",
          database: "maybe",
          checkedAt: "2026-01-02T03:04:05.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
    }),
  );

  it.effect("rejects a timestamp that is not a date", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        decode({
          _tag: "HealthReport",
          service: "desktop",
          status: "ok",
          database: "none",
          checkedAt: "yesterday-ish",
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
    }),
  );
});
