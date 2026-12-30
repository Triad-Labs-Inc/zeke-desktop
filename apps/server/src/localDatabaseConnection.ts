import { localDatabase } from "@zeke/db/localDatabase";
import { Redacted } from "effect";
import type { ConnectionProps } from "./DatabaseHyperdrive.ts";

const localOrigin = {
  scheme: "postgres",
  host: localDatabase.host,
  port: localDatabase.port,
  database: localDatabase.database,
  user: localDatabase.user,
  password: Redacted.make(localDatabase.password),
} as const;

/**
 * The local Worker's connection, to the Postgres in `docker-compose.yml`.
 * Under `alchemy dev`, Alchemy creates no Hyperdrive configuration in
 * Cloudflare: the local Worker connects straight to the `dev` origin. Only
 * a local Worker declares this connection, so `origin`, which the type
 * requires, never reaches Cloudflare. Imported dynamically below the
 * `__ALCHEMY_RUNTIME__` guard in `serverDatabase.ts` so neither this module
 * nor `@zeke/db` is bundled into the deployed Worker.
 */
export const localConnection: ConnectionProps = {
  origin: localOrigin,
  // The local container has no TLS.
  dev: { ...localOrigin, sslmode: "disable" },
};
