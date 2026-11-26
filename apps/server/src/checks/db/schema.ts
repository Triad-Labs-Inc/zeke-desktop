import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

/**
 * THROWAWAY first-days check, not product code. The one table the database
 * check writes to and reads from. Delete it with the check.
 */
export const checkRows = pgTable("check_rows", {
  id: serial("id").primaryKey(),
  note: text("note").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
