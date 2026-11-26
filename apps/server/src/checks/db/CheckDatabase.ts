import * as Cloudflare from "@alchemy.run/cloudflare";
import { Redacted } from "effect";
import { localDatabase } from "./localDatabase.ts";

/**
 * THROWAWAY first-days check, not product code. Delete it once the real
 * database exists.
 *
 * It answers one question: can a Worker under `alchemy dev` reach Postgres
 * through a Hyperdrive binding and query it with Drizzle?
 *
 * Under `alchemy dev`, Alchemy creates no Hyperdrive configuration in
 * Cloudflare. The local Worker connects straight to the `dev` origin: the
 * Postgres in `docker-compose.yml`. The Stack declares this resource only
 * under `alchemy dev` (see `alchemy.run.ts`), so `origin`, which the type
 * requires, never reaches Cloudflare.
 *
 * LATER: deployed stages will get PlanetScale Postgres behind Hyperdrive.
 * `origin` then becomes the PlanetScale role's origin, and `dev` stays the
 * local container. Until then deployed stages have no database at all.
 */
const localOrigin = {
  scheme: "postgres",
  host: localDatabase.host,
  port: localDatabase.port,
  database: localDatabase.database,
  user: localDatabase.user,
  password: Redacted.make(localDatabase.password),
} as const;

export const CheckHyperdrive = Cloudflare.Hyperdrive.Connection("CheckHyperdrive", {
  origin: localOrigin,
  // The local container has no TLS.
  dev: { ...localOrigin, sslmode: "disable" },
  caching: { disabled: true },
});
