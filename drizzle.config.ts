import { defineConfig } from "drizzle-kit";
import { localDatabaseUrl } from "./apps/server/src/checks/db/localDatabase.ts";

/**
 * drizzle-kit settings for `pnpm db:generate` (write a migration from the
 * schema) and `pnpm db:migrate` (apply pending migrations to the local
 * Postgres from `pnpm db:up`). Paths are relative to the repository root.
 */
export default defineConfig({
  dialect: "postgresql",
  schema: ["./apps/server/src/checks/db/schema.ts", "./apps/server/src/checks/db/authSchema.ts"],
  out: "./apps/server/src/checks/db/migrations",
  dbCredentials: { url: localDatabaseUrl },
});
