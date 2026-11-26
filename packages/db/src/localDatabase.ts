/**
 * The local Postgres that `pnpm db:up` starts from `docker-compose.yml`. The
 * Worker's Hyperdrive `dev` origin, drizzle-kit and the tests all connect
 * with these values.
 *
 * They are development-only credentials for a container that listens on this
 * machine only, so they are not secrets. Never use them for a deployed
 * database. Keep them in sync with `docker-compose.yml` and the Postgres
 * service in `.github/workflows/ci.yml`.
 */
export const localDatabase = {
  host: "127.0.0.1",
  port: 54320,
  database: "zeke_desktop",
  user: "zeke_desktop",
  password: "local-dev-only",
} as const;

/** The same database as a connection URL. The local container has no TLS. */
export const localDatabaseUrl = `postgres://${localDatabase.user}:${localDatabase.password}@${localDatabase.host}:${localDatabase.port}/${localDatabase.database}?sslmode=disable`;
