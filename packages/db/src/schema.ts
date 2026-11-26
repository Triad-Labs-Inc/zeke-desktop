import { defineRelationsPart } from "drizzle-orm";
import { boolean, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * One row per service. `checkDatabase` (behind `GET /health`) only reads
 * this table, so a successful read proves the database answers and its
 * migrations are applied; the package's integration test proves a write.
 */
export const healthChecks = pgTable("health_checks", {
  service: text("service").primaryKey(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
});

// Better Auth's tables. They answer who a person is; which workspaces they
// belong to and what they may do there will live in our own tables.
//
// Started from Better Auth's CLI output (`auth@1.7.28 generate`, Drizzle
// relations v2 adapter with `usePlural: true`, Google and the bearer plugin;
// the Electron plugin adds no tables), then changed in two ways: every
// timestamp has a time zone, like `health_checks`, and table names are
// plural, because `user` is a reserved word in Postgres.
//
// Better Auth reads and writes these tables only through the adapter in
// `authDatabase.ts`, which addresses each table by its key in `authTables`
// and each column by its property name. Better Auth checks this shape when
// it starts using the database, and fails if a column it writes is missing.

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * A signed-in session. `token` is what the desktop app holds and sends as
 * `Authorization: Bearer`, and what the browser's signed session cookie
 * carries.
 */
export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (table) => [index("sessions_userId_idx").on(table.userId)],
);

/**
 * A sign-in method linked to a user: today only Google, one row per Google
 * account.
 *
 * The token columns stay empty: the server never calls Google after sign-in,
 * so the Better Auth options in `apps/server` clear them before every write.
 * `password` stays empty too, because email and password sign-in is off.
 * Better Auth's schema check still requires every one of these columns to
 * exist, so they cannot be left out.
 */
export const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("accounts_userId_idx").on(table.userId)],
);

/**
 * Short-lived values: the OAuth state of a Google sign-in in progress, and
 * the one-time codes the Electron plugin hands to the desktop app.
 */
export const verifications = pgTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("verifications_identifier_idx").on(table.identifier)],
);

/**
 * Better Auth's tables under the keys its adapter looks them up by: the
 * model name plus `s`, because the adapter runs with `usePlural: true`.
 */
export const authTables = { users, sessions, accounts, verifications };

/**
 * The relations Better Auth's adapter joins on, for example a session with
 * its user. The relation names are the ones the CLI generates; the adapter
 * looks them up by name.
 */
export const authRelations = defineRelationsPart(authTables, (r) => ({
  users: {
    sessions: r.many.sessions({ from: r.users.id, to: r.sessions.userId }),
    accounts: r.many.accounts({ from: r.users.id, to: r.accounts.userId }),
  },
  sessions: {
    user: r.one.users({ from: r.sessions.userId, to: r.users.id }),
  },
  accounts: {
    user: r.one.users({ from: r.accounts.userId, to: r.users.id }),
  },
}));
