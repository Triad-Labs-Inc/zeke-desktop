import { HealthReport } from "@zeke/shared";
import { DateTime, Effect } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { DatabaseHealth } from "./DatabaseHealth.ts";

const encodeHealthReport = HttpServerResponse.schemaJson(HealthReport);

/**
 * The Worker's fetch handler: `GET /health` answers, everything else is 404.
 * The health answer is always 200; its body says whether the database works.
 */
export const handleRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest;
  const { pathname } = new URL(request.originalUrl);

  if (request.method !== "GET" || pathname !== "/health") {
    return HttpServerResponse.text("Not found", { status: 404 });
  }

  const databaseHealth = yield* DatabaseHealth;
  const database = yield* databaseHealth.check;
  const checkedAt = yield* DateTime.now;
  return yield* encodeHealthReport({
    _tag: "HealthReport",
    service: "server",
    status: "ok",
    database,
    checkedAt,
  });
  // Encoding a report we just built cannot fail, so a failure here is a bug.
}).pipe(Effect.orDie);
