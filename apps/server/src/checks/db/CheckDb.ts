import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import { desc } from "drizzle-orm";
import { Effect } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { CheckHyperdrive } from "./CheckDatabase.ts";
import { checkRows } from "./schema.ts";

/**
 * THROWAWAY first-days check, not product code. Delete it with the rest of
 * `checks/`.
 *
 * A Worker of its own, so the Stack can leave the database check out of
 * `alchemy dev` without touching the main Worker.
 *
 * - `POST /check/db` inserts a row through Hyperdrive and returns it.
 * - `GET /check/db` returns the five newest rows.
 */
export default class CheckDb extends Cloudflare.Worker<CheckDb>()(
  "CheckDb",
  { main: import.meta.url },
  Effect.gen(function* () {
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(CheckHyperdrive);
    // The connection pool opens on the first query of each request and
    // closes when the request ends, so no pool outlives a request. Hyperdrive
    // pools in transaction mode, so named prepared statements are turned off
    // as the `Drizzle.Postgres` docs advise.
    const db = yield* Drizzle.Postgres(hyperdrive.connectionString, {
      client: { prepare: false },
    });

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const { pathname } = new URL(request.originalUrl);
        if (pathname !== "/check/db") {
          return HttpServerResponse.text("Not found", { status: 404 });
        }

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
      }).pipe(
        Effect.catchTag("EffectDrizzleQueryError", (error) =>
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { ok: false, check: "db", error: "EffectDrizzleQueryError", message: error.message },
              { status: 502 },
            ),
          ),
        ),
      ),
    };
  }).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding)),
) {}
