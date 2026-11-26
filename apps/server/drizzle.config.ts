import { defineConfig } from "drizzle-kit";
import { localDatabaseUrl } from "./src/db/localDatabase.ts";

/**
 * drizzle-kit settings for `pnpm db:generate` (write a migration from the
 * schema) and `pnpm db:migrate` (apply pending migrations to the local
 * Postgres from `pnpm db:up`). Paths are relative to `apps/server`, where the
 * package scripts run.
 */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./migrations",
  dbCredentials: { url: localDatabaseUrl },
});
