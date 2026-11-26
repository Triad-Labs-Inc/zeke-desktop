import * as Cloudflare from "@alchemy.run/cloudflare";
import { Redacted } from "effect";
import { localDatabase } from "./localDatabase.ts";

const localOrigin = {
  scheme: "postgres",
  host: localDatabase.host,
  port: localDatabase.port,
  database: localDatabase.database,
  user: localDatabase.user,
  password: Redacted.make(localDatabase.password),
} as const;

/**
 * The Hyperdrive connection the Worker uses under `alchemy dev`.
 *
 * Under `alchemy dev`, Alchemy creates no Hyperdrive configuration in
 * Cloudflare: the local Worker connects straight to the `dev` origin, the
 * Postgres in `docker-compose.yml`. `Server.ts` binds this resource only
 * under `alchemy dev`, so `origin`, which the type requires, never reaches
 * Cloudflare.
 *
 * At launch (issue #10), deployed stages get PlanetScale Postgres behind
 * Hyperdrive: `origin` becomes the PlanetScale origin and `dev` stays the
 * local container.
 */
export const DatabaseHyperdrive = Cloudflare.Hyperdrive.Connection("Database", {
  origin: localOrigin,
  // The local container has no TLS.
  dev: { ...localOrigin, sslmode: "disable" },
});
