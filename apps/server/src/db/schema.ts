import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * One row per service, written by the health check: `GET /health` upserts
 * its service's row, so the table never grows. A successful write and
 * read-back proves the Worker can reach the database.
 */
export const healthChecks = pgTable("health_checks", {
  service: text("service").primaryKey(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
});
