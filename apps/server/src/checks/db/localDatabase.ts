/**
 * THROWAWAY first-days check, not product code.
 *
 * The local Postgres that `pnpm db:up` starts from `docker-compose.yml`.
 * These are development-only credentials for a container that listens on
 * this machine only; they are not secrets and must never be used for a
 * deployed database. Keep them in sync with `docker-compose.yml`.
 */
export const localDatabase = {
  host: "127.0.0.1",
  port: 54320,
  database: "zeke_desktop",
  user: "zeke_desktop",
  password: "local-dev-only",
} as const;

/** The same database as a connection URL, for drizzle-kit. */
export const localDatabaseUrl = `postgres://${localDatabase.user}:${localDatabase.password}@${localDatabase.host}:${localDatabase.port}/${localDatabase.database}`;
