import { assert, describe, it } from "@effect/vitest";
import { type DatabaseStatus, HealthReport } from "@zeke/shared";
import { Effect, Schema } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";
import { handleRequest } from "../src/handleRequest.ts";

/** The Worker's handler with a database that always reports `status`. */
const makeFetchWorker = (status: DatabaseStatus) =>
  HttpEffect.toWebHandler(
    handleRequest.pipe(
      Effect.provideService(DatabaseHealth, DatabaseHealth.of({ check: Effect.succeed(status) })),
    ),
  );

const fetchHealthReport = Effect.fn(function* (status: DatabaseStatus) {
  const response = yield* Effect.promise(() =>
    makeFetchWorker(status)(new Request("https://server.example/health")),
  );
  // The body carries the database status, so the HTTP status is always 200.
  assert.strictEqual(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);

  const body: unknown = yield* Effect.promise(() => response.json());
  return yield* Schema.decodeUnknownEffect(HealthReport)(body);
});

describe("handleRequest", () => {
  it.effect("answers GET /health with a HealthReport from the server", () =>
    Effect.gen(function* () {
      const report = yield* fetchHealthReport("ok");
      assert.strictEqual(report.service, "server");
      assert.strictEqual(report.status, "ok");
      assert.strictEqual(report.database, "ok");
    }),
  );

  it.effect("reports an unreachable database with a 200", () =>
    Effect.gen(function* () {
      const report = yield* fetchHealthReport("unreachable");
      assert.strictEqual(report.database, "unreachable");
    }),
  );

  it.effect("reports a server without a database with a 200", () =>
    Effect.gen(function* () {
      const report = yield* fetchHealthReport("none");
      assert.strictEqual(report.database, "none");
    }),
  );

  it.effect("answers any other path with 404", () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        makeFetchWorker("ok")(new Request("https://server.example/nope")),
      );
      assert.strictEqual(response.status, 404);
    }),
  );

  it.effect("answers a POST to /health with 404", () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        makeFetchWorker("ok")(new Request("https://server.example/health", { method: "POST" })),
      );
      assert.strictEqual(response.status, 404);
    }),
  );
});
