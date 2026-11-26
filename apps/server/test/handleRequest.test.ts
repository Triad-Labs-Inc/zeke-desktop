import { assert, describe, it } from "@effect/vitest";
import { HealthReport } from "@zeke/shared";
import { Effect, Schema } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import { handleRequest } from "../src/handleRequest.ts";

const fetchWorker = HttpEffect.toWebHandler(handleRequest);

describe("handleRequest", () => {
  it.effect("answers GET /health with a HealthReport from the server", () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        fetchWorker(new Request("https://server.example/health")),
      );
      assert.strictEqual(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /application\/json/);

      const body: unknown = yield* Effect.promise(() => response.json());
      const report = yield* Schema.decodeUnknownEffect(HealthReport)(body);
      assert.strictEqual(report.service, "server");
      assert.strictEqual(report.status, "ok");
    }),
  );

  it.effect("answers any other path with 404", () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        fetchWorker(new Request("https://server.example/nope")),
      );
      assert.strictEqual(response.status, 404);
    }),
  );

  it.effect("answers a POST to /health with 404", () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        fetchWorker(new Request("https://server.example/health", { method: "POST" })),
      );
      assert.strictEqual(response.status, 404);
    }),
  );
});
