import { defineRelationsPart, sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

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

// Our own tables. They answer which workspaces a person belongs to and what
// they may do there. Every operation on them lives in `workspaces.ts`.

/**
 * The roles a member can have in a workspace. The `workspace_members` CHECK
 * constraint allows exactly these, and `WorkspaceRole` in
 * `packages/shared/src/Workspaces.ts` lists the same; change all three
 * together.
 */
export const workspaceRoles = ["owner", "admin", "member", "guest"] as const;

export type WorkspaceRole = (typeof workspaceRoles)[number];

/**
 * A team's space, like a Slack workspace. Every other row we store will
 * belong to one.
 *
 * `created_by` is only a record of who made it. It is set to null when that
 * person's user is deleted, so deleting a user never deletes a team's
 * workspace. Who may do what is answered by `workspace_members`, never by
 * this column.
 */
export const workspaces = pgTable("workspaces", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * Who belongs to a workspace, and with which role. The primary key allows one
 * row per person per workspace. Deleting the workspace or the user deletes
 * the row.
 *
 * `access_ends_at` is a guest's optional end date. Once it has passed, the
 * guest is no longer a member for any check (`activeMember` in
 * `workspaces.ts`), but the row stays so the owner or an admin can extend or
 * remove it.
 */
export const workspaceMembers = pgTable(
  "workspace_members",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: workspaceRoles }).notNull(),
    accessEndsAt: timestamp("access_ends_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    // The primary key starts with the workspace, so listing one person's
    // workspaces needs its own index.
    index("workspace_members_user_id_idx").on(table.userId),
    // Exactly one owner per workspace: `createWorkspace` writes it, and no
    // operation makes or unmakes an owner. This index refuses a second one
    // whatever a future bug tries.
    uniqueIndex("workspace_members_one_owner_idx")
      .on(table.workspaceId)
      .where(sql`${table.role} = 'owner'`),
    // The same list as `workspaceRoles` above and `WorkspaceRole` in
    // `packages/shared/src/Workspaces.ts`; change all three together.
    check(
      "workspace_members_role_check",
      sql`${table.role} in ('owner', 'admin', 'member', 'guest')`,
    ),
    check(
      "workspace_members_access_ends_at_check",
      sql`${table.accessEndsAt} is null or ${table.role} = 'guest'`,
    ),
  ],
);

/**
 * The roles an invite can give: every role but `owner`. The
 * `workspace_invites` CHECK constraint allows exactly these, and
 * `grantableRoles` in `packages/shared/src/workspacePermissions.ts` lists the
 * same; change all three together.
 */
export const inviteRoles = ["admin", "member", "guest"] as const;

/**
 * An invite link to a workspace. Anyone holding its code can join with
 * `role`, so only a SHA-256 hash of the code is stored: a copy of this table
 * cannot be turned back into working links.
 *
 * A link is live while it is not revoked, not expired and not used up.
 * `expires_at` is seven days after creation, from Postgres' clock. A member
 * link is used by many people and is never used up; an admin or guest link
 * is for one person, and `used_at` records that it was spent (the CHECK
 * keeps `used_at` empty on member links). `guest_access_ends_at` is the end
 * date a guest link gives, and a guest link whose date has passed is not
 * live either.
 */
export const workspaceInvites = pgTable(
  "workspace_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    role: text("role", { enum: inviteRoles }).notNull(),
    codeHash: text("code_hash").notNull().unique(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true })
      .default(sql`now() + interval '7 days'`)
      .notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    usedAt: timestamp("used_at", { withTimezone: true }),
    guestAccessEndsAt: timestamp("guest_access_ends_at", { withTimezone: true }),
  },
  (table) => [
    // Listing a workspace's links, newest first.
    index("workspace_invites_workspace_id_idx").on(table.workspaceId, table.createdAt),
    // The same list as `inviteRoles` above; never `owner`.
    check("workspace_invites_role_check", sql`${table.role} in ('admin', 'member', 'guest')`),
    check(
      "workspace_invites_used_at_check",
      sql`${table.usedAt} is null or ${table.role} in ('admin', 'guest')`,
    ),
    check(
      "workspace_invites_guest_access_ends_at_check",
      sql`${table.guestAccessEndsAt} is null or ${table.role} = 'guest'`,
    ),
  ],
);
