import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * One row per service. `checkDatabase` (behind `GET /health`) only reads
 * this table, so a successful read proves the database answers and its
 * migrations are applied; the package's integration test proves a write.
 */
export const healthChecks = pgTable("health_checks", {
  service: text("service").primaryKey(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
});
