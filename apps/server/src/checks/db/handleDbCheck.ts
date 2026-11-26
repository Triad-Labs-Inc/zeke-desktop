import { desc } from "drizzle-orm";
import { Effect } from "effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { CheckDb } from "../devOnlyChecks.ts";
import { checkRows } from "./schema.ts";

/**
 * THROWAWAY first-days check, not product code.
 *
 * Can the Worker reach Postgres through a Hyperdrive binding and query it
 * with Drizzle?
 *
 * - `POST /check/db` inserts a row and returns it.
 * - `GET /check/db` returns the five newest rows.
 */
export const handleDbCheck = Effect.fn(
  function* (request: HttpServerRequest, db: CheckDb) {
    if (request.method === "POST") {
      const inserted = yield* db
        .insert(checkRows)
        .values({ note: `first-days check at ${new Date().toISOString()}` })
        .returning();
      return HttpServerResponse.jsonUnsafe({ ok: true, inserted });
    }
    if (request.method === "GET") {
      const rows = yield* db.select().from(checkRows).orderBy(desc(checkRows.id)).limit(5);
      return HttpServerResponse.jsonUnsafe({ ok: true, rows });
    }
    return HttpServerResponse.text("Method not allowed", { status: 405 });
  },
  Effect.catchTag("EffectDrizzleQueryError", (error) =>
    Effect.succeed(
      HttpServerResponse.jsonUnsafe(
        { ok: false, check: "db", error: "EffectDrizzleQueryError", message: error.message },
        { status: 502 },
      ),
    ),
  ),
);
