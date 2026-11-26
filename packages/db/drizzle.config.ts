import { defineConfig } from "drizzle-kit";
import { localDatabaseUrl } from "./src/localDatabase.ts";

/**
 * drizzle-kit settings for `pnpm db:generate` (write a migration from the
 * schema) and `pnpm db:migrate` (apply pending migrations to the local
 * Postgres from `pnpm db:up`). Paths are relative to `packages/db`, where the
 * package scripts run.
 */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./migrations",
  dbCredentials: { url: localDatabaseUrl },
});
