import { channelDescriptionMaxLength, generalChannelName } from "@zeke/shared/channelNames";
import { inviteLifetimeDays } from "@zeke/shared/desktopInvites";
import { appBuilds } from "@zeke/shared/desktopSignIn";
import {
  channelNotifyValues,
  defaultChannelNotify,
  defaultNotificationSettings,
  notifyAboutValues,
} from "@zeke/shared/notifySettings";
import {
  fileKinds,
  filePreviewMaxSize,
  maxFilesPerMessage,
  maxFileSize,
  maxImageSide,
  maxMediaDurationMillis,
  maxPdfPages,
  maxPreviewWrites,
  mediaKinds,
  mediaKindsWithPreview,
  mediaKindsWithSize,
  previewKinds,
} from "@zeke/shared/messageFileRules";
import {
  customEmojiMaxBytes,
  customEmojiMaxSide,
  customEmojiNameMaxLength,
  type SlackEmojiSkipReason,
} from "@zeke/shared/customEmojiNames";
import {
  pushBundleIdMaxLength,
  pushEnvironments,
  pushPlatforms,
  pushTokenMaxLength,
} from "@zeke/shared/PushDevices";
import { slackUnlinkReasons } from "@zeke/shared/slackChannelLimits";
import { slackDmRevokedReasons, slackDmSyncStates } from "@zeke/shared/slackDms";
import { slackSharedInviteStatuses } from "@zeke/shared/slackSharedChannels";
import {
  slackAutoSyncHeldReasons,
  slackAutoSyncReasons,
  slackAutoSyncStates,
} from "@zeke/shared/slackAutoSync";
import { slackFileReasons, slackFilesPerMessage } from "@zeke/shared/slackFiles";
import { slackPosters } from "@zeke/shared/slackBot";
import { slackNotSentReasons } from "@zeke/shared/slackNotSent";
import { slackHistoryFailures, slackHistoryWaitings } from "@zeke/shared/slackHistoryFailures";
import { maxRecentRepliers } from "@zeke/shared/threadSummaries";
import { agentNameMaxLength } from "@zeke/shared/sentByAgent";
import {
  docImageContentTypes,
  docImageMaxBytes,
  docImageMaxPixels,
  docImageMaxSide,
} from "@zeke/shared/docImageRules";
import {
  type DocAccessRole,
  docAccessRoles,
  docBlockIdPattern,
  docBlockKinds,
  docChangeKinds,
  docCommentBodyMaxLength,
  docCommentMaxMentions,
  docCommentQuoteMaxLength,
  docFolderNameMaxLength,
  docKinds,
  docStartFormatVersion,
  docTitleMaxLength,
  spaceDescriptionMaxLength,
  spaceNameMaxLength,
} from "@zeke/shared/docRules";
import { retentionChoices } from "@zeke/shared/messageRetention";
import { savedItemStatuses } from "@zeke/shared/savedItemRules";
import { grantableRoles } from "@zeke/shared/workspacePermissions";
import { defineRelationsPart, type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * `('a', 'b')` for a CHECK constraint, from a list of plain lowercase
 * words in our own code (never a value from a request).
 */
const valueList = (values: ReadonlyArray<string>) =>
  sql.raw(`(${values.map((value) => `'${value}'`).join(", ")})`);

/**
 * A `bytea` column read and written as plain bytes. `pg` sends any typed
 * array as bytes and reads `bytea` back as a `Buffer`, which is one, so no
 * code here needs Node's `Buffer` type.
 */
const bytes = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

/** Whether a Zeke workspace's Slack link is in use (`slack_workspaces.status`). */
export const slackWorkspaceStatuses = ["connected", "disconnected"] as const;

/** Who ended a Slack link: an owner or admin, or Slack uninstalling the app. */
export const slackDisconnectReasons = ["admin", "slack"] as const;

/**
 * The Zeke Sync bot of a workspace's Slack connection
 * (`slack_workspaces.bot_state`): never approved, its token held, or its
 * token gone (Slack revoked it, it no longer decrypts, or the connection
 * ended).
 */
export const slackBotStates = ["none", "ready", "revoked"] as const;

/** Whose Slack token waits to be revoked (`slack_tokens_to_revoke.kind`). */
export const slackRevokeKinds = ["user", "bot"] as const;

/**
 * Why Zeke's last try to put the Zeke Sync bot in a linked channel did
 * not (`slack_links.bot_join_failure`): a private channel with nobody
 * acting who can invite it, Slack refusing the join or the invite, or
 * Slack's rate limit (the sweep tries a public channel again).
 */
export const slackBotJoinFailures = ["no-inviter", "refused", "rate-limited"] as const;

/** Whether a member's Slack token works (`slack_accounts.status`). */
export const slackAccountStatuses = ["connected", "revoked"] as const;

/**
 * Why a member's Slack token stopped working (`slack_accounts.revoked_reason`):
 * Slack ended it, or Zeke can no longer decrypt it (the token key changed).
 */
export const slackRevokedReasons = ["slack", "unreadable"] as const;

/** What a Slack connection attempt is for (`slack_oauth_attempts.purpose`). */
export const slackConnectPurposes = ["workspace", "own"] as const;

/** Which app a Slack connection attempt returns to, by its name in `appLinkScheme`. */
export const slackDesktopBuilds = appBuilds;

/** How long each one-time value of a Slack connection attempt works. */
export const slackAttemptLifetimeMinutes = 10;

/** Whether a Slack person is a person or a Slack app or bot (`slack_people.kind`). */
export const slackPersonKinds = ["person", "app"] as const;

/** How a Slack person is matched to a member (`slack_people.match`). */
export const slackMatchKinds = ["email", "account", "admin", "none"] as const;

/** The longest Slack name, display name or sort key `slack_people` keeps. */
export const slackPersonNameMaxLength = 100;

/** Whether a Slack channel is linked to a Zeke channel now (`slack_links.status`). */
export const slackLinkStatuses = ["active", "unlinked"] as const;

/** The two steps of reading a workspace's Slack channels (`slack_channel_reads.phase`). */
export const slackChannelReadPhases = ["list", "members"] as const;

/** The longest Slack channel name `slack_channels` keeps; Slack's are at most 80 characters. */
export const slackChannelNameMaxLength = 100;

/**
 * What kind of Slack conversation a `slack_channels` row represents: a
 * named public/private `channel`, a 1:1 DM (`im`), or a group DM (`mpim`).
 * Channels appear on the Channels tab and may be auto-synced or joined by
 * the Zeke Sync bot; `im` and `mpim` are strictly excluded from all of
 * those and synced only per opted-in person via `slack_dm_syncs`.
 */
export const slackChannelKinds = ["channel", "im", "mpim"] as const;

export type SlackChannelKind = (typeof slackChannelKinds)[number];

/** Where a per-user DM sync link row stands (`slack_dm_sync_links.state`). */
export const slackDmSyncLinkStates = ["active", "stopped", "removing"] as const;

export type SlackDmSyncLinkState = (typeof slackDmSyncLinkStates)[number];

/**
 * Where a Slack event stands in `slack_inbox`: `queued` until it is done
 * with, `done` once it is, `failed` once it was tried too often.
 */
export const slackInboxStates = ["queued", "done", "failed"] as const;

/**
 * Where a Slack history copy stands (`slack_history_copies.state`):
 * `queued` until its first step, `copying`, `done`, or `failed` when it
 * cannot be copied at all (`failure` says why).
 */
export const slackHistoryStates = ["queued", "copying", "done", "failed"] as const;

/** Why a Slack history copy failed (`slack_history_copies.failure`): the shared list says each. */
export { slackHistoryFailures };

/** Why a copy still to do is not moving (`slack_history_copies.waiting`). */
export { slackHistoryWaitings };

/**
 * What a held live event waits for (`slack_history_holds.kind`): the copy
 * writing one message, or reading every reply of one thread.
 */
export const slackHistoryHoldKinds = ["message", "thread"] as const;

/** Where a message of a linked channel was first written (`slack_messages.origin`). */
export const slackMessageOrigins = ["slack", "zeke"] as const;

/**
 * Why the map holds a Slack message with no Zeke message
 * (`slack_messages.skip_reason`): `empty`, it has nothing Zeke can show (no
 * text and no file). A row skipped by a Worker from before files says
 * none: it was a message of files alone, which the pickup of skipped
 * messages (`slackFiles.ts`) reads again and writes.
 */
export const slackSkipReasons = ["empty"] as const;

/**
 * Where a Slack file of a message from Slack stands (`slack_files.state`):
 * `queued` until the file copy has copied it; `copied`, one of the
 * message's own files now (`file_id`); `in-slack`, left in Slack
 * (`reason` says why), shown as a card with "Open in Slack".
 */
export const slackFileCopyStates = ["queued", "copied", "in-slack"] as const;

/**
 * What a Zeke write asks Slack to do as its author
 * (`slack_outbound.kind`): post a message, edit it, delete it, or set the
 * author's reaction (added or taken back, as Zeke holds it when the job
 * runs).
 */
export const slackOutboundKinds = ["post", "edit", "delete", "reaction"] as const;

/**
 * Where a job to Slack stands (`slack_outbound.state`): `queued` until it
 * runs; `posting` while its call is out; `unknown` when the call went and
 * no answer came back, so it may have reached Slack; `done`; `skipped`,
 * when there was nothing to do (the link turned off, the message gone, a
 * target never in Slack); `failed`, given up (`failure` says why), which
 * the author sees as "Not sent to Slack" with Try again.
 */
export const slackOutboundStates = [
  "queued",
  "posting",
  "unknown",
  "done",
  "skipped",
  "failed",
] as const;

/**
 * Why a job to Slack failed (`slack_outbound.failure`): the reasons and
 * their words are `slackNotSent.ts` in `@zeke/shared`, for the window too.
 */
export const slackOutboundFailures = slackNotSentReasons;

/**
 * Who a job to Slack goes as (`slack_outbound.poster`), and who posted a
 * message Zeke wrote to Slack (`slack_messages.posted_by`):
 * `slackPosters` in `@zeke/shared/slackBot`.
 */
export const slackOutboundPosters = slackPosters;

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

// Connected agents (`apps/server/src/connectedAgents`): apps such as Claude
// Code that a person lets into Zeke through OAuth. These are the tables of
// `@better-auth/oauth-provider`, with the columns its schema lists, whether
// or not this server fills them: the adapter's schema check wants them all.
// Which of them a client's registration can fill is decided in the server.

/**
 * An app that asked to connect: one that registered itself, or one known by
 * the address of its metadata document, which is then its `clientId`.
 * Anyone can add one, so a row says nothing about who the app really is;
 * the hourly sweep deletes those nobody approved (`oauthClients.ts`).
 */
export const oauthClients = pgTable(
  "oauth_clients",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    clientDiscoveryId: text("client_discovery_id"),
    disabled: boolean("disabled").default(false),
    skipConsent: boolean("skip_consent"),
    enableEndSession: boolean("enable_end_session"),
    subjectType: text("subject_type"),
    scopes: text("scopes").array(),
    clientCredentialsScopes: text("client_credentials_scopes").array(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: text("contacts").array(),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").array().notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: boolean("backchannel_logout_session_required"),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types").array(),
    responseTypes: text("response_types").array(),
    requirePKCE: boolean("require_pkce"),
    dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
    referenceId: text("reference_id"),
    metadata: jsonb("metadata"),
    // Ours, not Better Auth's: when someone first approved it. The sweep then
    // leaves it, so an app that was disconnected can still connect again with
    // the registration it kept.
    approvedAt: timestamp("approved_at", { withTimezone: true }),
  },
  (table) => [
    index("oauth_clients_user_id_idx").on(table.userId),
    // The sweep's: the oldest registrations nobody approved.
    index("oauth_clients_created_at_idx")
      .on(table.createdAt)
      .where(sql`${table.approvedAt} is null`),
  ],
);

/** What tokens are for: one row, the address of Zeke's MCP server. */
export const oauthResources = pgTable("oauth_resources", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes").array(),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean("dpop_bound_access_tokens_required").default(false),
  disabled: boolean("disabled").default(false),
  createdAt: timestamp("created_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
  policyVersion: integer("policy_version").default(1),
  metadata: jsonb("metadata"),
});

/** Which apps may ask for which resource: each app, for the one. */
export const oauthClientResources = pgTable(
  "oauth_client_resources",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => oauthResources.identifier, { onDelete: "cascade" }),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("oauth_client_resources_client_id_resource_id_key").on(
      table.clientId,
      table.resourceId,
    ),
    index("oauth_client_resources_resource_id_idx").on(table.resourceId),
  ],
);

/**
 * An app one person connected, and what they let it do: at most one per
 * person and app. Disconnecting deletes the row, and with it, through
 * foreign keys, its tokens, consents, workspaces and opened DMs, so
 * connecting again is a new row that no older token belongs to.
 * `agentConnections.ts` has the operations. The id is text because Better
 * Auth carries it as its `referenceId`.
 */
export const agentConnections = pgTable(
  "agent_connections",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    canSend: boolean("can_send").notNull(),
    canEdit: boolean("can_edit").notNull(),
    allWorkspaces: boolean("all_workspaces").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("agent_connections_user_id_client_id_key").on(table.userId, table.clientId),
    // What the tables below reference, so their person is always the connection's.
    unique("agent_connections_id_user_id_key").on(table.id, table.userId),
    index("agent_connections_client_id_idx").on(table.clientId),
  ],
);

/** An app's refresh token. `token` is its SHA-256 hash, never the token. */
export const oauthRefreshTokens = pgTable(
  "oauth_refresh_tokens",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    // The browser session it was approved in: signing out there leaves the app connected.
    sessionId: text("session_id").references(() => sessions.id, { onDelete: "set null" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The connection it belongs to (`agentConnections`): a renewal that races a
    // disconnect fails on this key.
    referenceId: text("reference_id").notNull(),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    revoked: timestamp("revoked", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    // Encrypted with Better Auth's secret, for a renewal retried within seconds.
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: timestamp("rotation_replay_expires_at", { withTimezone: true }),
    authTime: timestamp("auth_time", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (table) => [
    foreignKey({
      name: "oauth_refresh_tokens_connection_fkey",
      columns: [table.referenceId, table.userId],
      foreignColumns: [agentConnections.id, agentConnections.userId],
    }).onDelete("cascade"),
    index("oauth_refresh_tokens_reference_id_idx").on(table.referenceId),
    // The sweep's.
    index("oauth_refresh_tokens_expires_at_idx").on(table.expiresAt),
    index("oauth_refresh_tokens_revoked_idx")
      .on(table.revoked)
      .where(sql`${table.revoked} is not null`),
    index("oauth_refresh_tokens_client_id_idx").on(table.clientId),
    index("oauth_refresh_tokens_session_id_idx").on(table.sessionId),
    index("oauth_refresh_tokens_user_id_idx").on(table.userId),
    index("oauth_refresh_tokens_authorization_code_id_idx").on(table.authorizationCodeId),
  ],
);

/** An app's access token. `token` is its SHA-256 hash, never the token. */
export const oauthAccessTokens = pgTable(
  "oauth_access_tokens",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => sessions.id, { onDelete: "set null" }),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    referenceId: text("reference_id").notNull(),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    refreshId: text("refresh_id").references(() => oauthRefreshTokens.id, {
      onDelete: "cascade",
    }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    revoked: timestamp("revoked", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (table) => [
    foreignKey({
      name: "oauth_access_tokens_connection_fkey",
      columns: [table.referenceId, table.userId],
      foreignColumns: [agentConnections.id, agentConnections.userId],
    }).onDelete("cascade"),
    index("oauth_access_tokens_reference_id_idx").on(table.referenceId),
    // The sweep's.
    index("oauth_access_tokens_expires_at_idx").on(table.expiresAt),
    index("oauth_access_tokens_client_id_idx").on(table.clientId),
    index("oauth_access_tokens_session_id_idx").on(table.sessionId),
    index("oauth_access_tokens_user_id_idx").on(table.userId),
    index("oauth_access_tokens_refresh_id_idx").on(table.refreshId),
    index("oauth_access_tokens_authorization_code_id_idx").on(table.authorizationCodeId),
  ],
);

/** That a person approved an app. */
export const oauthConsents = pgTable(
  "oauth_consents",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    referenceId: text("reference_id").notNull(),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "oauth_consents_connection_fkey",
      columns: [table.referenceId, table.userId],
      foreignColumns: [agentConnections.id, agentConnections.userId],
    }).onDelete("cascade"),
    index("oauth_consents_reference_id_idx").on(table.referenceId),
    index("oauth_consents_client_id_idx").on(table.clientId),
    index("oauth_consents_user_id_idx").on(table.userId),
  ],
);

/** Always empty: only an app that signs its token requests would use it, and none may. */
export const oauthClientAssertions = pgTable("oauth_client_assertions", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/**
 * Better Auth's tables under the keys its adapter looks them up by: the
 * model name plus `s`, because the adapter runs with `usePlural: true`.
 */
export const authTables = {
  users,
  sessions,
  accounts,
  verifications,
  oauthClients,
  oauthResources,
  oauthClientResources,
  oauthRefreshTokens,
  oauthAccessTokens,
  oauthConsents,
  oauthClientAssertions,
};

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
// they may do there. The operations on them live in `workspaces.ts`,
// `members.ts`, `invites.ts`, `channels.ts`, `conversations.ts` and
// `messages.ts`.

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
export const workspaces = pgTable(
  "workspaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    // "Show link previews" (`linkPreviews.ts`): on unless an owner or admin
    // turned it off. A Worker from before it never reads it.
    linkPreviews: boolean("link_previews").default(true).notNull(),
    // Whether its docs may have public links (`docPublicLinks.ts`): on
    // unless an owner or admin turned them off, which also deletes every
    // link. A Worker from before it never reads it.
    publicDocLinksEnabled: boolean("public_doc_links_enabled").default(true).notNull(),
    // Whether its people's connected agents may work here
    // (`agentConnections.ts`): on unless an owner or admin turned them off.
    // A Worker from before it never reads it.
    connectedAgentsEnabled: boolean("connected_agents_enabled").default(true).notNull(),
    // "Keep messages" (`messageRetention.ts`): one of `retentionChoices`
    // but `forever`, or null for forever, the default. A Worker from
    // before it never reads it.
    messageRetention: text("message_retention", { enum: retentionChoices }),
    // Its picture (`workspaceIconRoutes.ts` in the server): the message
    // files' store key of its bytes, or null for none. The key ends with
    // the picture's kind, which the server answers it as.
    iconKey: text("icon_key"),
    // Moves up with every change of the picture (a new one, or a removal),
    // never down, so a new picture after a removal still names a new
    // address the apps cannot have kept.
    iconVersion: integer("icon_version").notNull().default(0),
    // An owner or admin removed the picture: connecting Slack never brings
    // one back by itself. A picture an owner or admin adds clears it.
    iconDismissed: boolean("icon_dismissed").notNull().default(false),
  },
  (table) => [
    // The workspaces that delete old messages, for the retention sweep.
    index("workspaces_message_retention_idx")
      .on(table.id)
      .where(sql`${table.messageRetention} is not null`),
    check(
      "workspaces_message_retention_check",
      sql`${table.messageRetention} in ${valueList(retentionChoices.filter((choice) => choice !== "forever"))}`,
    ),
  ],
);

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
 * An invite link to a workspace. Anyone holding its code can join with
 * `role`, so only a SHA-256 hash of the code is stored: a copy of this table
 * cannot be turned back into working links.
 *
 * A link is live while it is not revoked, not expired and not used up.
 * `expires_at` is `inviteLifetimeDays` after creation, from Postgres' clock. A member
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
    // The roles an invite can give: `grantableRoles`, every role but `owner`.
    role: text("role", { enum: grantableRoles }).notNull(),
    codeHash: text("code_hash").notNull().unique(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true })
      .default(sql`now() + interval '${sql.raw(String(inviteLifetimeDays))} days'`)
      .notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    usedAt: timestamp("used_at", { withTimezone: true }),
    guestAccessEndsAt: timestamp("guest_access_ends_at", { withTimezone: true }),
    /**
     * The Slack person (`slack_people.id`) an owner or admin made this link
     * for, from their row in Settings › Slack › Members: that row shows
     * "Invited" while the link is live and the person is matched to no
     * member. Such a link is single-use (`isSingleUseInvite`): it is for
     * that one person. A plain id with no foreign key, like a summary's repliers: a
     * person deleted (the workspace connected to another Slack) leaves it
     * naming nobody, and no delete of `slack_people` ever reaches an invite
     * row, which revoking and accepting lock before member rows.
     */
    slackPersonId: uuid("slack_person_id"),
    /**
     * Normalized lowercase recipient address when this invite was sent by
     * email, or `null` for a copyable link. Every email invite is single-use
     * (`isSingleUseInvite`). The recipient's Google sign-in email does not
     * have to match this address; it only delivered the link.
     */
    email: text("email"),
  },
  (table) => [
    // Listing a workspace's links, newest first.
    index("workspace_invites_workspace_id_idx").on(table.workspaceId, table.createdAt),
    // The Members tab's "Invited": a person's links, by the person.
    index("workspace_invites_slack_person_idx")
      .on(table.slackPersonId)
      .where(sql`${table.slackPersonId} is not null`),
    // A workspace's email invites, by recipient address.
    index("workspace_invites_workspace_email_idx")
      .on(table.workspaceId, table.email)
      .where(sql`${table.email} is not null`),
    // A user's recent email invites across workspaces, for durable per-user rate limiting.
    index("workspace_invites_created_by_email_idx")
      .on(table.createdBy, table.createdAt)
      .where(sql`${table.email} is not null`),
    // The same list as `grantableRoles`, spelled out in SQL; never `owner`.
    // Change the two together.
    check("workspace_invites_role_check", sql`${table.role} in ('admin', 'member', 'guest')`),
    // Only a single-use invite is marked used: an admin or guest invite, one
    // made for a Slack person, or one sent by email (`isSingleUseInvite`).
    check(
      "workspace_invites_used_at_check",
      sql`${table.usedAt} is null or ${table.role} in ('admin', 'guest') or ${table.slackPersonId} is not null or ${table.email} is not null`,
    ),
    check(
      "workspace_invites_guest_access_ends_at_check",
      sql`${table.guestAccessEndsAt} is null or ${table.role} = 'guest'`,
    ),
  ],
);

/**
 * The one condition for "this invite can still be used", by Postgres' clock:
 * not revoked, not expired, not used up (only single-use links are ever
 * marked used), and for a guest link, an end date still ahead.
 */
export const isLiveInvite = sql`(${workspaceInvites.revokedAt} is null and ${workspaceInvites.expiresAt} > now() and ${workspaceInvites.usedAt} is null and (${workspaceInvites.guestAccessEndsAt} is null or ${workspaceInvites.guestAccessEndsAt} > now()))`;

/**
 * Who can find a channel. The `channels` CHECK constraint allows exactly
 * these, and `ChannelVisibility` in `packages/shared/src/Channels.ts` lists
 * the same; change all three together.
 */
export const channelVisibilities = ["public", "private"] as const;

export type ChannelVisibility = (typeof channelVisibilities)[number];

/**
 * What a channel row is. The `channels` CHECK constraint allows exactly
 * these, and `ChannelKind` in `packages/shared/src/Channels.ts` lists the
 * same; change all three together.
 */
export const channelKinds = ["channel", "conversation"] as const;

export type ChannelKind = (typeof channelKinds)[number];

/**
 * A channel in a workspace, or a conversation (`kind`, see below). A
 * channel's name is unique in the workspace, whatever the channel's
 * visibility, and its visibility never changes.
 *
 * Every workspace has exactly one "general" channel (`is_general`): public,
 * named `general`, created in the same transaction as the workspace. The
 * partial unique index and the CHECK below hold that whatever a future bug
 * tries; renaming it is refused in `channels.ts`, and its name being taken
 * keeps anyone from creating another channel called `general`.
 *
 * `created_by` is only a record of who made it, as on `workspaces`: it is
 * set to null when that user is deleted, and it lets the creator rename the
 * channel and remove people from it while they are in it.
 *
 * A conversation (direct messages, `conversations.ts`) is a row of the kind
 * `conversation`: private, never general, with no name, and with a
 * `people_key` that names its fixed set of people (`peopleKey` in
 * `workspaces.ts`). The unique index on `(workspace_id, people_key)` is
 * what makes the same set of people always open the same conversation.
 * Being a channel row, its messages, sequences, live notices and the
 * channel check (`findChannelAccess`) work exactly as a private channel's.
 */
export const channels = pgTable(
  "channels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: channelKinds }).default("channel").notNull(),
    // Null for a conversation, and only for one (the CHECK below).
    name: text("name"),
    visibility: text("visibility", { enum: channelVisibilities }).notNull(),
    isGeneral: boolean("is_general").default(false).notNull(),
    // A conversation's people, and only a conversation's (the CHECK below).
    peopleKey: text("people_key"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    // A channel's own "Keep messages" (`messageRetention.ts`), `forever`
    // included, or null to follow its workspace. Only a channel of the
    // kind `channel` has one (the CHECK below).
    messageRetention: text("message_retention", { enum: retentionChoices }),
    // When the retention sweep last deleted from it: the sweep takes the
    // channels it looked at least recently first, so one long history never
    // holds up the others.
    retentionSweptAt: timestamp("retention_swept_at", { withTimezone: true }),
    // What a channel is for, trimmed and never blank (`channels.ts` saves a
    // blank one as null). Only a channel of the kind `channel` has one (the
    // CHECK below).
    description: text("description"),
    // When the channel was archived, or null while it is active. Nobody
    // joins an archived channel (`canJoinChannel`). Never "general" nor a
    // conversation (the CHECK below).
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => [
    // Names are unique per workspace. `channels.ts` turns a violation of
    // this index into `ChannelNameInUse`, by its name. A conversation's
    // null name never conflicts.
    uniqueIndex("channels_workspace_id_name_idx").on(table.workspaceId, table.name),
    // One conversation per set of people in a workspace. A channel's null
    // key never conflicts. `conversations.ts` names it when an insert races.
    uniqueIndex("channels_workspace_id_people_key_idx").on(table.workspaceId, table.peopleKey),
    uniqueIndex("channels_one_general_idx")
      .on(table.workspaceId)
      .where(sql`${table.isGeneral}`),
    // What `channel_members` references, so a channel row there always
    // belongs to the same workspace as the person in it.
    unique("channels_id_workspace_id_key").on(table.id, table.workspaceId),
    // The same list as `channelVisibilities` above and `ChannelVisibility`
    // in `packages/shared/src/Channels.ts`; change all three together.
    check("channels_visibility_check", sql`${table.visibility} in ('public', 'private')`),
    check(
      "channels_general_check",
      sql`not ${table.isGeneral} or (${table.visibility} = 'public' and ${table.name} = ${sql.raw(`'${generalChannelName}'`)})`,
    ),
    // The same list as `channelKinds` above and `ChannelKind` in
    // `packages/shared/src/Channels.ts`; change all three together.
    check("channels_kind_check", sql`${table.kind} in ('channel', 'conversation')`),
    check(
      "channels_kind_shape_check",
      sql`(${table.kind} = 'channel' and ${table.name} is not null and ${table.peopleKey} is null) or (${table.kind} = 'conversation' and ${table.name} is null and ${table.peopleKey} is not null and ${table.visibility} = 'private' and not ${table.isGeneral})`,
    ),
    // The channels with a "Keep messages" of their own, for the retention
    // sweep (those that delete) and the estimate (those that do not follow
    // their workspace).
    index("channels_message_retention_idx")
      .on(table.workspaceId)
      .where(sql`${table.messageRetention} is not null`),
    check(
      "channels_message_retention_check",
      sql`${table.messageRetention} is null or (${table.messageRetention} in ${valueList(retentionChoices)} and ${table.kind} = 'channel')`,
    ),
    // `channelDescriptionMaxLength` in `@zeke/shared/channelNames`; change both together.
    check(
      "channels_description_check",
      sql`${table.description} is null or (${table.kind} = 'channel' and ${table.description} = btrim(${table.description}) and char_length(${table.description}) between 1 and ${sql.raw(String(channelDescriptionMaxLength))})`,
    ),
    check(
      "channels_archived_check",
      sql`${table.archivedAt} is null or (${table.kind} = 'channel' and not ${table.isGeneral})`,
    ),
  ],
);

/**
 * Who is in a channel. The primary key allows one row per person per
 * channel.
 *
 * The second foreign key, to the person's `workspace_members` row, is the
 * schema half of "channel access ends with workspace membership": removing
 * someone from the workspace, or their leaving it, deletes their rows here,
 * and a row here can never name someone outside the channel's workspace. A
 * guest whose end date has passed keeps their rows (their member row stays
 * too), and the checks in `channels.ts` refuse them until the date is
 * extended.
 *
 * `last_read_sequence` is this person's read position: `readPositions.ts`
 * says the rules, and where each new row starts.
 *
 * `slack_reads_floor_sequence` is the channel's latest sequence when this
 * person last marked a message unread (`markChannelUnread`): a read from
 * Slack (`slackReadsFromSlack.ts`) moves their position only to a message
 * past it, so Slack's cursor from before the mark never undoes it.
 *
 * `notify` is this person's own notification setting for the channel (or
 * conversation): `usual` defers to their account's
 * (`notification_settings`). Every new row starts at `usual`; rows keep
 * their value like the read position does. `notificationSettings.ts` sets it.
 */
export const channelMembers = pgTable(
  "channel_members",
  {
    channelId: uuid("channel_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    lastReadSequence: bigint("last_read_sequence", { mode: "number" }).default(0).notNull(),
    slackReadsFloorSequence: bigint("slack_reads_floor_sequence", { mode: "number" })
      .default(0)
      .notNull(),
    notify: text("notify", { enum: channelNotifyValues }).default(defaultChannelNotify).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.channelId, table.userId] }),
    // The same list as `channelNotifyValues` in `@zeke/shared/notifySettings`.
    check(
      "channel_members_notify_check",
      sql`${table.notify} in ${valueList(channelNotifyValues)}`,
    ),
    foreignKey({
      name: "channel_members_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "channel_members_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    // The channels of one person in one workspace. It also serves the
    // foreign key above when a member row is deleted.
    index("channel_members_workspace_id_user_id_idx").on(table.workspaceId, table.userId),
  ],
);

/**
 * The channels and conversations one person starred ("Favorites" in the
 * desktop sidebar), one row each, per workspace (`channelFavorites.ts`).
 * Only someone in the channel has one: the foreign key to their
 * `channel_members` row deletes it when they leave the channel, are
 * removed from it or from the workspace, or the channel goes. The one to
 * `channels` keeps `workspace_id` the channel's own. A guest whose end
 * date has passed keeps their rows, as for `channel_members`.
 */
export const channelFavorites = pgTable(
  "channel_favorites",
  {
    channelId: uuid("channel_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.channelId, table.userId] }),
    foreignKey({
      name: "channel_favorites_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "channel_favorites_channel_member_fkey",
      columns: [table.channelId, table.userId],
      foreignColumns: [channelMembers.channelId, channelMembers.userId],
    }).onDelete("cascade"),
  ],
);

/**
 * What a connection (`agent_connections`) may reach, workspace by workspace.
 * A row with `allowed` is one the person picked. One without is one they
 * must allow again, since an owner or admin turned connected agents off
 * there; it also holds for a connection to all their workspaces. Leaving
 * the workspace deletes the row.
 */
export const agentConnectionWorkspaces = pgTable(
  "agent_connection_workspaces",
  {
    connectionId: text("connection_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    allowed: boolean("allowed").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.connectionId, table.workspaceId] }),
    foreignKey({
      name: "agent_connection_workspaces_connection_fkey",
      columns: [table.connectionId, table.userId],
      foreignColumns: [agentConnections.id, agentConnections.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_connection_workspaces_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    index("agent_connection_workspaces_member_idx").on(table.workspaceId, table.userId),
  ],
);

/**
 * What a connected agent's calls did in Spaces that no other record tells
 * (`agentSpaceWrites.ts`), so that one sent again is not done twice: each doc
 * it made, by the doc's id, and each edit whose run is forgotten, by the
 * call's. Both ids come from the call. Nothing ties a row to its doc, for it
 * must outlive that: a doc deleted since is not made again. A sweep deletes
 * the row after a month.
 */
export const agentWritesDone = pgTable(
  "agent_writes_done",
  {
    id: uuid("id").primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: text("connection_id")
      .notNull()
      .references(() => agentConnections.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // The foreign keys', for deleting a workspace and ending a connection.
    index("agent_writes_done_workspace_id_idx").on(table.workspaceId),
    index("agent_writes_done_connection_id_idx").on(table.connectionId),
    // The sweep's.
    index("agent_writes_done_created_at_idx").on(table.createdAt),
  ],
);

/**
 * The conversations a person opened to a connection, one by one; no agent
 * reads any other. Only someone in the conversation has one: the foreign
 * key to their `channel_members` row deletes it when they leave the
 * workspace, and coming back does not open it again.
 */
export const agentConnectionConversations = pgTable(
  "agent_connection_conversations",
  {
    connectionId: text("connection_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.connectionId, table.channelId] }),
    foreignKey({
      name: "agent_connection_conversations_connection_fkey",
      columns: [table.connectionId, table.userId],
      foreignColumns: [agentConnections.id, agentConnections.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_connection_conversations_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_connection_conversations_channel_member_fkey",
      columns: [table.channelId, table.userId],
      foreignColumns: [channelMembers.channelId, channelMembers.userId],
    }).onDelete("cascade"),
    index("agent_connection_conversations_channel_id_user_id_idx").on(
      table.channelId,
      table.userId,
    ),
    index("agent_connection_conversations_workspace_id_idx").on(table.workspaceId),
  ],
);

/**
 * One person's notification settings, for every workspace of their
 * account: the account's "Notify me about", whether a notification shows
 * the message, whether it plays a sound, whether someone else's
 * reaction to their message notifies them, and until when notifications
 * are paused. No row means the defaults
 * (`defaultNotificationSettings`), so a row is written only when the person
 * saves (`notificationSettings.ts`). It belongs to the account, not to a
 * workspace, so it carries no workspace; deleting the user deletes it.
 */
export const notificationSettings = pgTable(
  "notification_settings",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    notifyAbout: text("notify_about", { enum: notifyAboutValues })
      .default(defaultNotificationSettings.notifyAbout)
      .notNull(),
    showMessage: boolean("show_message").default(defaultNotificationSettings.showMessage).notNull(),
    playSound: boolean("play_sound").default(defaultNotificationSettings.playSound).notNull(),
    // "Reactions to my messages", added later: a save that leaves it out
    // (an older app, or an older Worker after a rollback) keeps it as it is.
    notifyReactions: boolean("notify_reactions")
      .default(defaultNotificationSettings.notifyReactions)
      .notNull(),
    // "Pause notifications", added later: null when not paused, and a time
    // that has passed pauses nothing, so a pause ends with no write. A save
    // that leaves it out (an older app or Worker) keeps it as it is.
    pausedUntil: timestamp("paused_until", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // The same list as `notifyAboutValues` in `@zeke/shared/notifySettings`.
    check(
      "notification_settings_notify_about_check",
      sql`${table.notifyAbout} in ${valueList(notifyAboutValues)}`,
    ),
  ],
);

/**
 * Whether the server may record product analytics about one person
 * (`analyticsPreferences.ts`). No row means yes, so a row is written only
 * when the person changes it. It belongs to the account, like
 * `notification_settings`; deleting the user deletes it.
 */
export const analyticsPreferences = pgTable("analytics_preferences", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").default(true).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/**
 * The phones that get one person's mobile pushes (`pushDevices.ts`). A
 * device belongs to the account, not to a workspace, like
 * `notification_settings`; deleting the user deletes its rows. A token
 * names one app install on one gateway, so it is unique per platform and
 * environment: registering it for another account moves the row to that
 * account (a phone signed into someone else stops getting the first
 * person's pushes). Each person keeps at most `maxPushDevicesPerUser`,
 * the ones seen least recently pruned first (`(user_id, last_seen_at)`).
 * The push consumer deletes a token the gateway says is dead.
 */
export const pushDevices = pgTable(
  "push_devices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /**
     * The session that registered this device (`sessions.id`): signing out or
     * revoking that session cascades and removes the row, and push delivery
     * requires the session to be unexpired, so a signed-out phone stops getting
     * pushes even if `DELETE /api/push/devices` failed or timed out.
     */
    sessionId: text("session_id").references(() => sessions.id, { onDelete: "cascade" }),
    platform: text("platform", { enum: pushPlatforms }).notNull(),
    token: text("token").notNull(),
    environment: text("environment", { enum: pushEnvironments }).notNull(),
    bundleId: text("bundle_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
    /**
     * The app badge last sent to this device, on an alert or on its own
     * (`recordSentBadges`), or null before any: a read elsewhere sends the
     * phone a badge-only push only when its count differs from this one.
     */
    sentBadge: integer("sent_badge"),
    /**
     * The document kinds the app on this device can open (`docs.kind`), as
     * it named them when it registered (`parseDocKinds`): a push about a
     * doc of another kind never goes to it. Prose docs only for an app
     * that names none, and for every device registered before kinds.
     */
    docKinds: text("doc_kinds", { enum: docKinds })
      .array()
      .default(sql`'{doc}'::text[]`)
      .notNull(),
  },
  (table) => [
    unique("push_devices_platform_environment_token_key").on(
      table.platform,
      table.environment,
      table.token,
    ),
    // One person's devices, newest first, for the pushes and the prune. It
    // also serves the foreign key to `users` when a user is deleted.
    index("push_devices_user_id_last_seen_at_idx").on(table.userId, table.lastSeenAt),
    // Serves the foreign key to `sessions` when a session signs out or expires.
    index("push_devices_session_id_idx").on(table.sessionId),
    // The same lists as `pushPlatforms` and `pushEnvironments` in `@zeke/shared/PushDevices`.
    check("push_devices_platform_check", sql`${table.platform} in ${valueList(pushPlatforms)}`),
    check(
      "push_devices_environment_check",
      sql`${table.environment} in ${valueList(pushEnvironments)}`,
    ),
    check(
      "push_devices_token_check",
      sql`char_length(${table.token}) between 1 and ${sql.raw(String(pushTokenMaxLength))}`,
    ),
    check(
      "push_devices_bundle_id_check",
      sql`char_length(${table.bundleId}) between 1 and ${sql.raw(String(pushBundleIdMaxLength))}`,
    ),
    check(
      "push_devices_doc_kinds_check",
      sql`${table.docKinds} <@ array${sql.raw(`[${docKinds.map((kind) => `'${kind}'`).join(", ")}]`)}::text[]`,
    ),
  ],
);

/**
 * The fixed set of people of a conversation: written once, in the
 * transaction that creates the conversation, and never added to or taken
 * from. `channel_members` still says who can reach the conversation now,
 * as for any channel, and its foreign key to `workspace_members` ends a
 * person's access when they leave the workspace. This table deliberately
 * has no such foreign key: its rows stay, so the others still see who the
 * conversation was with, and so a person who rejoins gets their
 * conversations back (`restoreConversations` in `workspaces.ts`).
 *
 * `hidden_after_sequence` is this person's own view of the list: the
 * conversation shows for them while its latest sequence is greater (see
 * `conversations.ts`). 0, the default, hides an empty conversation someone
 * else started until its first entry; -1 shows it even while empty (the
 * person opened it); hiding sets it to the latest sequence, so the next
 * message brings it back with no write in the send path.
 */
export const conversationPeople = pgTable(
  "conversation_people",
  {
    channelId: uuid("channel_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    hiddenAfterSequence: bigint("hidden_after_sequence", { mode: "number" }).default(0).notNull(),
    /**
     * `true` when this Zeke conversation was created by another participant's
     * Slack DM sync and this person has not turned DM sync on yet (nor opened
     * the conversation in Zeke): they have no `channel_members` row until
     * they opt in, and `restoreConversations` skips this row, so the DM stays
     * completely hidden from them.
     */
    pendingSlackDm: boolean("pending_slack_dm").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.channelId, table.userId] }),
    // Like `channel_members`: the conversation and the row always belong to
    // the same workspace.
    foreignKey({
      name: "conversation_people_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    // The conversations of one person in one workspace.
    index("conversation_people_workspace_id_user_id_idx").on(table.workspaceId, table.userId),
    check(
      "conversation_people_hidden_after_sequence_check",
      sql`${table.hiddenAfterSequence} >= -1`,
    ),
  ],
);

/**
 * Slack-only participants of a conversation (teammates who are not matched
 * to a Zeke user yet, and Slack Connect people from other companies). They
 * are never invited or made workspace members; their name, picture and
 * company come from `slack_people`. If a teammate later joins Zeke and is
 * matched, participant promotion moves them into `conversation_people` and
 * updates `channels.people_key`.
 */
export const conversationSlackPeople = pgTable(
  "conversation_slack_people",
  {
    channelId: uuid("channel_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    slackPersonId: uuid("slack_person_id")
      .notNull()
      .references((): AnyPgColumn => slackPeople.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.channelId, table.slackPersonId] }),
    foreignKey({
      name: "conversation_slack_people_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    index("conversation_slack_people_workspace_person_idx").on(
      table.workspaceId,
      table.slackPersonId,
    ),
  ],
);

/**
 * What an entry of a channel is: a written message (`text`), a history
 * line the server writes when people are added to a conversation
 * (`people-added`), or the line of a Slack link to an existing channel
 * (`slack-linked`, the band's top row: `reserveSlackHistory` in
 * `historyBand.ts`), or the card of a doc its author shared with the
 * channel or the other person of a one-to-one (`doc-shared`, written only
 * by `postDocCard` in `docCards.ts`). The `messages` CHECK constraint
 * allows exactly these.
 */
export const messageKinds = ["text", "people-added", "slack-linked", "doc-shared"] as const;

export type MessageKind = (typeof messageKinds)[number];

/**
 * What the line of a Slack link to an existing channel holds in
 * `messages.event`: the Slack channel's name when it was linked, and
 * `automatic` for a channel auto-sync made (`slackAutoSync.ts`), left out
 * otherwise (a Worker from before it reads the line without it).
 */
export interface SlackLinkedEvent {
  readonly slackChannelName: string;
  readonly automatic?: true;
}

/**
 * What a history line holds in `messages.event`: the ids of the people
 * added (names are read from `users` when the line is read), and whether
 * the new conversation got a copy of the earlier history.
 */
export interface PeopleAddedEvent {
  readonly addedUserIds: ReadonlyArray<string>;
  readonly sharedHistory: boolean;
}

/**
 * What a doc card holds in `messages.event`: the doc, its title and the
 * role the share gave when it was posted. Opening it still goes through
 * the doc check, so a card never grants anything.
 */
export interface DocSharedEvent {
  readonly docId: string;
  readonly title: string;
  readonly role: DocAccessRole;
}

/**
 * What a message mentions, in `messages.mentions`, as the send resolved it
 * from our rows (`mentions.ts`): the people who were active members of the
 * workspace then, in the order their tokens came, and whether `<!channel>`
 * and `<!here>` counted (only in a channel). Names are read from `users`
 * when the message is read, so a renamed person shows their current name.
 *
 * `slackPeople`, on a message from Slack or a Zeke send/edit in a Slack-linked
 * channel or Slack-bridged conversation, is the people only in Slack its tokens
 * name, by their `slack_people` id: shown by their Slack name, counted for
 * nobody (never a `message_mentions` row). Missing for none, so a Worker
 * from before it reads the row as it always did (it ignores the key).
 */
export interface StoredMentions {
  readonly userIds: ReadonlyArray<string>;
  readonly channel: boolean;
  readonly here: boolean;
  readonly slackPeople?: ReadonlyArray<string>;
}

/**
 * One of a message's link previews, in `messages.link_previews`
 * (`linkPreviews.ts` says the rules): the link (`url`, as `safeLinkUrl`
 * normalised it) and where its preview comes from.
 *
 * - `page`: a page the server reads; what it read is the workspace's
 *   {@link linkPreviewPages} row of the link, shared by every message of
 *   the workspace that links it. `skipped` marks one the server did not
 *   fetch for this message (the person's limit), which shows no preview.
 * - `slack`: Slack's own unfurl of a message from Slack, kept here as
 *   Slack gave it, already plain text, each part missing when Slack gave
 *   none. Its pictures' addresses are never answered: the server fetches
 *   them for the picture route.
 *
 * `removed` is the author's "Remove preview": the preview stays here, and
 * reads leave it out.
 */
export type StoredLinkPreview =
  | {
      readonly source: "page";
      readonly url: string;
      readonly removed?: true;
      readonly skipped?: true;
    }
  | ({
      readonly source: "slack";
      readonly url: string;
      readonly removed?: true;
    } & LinkPreviewContent);

/**
 * What a preview shows, already plain text and addresses the rule allows,
 * each part missing when there is none: a Slack unfurl's, kept on the
 * message, and a page's read, kept on its {@link linkPreviewPages} row.
 * The pictures' addresses are never answered: the server fetches them for
 * the picture route.
 */
export interface LinkPreviewContent {
  readonly siteName?: string;
  readonly title?: string;
  readonly description?: string;
  readonly imageUrl?: string;
  readonly iconUrl?: string;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
}

/**
 * Whether a `messages` row shows in its channel's main list: every row but
 * a plain reply (a reply not sent with `also_in_channel`). The partial
 * index `messages_main_list_idx` is built on this condition, and every
 * main-list query repeats it through {@link isMainListRow}: Postgres uses
 * a partial index only for a query whose condition implies the index's.
 * The unread count repeats {@link isUnreadCandidateRow} instead, the
 * condition of `messages_unread_idx`.
 */
const mainListCondition = (parentMessageId: AnyPgColumn, alsoInChannel: AnyPgColumn) =>
  sql`(${parentMessageId} is null or ${alsoInChannel})`;

/**
 * A main-list row the Slack history copy did not write: the condition of
 * the partial index `messages_unread_idx`, which the unread count repeats
 * through {@link isUnreadCandidateRow}. Copied rows are never unread, and
 * a channel's copied history can be 180 days of rows: walked through
 * `messages_main_list_idx`, every one of them would be read from the
 * table and passed over, for someone behind the band, on every count.
 */
const unreadCandidateCondition = (
  parentMessageId: AnyPgColumn,
  alsoInChannel: AnyPgColumn,
  copiedFromSlack: AnyPgColumn,
) => sql`${mainListCondition(parentMessageId, alsoInChannel)} and not ${copiedFromSlack}`;

/**
 * A message a delete has not taken that someone wrote (not a history
 * line): what the retention sweep may delete (`messageRetention.ts`). The
 * condition of the partial index `messages_retention_idx`, which every
 * retention query repeats through {@link isRetentionCandidateRow}.
 */
const retentionCandidateCondition = (deletedAt: AnyPgColumn, kind: AnyPgColumn) =>
  sql`${deletedAt} is null and ${kind} = 'text'`;

/**
 * What workspace search matches a text by (`search.ts`): its words, in
 * Postgres' `simple` configuration (lowercased, no stemming and no stop
 * words, so it reads every language alike), after every run of ASCII
 * punctuation is turned into a space, so `foo.bar`, `snake_case`, a URL's
 * parts and a file name's words (`Q3-report_final.pdf`) are words of
 * their own. The class is written as ASCII ranges, never `[:punct:]`, so
 * it reads the same under any locale.
 *
 * `messages_workspace_search_idx` and `message_files_search_idx` are built over
 * exactly this expression, and every search repeats it through this
 * function: Postgres uses an expression index only for the same
 * expression, with its constants inlined (never bound as parameters).
 */
export const searchVectorOf = (value: AnyPgColumn | SQL) =>
  sql`to_tsvector('simple'::regconfig, ${searchTextOf(value)})`;

/** {@link searchVectorOf}'s text before it is split into words: ASCII punctuation as space. */
export const searchTextOf = (value: AnyPgColumn | SQL) =>
  sql`regexp_replace(${value}, '[!-/:-@[-\`{-~]+'::text, ' '::text, 'g'::text)`;

/**
 * A written message, not deleted, that took a change number: an edit or
 * a reaction stamps one (`messageReactions.ts`, `setSlackReaction`), so
 * every message with a live reaction is one. Both
 * `messages_author_changed_idx` and the Inbox's reactions use it
 * ({@link isChangedOwnRow}).
 */
const changedOwnCondition = (deletedAt: AnyPgColumn, kind: AnyPgColumn, change: AnyPgColumn) =>
  sql`${deletedAt} is null and ${kind} = 'text' and ${change} is not null`;

/**
 * A thread someone can follow and see in their list of threads: a written
 * message, not a reply, not deleted, with at least one reply. Both
 * `messages_author_threads_idx` and its queries use it
 * ({@link isFollowableThreadRow}).
 */
const followableThreadCondition = (
  parentMessageId: AnyPgColumn,
  kind: AnyPgColumn,
  replyCount: AnyPgColumn,
  deletedAt: AnyPgColumn,
) =>
  sql`${parentMessageId} is null and ${kind} = 'text' and ${replyCount} > 0 and ${deletedAt} is null`;

/**
 * The messages of a channel. Deleting the channel (through its workspace)
 * deletes its messages. Its author can edit a written message's text
 * (`editMessage` in `messageEdits.ts`); nothing else about a row changes
 * but its thread summary, and nothing keeps the earlier text. Deleting a
 * message keeps its row as a tombstone (`messageDeletes.ts`).
 *
 * `sequence` is the message's place in its channel, 1, 2, 3 with no gaps:
 * `sendMessage` in `messages.ts` says how it is given out, and why it is
 * not a Postgres sequence. A copied conversation history keeps every row
 * of the original with its sequence (`historyCopy.ts`), so it has none
 * either.
 *
 * `author_user_id` is set to null when that user is deleted, and there is
 * deliberately no foreign key to `channel_members` or `workspace_members`:
 * a message stays when its author leaves the channel or the workspace,
 * still showing their name from `users`. The shape is one nullable author
 * column per kind of author: agents will add a nullable `author_agent_id`
 * beside it, with a CHECK that exactly one of the two is set.
 *
 * `client_message_id` is the id the desktop app gave the message before
 * sending it. The unique index on it, per channel and author, makes a
 * retry of the same send find the saved message in place of adding a
 * second one. An author deleted later becomes null, and nulls never
 * conflict, so their old ids stop counting, which is harmless.
 *
 * `text` is the Markdown exactly as typed; the server checks its length
 * and that Postgres can store it unchanged (`messageText.ts` in
 * `@zeke/shared`). `created_at` is Postgres' clock.
 *
 * `kind` is `text` for every message sent. A `people-added` row is a
 * conversation's history line, written only by `addConversationPeople` in
 * `conversations.ts`: its author is who added the people, its text is
 * empty, its `client_message_id` is a random one the server made, and
 * `event` holds what it says. It takes a sequence like any message, so
 * pages, catch-up and live notices carry it with no second path. The CHECK
 * keeps `event` set exactly on rows that are not `text`. A `slack-linked`
 * row is the top row of a link's history band when the link was to an
 * existing channel ({@link SlackLinkedEvent}): it keeps `deleted_at` set,
 * so every page by sequence (the desktop 0.1.6, a rolled-back Worker)
 * reads it as the hidden row it was before; only the pages by position
 * show it ({@link isShownInPositionsRow}). It has no author, no text and
 * never changes, so no edit, delete, reaction or reply reaches it. A
 * `doc-shared` row is a doc card ({@link DocSharedEvent}), written like a
 * history line, with the sharer as author; like it, it never changes,
 * never counts as unread and never goes to Slack.
 *
 * A reply in a thread is a row with `parent_message_id` set: a written
 * message of the same channel that is not itself a reply (one level only,
 * which `sendMessage` checks under the channel's lock, since a CHECK cannot
 * look at another row). The composite foreign key keeps the parent in the
 * reply's own channel. `also_in_channel` marks a reply that also shows in
 * the main list (see {@link isMainListRow}). A parent holds its thread's
 * summary, `reply_count`, `last_reply_at` and `last_reply_sequence`,
 * written in each reply's transaction (`sendMessage` says why it is
 * stored); the CHECKs keep it empty on every reply and whole on every
 * parent with replies. `recent_replier_ids` belongs to the summary too:
 * the user ids of the last {@link maxRecentRepliers} different people who
 * replied, newest first, kept in the same statement that counts a reply
 * (`countReply` in `threads.ts`). It holds plain ids, with no foreign key:
 * an account deleted since stays in it, and reads as an unknown person.
 * A thread counted before the column existed got its list from its
 * replies (the backfill migration), without the accounts deleted by then.
 *
 * `mentions` is what the message mentions ({@link StoredMentions}), null
 * when it mentions nobody, so a message with no mention costs nothing
 * more. It says what to show; who a mention counts for is
 * {@link messageMentions}.
 *
 * `edited_at` is when its text was last edited, null until then. `change`
 * is the row's place in its channel's changes to existing messages, null
 * until the row's first change: each change (an edit today) takes the
 * channel's largest change plus 1, under the channel row's lock, as a send
 * takes the next sequence (`latestChangeOf`), and stamps the row, so an
 * app catches up with the rows changed after the last number it knows.
 * Both columns are nullable so a Worker from before them still writes
 * rows (a rollback brings older code over this schema).
 *
 * `edit_id` is the id the app gave the edit request that last changed the
 * text (`editId` of `EditMessageRequest`), null when it gave none or the
 * text was never edited: a request with the same id and the same text is
 * that edit tried again, and only it tells the room the change again
 * (`editMessage` in `messageEdits.ts`). Nullable for the same reason; a
 * Worker from before it leaves it as it was.
 *
 * `deleted_at` is when the message was deleted, null until then. A deleted
 * row stays, as a tombstone, so its sequence is never given out again and
 * the change it took carries the delete to apps catching up; its text,
 * mentions, `edited_at` and `edit_id` are cleared (`deleteMessage` in
 * `messageDeletes.ts`). A tombstone with no reply, and every deleted reply,
 * is hidden: read only as a change ({@link isShownRow}). Nullable, like
 * `edited_at`.
 *
 * `file_count` is how many files the send attached ({@link messageFiles}),
 * set by the insert itself, so a read joins the files only for a row that
 * has some and a message with none costs nothing more. An edit leaves it
 * (and the message's files). A delete sets it to 0 in the statement that
 * marks the message deleted, after marking its files `removing`, and every
 * read answers a deleted message with no files. So a deleted row with a
 * count above 0 is one a Worker from before files deleted (a rollback),
 * whose files are still `ready`: the sweep finds those through
 * `messages_deleted_with_files_idx`, which holds only them, and removes
 * their files (`markFilesOfDeletedRemoving` in `messageFiles.ts`). A Worker
 * from before files writes the default, 0.
 *
 * `files_not_copied` is how many files the original of a copied message
 * had (`historyCopy.ts`), which the copy did not carry over, so the window
 * can say so; 0 for every message sent, and for a copy of one with no
 * file. A row with a count above 0 may have an empty text, which an edit
 * may leave it with too, as a message sent with files. Reads answer no
 * count for a deleted row. A Worker from before it writes the default, 0.
 *
 * `slack_history` is set on a message the Slack history copy wrote into
 * its band (`slackHistory.ts`), so the window draws "History from Slack"
 * above the oldest one; false for every other message. `copied_from_slack`
 * is set on every message the copy wrote, in its band or above it (a
 * thread's reply after the boundary, posted before the link): history is
 * never unread (`unreadCountOf`) and never carries the "NEW" line. A
 * Worker from before them writes the defaults.
 *
 * `position` is the row's place in its channel by time, fixed once written
 * and never changed (`messagePositions.ts` says the rules): odd for Zeke's
 * own rows, even for messages copied from Slack's history at or before a
 * link's boundary. `sequence` stays the send counter everything else reads.
 * Every insert sets it: the migration that added it filled every row then
 * (`message_positions_fill`). The desktop app from 0.1.7 pages a channel's
 * main list by it (`messages_main_list_position_idx`).
 */
export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    authorUserId: text("author_user_id").references(() => users.id, { onDelete: "set null" }),
    clientMessageId: uuid("client_message_id").notNull(),
    text: text("text").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    kind: text("kind", { enum: messageKinds }).default("text").notNull(),
    event: jsonb("event").$type<PeopleAddedEvent | SlackLinkedEvent | DocSharedEvent>(),
    parentMessageId: uuid("parent_message_id"),
    alsoInChannel: boolean("also_in_channel").default(false).notNull(),
    replyCount: integer("reply_count").default(0).notNull(),
    lastReplyAt: timestamp("last_reply_at", { withTimezone: true }),
    lastReplySequence: bigint("last_reply_sequence", { mode: "number" }),
    mentions: jsonb("mentions").$type<StoredMentions>(),
    recentReplierIds: text("recent_replier_ids")
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    change: bigint("change", { mode: "number" }),
    editId: uuid("edit_id"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    fileCount: integer("file_count").default(0).notNull(),
    filesNotCopied: smallint("files_not_copied").default(0).notNull(),
    slackAuthorId: uuid("slack_author_id").references((): AnyPgColumn => slackPeople.id, {
      onDelete: "set null",
    }),
    slackHistory: boolean("slack_history").default(false).notNull(),
    copiedFromSlack: boolean("copied_from_slack").default(false).notNull(),
    position: bigint("position", { mode: "number" }).notNull(),
    linkPreviews: jsonb("link_previews").$type<ReadonlyArray<StoredLinkPreview>>(),
    /** The agent that sent it as its author, by name; null when the person did. */
    sentByAgent: text("sent_by_agent"),
  },
  (table) => [
    // Like `channel_members`: the channel and the row always belong to the
    // same workspace.
    foreignKey({
      name: "messages_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    // One message per place in a channel. It also serves every page read,
    // the latest sequence and the foreign key above when a channel is
    // deleted.
    unique("messages_channel_id_sequence_key").on(table.channelId, table.sequence),
    uniqueIndex("messages_channel_id_author_user_id_client_message_id_idx").on(
      table.channelId,
      table.authorUserId,
      table.clientMessageId,
    ),
    // Serves the foreign key to `users` when a user is deleted.
    index("messages_author_user_id_idx").on(table.authorUserId),
    // What the parent foreign key references.
    unique("messages_id_channel_id_key").on(table.id, table.channelId),
    // A reply's parent is a row of the same channel, also in a copied history.
    foreignKey({
      name: "messages_parent_fkey",
      columns: [table.parentMessageId, table.channelId],
      foreignColumns: [table.id, table.channelId],
    }).onDelete("cascade"),
    // The main list's pages, without the plain replies.
    index("messages_main_list_idx")
      .on(table.channelId, table.sequence)
      .where(mainListCondition(table.parentMessageId, table.alsoInChannel)),
    // The unread count: the main list without what the Slack history copy
    // wrote, so the count never walks a copied band. Built without
    // `concurrently` by the Slack history layer's migration, before the
    // first deploy (see `messages_slack_author_idx`).
    index("messages_unread_idx")
      .on(table.channelId, table.sequence)
      .where(
        unreadCandidateCondition(table.parentMessageId, table.alsoInChannel, table.copiedFromSlack),
      ),
    // A thread's pages, and the parent foreign key's lookup on delete, one
    // query per deleted message. Postgres takes this index for that lookup
    // only while its statistics know the channel is long; statistics older
    // than the channel make it scan the whole channel through another index
    // for each message deleted. No shipped operation deletes messages.
    index("messages_thread_idx")
      .on(table.parentMessageId, table.channelId, table.sequence)
      .where(sql`${table.parentMessageId} is not null`),
    // The changes to a channel's existing messages, in order: the latest
    // change (one row from the end) and the rows changed after a number,
    // which every such query reads through `isChangedRow`. One change per
    // number in a channel, as for sequences; a row never changed is not in
    // it.
    uniqueIndex("messages_channel_id_change_idx")
      .on(table.channelId, table.change)
      .where(sql`${table.change} is not null`),
    // The messages a Worker from before files deleted while they still had
    // files (see `file_count` above): empty but for a rollback, so the
    // sweep's walk is bounded by what it has to do.
    index("messages_deleted_with_files_idx")
      .on(table.deletedAt)
      .where(sql`${table.deletedAt} is not null and ${table.fileCount} > 0`),
    // The deleted messages from Slack with no count of files, newest
    // deletion first: the sweep looks among those of the last days for
    // copied files a Worker from before files left `ready`
    // (`markSlackCopiesOfDeletedRemoving`).
    index("messages_slack_deleted_idx")
      .on(table.deletedAt)
      .where(
        sql`${table.deletedAt} is not null and ${table.fileCount} = 0 and ${table.slackAuthorId} is not null`,
      ),
    // The messages that came from Slack, by their Slack author: the
    // foreign key's lookup, and a person's messages whose author is not
    // their match yet (`slackAuthors.ts`), found among the index's
    // entries without reading the rows; and, by id, the messages of
    // someone only in Slack to stamp after a rename. Only rows from Slack
    // are in it.
    index("messages_slack_author_idx")
      .on(table.slackAuthorId, table.authorUserId, table.id)
      .where(sql`${table.slackAuthorId} is not null`),
    // One message per position in a channel; its end is where the next
    // position is read from (`nextLivePositions`). Built by the fill's
    // migration under a write lock: a large table would need a staged approach.
    unique("messages_channel_id_position_key").on(table.channelId, table.position),
    // The main list by position, the pages of the desktop app from 0.1.7:
    // the condition of `messages_main_list_idx`, which every such query
    // repeats through `isMainListRow`. Built without `concurrently` by its
    // migration, as `messages_channel_id_position_key` was.
    index("messages_main_list_position_idx")
      .on(table.channelId, table.position)
      .where(mainListCondition(table.parentMessageId, table.alsoInChannel)),
    // The messages with link previews, by what they hold: whether any
    // message of a workspace still links a page, for the sweep of
    // `link_preview_pages` (`sweepLinkPreviewPages`, which repeats the
    // condition). Only rows with previews are in it; built by its
    // migration without `concurrently`, while no deployed message had
    // previews.
    index("messages_link_previews_idx")
      .using("gin", table.linkPreviews.op("jsonb_path_ops"))
      .where(sql`${table.linkPreviews} is not null`),
    // A channel's messages by age, among those a delete has not taken and
    // that people wrote (no history line): the retention sweep's batches
    // and probes, and the estimate of a shorter choice
    // (`messageRetention.ts`), which repeat its condition through
    // `isRetentionCandidateRow`. Built without `concurrently` by its
    // migration (Alchemy runs each migration in a transaction), while
    // production holds only a test workspace: see that migration.
    index("messages_retention_idx")
      .on(table.channelId, table.createdAt)
      .where(retentionCandidateCondition(table.deletedAt, table.kind)),
    // A person's own threads in a workspace by their last reply, read
    // backward for newest first: the threads they follow as their parent's
    // author with no `thread_reads` row (`followedThreads.ts`, which
    // repeats the condition through `isFollowableThreadRow`), so a parent
    // written before follows were stored, or copied from Slack, needs no
    // row. Ascending, so a plain `order by … desc` matches its null order.
    // Built without `concurrently` by its migration, as the others here.
    index("messages_author_threads_idx")
      .on(table.workspaceId, table.authorUserId, table.lastReplyAt, table.id)
      .where(
        followableThreadCondition(
          table.parentMessageId,
          table.kind,
          table.replyCount,
          table.deletedAt,
        ),
      ),
    // A person's own messages in a workspace that took a change (an edit or
    // a reaction): the Inbox's reactions start from them
    // (`inbox.ts`, which repeats the condition through `isChangedOwnRow`),
    // so a reaction item never walks every message the person wrote.
    index("messages_author_changed_idx")
      .on(table.workspaceId, table.authorUserId)
      .where(changedOwnCondition(table.deletedAt, table.kind, table.change)),
    // Workspace search's words (`search.ts`, which repeats the expression
    // through `searchVectorOf` and the condition through
    // `isRetentionCandidateRow`): only messages someone wrote that a delete
    // has not taken. The workspace comes first (a uuid in a GIN index needs
    // the `btree_gin` extension), so one scan finds just its messages. That
    // scan still reads every workspace's matches of the words, once: GIN
    // keeps each column's entries apart. Over the words alone, Postgres
    // could read them all again for each channel. Built without
    // `concurrently` by its migration, as the others here.
    //
    // `text is not null` is true of every row and keeps the index to
    // searches: Postgres uses a partial index only for a query that implies
    // its condition, which one matching words does and one that merely
    // filters by workspace does not. Without it, unread counts read the
    // whole workspace from here, once per channel. Any other comparison of
    // `text` (`like`, `=`, `length(text)`) implies it too.
    index("messages_workspace_search_idx")
      .using("gin", table.workspaceId, searchVectorOf(table.text))
      .where(
        sql`${retentionCandidateCondition(table.deletedAt, table.kind)} and ${table.text} is not null`,
      ),
    check("messages_sequence_check", sql`${table.sequence} >= 1`),
    check("messages_change_check", sql`${table.change} >= 1`),
    // The list of `messageKinds` above. `slack-linked`, the line of a link
    // to an existing channel, was allowed (deploy A) before any Worker wrote
    // it, so a rollback from that Worker keeps working over this schema.
    // `doc-shared` ships with the Docs stack, not yet deployed from `main`,
    // so no pre-Docs Worker ever reads a `doc-shared` row in production.
    check(
      "messages_kind_check",
      sql`${table.kind} in ('text', 'people-added', 'slack-linked', 'doc-shared')`,
    ),
    check("messages_event_check", sql`(${table.kind} = 'text') = (${table.event} is null)`),
    check(
      "messages_also_in_channel_check",
      sql`not ${table.alsoInChannel} or ${table.parentMessageId} is not null`,
    ),
    check(
      "messages_reply_shape_check",
      sql`${table.parentMessageId} is null or (${table.parentMessageId} <> ${table.id} and ${table.kind} = 'text' and ${table.replyCount} = 0)`,
    ),
    check("messages_reply_count_check", sql`${table.replyCount} >= 0`),
    check(
      "messages_thread_summary_check",
      sql`(${table.replyCount} = 0) = (${table.lastReplyAt} is null) and (${table.replyCount} = 0) = (${table.lastReplySequence} is null)`,
    ),
    check(
      "messages_recent_repliers_check",
      sql`cardinality(${table.recentReplierIds}) <= ${sql.raw(String(maxRecentRepliers))}`,
    ),
    check(
      "messages_file_count_check",
      sql`${table.fileCount} between 0 and ${sql.raw(String(maxFilesPerMessage))}`,
    ),
    check(
      "messages_files_not_copied_check",
      sql`${table.filesNotCopied} between 0 and ${sql.raw(String(maxFilesPerMessage))}`,
    ),
    check(
      "messages_sent_by_agent_check",
      sql`char_length(${table.sentByAgent}) between 1 and ${sql.raw(String(agentNameMaxLength))}`,
    ),
  ],
);

/** {@link mainListCondition} over `messages`, for every main-list query. */
export const isMainListRow = mainListCondition(messages.parentMessageId, messages.alsoInChannel);

/**
 * {@link unreadCandidateCondition} over `messages`: the unread count
 * repeats it so `messages_unread_idx` serves it.
 */
export const isUnreadCandidateRow = unreadCandidateCondition(
  messages.parentMessageId,
  messages.alsoInChannel,
  messages.copiedFromSlack,
);

/**
 * {@link retentionCandidateCondition} over `messages`: the retention
 * sweep and estimate repeat it so `messages_retention_idx` serves them.
 */
export const isRetentionCandidateRow = retentionCandidateCondition(
  messages.deletedAt,
  messages.kind,
);

/**
 * {@link followableThreadCondition} over `messages`: the followed threads
 * repeat it so `messages_author_threads_idx` serves them.
 */
export const isFollowableThreadRow = followableThreadCondition(
  messages.parentMessageId,
  messages.kind,
  messages.replyCount,
  messages.deletedAt,
);

/**
 * {@link changedOwnCondition} over `messages`: the Inbox's reactions
 * repeat it so `messages_author_changed_idx` serves them.
 */
export const isChangedOwnRow = changedOwnCondition(
  messages.deletedAt,
  messages.kind,
  messages.change,
);

/** A row that is not deleted: the unread count's, an edit's and a delete's. */
export const isNotDeleted = sql`${messages.deletedAt} is null`;

/**
 * A row that pages show: not deleted, or a deleted main-list message
 * with replies (its thread lives on, so it shows as "This message was
 * deleted."). Every page, the parent of a thread or a new reply, and the
 * main list repeat it, beside {@link isMainListRow} where they read the main
 * list; the changed rows (`isChangedRow`) do not, since they are how an
 * app learns to drop a hidden one.
 *
 * It is a filter, not part of `messages_main_list_idx`'s condition: a page
 * still walks that index and passes over hidden tombstones, so a limit
 * bounds the rows shown, not the hidden ones walked past (as the unread
 * count walks past the person's own messages). Changing the index's
 * condition would mean building it again, and a Worker from before this
 * column must keep using it.
 */
export const isShownRow = sql`(${messages.deletedAt} is null or (${messages.parentMessageId} is null and ${messages.replyCount} > 0))`;

/**
 * A row the pages by position show: a row pages show ({@link isShownRow}),
 * or the line of a Slack link to an existing channel, which keeps
 * `deleted_at` set so that the pages by sequence never show it. A filter
 * beside {@link isMainListRow}, as {@link isShownRow} is.
 */
export const isShownInPositionsRow = sql`(${isShownRow} or ${messages.kind} = 'slack-linked')`;

/**
 * The condition of `messages_channel_id_change_idx`, word for word, for
 * every query that reads changed rows, so Postgres can prove the partial
 * index serves it.
 */
export const isChangedRow = sql`${messages.change} is not null`;

/**
 * Who a message counts as a mention for: one row per message and person,
 * written in the send's transaction (`mentions.ts` says for whom). It is
 * the counting half of a mention, beside `messages.mentions`, the showing
 * half: a message shows every person it names, while only the people in
 * the channel then, and not its author, are counted and will be notified;
 * `<!channel>` and `<!here>` name nobody but count for many. Counting from
 * `messages.mentions` would mean reading every message past a read
 * position; these rows are counted through one index,
 * `(user_id, channel_id, sequence)`, as `channel-sequences` does.
 *
 * `sequence` is the message's, copied so the count needs no join. An edit
 * rewrites `messages.mentions` and adds or deletes only the rows its new
 * text changes (`rewriteMentionRows`); deleting the message would delete
 * its rows (the foreign key's cascade). Deleting the user deletes theirs.
 *
 * `change` is the message's change number (`messages.change`) of the edit
 * that added the row, null for a row a send wrote. A reader's own row
 * says it, so an app told of an edit notifies only the people whose row
 * that very edit added: someone who kept a row from before is not told
 * again. Nullable, so a Worker from before it still writes rows.
 */
export const messageMentions = pgTable(
  "message_mentions",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    messageId: uuid("message_id").notNull(),
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    change: bigint("change", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.userId] }),
    // The message, in the same channel; its rows go with it, so deleting a
    // channel or a workspace deletes them through its messages. There is
    // no second key to `channels`: its cascade would look rows up by
    // channel, which no index here starts with. `workspace_id` is the
    // message's, copied from the same `ChannelAccess` by the one insert
    // (`mentions.ts`).
    foreignKey({
      name: "message_mentions_message_fkey",
      columns: [table.messageId, table.channelId],
      foreignColumns: [messages.id, messages.channelId],
    }).onDelete("cascade"),
    // Counting a person's mentions in a channel past their read position.
    // The person first, so the same index serves the foreign key to
    // `users` when a user is deleted, and no second index competes with it
    // for the count.
    index("message_mentions_count_idx").on(table.userId, table.channelId, table.sequence),
    check("message_mentions_sequence_check", sql`${table.sequence} >= 1`),
  ],
);

/**
 * What the server read of a page for a link preview, one row per
 * workspace and link (`linkPreviews.ts` says the rules): kept per
 * workspace, never shared between workspaces, so no workspace can learn
 * from a fast answer that another posted a link. Every message of the
 * workspace that links the page reads its row.
 *
 * `state` is what the last read gave: `loading` until the first read of
 * the link ends, then `ready` (the texts and pictures below, already plain
 * text and addresses the rule allows) or `none` (nothing to show).
 * `fetching_since` is set while a read is out (the first, or one after
 * `expires_at`), and cleared when it ends; a read out longer than a
 * minute is taken for lost. `expires_at` is when the link may be read
 * again for a new message: a day after a ready read, an hour after none.
 * A read never changes a row of another workspace.
 *
 * The workspace's foreign key cascades. The hourly sweep
 * (`sweepLinkPreviewPages`) removes a row a day after it expired (or after
 * a read was lost on its first read) once no message of the workspace
 * links it and no doc lists it (`doc_link_previews`); `sweep_checked_at` is when the sweep last found one that
 * still does, so each run looks at the rows looked at longest ago first
 * and a row still linked never holds the others back.
 */
export const linkPreviewPages = pgTable(
  "link_preview_pages",
  {
    // The page's own id, for a doc's list of pages (`doc_link_previews`) and
    // the address of its pictures; a read again keeps it (the upsert is on
    // the primary key). Filled by its default, so a Worker from before it
    // inserts rows as it always did.
    id: uuid("id").defaultRandom().notNull(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    state: text("state", { enum: ["loading", "ready", "none"] }).notNull(),
    fetchingSince: timestamp("fetching_since", { withTimezone: true }),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    siteName: text("site_name"),
    title: text("title"),
    description: text("description"),
    imageUrl: text("image_url"),
    iconUrl: text("icon_url"),
    imageWidth: integer("image_width"),
    imageHeight: integer("image_height"),
    sweepCheckedAt: timestamp("sweep_checked_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.url] }),
    // What `doc_link_previews` references, so a doc lists only its own
    // workspace's pages; it also finds a page by its id.
    unique("link_preview_pages_id_workspace_id_key").on(table.id, table.workspaceId),
    // The sweep's walk: rows never looked at first, then the oldest look.
    index("link_preview_pages_sweep_idx").on(table.sweepCheckedAt.asc().nullsFirst()),
    check("link_preview_pages_state_check", sql`${table.state} in ('loading', 'ready', 'none')`),
    check("link_preview_pages_url_check", sql`char_length(${table.url}) <= 2000`),
  ],
);

/**
 * How many link preview fetches one person started in the current window,
 * across every workspace (`linkPreviewUserReads.ts` says the rules): one
 * row per person and kind (`page` for their messages' links, `picture`
 * for the pictures they asked for that the cache did not hold). The
 * rooms count the same per workspace in memory; this row bounds a person
 * in many workspaces. Keyed by the user alone, like
 * `notification_settings`: only a message's author read from our rows or
 * the session's user reaches it. The hourly sweep deletes rows whose
 * window ended over an hour ago, so there are at most two per person who
 * fetched in the last hour.
 */
export const linkPreviewUserReads = pgTable(
  "link_preview_user_reads",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["page", "picture"] }).notNull(),
    windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull(),
    taken: integer("taken").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.kind] }),
    index("link_preview_user_reads_window_idx").on(table.windowStartedAt),
    check("link_preview_user_reads_kind_check", sql`${table.kind} in ('page', 'picture')`),
    check("link_preview_user_reads_taken_check", sql`${table.taken} >= 1`),
  ],
);

/**
 * Reactions: one row per message, emoji and person (`messageReactions.ts`
 * says the rules). `emoji` is one RGI emoji in its canonical form
 * (`reactionEmoji.ts` in `@zeke/shared`), checked before it reaches here.
 * `created_at` orders a message's emoji (by the earliest row of each) and
 * the people of one emoji; the insert writes it as `clock_timestamp()`
 * under the channel lock, so it follows the lock's order (the default
 * `now()` is the transaction's start). `workspace_id` and `channel_id` are the
 * message's, copied from the same `ChannelAccess`.
 *
 * The message's foreign key cascades, as `message_mentions`' does, so the
 * rows go with a channel or a workspace; deleting a message keeps its row
 * as a tombstone, so `deleteMessage` deletes them itself. The user's key
 * cascades, so a deleted account's reactions go with it. There is no key to
 * the person's member row: like a message and its author, a reaction stays
 * when the person leaves the channel or the workspace, still with their
 * name.
 */
export const messageReactions = pgTable(
  "message_reactions",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    messageId: uuid("message_id").notNull(),
    emoji: text("emoji").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // One reaction per person per emoji per message. The message first, so
    // a page reads each message's reactions as one range of this key, the
    // emoji next, so one emoji's people and a message's different emoji
    // are ranges too, and the message's foreign key is served by it.
    primaryKey({ columns: [table.messageId, table.emoji, table.userId] }),
    foreignKey({
      name: "message_reactions_message_fkey",
      columns: [table.messageId, table.channelId],
      foreignColumns: [messages.id, messages.channelId],
    }).onDelete("cascade"),
    // The foreign key to `users` when a user is deleted.
    index("message_reactions_user_id_idx").on(table.userId),
    // A bound on what a request can store, beside the server's own check.
    check("message_reactions_emoji_check", sql`octet_length(${table.emoji}) between 1 and 128`),
  ],
);

/**
 * How far each person has seen each thread they follow: one row per thread
 * and person, with the last reply sequence they have seen
 * (`threadReads.ts` says when it moves). A person follows a thread when
 * their row says so (`following`), or, with no row, when they wrote its
 * parent; a followed thread with a reply past their row, written by
 * someone else, shows "New" for them. A row with `following` false is a
 * person who chose to stop following: a later mention by name leaves it,
 * and only their own reply or a follow turns it back on.
 *
 * Written in a reply's own transaction (its author's row moves to the
 * reply and follows again, in the statement that counts it, `countReply`;
 * the people it names get a row), when the person opens the thread (their
 * row moves forward, `markThreadRead`), and when they follow or unfollow
 * it (`setThreadFollow`). The seen position is never moved back. `workspace_id` and `channel_id` are the parent's,
 * copied from the same `ChannelAccess`.
 *
 * The parent's foreign key cascades, so a thread's rows go with its
 * parent, and through it with its channel and workspace; the user's
 * cascades too. There is no key to `channels`, as for `message_mentions`:
 * its cascade would look rows up by channel, which no index here starts
 * with.
 */
export const threadReads = pgTable(
  "thread_reads",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    parentMessageId: uuid("parent_message_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    lastSeenSequence: bigint("last_seen_sequence", { mode: "number" }).notNull(),
    following: boolean("following").notNull().default(true),
  },
  (table) => [
    // Every read joins a page's parents to the reader's row by this key,
    // and it serves the parent's foreign key when a message is deleted.
    primaryKey({ columns: [table.parentMessageId, table.userId] }),
    foreignKey({
      name: "thread_reads_parent_fkey",
      columns: [table.parentMessageId, table.channelId],
      foreignColumns: [messages.id, messages.channelId],
    }).onDelete("cascade"),
    // The foreign key to `users` when a user is deleted.
    index("thread_reads_user_id_idx").on(table.userId),
    // A person's followed threads in one workspace (`followedThreads.ts`):
    // only the rows that still follow.
    index("thread_reads_following_idx")
      .on(table.workspaceId, table.userId)
      .where(sql`${table.following}`),
    check("thread_reads_last_seen_sequence_check", sql`${table.lastSeenSequence} >= 0`),
  ],
);

/**
 * The messages pinned in a channel or conversation (`pins.ts` says who may
 * pin and who sees them): one row per pinned message, with who pinned it
 * (null once their account is gone) and when, by Postgres' clock. A pin
 * belongs to the channel, not to a person: it stays when its pinner
 * leaves. Writes take the channel's lock, so the count per channel
 * (`maxPinnedMessagesPerChannel`) holds.
 *
 * The message's foreign key cascades, and through it the channel's and
 * the workspace's, so the rows go with them. A message deleted, or past
 * what its channel keeps, becomes a tombstone that keeps its row: every
 * read, count and the limit leave it out.
 */
export const pinnedMessages = pgTable(
  "pinned_messages",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    messageId: uuid("message_id").notNull(),
    pinnedByUserId: text("pinned_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    pinnedAt: timestamp("pinned_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // One pin per message in its channel; a message's row in a page reads
    // its pin by this key, and it serves the message's foreign key.
    primaryKey({ columns: [table.channelId, table.messageId] }),
    // The channel and the row always belong to the same workspace.
    foreignKey({
      name: "pinned_messages_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "pinned_messages_message_fkey",
      columns: [table.messageId, table.channelId],
      foreignColumns: [messages.id, messages.channelId],
    }).onDelete("cascade"),
    // A channel's pins, newest first, and their count.
    index("pinned_messages_channel_pinned_at_idx").on(table.channelId, table.pinnedAt),
    // Workspace-wide `is:pinned` search starts from the workspace's pins.
    index("pinned_messages_workspace_id_idx").on(table.workspaceId),
    // The foreign key to `users` when a user is deleted.
    index("pinned_messages_pinned_by_user_id_idx").on(table.pinnedByUserId),
  ],
);

/**
 * A person's saved messages ("Save for later", `savedItems.ts` says the
 * rules): one row per person and message, in a status
 * (`savedItemStatuses`), with an optional reminder (`remind_at`) and when
 * it fired (`reminded_at`, null until then; set back to null whenever the
 * reminder changes, so it fires again). Every time is Postgres' clock.
 * `reminder_read_at` is the `reminded_at` the person has read in their
 * Inbox (`inboxSavedReminders.ts`): any other one there is unread.
 *
 * The person's `workspace_members` key cascades, so the rows go when they
 * leave or are removed, as `inbox_reads` do; the message's cascades, and
 * through it the channel's. Every read leaves out a row whose message the
 * person can no longer read (`readablePlace`), deleted, or past what its
 * channel keeps, without deleting it: being added back brings it back.
 */
export const savedItems = pgTable(
  "saved_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    messageId: uuid("message_id").notNull(),
    status: text("status", { enum: savedItemStatuses }).default("in_progress").notNull(),
    remindAt: timestamp("remind_at", { withTimezone: true }),
    remindedAt: timestamp("reminded_at", { withTimezone: true }),
    reminderReadAt: timestamp("reminder_read_at", { withTimezone: true }),
    savedAt: timestamp("saved_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: "saved_items_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    // The channel and the row always belong to the same workspace.
    foreignKey({
      name: "saved_items_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "saved_items_message_fkey",
      columns: [table.messageId, table.channelId],
      foreignColumns: [messages.id, messages.channelId],
    }).onDelete("cascade"),
    // One saved item per person and message; a message's row in a page
    // reads whether its reader saved it by this key.
    uniqueIndex("saved_items_workspace_id_user_id_message_id_idx").on(
      table.workspaceId,
      table.userId,
      table.messageId,
    ),
    // A person's list of one status, most recently changed first, and its counts.
    index("saved_items_list_idx").on(
      table.workspaceId,
      table.userId,
      table.status,
      table.updatedAt,
    ),
    // The reminders still to fire, soonest first (`claimDueSavedReminders`).
    index("saved_items_due_idx")
      .on(table.remindAt)
      .where(
        sql`${table.status} = 'in_progress' and ${table.remindAt} is not null and ${table.remindedAt} is null`,
      ),
    // The reminders that fired, newest first, for the person's Inbox (`savedRemindersBranch`).
    index("saved_items_reminded_idx")
      .on(table.workspaceId, table.userId, table.remindedAt)
      .where(sql`${table.status} = 'in_progress' and ${table.remindedAt} is not null`),
    // The channel's foreign key when a channel is deleted (including Slack DM removal).
    index("saved_items_channel_id_idx").on(table.channelId),
    // The message's foreign key when a message is deleted.
    index("saved_items_message_id_idx").on(table.messageId),
    check("saved_items_status_check", sql`${table.status} in ${valueList(savedItemStatuses)}`),
  ],
);

/** Someone picked from the mention picker in a draft: `DraftPickedPerson` in `@zeke/shared`. */
export interface StoredDraftPick {
  readonly userId: string;
  readonly name: string;
  readonly slack?: true;
}

/**
 * A person's unsent drafts (`messageDrafts.ts` says the rules), under the id
 * their device gave each: one live row at most per person and box, a
 * channel's own (`parent_message_id` null) or a thread's.
 *
 * A row with `ended_at` is a draft that was sent or deleted. It holds only
 * that its id is over, no text and no place, and is what refuses a save of
 * it still on its way for as long as it stays (`endedDraftKeptDays`).
 *
 * The person's `workspace_members` key cascades, so the rows go when they
 * leave or are removed; the channel's and the parent's cascade too. A draft
 * where the person may not write now stays, unlisted, and shows again when
 * they may.
 */
export const messageDrafts = pgTable(
  "message_drafts",
  {
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    id: uuid("id").notNull(),
    channelId: uuid("channel_id"),
    parentMessageId: uuid("parent_message_id"),
    text: text("text").notNull(),
    picked: jsonb("picked").$type<ReadonlyArray<StoredDraftPick>>().default([]).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [
    // The person is part of the key: an id is a device's choice, so one
    // person's says nothing about another's.
    primaryKey({ columns: [table.workspaceId, table.userId, table.id] }),
    foreignKey({
      name: "message_drafts_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    // The channel and the row always belong to the same workspace.
    foreignKey({
      name: "message_drafts_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "message_drafts_parent_fkey",
      columns: [table.parentMessageId, table.channelId],
      foreignColumns: [messages.id, messages.channelId],
    }).onDelete("cascade"),
    // One live draft per box, and a person's list. Nulls never conflict in
    // a unique index, so no thread is written as the nil uuid.
    uniqueIndex("message_drafts_box_idx")
      .on(
        table.workspaceId,
        table.userId,
        table.channelId,
        sql`coalesce(${table.parentMessageId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      )
      .where(sql`${table.endedAt} is null`),
    // The channel's foreign key when a channel is deleted.
    index("message_drafts_channel_id_idx").on(table.channelId),
    // The parent's foreign key, and the sweep of drafts of deleted threads.
    index("message_drafts_parent_message_id_idx")
      .on(table.parentMessageId)
      .where(sql`${table.parentMessageId} is not null`),
    // The ended rows old enough to forget, for the sweep.
    index("message_drafts_ended_at_idx")
      .on(table.endedAt)
      .where(sql`${table.endedAt} is not null`),
    // A live draft has a box; an ended one keeps nothing but its id.
    check(
      "message_drafts_ended_check",
      sql`case when ${table.endedAt} is null then ${table.channelId} is not null
        else ${table.channelId} is null and ${table.parentMessageId} is null
          and ${table.text} = '' and ${table.picked} = '[]'::jsonb end`,
    ),
  ],
);

/**
 * What a person marked read in their Inbox of one workspace, as a whole
 * (`inbox.ts` says the rules): "Mark all as read" stores Postgres' time,
 * and every item whose activity is no later reads as read. One row per
 * member, written only by that; no row means nothing was marked.
 *
 * The foreign key to the person's `workspace_members` row deletes it when
 * they leave or are removed, as `channel_members` rows go.
 */
export const inboxReads = pgTable(
  "inbox_reads",
  {
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    markedAllReadAt: timestamp("marked_all_read_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    foreignKey({
      name: "inbox_reads_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
  ],
);

/** The kinds of Inbox item a person marks read one by one: see {@link inboxItemReads}. */
export const inboxItemReadKinds = ["mention", "reaction"] as const;

/**
 * The Inbox items a person marked read one by one (`inbox.ts`): a mention
 * (the message, read whatever comes later) or the reactions to one of
 * their messages (read up to `read_at`, Postgres' time then, so a later
 * reaction is unread again). Nothing here moves a channel's read
 * position or a thread's seen position, so a reaction never counts as
 * unread anywhere: a thread item is marked read through `thread_reads`.
 *
 * The message's foreign key cascades, as `message_mentions`' does, so the
 * rows go with a channel or a workspace; the person's `workspace_members`
 * key cascades too, so they go when the person leaves the workspace.
 * `workspace_id` and `channel_id` are the message's, from the same
 * `ChannelAccess`.
 */
export const inboxItemReads = pgTable(
  "inbox_item_reads",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    messageId: uuid("message_id").notNull(),
    userId: text("user_id").notNull(),
    kind: text("kind", { enum: inboxItemReadKinds }).notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // The Inbox joins each item to the reader's row by this key, and it
    // serves the message's foreign key when a message row is deleted.
    primaryKey({ columns: [table.messageId, table.userId, table.kind] }),
    foreignKey({
      name: "inbox_item_reads_message_fkey",
      columns: [table.messageId, table.channelId],
      foreignColumns: [messages.id, messages.channelId],
    }).onDelete("cascade"),
    foreignKey({
      name: "inbox_item_reads_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    // The foreign key to `workspace_members` when a member row is deleted.
    index("inbox_item_reads_workspace_member_idx").on(table.workspaceId, table.userId),
    // The same list as `inboxItemReadKinds` above.
    check("inbox_item_reads_kind_check", sql`${table.kind} in ${valueList(inboxItemReadKinds)}`),
  ],
);

/** Where an upload is: see {@link messageFiles}. */
export const messageFileStatuses = ["uploading", "ready", "removing"] as const;

export type MessageFileStatus = (typeof messageFileStatuses)[number];

/**
 * A file sent with a message and ready: the only files workspace search
 * reads. The condition of the partial index `message_files_search_idx`,
 * which search repeats through {@link isSearchableFileRow}.
 */
const searchableFileCondition = (status: AnyPgColumn, messageId: AnyPgColumn) =>
  sql`${status} = 'ready' and ${messageId} is not null`;

/**
 * The files sent with messages, and the uploads not sent yet
 * (`messageFiles.ts` says the rules). The bytes are in the server's file
 * store under keys made from ids only (`files/<workspace_id>/<id>` and
 * `…/preview/<n>`, `fileKeys` in the server's `FileStore.ts`), never from the name.
 *
 * - `workspace_id` and `channel_id` are the channel the upload was started
 *   for, copied from the same `ChannelAccess`; a file can be sent only
 *   there. `uploader_user_id` becomes null when that user is deleted: an
 *   unsent upload of theirs is then swept, a sent file stays with its
 *   message.
 * - `name` is shown and offered as the download's name, never used as a
 *   path or a key; `size` is declared at the start and every piece is
 *   held to it, so a stored file is never larger. `kind` is read from the
 *   first piece's bytes (`detectFileKind`), null for any file that is not
 *   one of `fileKinds`; `media_kind` likewise (`detectMediaKind`, one of
 *   `mediaKinds`: a video, a sound or a PDF), never beside `kind`, in a
 *   column of its own so a Worker from before it never reads one into its
 *   image `kind`; `width` and `height` are what the app said at the
 *   start, cleared by the first piece when its bytes are not an image or
 *   a video; `duration_ms` (a video's or a sound's) and `page_count` (a
 *   PDF's) are what the app said at the start too, cleared by the first
 *   piece when its bytes are not of a kind that has one, and only bounded
 *   here, never tied to the kind: a Worker from before them, which never
 *   clears them, can complete an upload a newer one started;
 *   `preview_size` and `preview_kind` are the preview's size and kind (an
 *   image's thumbnail, a video's poster frame or a PDF's first page)
 *   (read from its own bytes), and `preview_number` which write of the
 *   preview they are (each write is stored under a key of its own,
 *   `…/preview/<number>`, so a write never replaces bytes a row names), all
 *   three null with none.
 * - `status`: `uploading` from the start until the store completes the
 *   upload, then `ready`; `removing` once its removal began (the uploader
 *   removed it, its message was deleted, or the sweep found it unsent
 *   after a day). A removing row is read by nobody but the sweep.
 * - `upload_id` is the store's id of the unfinished upload, null before
 *   the store gave one and once it completed; `pieces` maps each piece
 *   stored (`"1"`, `"2"`, …) to the tag the store answered, so completing
 *   never trusts the app with them.
 * - `piece_writes` and `preview_writes` count the writes of pieces and of
 *   the preview the upload took, each counted before its bytes are
 *   stored, so the bytes one upload makes the server write stay bounded
 *   (`fileWritesPerPiece`, `maxPreviewWrites`).
 * - `installation_id` is the installation of the app that started the
 *   upload, as it said (a random id it made once, carrying nothing about
 *   the person or the machine), null when it said none. Only removing
 *   that installation's unsent uploads reads it; no read answers it.
 * - `message_id` is null until a send attaches the file, with its
 *   `position` in the message (0 to 9) and `attached_at`; then it never
 *   changes. The foreign key to `messages` refuses to delete a message
 *   with files (no shipped code deletes a message row: a delete keeps a
 *   tombstone): a cascade would take rows whose bytes are still stored.
 *   Code that ever deletes messages, channels or workspaces must remove
 *   their files first.
 * - `removing_at` is when its removal began, for the sweep.
 *
 * Nothing is orphaned (`messageFiles.ts` says how): a row is written
 * before anything is stored for it, and deleted only after its bytes are.
 */
export const messageFiles = pgTable(
  "message_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    uploaderUserId: text("uploader_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    kind: text("kind", { enum: fileKinds }),
    mediaKind: text("media_kind", { enum: mediaKinds }),
    width: integer("width"),
    height: integer("height"),
    durationMs: integer("duration_ms"),
    pageCount: integer("page_count"),
    previewSize: integer("preview_size"),
    previewKind: text("preview_kind", { enum: previewKinds }),
    previewNumber: smallint("preview_number"),
    status: text("status", { enum: messageFileStatuses }).default("uploading").notNull(),
    uploadId: text("upload_id"),
    pieces: jsonb("pieces")
      .$type<Readonly<Record<string, string>>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    pieceWrites: integer("piece_writes").default(0).notNull(),
    previewWrites: smallint("preview_writes").default(0).notNull(),
    installationId: uuid("installation_id"),
    messageId: uuid("message_id"),
    position: integer("position"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    attachedAt: timestamp("attached_at", { withTimezone: true }),
    removingAt: timestamp("removing_at", { withTimezone: true }),
  },
  (table) => [
    // A sent file belongs to a message of the channel it was uploaded for.
    foreignKey({
      name: "message_files_message_fkey",
      columns: [table.messageId, table.channelId],
      foreignColumns: [messages.id, messages.channelId],
    }).onDelete("restrict"),
    // The files of a page's messages, in order, one per place; it also
    // serves the foreign key above.
    uniqueIndex("message_files_message_idx")
      .on(table.messageId, table.position)
      .where(sql`${table.messageId} is not null`),
    // The uploader's starts in the last minute (the rate limit), and the
    // foreign key to `users` when a user is deleted.
    index("message_files_uploader_idx").on(table.uploaderUserId, table.createdAt),
    // The uploader's open uploads (not sent and not being removed: still
    // uploading, or complete and waiting to be sent), counted at each start
    // and removed by one installation (`startRemovingUnsentUploadsOf`).
    index("message_files_open_idx")
      .on(table.uploaderUserId)
      .where(sql`${table.messageId} is null and ${table.status} <> 'removing'`),
    // The sweep's unsent uploads, oldest first.
    index("message_files_unsent_idx")
      .on(table.createdAt)
      .where(sql`${table.messageId} is null and ${table.status} <> 'removing'`),
    // The sweep's removals, oldest first.
    index("message_files_removing_idx")
      .on(table.removingAt)
      .where(sql`${table.status} = 'removing'`),
    // Workspace search's file names (`search.ts`, which repeats the
    // expression through `searchVectorOf` and the condition through
    // `isSearchableFileRow`): only files sent with a message and ready.
    index("message_files_search_idx")
      .using("gin", searchVectorOf(table.name))
      .where(searchableFileCondition(table.status, table.messageId)),
    check(
      "message_files_size_check",
      sql`${table.size} between 1 and ${sql.raw(String(maxFileSize))}`,
    ),
    // The same list as `fileKinds`.
    check("message_files_kind_check", sql`${table.kind} in ${valueList(fileKinds)}`),
    // The same list as `mediaKinds`, and never beside an image kind.
    check(
      "message_files_media_kind_check",
      sql`${table.mediaKind} is null or (${table.mediaKind} in ${valueList(mediaKinds)} and ${table.kind} is null)`,
    ),
    check(
      "message_files_media_details_check",
      sql`(${table.durationMs} is null or ${table.durationMs} between 1 and ${sql.raw(String(maxMediaDurationMillis))}) and (${table.pageCount} is null or ${table.pageCount} between 1 and ${sql.raw(String(maxPdfPages))})`,
    ),
    check("message_files_status_check", sql`${table.status} in ${valueList(messageFileStatuses)}`),
    check(
      "message_files_image_check",
      sql`(${table.width} is null) = (${table.height} is null) and (${table.width} is null or (${table.width} between 1 and ${sql.raw(String(maxImageSide))} and ${table.height} between 1 and ${sql.raw(String(maxImageSide))}))`,
    ),
    // A width and height only for an image or a video: the first piece
    // clears them when its bytes are neither, and completing needs the
    // first piece.
    check(
      "message_files_dimensions_check",
      sql`${table.status} <> 'ready' or ${table.kind} is not null or ${table.mediaKind} in ${valueList(mediaKindsWithSize)} or ${table.width} is null`,
    ),
    check(
      "message_files_preview_check",
      sql`(${table.previewSize} is null) = (${table.previewKind} is null) and (${table.previewSize} is null) = (${table.previewNumber} is null) and (${table.previewSize} is null or ((${table.kind} is not null or ${table.mediaKind} in ${valueList(mediaKindsWithPreview)}) and ${table.previewSize} between 1 and ${sql.raw(String(filePreviewMaxSize))} and ${table.previewKind} in ${valueList(previewKinds)} and ${table.previewNumber} between 1 and ${table.previewWrites}))`,
    ),
    check(
      "message_files_attached_check",
      sql`(${table.messageId} is null) = (${table.position} is null) and (${table.messageId} is null) = (${table.attachedAt} is null) and (${table.position} is null or ${table.position} between 0 and ${sql.raw(String(maxFilesPerMessage - 1))}) and (${table.messageId} is null or ${table.status} <> 'uploading')`,
    ),
    check(
      "message_files_writes_check",
      sql`${table.pieceWrites} >= 0 and ${table.previewWrites} between 0 and ${sql.raw(String(maxPreviewWrites))}`,
    ),
    check(
      "message_files_removing_check",
      sql`(${table.status} = 'removing') = (${table.removingAt} is not null)`,
    ),
  ],
);

/**
 * {@link searchableFileCondition} over `message_files`: workspace search
 * repeats it so `message_files_search_idx` serves it.
 */
export const isSearchableFileRow = searchableFileCondition(
  messageFiles.status,
  messageFiles.messageId,
);

/**
 * How many bytes of the file store each workspace's message files and doc
 * images hold (`workspaceStorage.ts` says the rules), for its fair-use pool
 * (`storagePool.ts` in `@zeke/shared`). A running total, never written by
 * the code: triggers on `message_files` and `doc_images` (the custom
 * migrations `workspace_storage_trigger` and `doc_images_workspace_storage`)
 * add a row's `size` from its insert and take it away once the row turns
 * `removing` or is deleted, so a Worker
 * from before the pool, during a deploy or after a rollback, is counted
 * too. A workspace has a row from its first file on (or from the first
 * upload start that locks it).
 */
export const workspaceStorage = pgTable(
  "workspace_storage",
  {
    workspaceId: uuid("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    usedBytes: bigint("used_bytes", { mode: "number" }).default(0).notNull(),
  },
  (table) => [check("workspace_storage_used_bytes_check", sql`${table.usedBytes} >= 0`)],
);

/**
 * A Zeke workspace's link to one Slack workspace (a Slack "team"), made
 * through the Slack app "Zeke Sync" (`slackConnections.ts` says the
 * rules). One row per Zeke workspace at most, kept after a disconnect so
 * the page can say who connected it and that it ended.
 *
 * - `slack_team_id` and `slack_team_name` are the Slack workspace's, as
 *   Slack answered when it was connected.
 * - `status`: `connected`, or `disconnected` once an owner or admin
 *   disconnected it (`disconnect_reason` `admin`) or Slack uninstalled the
 *   app (`slack`). A disconnect deletes the workspace's tokens
 *   (`slack_accounts`) and removes nothing else.
 * - `connected_by` becomes null when that user is deleted: it is only a
 *   record of who connected it.
 * - The Zeke Sync bot (`bot_*`, `SLACK_BOT=on` only): its token, encrypted
 *   as a user token is but bound to the workspace and the Slack team
 *   (`slack-bot-token:v1:<workspace>:<team>`), held only while
 *   `bot_state` is `ready`, with the bot's Slack user, bot and app ids and
 *   the scopes Slack granted it; who approved it last and when
 *   (`bot_approved_by` becomes null when that user is deleted). `revoked`
 *   once the token went (Slack revoked it, it no longer decrypts, or the
 *   connection ended: a disconnect, an uninstall, the last user token);
 *   every way out moves the token to the revocation queue (kind `bot`),
 *   except Slack's own `tokens_revoked`, whose token is dead.
 *
 * A Slack workspace is connected to at most one Zeke workspace at a time
 * (the partial unique index), since Slack's events are routed by it.
 */
export const slackWorkspaces = pgTable(
  "slack_workspaces",
  {
    workspaceId: uuid("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    slackTeamId: text("slack_team_id").notNull(),
    slackTeamName: text("slack_team_name").notNull(),
    status: text("status", { enum: slackWorkspaceStatuses }).notNull(),
    connectedBy: text("connected_by").references(() => users.id, { onDelete: "set null" }),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull(),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    disconnectReason: text("disconnect_reason", { enum: slackDisconnectReasons }),
    botTokenCiphertext: bytes("bot_token_ciphertext"),
    botTokenIv: bytes("bot_token_iv"),
    botTokenKeyVersion: smallint("bot_token_key_version"),
    botUserId: text("bot_user_id"),
    botId: text("bot_id"),
    appId: text("app_id"),
    botScopes: text("bot_scopes"),
    botState: text("bot_state", { enum: slackBotStates }).default("none").notNull(),
    botApprovedBy: text("bot_approved_by").references(() => users.id, { onDelete: "set null" }),
    botApprovedAt: timestamp("bot_approved_at", { withTimezone: true }),
    botRevokedAt: timestamp("bot_revoked_at", { withTimezone: true }),
    /**
     * "Auto-sync new channels" (`slackAutoSync.ts` says the rules): on
     * unless an owner or admin turned it off.
     */
    autoSync: boolean("auto_sync").default(true).notNull(),
    /**
     * When it was last turned on; a new row and every row the column was
     * added to take the time of their insert or of the migration, so
     * nothing older counts as new. What counts as new is after the later
     * of this and `connected_at`.
     */
    autoSyncSince: timestamp("auto_sync_since", { withTimezone: true }).defaultNow().notNull(),
    /**
     * "Let people sync their Slack DMs": on by default. Owners and admins may
     * turn it off for the workspace (stopping active DM syncs for everyone;
     * copies stay), and can never turn DM sync on for anyone or read anyone's
     * DMs.
     */
    allowDmSync: boolean("allow_dm_sync").default(true).notNull(),
    /**
     * "Shared channels (Slack Connect)": off by default until an owner or
     * admin enables it in Settings › Slack (after approving the incremental
     * Slack Connect bot scopes).
     */
    allowSharedChannels: boolean("allow_shared_channels").default(false).notNull(),
  },
  (table) => [
    // One Zeke workspace per Slack workspace while connected; it also finds
    // the connected row of a Slack event's team.
    uniqueIndex("slack_workspaces_connected_team_idx")
      .on(table.slackTeamId)
      .where(sql`${table.status} = 'connected'`),
    // Whether a queued bot token's bot is ready, before it is revoked
    // (`claimSlackTokensToRevoke`), and a Slack event's bot user.
    index("slack_workspaces_ready_bot_idx")
      .on(table.slackTeamId, table.botUserId)
      .where(sql`${table.botState} = 'ready'`),
    check(
      "slack_workspaces_bot_state_check",
      sql`${table.botState} in ${valueList(slackBotStates)}`,
    ),
    // The whole token if and only if ready, with its ids and who approved
    // it; `bot_revoked_at` if and only if revoked.
    check(
      "slack_workspaces_bot_token_check",
      sql`(${table.botState} = 'ready') = (${table.botTokenCiphertext} is not null) and (${table.botTokenCiphertext} is null) = (${table.botTokenIv} is null) and (${table.botTokenCiphertext} is null) = (${table.botTokenKeyVersion} is null) and (${table.botState} <> 'ready' or (${table.botUserId} is not null and ${table.botId} is not null and ${table.appId} is not null and ${table.botScopes} is not null and ${table.botApprovedAt} is not null)) and (${table.botState} = 'revoked') = (${table.botRevokedAt} is not null)`,
    ),
    check(
      "slack_workspaces_status_check",
      sql`${table.status} in ${valueList(slackWorkspaceStatuses)}`,
    ),
    check(
      "slack_workspaces_disconnected_check",
      sql`(${table.status} = 'disconnected') = (${table.disconnectedAt} is not null) and (${table.disconnectedAt} is null) = (${table.disconnectReason} is null) and (${table.disconnectReason} is null or ${table.disconnectReason} in ${valueList(slackDisconnectReasons)})`,
    ),
  ],
);

/**
 * A member's own Slack account in a workspace, with its user token,
 * encrypted by the server (`slackTokens.ts` in `apps/server`): AES-256-GCM
 * under `SLACK_TOKEN_ENCRYPTION_KEY`, version `token_key_version`, with a
 * random `token_iv` and the workspace and user as its additional data, so a
 * ciphertext copied to another row does not decrypt. Postgres never sees
 * the token itself.
 *
 * - `status`: `connected`, or `revoked` once Slack said the token ended
 *   (`tokens_revoked`, `app_uninstalled`, or a call refused for it). A
 *   revoked row keeps no token, so the page can say Slack disconnected it.
 * - The foreign key to `workspace_members` deletes the row when the person
 *   leaves or is removed. A workspace's disconnect deletes all its rows.
 * - `scopes` is what the person granted, as Slack wrote it.
 * - `revoked_reason` says why a revoked row stopped working: `slack`
 *   (Slack ended the token) or `unreadable` (the token no longer decrypts,
 *   so the token key changed). Null reads as `slack`: the rows from before
 *   the column, and those a Worker from before it writes. It is read only
 *   while the row is revoked, since such a Worker reconnects a row
 *   without clearing it.
 */
export const slackAccounts = pgTable(
  "slack_accounts",
  {
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    slackTeamId: text("slack_team_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    tokenCiphertext: bytes("token_ciphertext"),
    tokenIv: bytes("token_iv"),
    tokenKeyVersion: smallint("token_key_version"),
    scopes: text("scopes").notNull(),
    status: text("status", { enum: slackAccountStatuses }).notNull(),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedReason: text("revoked_reason", { enum: slackRevokedReasons }),
    /**
     * When Slack answered `missing_scope` to a read mark made with this
     * account's token (`slackReadMarks.ts`): read marks are off for it
     * until the person connects again, which clears it.
     */
    readMarksRefusedAt: timestamp("read_marks_refused_at", { withTimezone: true }),
    /**
     * When Slack answered `missing_scope` to a read mark on a synced DM
     * (`im:write` / `mpim:write`): DM read marks are off for this account
     * until reconnected, without affecting channel read marks.
     */
    dmReadMarksRefusedAt: timestamp("dm_read_marks_refused_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    foreignKey({
      name: "slack_accounts_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    // One Zeke member per Slack account in a workspace; it also finds the
    // rows a `tokens_revoked` event names.
    uniqueIndex("slack_accounts_connected_slack_user_idx")
      .on(table.workspaceId, table.slackUserId)
      .where(sql`${table.status} = 'connected'`),
    // Whether a Slack user's token is still in use in any workspace, before
    // a queued token of theirs is revoked (the claim's check in
    // `claimSlackTokensToRevoke`, `slackConnections.ts`).
    index("slack_accounts_connected_team_user_idx")
      .on(table.slackTeamId, table.slackUserId)
      .where(sql`${table.status} = 'connected'`),
    check(
      "slack_accounts_status_check",
      sql`${table.status} in ${valueList(slackAccountStatuses)}`,
    ),
    check(
      "slack_accounts_revoked_reason_check",
      sql`${table.revokedReason} is null or ${table.revokedReason} in ${valueList(slackRevokedReasons)}`,
    ),
    // A connected row has its whole token; a revoked one has none.
    check(
      "slack_accounts_token_check",
      sql`(${table.status} = 'connected') = (${table.tokenCiphertext} is not null) and (${table.tokenCiphertext} is null) = (${table.tokenIv} is null) and (${table.tokenCiphertext} is null) = (${table.tokenKeyVersion} is null) and (${table.status} = 'revoked') = (${table.revokedAt} is not null)`,
    ),
  ],
);

/**
 * One try at connecting Slack, from the press of Connect to the app's
 * finish (`slackConnections.ts` says the steps). Only hashes of its two
 * one-time values are stored: `state_hash` of the `state` sent to Slack,
 * spent when Slack sends the browser back (`state_used_at`), and
 * `finish_code_hash` of the code the callback page shows, spent when the
 * starter's own app finishes (`finished_at`). Each works for
 * `slackAttemptLifetimeMinutes` from its own start.
 *
 * Between the two, the connection Slack gave is held here, pending: the
 * team, the Slack user, the scopes and the token, encrypted as in
 * `slack_accounts` (with the same additional data, since the workspace and
 * the user are the same). The hourly sweep deletes attempts whose values
 * have both expired, pending tokens included. The foreign key to
 * `workspace_members` deletes the person's attempts when they leave.
 *
 * `purpose` is `workspace` (connect the Zeke workspace, and the starter's
 * own account with it) or `own` (only the starter's own account; not used
 * yet). `desktop_build` is which app the callback page opens.
 *
 * A `workspace` attempt with `SLACK_BOT=on` may hold the Zeke Sync bot's
 * token too (`bot_*`, encrypted for the workspace and the Slack team, as
 * `slack_workspaces` keeps it), with its ids and scopes, beside the user
 * token: the finish moves both, and whatever ends the attempt lets go of
 * both. A Worker from before the bot empties the user token alone, so the
 * check allows a bot token left on a finished or ended attempt; the
 * sweep queues it when the attempt expires.
 */
export const slackOAuthAttempts = pgTable(
  "slack_oauth_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    purpose: text("purpose", { enum: slackConnectPurposes }).notNull(),
    desktopBuild: text("desktop_build", { enum: slackDesktopBuilds }).notNull(),
    /**
     * Whether this `own` attempt was started to turn Slack DM sync on
     * (`dms: true`): finishing with DM scopes activates `slack_dm_syncs`
     * when `slack_workspaces.allow_dm_sync` is on.
     */
    requestDms: boolean("request_dms").default(false).notNull(),
    /**
     * Whether this `workspace` attempt was started to turn Slack Connect
     * shared channels on (`sharedChannels: true`): finishing with the bot's
     * Slack Connect scopes enables `slack_workspaces.allow_shared_channels`.
     */
    requestSharedChannels: boolean("request_shared_channels").default(false).notNull(),
    stateHash: text("state_hash").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true })
      .default(sql`now() + interval '${sql.raw(String(slackAttemptLifetimeMinutes))} minutes'`)
      .notNull(),
    stateUsedAt: timestamp("state_used_at", { withTimezone: true }),
    slackTeamId: text("slack_team_id"),
    slackTeamName: text("slack_team_name"),
    slackUserId: text("slack_user_id"),
    scopes: text("scopes"),
    tokenCiphertext: bytes("token_ciphertext"),
    tokenIv: bytes("token_iv"),
    tokenKeyVersion: smallint("token_key_version"),
    finishCodeHash: text("finish_code_hash").unique(),
    finishExpiresAt: timestamp("finish_expires_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    botTokenCiphertext: bytes("bot_token_ciphertext"),
    botTokenIv: bytes("bot_token_iv"),
    botTokenKeyVersion: smallint("bot_token_key_version"),
    botUserId: text("bot_user_id"),
    botId: text("bot_id"),
    appId: text("app_id"),
    botScopes: text("bot_scopes"),
  },
  (table) => [
    foreignKey({
      name: "slack_oauth_attempts_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    // It also serves the foreign key above when a member row is deleted.
    index("slack_oauth_attempts_member_idx").on(table.workspaceId, table.userId),
    // The sweep's expired attempts.
    index("slack_oauth_attempts_expires_idx").on(table.expiresAt),
    // Whether an attempt waiting to finish holds a Slack user's grant,
    // before a token of theirs is revoked (`claimSlackTokensToRevoke`).
    index("slack_oauth_attempts_held_team_user_idx")
      .on(table.slackTeamId, table.slackUserId)
      .where(sql`${table.tokenCiphertext} is not null`),
    check(
      "slack_oauth_attempts_purpose_check",
      sql`${table.purpose} in ${valueList(slackConnectPurposes)}`,
    ),
    check(
      "slack_oauth_attempts_desktop_build_check",
      sql`${table.desktopBuild} in ${valueList(slackDesktopBuilds)}`,
    ),
    // The pending connection is written whole, with its finish code, and
    // only after the state was spent; its token is held only until the
    // finish moves it to `slack_accounts`. The bot's token, ids and scopes
    // are held whole. Not tied to the user token: a Worker from before the
    // bot empties only that one (a rollback after `SLACK_BOT=on`), and the
    // sweep queues what it left.
    check(
      "slack_oauth_attempts_result_check",
      sql`(${table.finishCodeHash} is null) = (${table.slackTeamId} is null) and (${table.finishCodeHash} is null) = (${table.slackTeamName} is null) and (${table.finishCodeHash} is null) = (${table.slackUserId} is null) and (${table.finishCodeHash} is null) = (${table.scopes} is null) and (${table.finishCodeHash} is null) = (${table.finishExpiresAt} is null) and (${table.finishCodeHash} is null or ${table.stateUsedAt} is not null) and (${table.finishedAt} is null or ${table.finishCodeHash} is not null) and (${table.tokenCiphertext} is null) = (${table.tokenIv} is null) and (${table.tokenCiphertext} is null) = (${table.tokenKeyVersion} is null) and (${table.tokenCiphertext} is not null) = (${table.finishCodeHash} is not null and ${table.finishedAt} is null) and (${table.botTokenCiphertext} is null) = (${table.botTokenIv} is null) and (${table.botTokenCiphertext} is null) = (${table.botTokenKeyVersion} is null) and (${table.botTokenCiphertext} is null) = (${table.botUserId} is null) and (${table.botTokenCiphertext} is null) = (${table.botId} is null) and (${table.botTokenCiphertext} is null) = (${table.appId} is null) and (${table.botTokenCiphertext} is null) = (${table.botScopes} is null)`,
    ),
  ],
);

/**
 * Slack tokens that left our rows and wait to be revoked at Slack
 * (`auth.revoke`): every path that drops a token moves it here in its own
 * transaction (`slackConnections.ts` lists them), so no token is lost
 * between the database and Slack. A row goes once Slack confirms the
 * revocation or answers that the token is already dead, when its Slack
 * account turns out to be live again (connected, or held by an attempt
 * waiting to finish: Slack hands the same grant back on every
 * authorization, so revoking one token would end the other), or after
 * `slackRevokeGiveUpDays`.
 *
 * Its own table, not a state of the rows the tokens came from: those rows
 * are deleted with their member (the foreign keys cascade) and their
 * workspace, and the token must outlive them. So it has no foreign key: the
 * token stays encrypted exactly as it was stored, bound to the workspace and
 * user ids it was encrypted for (`workspace_id`, `user_id`), which only the
 * server uses, to decrypt it.
 *
 * - `slack_team_id` and `slack_user_id`: whose grant it is, for the check
 *   of a live account. The team is null only for an install on a whole
 *   Enterprise organisation, which Zeke never keeps.
 * - `kind`: `user` (a person's token, encrypted for `workspace_id` and
 *   `user_id`) or `bot` (the Zeke Sync bot's, encrypted for `workspace_id`
 *   and `slack_team_id`; `user_id` is empty and `slack_user_id` is the
 *   bot's Slack user). A bot's row is forgotten while that bot is ready on
 *   a connected workspace of that team.
 * - `next_try_at`: when it may be tried next; a try claims it a while ahead,
 *   so two runs never call Slack for the same row, and a run cut short
 *   leaves it for the hourly sweep. `tries` counts the claims, for the
 *   backoff.
 */
export const slackTokensToRevoke = pgTable(
  "slack_tokens_to_revoke",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    slackTeamId: text("slack_team_id"),
    slackUserId: text("slack_user_id").notNull(),
    tokenCiphertext: bytes("token_ciphertext").notNull(),
    tokenIv: bytes("token_iv").notNull(),
    tokenKeyVersion: smallint("token_key_version").notNull(),
    queuedAt: timestamp("queued_at", { withTimezone: true }).defaultNow().notNull(),
    nextTryAt: timestamp("next_try_at", { withTimezone: true }).defaultNow().notNull(),
    tries: integer("tries").default(0).notNull(),
    kind: text("kind", { enum: slackRevokeKinds }).default("user").notNull(),
  },
  (table) => [
    // The rows due, oldest first, for the sweep.
    index("slack_tokens_to_revoke_next_try_idx").on(table.nextTryAt),
    check("slack_tokens_to_revoke_tries_check", sql`${table.tries} >= 0`),
    // A bot's token names no person, and has its team to decrypt by.
    check(
      "slack_tokens_to_revoke_kind_check",
      sql`${table.kind} in ${valueList(slackRevokeKinds)} and (${table.kind} = 'bot') = (${table.userId} = '') and (${table.kind} = 'user' or ${table.slackTeamId} is not null)`,
    ),
  ],
);

/**
 * Whether a `slack_people` row is one of the Members tab's roster: a person
 * (not an app or bot) of the connected Slack workspace (not someone of
 * another company), not deactivated, and either a full member or a Slack
 * guest there by a read's word (`full_member` or `is_guest`: no invitee who
 * has not joined). A row no read has told (both `full_member` and `is_guest`
 * null: a person kept while not read yet, and rows from before the columns
 * until the next read) is left out. The partial index
 * `slack_people_roster_idx` is built on this condition, and every roster
 * query repeats it through {@link isSlackRosterMember}: Postgres uses a
 * partial index only for a query whose condition implies the index's.
 */
const rosterMemberCondition = (table: {
  readonly kind: AnyPgColumn;
  readonly isExternal: AnyPgColumn;
  readonly deleted: AnyPgColumn;
  readonly fullMember: AnyPgColumn;
  readonly isGuest: AnyPgColumn;
}) =>
  sql`(${table.kind} = 'person' and not ${table.isExternal} and not ${table.deleted} and (${table.fullMember} or ${table.isGuest}))`;

/** Whether a `slack_people` row is one of the Apps tab's: an app or bot, not deactivated. */
const listedAppCondition = (table: { readonly kind: AnyPgColumn; readonly deleted: AnyPgColumn }) =>
  sql`(${table.kind} = 'app' and not ${table.deleted})`;

/**
 * The people of a connected Slack workspace, as Zeke last read them
 * (`users.list`, and the `user_change` and `team_join` events), and which
 * member each one is in Zeke (`slackPeople.ts` says the rules). Only what
 * Zeke shows or needs is kept:
 *
 * - `name` (the full name, else Slack's handle) and `display_name` (null
 *   when empty); `sort_key` is the shown name (the display name, else the
 *   name) in lower case, for the Members and Apps tabs' order and paging.
 * - `image_url`: an `https` address of a small picture, for a later layer.
 * - `email`: lower case, kept only for matching, and only for a person of
 *   the connected Slack workspace; never answered to anyone.
 * - `kind` `app` for a bot or Slack app (and Slackbot), with its
 *   `bot_id` and `app_id` when Slack said them. A later layer may store an
 *   app it knows only by `bot_id`, so `slack_user_id` may be null then.
 * - `is_external`: of another company (another Slack team, or a
 *   "stranger"), with its `company_name` when Slack said it.
 * - `matched_user_id` and `match`: the member this person is (`email`, the
 *   same email as an active member; `account`, the member connected this
 *   person's Slack account; `admin`, matched by hand), or `none`.
 *   `admin_unmatched`: an admin said "Not in Zeke", which neither an email
 *   nor an account match overrides. Apps and people of another company are never matched. A
 *   member is matched to one person at most (the partial unique index).
 *   The foreign key to `users` clears `matched_user_id` when the user is
 *   deleted; a row with no member reads as `none` whatever `match` says.
 */
export const slackPeople = pgTable(
  "slack_people",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    slackUserId: text("slack_user_id"),
    slackTeamId: text("slack_team_id"),
    name: text("name").notNull(),
    displayName: text("display_name"),
    sortKey: text("sort_key").notNull(),
    imageUrl: text("image_url"),
    email: text("email"),
    kind: text("kind", { enum: slackPersonKinds }).notNull(),
    botId: text("bot_id"),
    appId: text("app_id"),
    isExternal: boolean("is_external").notNull(),
    companyName: text("company_name"),
    deleted: boolean("deleted").notNull(),
    /**
     * Whether a read of Slack said they are a full member of their Slack
     * workspace: not a guest (`is_restricted`, `is_ultra_restricted`) and
     * not an invitee who has not joined yet (`is_invited_user`); `false`
     * when it said otherwise, `null` while no read has said (a person kept
     * while not read yet, and rows from before the column until the next
     * read). A read that does not say keeps the stored value. Only the
     * Members tab's roster reads it ({@link isSlackRosterMember}): matching
     * and messages never do.
     */
    fullMember: boolean("full_member"),
    /**
     * Whether a read of Slack said they are a Slack guest (`is_restricted` or
     * `is_ultra_restricted`, and not `is_invited_user`): `true` for a Slack
     * guest, `false` for a full member or unjoined invitee, `null` while no
     * read has said. A read that does not say keeps the stored value.
     */
    isGuest: boolean("is_guest"),
    matchedUserId: text("matched_user_id").references(() => users.id, { onDelete: "set null" }),
    match: text("match", { enum: slackMatchKinds }).notNull(),
    adminUnmatched: boolean("admin_unmatched").notNull(),
    /**
     * Their match changed since the messages they wrote from Slack last
     * took it: every write of `matched_user_id` sets it when the value
     * changes, and the rewrite of those messages' `author_user_id`
     * (`slackAuthors.ts`) clears it once none is left behind.
     */
    authorsDue: boolean("authors_due").default(false).notNull(),
    /**
     * Their name, display name or picture changed since the messages they
     * wrote from Slack were last stamped for it: a fresh token on every
     * such change (with `authors_due`), so the authors' pass stamps those
     * messages with new change numbers and apps read the new name. `null`
     * when nothing waits. `names_stamped_through` is how far, by message
     * id, the pass has stamped for that token.
     */
    namesDue: uuid("names_due"),
    namesStampedThrough: uuid("names_stamped_through"),
    /**
     * When the workspace was connected to another Slack workspace while
     * messages or reactions still named this person: they are kept,
     * cleared and out of Slack's ids (`forgetSlackPeopleOf` in
     * `slackAuthors.ts`), until the authors' pass has detached them from
     * their messages, and then deleted.
     */
    forgottenAt: timestamp("forgotten_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // The rewrite finds the people whose messages wait for their match.
    index("slack_people_authors_due_idx")
      .on(table.workspaceId)
      .where(sql`${table.authorsDue}`),
    // The upsert of a read or an event finds its row by it.
    uniqueIndex("slack_people_slack_user_idx").on(table.workspaceId, table.slackUserId),
    uniqueIndex("slack_people_bot_idx")
      .on(table.workspaceId, table.botId)
      .where(sql`${table.botId} is not null`),
    // One person per member; it also serves the foreign key to `users`.
    uniqueIndex("slack_people_matched_user_idx")
      .on(table.matchedUserId, table.workspaceId)
      .where(sql`${table.matchedUserId} is not null`),
    // Every member matched to someone in a workspace (the People tab's
    // `matchedUserIds`), without walking the workspace's people.
    index("slack_people_matched_idx")
      .on(table.workspaceId)
      .where(sql`${table.matchedUserId} is not null`),
    // The People tab's pages and count, in order: every person not deleted,
    // as an app before 0.1.11 asks for them (no `tab`).
    index("slack_people_listed_idx")
      .on(table.workspaceId, table.sortKey, table.id)
      .where(sql`not ${table.deleted}`),
    // The Members tab's pages and counts, in order: the condition every
    // such query repeats through `isSlackRosterMember`.
    index("slack_people_roster_idx")
      .on(table.workspaceId, table.sortKey, table.id)
      .where(rosterMemberCondition(table)),
    // The Apps tab's pages and count, in order (`isSlackListedApp`).
    index("slack_people_apps_idx")
      .on(table.workspaceId, table.sortKey, table.id)
      .where(listedAppCondition(table)),
    // Matching by email.
    index("slack_people_email_idx")
      .on(table.workspaceId, table.email)
      .where(sql`${table.email} is not null`),
    check("slack_people_kind_check", sql`${table.kind} in ${valueList(slackPersonKinds)}`),
    check("slack_people_match_check", sql`${table.match} in ${valueList(slackMatchKinds)}`),
    check(
      "slack_people_id_check",
      sql`${table.slackUserId} is not null or ${table.botId} is not null`,
    ),
    // Only a person of the connected Slack workspace is ever matched, and
    // an email is kept only for one.
    check(
      "slack_people_matchable_check",
      sql`(${table.kind} = 'person' and not ${table.isExternal}) or (${table.matchedUserId} is null and ${table.email} is null)`,
    ),
    check(
      "slack_people_lengths_check",
      sql`char_length(${table.name}) <= ${sql.raw(String(slackPersonNameMaxLength))} and char_length(coalesce(${table.displayName}, '')) <= ${sql.raw(String(slackPersonNameMaxLength))} and char_length(${table.sortKey}) <= ${sql.raw(String(slackPersonNameMaxLength))}`,
    ),
  ],
);

/** {@link rosterMemberCondition} over `slack_people`, for `slack_people_roster_idx`. */
export const isSlackRosterMember = rosterMemberCondition(slackPeople);

/** {@link listedAppCondition} over `slack_people`, for `slack_people_apps_idx`. */
export const isSlackListedApp = listedAppCondition(slackPeople);

/** Whether a `slack_people` row is an active human Slack account mentionable from Zeke. */
export const isMentionableSlackPerson = sql`(${slackPeople.kind} = 'person' and not ${slackPeople.deleted} and ${slackPeople.forgottenAt} is null and ${slackPeople.slackUserId} is not null)`;

/**
 * Where reading a workspace's people from Slack stands, one row per
 * workspace (`slackPeople.ts` says the steps). A read pages `users.list`
 * within a time budget and saves its `cursor` after each page, so one cut
 * short (the budget, a deploy, Slack's rate limit) goes on from there: the
 * hourly sweep takes every read still `due`.
 *
 * - `due`: a read is wanted and not finished.
 * - `lease_id` and `lease_until`: the one run reading now, if any; a run
 *   saves a page only while it holds the lease.
 * - `paused_until`: Slack's `Retry-After` for `users.list`.
 * - `completed_at`: when a read last went through every page.
 */
export const slackPeopleReads = pgTable(
  "slack_people_reads",
  {
    workspaceId: uuid("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    due: boolean("due").notNull(),
    cursor: text("cursor"),
    startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    leaseId: uuid("lease_id"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    pausedUntil: timestamp("paused_until", { withTimezone: true }),
    // When the People tab's first page last worked the matches out again,
    // so a burst of loads does it once a minute at most.
    rematchedAt: timestamp("rematched_at", { withTimezone: true }),
  },
  (table) => [
    // The sweep's reads still due.
    index("slack_people_reads_due_idx")
      .on(table.leaseUntil)
      .where(sql`${table.due}`),
    check(
      "slack_people_reads_lease_check",
      sql`(${table.leaseId} is null) = (${table.leaseUntil} is null)`,
    ),
  ],
);

/**
 * The channels of a connected Slack workspace, as Zeke last read them
 * (`conversations.list`, `users.conversations` and the channel events;
 * `slackChannels.ts` says the rules). Only what the Channels tab and the
 * links need is kept:
 *
 * - `slack_team_id`: the Slack workspace it was read from. Only the rows
 *   of the team connected now are shown; an earlier connection's stay,
 *   unseen, until the workspace is deleted.
 * - `is_private`, `is_shared` (shared with another company: Slack
 *   Connect's `is_ext_shared`, or `is_pending_ext_shared`), `is_archived`,
 *   `is_deleted` (Slack's `channel_deleted` or `group_deleted`).
 * - `member_count`: Slack's `num_members`, when the last answer had it.
 * - `read_id` and `gone`: the read that last saw it, and whether the last
 *   complete read did not (deleted, or private and nobody who connected is
 *   in it any more). A row is never deleted: a link may name it.
 * - `marked_private_at`, `deleted_marked_at`, `archive_marked_at`,
 *   `renamed_marked_at` and `shared_marked_at` (our clock: when Zeke
 *   received the event): when Slack's event last said it became private,
 *   was deleted, was archived, was renamed, or was shared or unshared. A
 *   page whose read started at or before then keeps what the event said:
 *   it may have been fetched before the change, and a stale page must
 *   never make a private channel public, a deleted or archived one live
 *   again, or undo a rename or a share. A read an event starts begins
 *   after its marks, so its pages say what is true.
 * - `public_event_time`, `unarchive_event_time`, `renamed_event_time` and
 *   `shared_event_time` (Slack's clock: the events' `event_time`, whole
 *   seconds): the newest `channel_convert_to_public`, unarchive, rename
 *   and share or unshare Slack dispatched. An event Slack dispatched
 *   before one of these is older and changes nothing; one in the same
 *   second takes the safe side and starts a read. Never compared with
 *   our clock.
 * - `bot_member`: whether the workspace's Zeke Sync bot is in it, as
 *   Slack last said (its `member_joined_channel` and leaves, a join or an
 *   invite that answered, a read of the bot's own channels);
 *   `bot_member_event_time` (Slack's clock) the newest membership event
 *   of the bot Slack dispatched, and `bot_member_marked_at` (our clock)
 *   when Zeke last wrote it, which a read or a join started before it
 *   never overrides. `bot_removed_at`: when Zeke learnt the bot was taken
 *   out (a leave, or a read no longer finding it where it was), cleared
 *   when it is in again; while it is set nothing puts the bot back but an
 *   admin's "Add Zeke Sync" (`slackBotMembership.ts` says the rules).
 *
 * Which connected people are in each channel is `slack_channel_members`.
 */
export const slackChannels = pgTable(
  "slack_channels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    slackTeamId: text("slack_team_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    kind: text("kind", { enum: slackChannelKinds }).default("channel").notNull(),
    name: text("name").notNull(),
    isPrivate: boolean("is_private").notNull(),
    isShared: boolean("is_shared").notNull(),
    isArchived: boolean("is_archived").notNull(),
    isDeleted: boolean("is_deleted").notNull().default(false),
    memberCount: integer("member_count"),
    readId: uuid("read_id"),
    gone: boolean("gone").notNull().default(false),
    markedPrivateAt: timestamp("marked_private_at", { withTimezone: true }),
    deletedMarkedAt: timestamp("deleted_marked_at", { withTimezone: true }),
    archiveMarkedAt: timestamp("archive_marked_at", { withTimezone: true }),
    renamedMarkedAt: timestamp("renamed_marked_at", { withTimezone: true }),
    sharedMarkedAt: timestamp("shared_marked_at", { withTimezone: true }),
    publicEventTime: timestamp("public_event_time", { withTimezone: true }),
    unarchiveEventTime: timestamp("unarchive_event_time", { withTimezone: true }),
    renamedEventTime: timestamp("renamed_event_time", { withTimezone: true }),
    sharedEventTime: timestamp("shared_event_time", { withTimezone: true }),
    botMember: boolean("bot_member").notNull().default(false),
    botMemberEventTime: timestamp("bot_member_event_time", { withTimezone: true }),
    botMemberMarkedAt: timestamp("bot_member_marked_at", { withTimezone: true }),
    botRemovedAt: timestamp("bot_removed_at", { withTimezone: true }),
    /**
     * Slack's `created` (Slack's clock, whole seconds) and `creator` (a
     * Slack user id), as a read or `conversations.info` last said, or
     * `null` when nothing said: what auto-sync calls new
     * (`slackAutoSync.ts`). Never changed back to `null`.
     */
    slackCreatedAt: timestamp("slack_created_at", { withTimezone: true }),
    creatorSlackUserId: text("creator_slack_user_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // The upserts of a read and of the events find their row by it, and
    // the members and links refer to it.
    unique("slack_channels_workspace_slack_channel_key").on(
      table.workspaceId,
      table.slackChannelId,
    ),
    // The Channels tab's pages, in order.
    index("slack_channels_listed_idx").on(
      table.workspaceId,
      table.slackTeamId,
      table.name,
      table.id,
    ),
    // The Channels tab's count of public channels, read from the index alone.
    index("slack_channels_listed_public_idx")
      .on(table.workspaceId, table.slackTeamId)
      .where(
        sql`not ${table.isPrivate} and not ${table.gone} and not ${table.isDeleted} and not ${table.isArchived}`,
      ),
    // Auto-sync's candidates: the workspace's channels created since a time.
    index("slack_channels_created_idx")
      .on(table.workspaceId, table.slackCreatedAt)
      .where(sql`${table.slackCreatedAt} is not null`),
    check(
      "slack_channels_lengths_check",
      sql`char_length(${table.name}) between 1 and ${sql.raw(String(slackChannelNameMaxLength))} and char_length(${table.slackChannelId}) <= 64`,
    ),
    check(
      "slack_channels_kind_check",
      sql`${table.kind} in ${valueList(slackChannelKinds)} and (${table.kind} = 'channel' or ${table.isPrivate})`,
    ),
  ],
);

/** Whether a `slack_channels` row is a named channel (`kind = 'channel'`), never a DM (`im` / `mpim`). */
export const isNamedSlackChannel = sql`${slackChannels.kind} = 'channel'`;

/** Whether a `slack_channels` row is a direct message or group DM (`kind <> 'channel'`). */
export const isSlackDmChannel = sql`${slackChannels.kind} <> 'channel'`;

/**
 * Which people who connected their own Slack account are in which Slack
 * channel, as Slack last said (`users.conversations` for each of them, and
 * `member_joined_channel`, `member_left_channel`, `channel_left` and
 * `group_left`). A row of someone who disconnected since stays until the
 * next read and counts for nothing: every use joins the connected
 * `slack_accounts` rows. `seen_at` is when a page or a join last saw it:
 * once a read has gone through someone's channels, their rows not seen
 * since that read started go. `joined_event_time` is when Slack
 * dispatched the join that last added the row (its `event_time`), or
 * `null` when a page added it: a leave dispatched at or before it is older
 * than that join, and never takes the row away. Who left which channel,
 * and when, is `slack_channel_departures`.
 */
export const slackChannelMembers = pgTable(
  "slack_channel_members",
  {
    workspaceId: uuid("workspace_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    seenAt: timestamp("seen_at", { withTimezone: true }).defaultNow().notNull(),
    joinedEventTime: timestamp("joined_event_time", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.slackChannelId, table.slackUserId] }),
    // A channel id that changes (Slack Connect) changes here too.
    foreignKey({
      name: "slack_channel_members_channel_fkey",
      columns: [table.workspaceId, table.slackChannelId],
      foreignColumns: [slackChannels.workspaceId, slackChannels.slackChannelId],
    })
      .onDelete("cascade")
      .onUpdate("cascade"),
    // One person's rows, at the end of a read of their channels.
    index("slack_channel_members_person_idx").on(table.workspaceId, table.slackUserId),
  ],
);

/**
 * When a connected person last left a Slack channel, as Slack's
 * `member_left_channel`, `channel_left` or `group_left` said
 * (`slackChannels.ts` says the rules). A page of their channels whose read
 * started before `left_at` never puts them back in it, nor does a join
 * whose event Slack dispatched before `left_event_time`: either may be
 * older than the leave, and a private channel is only for the people in
 * it. No foreign key to `slack_channels`: a leave of a channel Zeke does
 * not know yet counts too. The end of a read deletes those a day old
 * and older than every person read under way (`slack_channel_person_reads`).
 */
export const slackChannelDepartures = pgTable(
  "slack_channel_departures",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    slackChannelId: text("slack_channel_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    leftAt: timestamp("left_at", { withTimezone: true }).defaultNow().notNull(),
    /** When Slack dispatched the leave's event (its `event_time`), or `null` when it did not say. */
    leftEventTime: timestamp("left_event_time", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.slackChannelId, table.slackUserId] }),
  ],
);

/**
 * The connected people whose own channels are due to be read from Slack
 * (`users.conversations`) without reading the whole workspace again: one
 * row per person while it is due (`slackChannelReads.ts` says the steps).
 * Their own account connected, or they joined a channel Zeke must look at
 * again. `cursor` is their next page; `started_at` when this read of them
 * started, which the page guards and the end of their pages compare with.
 * `due_again`: they were made due again while a page of theirs was
 * already saved, so their last page starts a fresh read of them in place
 * of ending it (restarting it there would let joins in a row starve it).
 */
export const slackChannelPersonReads = pgTable(
  "slack_channel_person_reads",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    slackUserId: text("slack_user_id").notNull(),
    cursor: text("cursor"),
    startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
    dueAgain: boolean("due_again").notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.slackUserId] })],
);

/**
 * Where reading a workspace's Slack channels stands, one row per
 * workspace (`slackChannels.ts` says the steps). Like
 * `slack_people_reads`, a read is resumable: it saves its place after each
 * page, under a lease, and Slack's `Retry-After` pauses it.
 *
 * - `read_id`: this read's own id, stamped on every row it sees.
 * - `phase` `list`: paging `conversations.list` with one token, `cursor`
 *   its next page. `members`: paging `users.conversations` for each
 *   connected person in turn, by Slack user id, `member_slack_user_id` the
 *   one being read.
 * - `skipped`: a person's channels could not be read this time, so the
 *   end of the read marks nothing gone.
 */
export const slackChannelReads = pgTable(
  "slack_channel_reads",
  {
    workspaceId: uuid("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    due: boolean("due").notNull(),
    readId: uuid("read_id").defaultRandom().notNull(),
    phase: text("phase", { enum: slackChannelReadPhases }).notNull(),
    cursor: text("cursor"),
    memberSlackUserId: text("member_slack_user_id"),
    skipped: boolean("skipped").notNull().default(false),
    startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    leaseId: uuid("lease_id"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    pausedUntil: timestamp("paused_until", { withTimezone: true }),
    /**
     * Slack's `Retry-After` for reading linked channels' newest message
     * (`conversations.history`): no boundary read of the workspace before
     * then, the link's nor the sweep's.
     */
    boundaryPausedUntil: timestamp("boundary_paused_until", { withTimezone: true }),
  },
  (table) => [
    // The sweep's reads still due.
    index("slack_channel_reads_due_idx")
      .on(table.leaseUntil)
      .where(sql`${table.due}`),
    check(
      "slack_channel_reads_phase_check",
      sql`${table.phase} in ${valueList(slackChannelReadPhases)}`,
    ),
    check(
      "slack_channel_reads_lease_check",
      sql`(${table.leaseId} is null) = (${table.leaseUntil} is null)`,
    ),
  ],
);

/**
 * A Slack channel linked to a Zeke channel (`slackLinks.ts` says the
 * rules). One row per pair, kept when the link is turned off (`unlinked`)
 * and made `active` again when the same pair is linked again, so it keeps
 * `last_seen_ts`.
 *
 * - A Zeke channel and a Slack channel are each in one active link at
 *   most (the two partial unique indexes).
 * - `boundary_ts`: the Slack `ts` of the channel's newest message when it
 *   was linked (null for an empty channel): history copies what is at or
 *   before it, live sync what comes after.
 * - `last_seen_ts`: the newest Slack `ts` synced, for copying what was
 *   missed when the pair is linked again. Written by the later layers.
 * - The foreign key to `slack_channels` follows a Slack channel id that
 *   changes (Slack Connect).
 * - `bot_join_tried_at` and `bot_join_failure`: when Zeke last tried to
 *   put the Zeke Sync bot in the channel for this activation, and why it
 *   did not, or `null` (never tried, or it went in). Linking the pair
 *   again clears both.
 */
export const slackLinks = pgTable(
  "slack_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    status: text("status", { enum: slackLinkStatuses }).notNull(),
    linkedBy: text("linked_by").references(() => users.id, { onDelete: "set null" }),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull(),
    unlinkedAt: timestamp("unlinked_at", { withTimezone: true }),
    /**
     * Why the link was turned off by Zeke rather than by an admin, for the
     * Channels tab to say; `null` for an admin's unlink, a disconnect, or
     * an active link.
     */
    unlinkedReason: text("unlinked_reason", { enum: slackUnlinkReasons }),
    /**
     * A new value each time the link is made active: a boundary read
     * before an unlink is never saved on the same pair linked again.
     */
    activation: uuid("activation").notNull().defaultRandom(),
    /**
     * The newest Slack `ts` when it was linked: history copies up to it,
     * live messages are those after it. `0.000000` for a channel that was
     * empty; `null` until it is read, which happens just after the link
     * commits (`setSlackLinkBoundary`).
     */
    boundaryTs: text("boundary_ts"),
    /** When reading the boundary last failed; the hourly sweep tries again. */
    boundaryFailedAt: timestamp("boundary_failed_at", { withTimezone: true }),
    lastSeenTs: text("last_seen_ts"),
    botJoinTriedAt: timestamp("bot_join_tried_at", { withTimezone: true }),
    botJoinFailure: text("bot_join_failure", { enum: slackBotJoinFailures }),
    /**
     * `true` when this link created a new Zeke conversation specifically for
     * a Slack DM (rather than linking a named channel or merging into a
     * pre-existing Zeke DM or notes space). Used during DM copy removal to
     * delete empty Slack-only conversations.
     */
    createdConversation: boolean("created_conversation").default(false).notNull(),
  },
  (table) => [
    foreignKey({
      name: "slack_links_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "slack_links_slack_channel_fkey",
      columns: [table.workspaceId, table.slackChannelId],
      foreignColumns: [slackChannels.workspaceId, slackChannels.slackChannelId],
    })
      .onDelete("cascade")
      .onUpdate("cascade"),
    // One row per pair: linking the same two again reuses it.
    unique("slack_links_pair_key").on(table.channelId, table.slackChannelId),
    // One active link per Zeke channel; it also finds a channel's link
    // for the channel list.
    uniqueIndex("slack_links_active_channel_idx")
      .on(table.channelId)
      .where(sql`${table.status} = 'active'`),
    // One active link per Slack channel; it also finds the link of a
    // Slack event's channel.
    uniqueIndex("slack_links_active_slack_channel_idx")
      .on(table.workspaceId, table.slackChannelId)
      .where(sql`${table.status} = 'active'`),
    // The active links whose boundary is not read yet, for the hourly sweep.
    index("slack_links_boundary_due_idx")
      .on(table.linkedAt)
      .where(sql`${table.status} = 'active' and ${table.boundaryTs} is null`),
    // The Slack channels whose link Zeke turned off, for the Channels tab's reason.
    index("slack_links_unlinked_reason_idx")
      .on(table.workspaceId, table.slackChannelId)
      .where(sql`${table.unlinkedReason} is not null`),
    check("slack_links_status_check", sql`${table.status} in ${valueList(slackLinkStatuses)}`),
    check(
      "slack_links_unlinked_reason_check",
      sql`${table.unlinkedReason} is null or (${table.status} = 'unlinked' and ${table.unlinkedReason} in ${valueList(slackUnlinkReasons)})`,
    ),
    check(
      "slack_links_unlinked_check",
      sql`(${table.status} = 'unlinked') = (${table.unlinkedAt} is not null)`,
    ),
    // A failure is always of a try.
    check(
      "slack_links_bot_join_check",
      sql`${table.botJoinFailure} is null or (${table.botJoinFailure} in ${valueList(slackBotJoinFailures)} and ${table.botJoinTriedAt} is not null)`,
    ),
  ],
);

/**
 * What auto-sync did with one Slack channel (`slackAutoSync.ts` says the
 * rules), one row per workspace and Slack channel at most:
 *
 * - `joined`: the person who connected the workspace joined it after
 *   auto-sync was on (Slack's `member_joined_channel`), noted when the
 *   event came, even for a channel Zeke does not know yet; still to do.
 * - `synced`: linked to a new Zeke channel automatically (`link_id`,
 *   `channel_id`).
 * - `held`: not linked, because its name is taken in Zeke
 *   (`held_reason` `name-taken`, the clashing channel `held_channel_id`)
 *   or Zeke can make no channel name of it (`name-unusable`): waiting for
 *   an owner or admin.
 * - `linked`: an owner or admin linked a held one, to the channel of its
 *   name or to a new channel under another name.
 * - `skipped`: an owner or admin dismissed a held one.
 * - `removing`, then `removed`: an owner or admin removed the channel it
 *   made (Undo), which is being deleted; never synced again.
 *
 * `reason` is why it counted (`new-public`, or `connector` for the
 * connecting person's own channels); `joined_event_time` the join's
 * `event_time` (Slack's clock). No foreign key to `slack_channels`: a
 * `joined` note can name a channel Zeke has not read yet, and a channel
 * id that changes moves its row (`mergeChannelIds`). `channel_id` is
 * kept while the channel exists, and goes with it. Every writer holds the
 * workspace's Slack lock.
 */
export const slackAutoSyncs = pgTable(
  "slack_auto_syncs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    slackChannelId: text("slack_channel_id").notNull(),
    state: text("state", { enum: slackAutoSyncStates }).notNull(),
    reason: text("reason", { enum: slackAutoSyncReasons }).notNull(),
    heldReason: text("held_reason", { enum: slackAutoSyncHeldReasons }),
    joinedEventTime: timestamp("joined_event_time", { withTimezone: true }),
    linkId: uuid("link_id").references(() => slackLinks.id, { onDelete: "set null" }),
    channelId: uuid("channel_id").references(() => channels.id, { onDelete: "set null" }),
    /**
     * A row held for a taken name: the Zeke channel whose name it took
     * when held, the only one "Link to it" links to. `null` once that
     * channel is deleted; a held row whose clash is gone (renamed or
     * deleted) is settled again (`slackAutoSync.ts`).
     */
    heldChannelId: uuid("held_channel_id").references(() => channels.id, {
      onDelete: "set null",
    }),
    decidedBy: text("decided_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique("slack_auto_syncs_slack_channel_key").on(table.workspaceId, table.slackChannelId),
    // The held and synced rows of a workspace, newest first, for the tab.
    index("slack_auto_syncs_state_idx").on(table.workspaceId, table.state, table.updatedAt),
    // The foreign keys' lookups when a channel, a link or a user is deleted.
    index("slack_auto_syncs_channel_idx")
      .on(table.channelId)
      .where(sql`${table.channelId} is not null`),
    index("slack_auto_syncs_held_channel_idx")
      .on(table.heldChannelId)
      .where(sql`${table.heldChannelId} is not null`),
    index("slack_auto_syncs_link_idx")
      .on(table.linkId)
      .where(sql`${table.linkId} is not null`),
    index("slack_auto_syncs_decided_by_idx")
      .on(table.decidedBy)
      .where(sql`${table.decidedBy} is not null`),
    // The removals still to finish, for the sweep.
    index("slack_auto_syncs_removing_idx")
      .on(table.updatedAt)
      .where(sql`${table.state} = 'removing'`),
    check(
      "slack_auto_syncs_state_check",
      sql`${table.state} in ${valueList(slackAutoSyncStates)} and ${table.reason} in ${valueList(slackAutoSyncReasons)}`,
    ),
    check(
      "slack_auto_syncs_held_check",
      sql`(${table.state} = 'held') = (${table.heldReason} is not null) and (${table.heldReason} is null or ${table.heldReason} in ${valueList(slackAutoSyncHeldReasons)})`,
    ),
    check("slack_auto_syncs_lengths_check", sql`char_length(${table.slackChannelId}) <= 64`),
  ],
);

/**
 * The Slack events Zeke still has work for, one row per event
 * (`slackInbox.ts` in this package says the steps). The events address
 * stores each signed `message`, `reaction_added` and `reaction_removed`
 * event of a connected Slack workspace here, answers Slack, and hands the
 * row's id to the live queue; the queue's consumer does the work.
 *
 * - `event_id` is Slack's, "globally unique across all workspaces": a
 *   retry or a second delivery of an event finds its row and adds nothing.
 * - `dedupe_key` names what the event is about, not the delivery: its
 *   kind, subtype, channel and Slack times (`slackEventDedupeKey` in the
 *   server). One Slack message can come once through each subscription
 *   (a person's and the bot's) under two `event_id`s; the second finds
 *   the first's row and adds nothing. `null` (a Worker from before it, or
 *   an event without those times) is never deduplicated.
 * - `payload` is the event's envelope as Slack sent it. It can hold
 *   message text, so it is never logged, and it goes with the row: done
 *   rows are deleted three days later by the hourly sweep.
 * - `next_try_at` and `attempts`: when the row may be tried next, and how
 *   often it was; `lease_until` is the one consumer working on it now.
 */
export const slackInbox = pgTable(
  "slack_inbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    eventTime: bigint("event_time", { mode: "number" }).notNull(),
    payload: jsonb("payload").notNull(),
    state: text("state", { enum: slackInboxStates }).default("queued").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    nextTryAt: timestamp("next_try_at", { withTimezone: true }).defaultNow().notNull(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
    doneAt: timestamp("done_at", { withTimezone: true }),
    dedupeKey: text("dedupe_key"),
  },
  (table) => [
    uniqueIndex("slack_inbox_event_id_idx").on(table.eventId),
    // One Slack message (or reaction) stored once, whatever delivered it.
    uniqueIndex("slack_inbox_dedupe_idx")
      .on(table.dedupeKey, table.workspaceId)
      .where(sql`${table.dedupeKey} is not null`),
    // The sweep's rows still to do, oldest due first.
    index("slack_inbox_due_idx")
      .on(table.nextTryAt)
      .where(sql`${table.state} = 'queued'`),
    // The sweep's rows done with, to delete after three days.
    index("slack_inbox_done_idx")
      .on(table.doneAt)
      .where(sql`${table.state} <> 'queued'`),
    index("slack_inbox_workspace_id_idx").on(table.workspaceId),
    check("slack_inbox_state_check", sql`${table.state} in ${valueList(slackInboxStates)}`),
    check("slack_inbox_attempts_check", sql`${table.attempts} >= 0`),
    check("slack_inbox_done_check", sql`(${table.state} = 'queued') = (${table.doneAt} is null)`),
    check(
      "slack_inbox_dedupe_check",
      sql`char_length(coalesce(${table.dedupeKey}, 'x')) between 1 and 512`,
    ),
  ],
);

/**
 * Slack's `Retry-After` for one Web API method in one workspace: Slack
 * counts its limits "per API method per workspace/team per app", whatever
 * the token (https://docs.slack.dev/apis/web-api/rate-limits), so every
 * consumer reads the pause here before it calls that method.
 */
export const slackPauses = pgTable(
  "slack_pauses",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    method: text("method").notNull(),
    pausedUntil: timestamp("paused_until", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.method] }),
    check("slack_pauses_method_check", sql`${table.method} ~ '^[a-z]+\\.[A-Za-z.]+$'`),
  ],
);

/**
 * The one map from a Slack message to a Zeke message, which makes one
 * message one row (`slackMessages.ts` says the rules): a row per Slack
 * channel and `ts` ("the unique (per-channel) timestamp",
 * https://docs.slack.dev/reference/events/message) in the Zeke channel it
 * was linked to (`channel_id`): a Slack channel unlinked and then linked to
 * another Zeke channel starts a map of its own there, and every read and
 * write of the map names the link's Zeke channel, so a row of the old one
 * is never taken for the new one's (never as a reply's parent, nor for an
 * edit, a delete or a reaction). Linking the same pair again finds its
 * rows.
 *
 * - `message_id` is the Zeke message, written in the same transaction as
 *   it; the primary key makes a second delivery a no-op.
 * - A row with no `message_id` and a `deleted_at` is a Slack message
 *   deleted before Zeke saw it: a late copy of it is skipped.
 * - A row with no `message_id` and a `skipped_at` is a Slack message Zeke
 *   did not carry: replies to it are settled at once, and a later edit
 *   that gives it text saves it then, on this row. `skip_reason` `empty`
 *   says it had nothing to show; a row with none was skipped by a Worker
 *   from before files as a message of files alone, which the pickup of
 *   skipped messages (`slack_messages_pickup_idx`, `slackFiles.ts`) reads
 *   again and writes, with its thread.
 * - `version_ts` is the Slack version of the text Zeke holds: the
 *   message's `edited.ts`, or its own `ts` before any edit. An edit
 *   applies only when its version is later, so a retried older edit never
 *   writes over a newer one.
 * - `open_in_slack_url` is the message's Slack permalink, kept only for a
 *   message whose buttons or menus do not work in Zeke.
 * - `posted_by`, for a message Zeke posted (`origin` `zeke`), says whose
 *   token posted it: the author's own account (`person`) or the Zeke Sync
 *   bot (`bot`), so its edits and deletes go with that same token. `null`
 *   (a row from Slack, or one a Worker from before it wrote) reads as
 *   `person`.
 * - The foreign key to `slack_channels` follows a Slack channel id that
 *   changes (Slack Connect), as `slack_links`' does.
 */
export const slackMessages = pgTable(
  "slack_messages",
  {
    workspaceId: uuid("workspace_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    /** The Zeke channel the Slack channel was linked to when the row was written. */
    channelId: uuid("channel_id").notNull(),
    slackTs: text("slack_ts").notNull(),
    messageId: uuid("message_id").references(() => messages.id, { onDelete: "cascade" }),
    origin: text("origin", { enum: slackMessageOrigins }).notNull(),
    openInSlackUrl: text("open_in_slack_url"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    skippedAt: timestamp("skipped_at", { withTimezone: true }),
    skipReason: text("skip_reason", { enum: slackSkipReasons }),
    versionTs: text("version_ts"),
    postedBy: text("posted_by", { enum: slackOutboundPosters }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.slackChannelId, table.channelId, table.slackTs],
    }),
    foreignKey({
      name: "slack_messages_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "slack_messages_slack_channel_fkey",
      columns: [table.workspaceId, table.slackChannelId],
      foreignColumns: [slackChannels.workspaceId, slackChannels.slackChannelId],
    })
      .onDelete("cascade")
      .onUpdate("cascade"),
    // A Zeke message is one Slack message at most; the reads' join finds
    // a message's row by it.
    uniqueIndex("slack_messages_message_id_idx")
      .on(table.messageId)
      .where(sql`${table.messageId} is not null`),
    check("slack_messages_origin_check", sql`${table.origin} in ${valueList(slackMessageOrigins)}`),
    // The messages Zeke did not carry yet, for the copy of files to find.
    index("slack_messages_skipped_idx")
      .on(table.workspaceId, table.slackChannelId, table.channelId)
      .where(sql`${table.skippedAt} is not null`),
    // The messages of files alone a Worker from before files skipped, for
    // the pickup to write, oldest first.
    index("slack_messages_pickup_idx")
      .on(table.skippedAt)
      .where(sql`${table.skippedAt} is not null and ${table.skipReason} is null`),
    check(
      "slack_messages_skip_reason_check",
      // Not tied to `skipped_at`: a Worker from before files clears that
      // alone (a skipped message saved or deleted), which must still work.
      sql`${table.skipReason} is null or ${table.skipReason} in ${valueList(slackSkipReasons)}`,
    ),
    check(
      "slack_messages_shape_check",
      sql`${table.messageId} is not null or ${table.deletedAt} is not null or ${table.skippedAt} is not null`,
    ),
    check("slack_messages_ts_check", sql`${table.slackTs} ~ '^[0-9]{1,12}\\.[0-9]{1,9}$'`),
    check(
      "slack_messages_version_check",
      sql`${table.versionTs} is null or ${table.versionTs} ~ '^[0-9]{1,12}\\.[0-9]{1,9}$'`,
    ),
    check(
      "slack_messages_posted_by_check",
      sql`${table.postedBy} is null or ${table.postedBy} in ${valueList(slackOutboundPosters)}`,
    ),
    check(
      "slack_messages_url_check",
      sql`char_length(coalesce(${table.openInSlackUrl}, '')) <= 2000`,
    ),
  ],
);

/**
 * The reactions made in Slack, one per message, emoji and Slack person,
 * beside `message_reactions`, whose rows are Zeke's own presses. A Slack
 * reaction is always keyed by its Slack person, matched or not, so taking
 * it back in Slack finds it whatever the person's match did meanwhile.
 *
 * - `user_id` is the member it counts as: the active member matched to
 *   the Slack person when it was written, rewritten with their messages'
 *   author when the match changes (`slackAuthors.ts`), `null` for someone
 *   only in Slack. Reads name that member, or the Slack person.
 * - `removed` keeps a reaction taken back as a row, with `event_ts`, the
 *   Slack `event_ts` of the last event applied to it: an event no later
 *   than that one changes nothing, so a retried `reaction_added` that
 *   arrives after its `reaction_removed` never brings it back. Every read
 *   and count leaves removed rows out.
 */
export const slackReactions = pgTable(
  "slack_reactions",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    messageId: uuid("message_id").notNull(),
    emoji: text("emoji").notNull(),
    slackPersonId: uuid("slack_person_id")
      .notNull()
      .references(() => slackPeople.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    removed: boolean("removed").default(false).notNull(),
    eventTs: text("event_ts"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // As `message_reactions`' key: a page reads each message's as one range.
    primaryKey({ columns: [table.messageId, table.emoji, table.slackPersonId] }),
    foreignKey({
      name: "slack_reactions_message_fkey",
      columns: [table.messageId, table.channelId],
      foreignColumns: [messages.id, messages.channelId],
    }).onDelete("cascade"),
    // The authors' rewrite finds a person's reactions whose member is not the one matched now.
    index("slack_reactions_slack_person_idx").on(table.slackPersonId, table.userId),
    check("slack_reactions_emoji_check", sql`octet_length(${table.emoji}) between 1 and 128`),
    check(
      "slack_reactions_event_ts_check",
      sql`${table.eventTs} is null or ${table.eventTs} ~ '^[0-9]{1,12}\\.[0-9]{1,9}$'`,
    ),
  ],
);

/**
 * One copy of a linked Slack channel's history into its Zeke channel
 * (`slackHistory.ts` says the steps): made with the link, and again when
 * the same pair is linked again, for what was missed meanwhile.
 *
 * - `top` is the sequence the link reserved under the channel's lock: a
 *   hidden row sits there, so live messages take sequences above it, and
 *   every copied message takes `top - 1 - (boundary - ts)` in Slack
 *   microseconds, below it and in Slack's order (`historySequenceOf`).
 * - `boundary_ts` is the newest Slack `ts` the copy takes into its band;
 *   `from_ts` the one it stops after (exclusive; null for none) and
 *   `oldest_ts` 180 days before the copy starts (or as far as the band
 *   holds): the band takes what is after the later of the two
 *   (`copyLowerTs`). `boundary_ts` and `oldest_ts` are null while the
 *   link's own boundary is not read yet: the copy starts once it is
 *   (`startSlackHistoryCopy`).
 * - `walk_ts` is the oldest message of the main list read so far (the
 *   next page reads before it), null before the first page, and
 *   `walk_done` whether the main list is read down to `oldest_ts` (below
 *   `from_ts` too, for the threads of earlier messages that have newer
 *   replies); `threads` the threads still to read, each with the last
 *   reply read.
 * - `untold_lowest` is the lowest main-list sequence written since the
 *   rooms were last told (null for none), so the next telling covers it.
 * - `waiting` says why a copy still to do is not moving, for the window
 *   (`slackHistoryWaitings`: Slack asked it to wait, nobody connected can
 *   read the channel, the Slack channel is archived or not seen), null
 *   while it moves; a step that saves clears it.
 * - `replies_until` is the Slack `ts` of the link's commit, five seconds
 *   late (`historyRepliesUntil`): the copy takes a thread's replies up to
 *   it, and leaves later ones to their live events.
 * - `version` counts the steps saved: a step saves only over the version
 *   it read, so a queue message delivered twice copies nothing twice.
 * - `moved_at` is when a step last saved; the hourly sweep sends a copy
 *   that has not moved for a while to the queue again. `told_at` is when
 *   the rooms were last told, at most once a minute.
 * - `top_position` is the `position` of the band's top row, the link's
 *   place by time: every message the copy writes at or before its
 *   boundary takes an even position below it (`copiedPositions`). Null
 *   for a copy that found no room, which writes nothing.
 */
export const slackHistoryCopies = pgTable(
  "slack_history_copies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    linkId: uuid("link_id")
      .notNull()
      .references(() => slackLinks.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id").notNull(),
    top: bigint("top", { mode: "number" }).notNull(),
    boundaryTs: text("boundary_ts"),
    fromTs: text("from_ts"),
    oldestTs: text("oldest_ts"),
    walkTs: text("walk_ts"),
    walkDone: boolean("walk_done").default(false).notNull(),
    threads: jsonb("threads")
      .$type<
        ReadonlyArray<{
          readonly ts: string;
          readonly after: string | null;
          readonly cursor?: string | null;
        }>
      >()
      .default(sql`'[]'::jsonb`)
      .notNull(),
    state: text("state", { enum: slackHistoryStates }).default("queued").notNull(),
    failure: text("failure", { enum: slackHistoryFailures }),
    copiedCount: integer("copied_count").default(0).notNull(),
    version: integer("version").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    movedAt: timestamp("moved_at", { withTimezone: true }).defaultNow().notNull(),
    toldAt: timestamp("told_at", { withTimezone: true }),
    untoldLowest: bigint("untold_lowest", { mode: "number" }),
    repliesUntil: text("replies_until").notNull(),
    waiting: text("waiting", { enum: slackHistoryWaitings }),
    doneAt: timestamp("done_at", { withTimezone: true }),
    topPosition: bigint("top_position", { mode: "number" }),
  },
  (table) => [
    foreignKey({
      name: "slack_history_copies_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    // A link's copies, newest first: the channel list reads the newest.
    index("slack_history_copies_link_idx").on(table.linkId, table.createdAt),
    // The channel's foreign key: a channel's removal finds its copies.
    index("slack_history_copies_channel_idx").on(table.channelId, table.workspaceId),
    check(
      "slack_history_copies_waiting_check",
      sql`${table.waiting} is null or ${table.waiting} in ${valueList(slackHistoryWaitings)}`,
    ),
    // The sweep's copies still to do.
    index("slack_history_copies_due_idx")
      .on(table.movedAt)
      .where(sql`${table.state} in ('queued', 'copying')`),
    check(
      "slack_history_copies_state_check",
      sql`${table.state} in ${valueList(slackHistoryStates)}`,
    ),
    check(
      "slack_history_copies_failure_check",
      sql`(${table.state} = 'failed') = (${table.failure} is not null)`,
    ),
    check("slack_history_copies_top_check", sql`${table.top} >= 1`),
    check(
      "slack_history_copies_boundary_check",
      sql`(${table.boundaryTs} is null) = (${table.oldestTs} is null)`,
    ),
  ],
);

/**
 * Live Slack events held for the history copy (`slackHistory.ts` says
 * why). Each hold row names the event's `slack_inbox` row, left `queued`
 * but due only hours later, the Slack `ts` it is held for (`held_ts`),
 * and what it waits for (`kind`): `message`, the copy writing that
 * message; `thread`, the copy reading every reply of that thread's
 * parent. The step that does so makes the event due again in its own
 * transaction, and a copy that ends makes every event of its channel due.
 * At most `maxSlackHistoryHolds` per workspace.
 */
export const slackHistoryHolds = pgTable(
  "slack_history_holds",
  {
    inboxId: uuid("inbox_id")
      .primaryKey()
      .references(() => slackInbox.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    slackChannelId: text("slack_channel_id").notNull(),
    heldTs: text("held_ts").notNull(),
    kind: text("kind", { enum: slackHistoryHoldKinds }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // A step's wake: the events of its channel held for the `ts`es it wrote or read.
    index("slack_history_holds_held_idx").on(table.workspaceId, table.slackChannelId, table.heldTs),
    check("slack_history_holds_ts_check", sql`${table.heldTs} ~ '^[0-9]{1,12}\\.[0-9]{1,9}$'`),
    check(
      "slack_history_holds_kind_check",
      sql`${table.kind} in ${valueList(slackHistoryHoldKinds)}`,
    ),
  ],
);

/**
 * Live Slack reads waiting on a method of a workspace's Slack
 * (`slackHistory.ts` says why): a live event that needed
 * `conversations.history` or `conversations.replies` and found the method
 * paused or rate limited notes it here, and its next read that answers
 * clears it. While a row is here (and fresh), the history copy does not
 * spend a call of that method: live reads win the slow tier's one call a
 * minute.
 */
export const slackLiveReadsWaiting = pgTable(
  "slack_live_reads_waiting",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    method: text("method").notNull(),
    since: timestamp("since", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.method] }),
    check("slack_live_reads_waiting_method_check", sql`${table.method} ~ '^[a-z]+\\.[A-Za-z.]+$'`),
  ],
);

/**
 * What Zeke writes to Slack as a member (`slackOutbound.ts` says the
 * steps): one row per Zeke write in a channel synced with Slack, written in
 * that write's own transaction, then its id handed to the live queue. A
 * row names the message and its author; the text is read from the message
 * when the job runs, so a later edit is what Slack gets.
 *
 * - `slack_user_id` is the author's own Slack user when they wrote: the
 *   job posts only with that Slack user's token, never another's. For a
 *   job of the Zeke Sync bot (`poster` `bot`), the bot's Slack user.
 * - `poster`: who the job goes as, decided once in the write's
 *   transaction and never changed after (but Try again on a post that
 *   never went decides again): `person`, the author's own token, or
 *   `bot`, the bot's token under the author's Zeke name. A Worker from
 *   before it writes `person` (the default).
 * - `sent_username`: the name a bot post carries, kept with `sent_text`
 *   while its call may be out, so Slack's event of it is known for ours.
 * - `sent_text` is the Slack text of a post while its call may be out
 *   (`posting`, `unknown`, and `failed` after one may have gone), so the
 *   event Slack sends for it is known for ours (`slack_outbound_echo_idx`);
 *   it is emptied once the job is done or skipped.
 * - `slack_ts` of a post still out is how far the read for it has got
 *   (`saveLostPostProgress`), so a read cut short by Slack's limit goes on
 *   where it stopped; once posted, the post's answer.
 * - `posting_at` is when the call started, and with `done_at` it bounds
 *   when Slack's events for it can arrive: an edit's or a reaction's event
 *   in that span from the same Slack user is our own, never applied back.
 * - `thread_ts` is the parent's Slack `ts` a reply was posted under, and
 *   `slack_ts` the Slack message it acted on (a post's answer).
 * - `reaction_on` is what a reaction job did: added (true) or took back.
 * - `retried_at`: when the author last pressed Try again on it, never
 *   cleared: while such a job is still to do, the author's read says it is
 *   on its way (`slackPending`), and when it ends done or skipped it stamps
 *   its message, so their app learns it went.
 * - `author_retried`: the author pressed Try again since the job's last
 *   call. A post whose call may have gone never posts again by itself; it
 *   looks in Slack first, then posts only once its author asked.
 */
export const slackOutbound = pgTable(
  "slack_outbound",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    linkId: uuid("link_id")
      .notNull()
      .references(() => slackLinks.id, { onDelete: "cascade" }),
    messageId: uuid("message_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    slackUserId: text("slack_user_id").notNull(),
    poster: text("poster", { enum: slackOutboundPosters }).default("person").notNull(),
    kind: text("kind", { enum: slackOutboundKinds }).notNull(),
    emoji: text("emoji"),
    reactionOn: boolean("reaction_on"),
    authorRetried: boolean("author_retried").default(false).notNull(),
    retriedAt: timestamp("retried_at", { withTimezone: true }),
    state: text("state", { enum: slackOutboundStates }).default("queued").notNull(),
    failure: text("failure", { enum: slackOutboundFailures }),
    attempts: integer("attempts").default(0).notNull(),
    nextTryAt: timestamp("next_try_at", { withTimezone: true }).defaultNow().notNull(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    postingAt: timestamp("posting_at", { withTimezone: true }),
    sentText: text("sent_text"),
    sentUsername: text("sent_username"),
    threadTs: text("thread_ts"),
    slackTs: text("slack_ts"),
    slackFileIds: text("slack_file_ids")
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    filesSharedAt: timestamp("files_shared_at", { withTimezone: true }),
    shareMayHaveGone: boolean("share_may_have_gone").default(false).notNull(),
    claimSeq: bigint("claim_seq", { mode: "number" }).default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    doneAt: timestamp("done_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: "slack_outbound_message_fkey",
      columns: [table.messageId, table.channelId],
      foreignColumns: [messages.id, messages.channelId],
    }).onDelete("cascade"),
    // A message's jobs in order: a job waits for the earlier ones, and a
    // page reads whether the reader's message failed to reach Slack.
    index("slack_outbound_message_idx").on(table.messageId, table.createdAt),
    // The posts whose call may be out, for the events Slack sends back.
    index("slack_outbound_echo_idx")
      .on(table.linkId, table.slackUserId)
      .where(sql`${table.kind} = 'post' and ${table.sentText} is not null`),
    // At most one post of a message still to do: Try again revives the
    // failed one, and nothing else makes a second.
    uniqueIndex("slack_outbound_open_post_idx")
      .on(table.messageId)
      .where(sql`${table.kind} = 'post' and ${table.state} in ('queued', 'posting', 'unknown')`),
    // An author's posts still to do in a link, oldest first: a post waits
    // for their earlier ones, so Slack holds them in Zeke's order.
    index("slack_outbound_author_posts_idx")
      .on(table.linkId, table.userId, table.createdAt)
      .where(sql`${table.kind} = 'post' and ${table.state} in ('queued', 'posting', 'unknown')`),
    // The posts of files Slack shared whose message `ts` is not known yet,
    // for Slack's event of that message to be taken for it (by its files).
    index("slack_outbound_files_echo_idx")
      .on(table.linkId, table.slackUserId)
      .where(
        sql`${table.kind} = 'post' and ${table.filesSharedAt} is not null and ${table.slackTs} is null`,
      ),
    // The sweep's jobs still to do, oldest due first.
    index("slack_outbound_due_idx")
      .on(table.nextTryAt)
      .where(sql`${table.state} in ('queued', 'posting', 'unknown')`),
    // The sweep's jobs done with, to delete after three days.
    index("slack_outbound_done_idx")
      .on(table.doneAt)
      .where(sql`${table.state} in ('done', 'skipped')`),
    check("slack_outbound_kind_check", sql`${table.kind} in ${valueList(slackOutboundKinds)}`),
    check(
      "slack_outbound_poster_check",
      sql`${table.poster} in ${valueList(slackOutboundPosters)}
        and char_length(coalesce(${table.sentUsername}, 'x')) between 1 and 400`,
    ),
    check("slack_outbound_state_check", sql`${table.state} in ${valueList(slackOutboundStates)}`),
    check(
      "slack_outbound_failure_check",
      sql`(${table.state} = 'failed') = (${table.failure} is not null)
        and (${table.failure} is null or ${table.failure} in ${valueList(slackOutboundFailures)})`,
    ),
    check(
      "slack_outbound_emoji_check",
      sql`(${table.kind} = 'reaction') = (${table.emoji} is not null)
        and octet_length(coalesce(${table.emoji}, 'x')) between 1 and 128`,
    ),
    check("slack_outbound_attempts_check", sql`${table.attempts} >= 0`),
    check(
      "slack_outbound_ts_check",
      sql`(${table.slackTs} is null or ${table.slackTs} ~ '^[0-9]{1,12}\\.[0-9]{1,9}$')
        and (${table.threadTs} is null or ${table.threadTs} ~ '^[0-9]{1,12}\\.[0-9]{1,9}$')`,
    ),
    check("slack_outbound_user_check", sql`${table.slackUserId} ~ '^[A-Z0-9]{2,32}$'`),
    check(
      "slack_outbound_files_check",
      sql`cardinality(${table.slackFileIds}) <= ${sql.raw(String(maxFilesPerMessage))}
        and (${table.filesSharedAt} is null or cardinality(${table.slackFileIds}) > 0)`,
    ),
  ],
);

/**
 * The Slack files of messages from Slack (`slackFiles.ts` says the
 * steps): one row per file of a Slack message Zeke wrote, by its place
 * among the message's files (`position`), written in the message's own
 * transaction. The file copy then copies each `queued` one into the file
 * store as one of the message's files (`message_files`, `file_id`), or
 * leaves it in Slack (`in-slack`, with `reason`). A page reads the rows
 * not copied, for a Slack message only, as the message's `slackFiles`.
 *
 * - `slack_file_id` is Slack's id of the file, the only thing the copy
 *   asks Slack about; `link_id` the link it came through, whose readers'
 *   tokens read it.
 * - `name` is the name Slack gave, made one Zeke takes (`cleanFileName`);
 *   `size` Slack's word for it, checked again against the bytes.
 * - `link` is the file's Slack address for "Open in Slack", kept only
 *   when it opens Slack (`slackFileLinkOf`).
 * - `attempts`, `next_try_at` and `lease_until` are the copy's tries, as
 *   for a job to Slack.
 */
export const slackFiles = pgTable(
  "slack_files",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    messageId: uuid("message_id").notNull(),
    position: smallint("position").notNull(),
    linkId: uuid("link_id")
      .notNull()
      .references(() => slackLinks.id, { onDelete: "cascade" }),
    slackFileId: text("slack_file_id").notNull(),
    name: text("name").notNull(),
    size: bigint("size", { mode: "number" }),
    link: text("link"),
    state: text("state", { enum: slackFileCopyStates }).default("queued").notNull(),
    reason: text("reason", { enum: slackFileReasons }),
    fileId: uuid("file_id"),
    attempts: integer("attempts").default(0).notNull(),
    nextTryAt: timestamp("next_try_at", { withTimezone: true }).defaultNow().notNull(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    claimSeq: bigint("claim_seq", { mode: "number" }).default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.position] }),
    // A Slack file's rows in a workspace, for Slack's `file_deleted` and
    // `file_unshared`, which name the file alone.
    index("slack_files_slack_file_idx").on(table.workspaceId, table.slackFileId),
    foreignKey({
      name: "slack_files_message_fkey",
      columns: [table.messageId, table.channelId],
      foreignColumns: [messages.id, messages.channelId],
    }).onDelete("cascade"),
    // The copies still to do, oldest due first, for the sweep.
    index("slack_files_due_idx")
      .on(table.nextTryAt)
      .where(sql`${table.state} = 'queued'`),
    // The links' files, for the foreign key when a link is deleted.
    index("slack_files_link_idx").on(table.linkId),
    check(
      "slack_files_position_check",
      sql`${table.position} between 0 and ${sql.raw(String(slackFilesPerMessage - 1))}`,
    ),
    check("slack_files_state_check", sql`${table.state} in ${valueList(slackFileCopyStates)}`),
    check(
      "slack_files_reason_check",
      sql`(${table.state} = 'in-slack') = (${table.reason} is not null)
        and (${table.reason} is null or ${table.reason} in ${valueList(slackFileReasons)})`,
    ),
    check(
      "slack_files_copied_check",
      sql`(${table.state} = 'copied') = (${table.fileId} is not null)`,
    ),
    check("slack_files_size_check", sql`${table.size} is null or ${table.size} >= 0`),
    check("slack_files_id_check", sql`${table.slackFileId} ~ '^[A-Z0-9]{2,32}$'`),
    check("slack_files_name_check", sql`char_length(${table.name}) between 1 and 255`),
    check("slack_files_link_check", sql`char_length(coalesce(${table.link}, '')) <= 2000`),
    check("slack_files_attempts_check", sql`${table.attempts} >= 0`),
  ],
);

/**
 * Read marks, Zeke to Slack (`slackReadMarks.ts` says the rules): one row
 * per person and channel whose read position Zeke has carried, or is about
 * to carry, to Slack with `conversations.mark` as them. It exists only for
 * someone in the channel: leaving it, or the workspace, deletes it.
 *
 * - `due_at` is when the one queue message promised for the next mark
 *   comes back; `null` while none is promised. Marks of the same person and
 *   channel meanwhile wait for it, so at most one call goes per
 *   `slackReadMarkSpacingSeconds`.
 * - `marked_ts` is the newest Slack `ts` Zeke set (or found Slack already
 *   at) for `slack_user_id`, and `marked_at` when its last call went: Zeke
 *   never sends a `ts` at or before it again for that Slack user.
 * - `hold_until`: no mark before then (the person is not in the Slack
 *   channel); the next read after it marks, and nothing runs meanwhile.
 */
export const slackReadMarks = pgTable(
  "slack_read_marks",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    userId: text("user_id").notNull(),
    slackUserId: text("slack_user_id"),
    markedTs: text("marked_ts"),
    markedAt: timestamp("marked_at", { withTimezone: true }),
    dueAt: timestamp("due_at", { withTimezone: true }),
    holdUntil: timestamp("hold_until", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.channelId, table.userId] }),
    foreignKey({
      name: "slack_read_marks_channel_member_fkey",
      columns: [table.channelId, table.userId],
      foreignColumns: [channelMembers.channelId, channelMembers.userId],
    }).onDelete("cascade"),
    // The sweep's promised marks whose queue message was lost.
    index("slack_read_marks_due_idx")
      .on(table.dueAt)
      .where(sql`${table.dueAt} is not null`),
    check(
      "slack_read_marks_ts_check",
      sql`${table.markedTs} is null or ${table.markedTs} ~ '^[0-9]{1,12}\\.[0-9]{1,9}$'`,
    ),
  ],
);

/**
 * The address a Zeke Sync bot post gives Slack for its author's picture
 * (`icon_url`, `GET /api/slack/icons/<token>`; `slackIcons.ts` says the
 * rules): one row per member of a workspace and picture.
 *
 * - `token` is 16 random bytes as base64url: the address names no person
 *   and no workspace, and one person in two workspaces has two unrelated
 *   tokens.
 * - `source_digest` is the SHA-256 (hex) of the picture's address
 *   (`users.image`) when the token was made. The route serves the token
 *   only while the address still has that digest, so a token never
 *   serves another picture than its own.
 * - `retired_at`: a newer picture, or none, took over; a retired token is
 *   never served again. At most one row per member is not retired.
 * - Removing the member (or the account, or the workspace) deletes the
 *   rows.
 */
export const slackIcons = pgTable(
  "slack_icons",
  {
    token: text("token").primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    sourceDigest: text("source_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: "slack_icons_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    uniqueIndex("slack_icons_current_idx")
      .on(table.workspaceId, table.userId)
      .where(sql`${table.retiredAt} is null`),
    // The member's removal deletes retired rows too, which the partial
    // index above does not hold.
    index("slack_icons_member_idx").on(table.workspaceId, table.userId),
    check("slack_icons_token_check", sql`${table.token} ~ '^[A-Za-z0-9_-]{22}$'`),
    check("slack_icons_digest_check", sql`${table.sourceDigest} ~ '^[0-9a-f]{64}$'`),
  ],
);

/** Where a custom emoji's row stands (`custom_emoji.status`, `customEmoji.ts` says the rules). */
export const customEmojiStatuses = ["storing", "ready", "removing"] as const;

/** Where a custom emoji came from (`custom_emoji.source`). */
export const customEmojiSources = ["zeke", "slack"] as const;

/**
 * A workspace's own custom emoji (`customEmoji.ts` says the rules): one row
 * per image, its bytes in the message files' store under `emoji/<workspace
 * id>/<id>` (`customEmojiKey`), written only while the row is `storing`.
 *
 * - No foreign key to the workspace, as an unsent upload's row has none:
 *   no cascade may take a row away while its bytes are stored. Code that
 *   ever deletes a workspace removes its emoji's bytes first (the tests'
 *   clean-up deletes the rows; their store is in memory).
 * - `status`: `storing` (the row before any byte), `ready` (the bytes are
 *   stored, the emoji is listed and served), `removing` (its names are
 *   gone; its bytes are deleted, then the row).
 * - `added_by_user_id` is who added it in Zeke; `null` for one imported
 *   from Slack (`source` `slack`) or an account deleted since.
 * - The kind, size and sides are read from the bytes, never from a name or
 *   from Slack: `customEmojiImageOf`.
 */
export const customEmoji = pgTable(
  "custom_emoji",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    addedByUserId: text("added_by_user_id").references(() => users.id, { onDelete: "set null" }),
    source: text("source", { enum: customEmojiSources }).notNull(),
    kind: text("kind", { enum: fileKinds }).notNull(),
    size: integer("size").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    animated: boolean("animated").notNull(),
    status: text("status", { enum: customEmojiStatuses }).default("storing").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    removingAt: timestamp("removing_at", { withTimezone: true }),
  },
  (table) => [
    // The workspace's list, newest first, and its count under the emoji lock.
    index("custom_emoji_workspace_idx")
      .on(table.workspaceId, table.createdAt)
      .where(sql`${table.status} <> 'removing'`),
    // The sweep's rows left `storing` by a request or a step that stopped.
    index("custom_emoji_storing_idx")
      .on(table.createdAt)
      .where(sql`${table.status} = 'storing'`),
    // The sweep's removals, oldest first.
    index("custom_emoji_removing_idx")
      .on(table.removingAt)
      .where(sql`${table.status} = 'removing'`),
    // The foreign key to `users` when an account is deleted.
    index("custom_emoji_added_by_idx").on(table.addedByUserId),
    check("custom_emoji_source_check", sql`${table.source} in ${valueList(customEmojiSources)}`),
    check("custom_emoji_kind_check", sql`${table.kind} in ${valueList(fileKinds)}`),
    check("custom_emoji_status_check", sql`${table.status} in ${valueList(customEmojiStatuses)}`),
    check(
      "custom_emoji_size_check",
      sql`${table.size} between 1 and ${sql.raw(String(customEmojiMaxBytes))}`,
    ),
    check(
      "custom_emoji_sides_check",
      sql`${table.width} between 1 and ${sql.raw(String(customEmojiMaxSide))} and ${table.height} between 1 and ${sql.raw(String(customEmojiMaxSide))}`,
    ),
    check(
      "custom_emoji_removing_check",
      sql`(${table.status} = 'removing') = (${table.removingAt} is not null)`,
    ),
    check(
      "custom_emoji_added_by_check",
      sql`${table.source} = 'zeke' or ${table.addedByUserId} is null`,
    ),
  ],
);

/**
 * The names of a workspace's custom emoji, its main name and its aliases
 * (`alias`), one row each, so a name is unique in the workspace whatever
 * it names (the primary key). A removal deletes the emoji's names at
 * once, so the name is free while its bytes go.
 */
export const customEmojiNames = pgTable(
  "custom_emoji_names",
  {
    workspaceId: uuid("workspace_id").notNull(),
    name: text("name").notNull(),
    emojiId: uuid("emoji_id")
      .notNull()
      .references(() => customEmoji.id, { onDelete: "cascade" }),
    alias: boolean("alias").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.name] }),
    // An emoji's names, and the foreign key's cascade.
    index("custom_emoji_names_emoji_idx").on(table.emojiId),
    check(
      "custom_emoji_names_name_check",
      sql`${table.name} ~ '^[a-z0-9_-]{1,${sql.raw(String(customEmojiNameMaxLength))}}$'`,
    ),
  ],
);

/**
 * The custom emoji names the connected Slack workspace knows, as imports
 * found them (`slackEmojiImports.ts`): a reaction of one of these names
 * goes to Slack by it, any other custom reaction stays in Zeke. Kept when
 * the emoji is removed in Zeke (Slack still has it), so taking back a
 * reaction that went to Slack takes it back there too, and its removal
 * noted (`removed_at`) so Import again leaves it out. Never deleted but
 * with the workspace: after connecting another Slack workspace a name may
 * be unknown there, and Slack's refusal shows as "Not sent to Slack".
 */
export const slackEmojiNames = pgTable(
  "slack_emoji_names",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /**
     * When an owner or admin removed the emoji imported under this name
     * (`startRemovingCustomEmoji`): Import again never brings it back.
     * `null` while it was never removed by someone, so an emoji whose
     * bytes failed to store, or whose step stopped, is tried again.
     */
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.name] }),
    check(
      "slack_emoji_names_name_check",
      sql`${table.name} ~ '^[a-z0-9_-]{1,${sql.raw(String(customEmojiNameMaxLength))}}$'`,
    ),
  ],
);

/** Where an import of Slack's emoji stands (`slack_emoji_imports.state`). */
export const slackEmojiImportStates = ["running", "done"] as const;

/**
 * One import of the connected Slack workspace's custom emoji
 * (`slackEmojiImports.ts` says the rules): its counts, and the first
 * emoji it left out by name. At most one runs per workspace (the partial
 * unique index); a new import deletes the workspace's older ones.
 * `moved_at` is when a step last moved it: the hourly sweep sends one that
 * has not moved for ten minutes again.
 */
export const slackEmojiImports = pgTable(
  "slack_emoji_imports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    startedByUserId: text("started_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    state: text("state", { enum: slackEmojiImportStates }).default("running").notNull(),
    total: integer("total").notNull(),
    added: integer("added").default(0).notNull(),
    skippedClash: integer("skipped_clash").default(0).notNull(),
    skippedName: integer("skipped_name").default(0).notNull(),
    skippedTooLarge: integer("skipped_too_large").default(0).notNull(),
    skippedUnsupported: integer("skipped_unsupported").default(0).notNull(),
    skippedLimit: integer("skipped_limit").default(0).notNull(),
    skippedFailed: integer("skipped_failed").default(0).notNull(),
    leftOut: jsonb("left_out")
      .$type<ReadonlyArray<{ readonly name: string; readonly reason: SlackEmojiSkipReason }>>()
      .default(sql`'[]'::jsonb`)
      .notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
    movedAt: timestamp("moved_at", { withTimezone: true }).defaultNow().notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("slack_emoji_imports_running_idx")
      .on(table.workspaceId)
      .where(sql`${table.state} = 'running'`),
    index("slack_emoji_imports_workspace_idx").on(table.workspaceId, table.startedAt),
    // The sweep's imports that stopped moving.
    index("slack_emoji_imports_moved_idx")
      .on(table.movedAt)
      .where(sql`${table.state} = 'running'`),
    index("slack_emoji_imports_started_by_idx").on(table.startedByUserId),
    check(
      "slack_emoji_imports_state_check",
      sql`${table.state} in ${valueList(slackEmojiImportStates)}`,
    ),
    check(
      "slack_emoji_imports_finished_check",
      sql`(${table.state} = 'done') = (${table.finishedAt} is not null)`,
    ),
  ],
);

/**
 * An emoji of Slack's that an import still has to add: its Slack name, its
 * aliases, and the image's address as Slack gave it (only ever fetched
 * from Slack's emoji host, `isSlackEmojiAddress`). `emoji_id` names the
 * `custom_emoji` row a step started for it (`storing`), so a step that
 * stopped half way is undone before the item is tried again. A settled
 * item is deleted: the import row keeps the counts.
 */
export const slackEmojiImportItems = pgTable(
  "slack_emoji_import_items",
  {
    importId: uuid("import_id")
      .notNull()
      .references(() => slackEmojiImports.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    aliases: jsonb("aliases").$type<ReadonlyArray<string>>().notNull(),
    url: text("url").notNull(),
    emojiId: uuid("emoji_id"),
    claimedUntil: timestamp("claimed_until", { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.importId, table.name] })],
);

/**
 * Per-person opt-in state and resumable discovery progress for Slack direct
 * messages and group DMs (`slackDmSync.ts` says the rules). One row per
 * member in a workspace who has turned DM sync on (or stopped it).
 *
 * - `state`: `off`, `active`, `revoked` (with `revoked_reason`), or `removing`
 *   (batched copy removal after stopping with "Also remove the copies from
 *   Zeke").
 * - `discovery_due`, `discovery_done`, `cursor`, `lease_id`, `lease_until`,
 *   `paused_until`: resumable pagination of
 *   `users.conversations?types=im,mpim&exclude_archived=true` with this
 *   person's own Slack token (never the Zeke Sync bot).
 */
export const slackDmSyncs = pgTable(
  "slack_dm_syncs",
  {
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    state: text("state", { enum: slackDmSyncStates }).default("off").notNull(),
    revokedReason: text("revoked_reason", { enum: slackDmRevokedReasons }),
    discoveryDue: boolean("discovery_due").default(false).notNull(),
    discoveryDone: boolean("discovery_done").default(false).notNull(),
    cursor: text("cursor"),
    leaseId: uuid("lease_id"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    pausedUntil: timestamp("paused_until", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    stoppedAt: timestamp("stopped_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    foreignKey({
      name: "slack_dm_syncs_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    // The sweep's DM discoveries still due.
    index("slack_dm_syncs_discovery_due_idx")
      .on(table.leaseUntil)
      .where(sql`${table.state} = 'active' and ${table.discoveryDue}`),
    // The sweep's DM copy removals still to finish.
    index("slack_dm_syncs_removing_idx")
      .on(table.updatedAt)
      .where(sql`${table.state} = 'removing'`),
    check("slack_dm_syncs_state_check", sql`${table.state} in ${valueList(slackDmSyncStates)}`),
    check(
      "slack_dm_syncs_revoked_check",
      sql`(${table.state} = 'revoked') = (${table.revokedReason} is not null) and (${table.revokedReason} is null or ${table.revokedReason} in ${valueList(slackDmRevokedReasons)})`,
    ),
    check(
      "slack_dm_syncs_lease_check",
      sql`(${table.leaseId} is null) = (${table.leaseUntil} is null)`,
    ),
  ],
);

/**
 * Per-user tracking of which Slack DM `slack_links` each opted-in person is
 * actively syncing (or removing copies from).
 *
 * - A DM link stays active while at least one participant has an `active`
 *   row here; stopping deletes this user's row (or marks it `removing` when
 *   they chose copy removal and NO other participant still has an `active`
 *   row on the same link), and turns the `slack_links` row `unlinked` only
 *   when the last active participant stops.
 * - Live inbound routing and DM readers look up active rows here by
 *   `(workspace_id, slack_channel_id)`.
 */
export const slackDmSyncLinks = pgTable(
  "slack_dm_sync_links",
  {
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    linkId: uuid("link_id")
      .notNull()
      .references(() => slackLinks.id, { onDelete: "cascade" }),
    slackChannelId: text("slack_channel_id").notNull(),
    state: text("state", { enum: slackDmSyncLinkStates }).default("active").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId, table.linkId] }),
    foreignKey({
      name: "slack_dm_sync_links_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    // Finding all users actively syncing or removing a link.
    index("slack_dm_sync_links_link_idx").on(table.linkId, table.state),
    // Finding all users actively syncing a Slack DM id (live routing & readers).
    index("slack_dm_sync_links_slack_channel_idx")
      .on(table.workspaceId, table.slackChannelId)
      .where(sql`${table.state} = 'active'`),
    // Finding copy removals still to finish for the sweep.
    index("slack_dm_sync_links_removing_idx")
      .on(table.updatedAt)
      .where(sql`${table.state} = 'removing'`),
    check(
      "slack_dm_sync_links_state_check",
      sql`${table.state} in ${valueList(slackDmSyncLinkStates)}`,
    ),
    check("slack_dm_sync_links_channel_check", sql`char_length(${table.slackChannelId}) <= 64`),
  ],
);

/**
 * Slack DMs moved from their Slack-created conversation to the Zeke DM of
 * the same people (`slackDmMerge.ts`): one row per Slack-created
 * conversation, written in the transaction that moved the link, and gone
 * with the conversation (its foreign key) or when the merge is dropped.
 *
 * - `copy_id` is the Zeke DM's history copy, which brings the
 *   conversation's messages back from Slack. Once it is `done` the
 *   conversation is retired (`retired_at`: out of every list) and deleted
 *   in steps; once it ends any other way, or is gone (null), the merge is
 *   dropped and the conversation stays.
 * - `updated_at` orders the sweep: a step that does not finish moves the
 *   row to the back.
 */
export const slackDmMerges = pgTable(
  "slack_dm_merges",
  {
    channelId: uuid("channel_id").primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    copyId: uuid("copy_id").references(() => slackHistoryCopies.id, { onDelete: "set null" }),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: "slack_dm_merges_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    // The copy's foreign key: a copy's deletion finds its row.
    index("slack_dm_merges_copy_idx").on(table.copyId),
    // The sweep's deletions still to finish, oldest first.
    index("slack_dm_merges_updated_idx").on(table.updatedAt),
  ],
);

/**
 * External Slack Connect invitations sent from Zeke (`conversations.inviteShared`),
 * linked to the newly created channel's `slack_links` row.
 *
 * - `status`: `pending` while waiting for the external company to accept,
 *   `accepted` once Slack reports `shared_channel_invite_accepted` or
 *   `channel_shared`, or `declined` on `shared_channel_invite_declined`.
 * - `slack_invite_id` is Slack's own invite id (`I…`), used only for matching
 *   incoming Slack events and never exposed on Zeke's wire API.
 * - Lock order: step 12b (after `slack_links` (12), under `lockSlackOf`).
 */
export const slackSharedInvites = pgTable(
  "slack_shared_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    linkId: uuid("link_id")
      .notNull()
      .references(() => slackLinks.id, { onDelete: "cascade" }),
    slackInviteId: text("slack_invite_id").notNull(),
    recipientEmail: text("recipient_email").notNull(),
    status: text("status", { enum: slackSharedInviteStatuses }).notNull(),
    invitedBy: text("invited_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Matching `shared_channel_invite_accepted` / `_declined` events by Slack's invite id.
    uniqueIndex("slack_shared_invites_workspace_invite_idx").on(
      table.workspaceId,
      table.slackInviteId,
    ),
    // Reading the latest invite for a link in `channelListQuery` and `selectChannelRows`.
    index("slack_shared_invites_link_idx").on(table.linkId, table.createdAt, table.id),
    check(
      "slack_shared_invites_status_check",
      sql`${table.status} in ${valueList(slackSharedInviteStatuses)}`,
    ),
    check(
      "slack_shared_invites_resolved_check",
      sql`(${table.status} = 'pending') = (${table.resolvedAt} is null)`,
    ),
    check(
      "slack_shared_invites_lengths_check",
      sql`char_length(${table.slackInviteId}) between 1 and 64 and char_length(${table.recipientEmail}) between 3 and 254`,
    ),
  ],
);

/**
 * An item's place in the list it is arranged in: a key that sorts between its
 * neighbours' (`docOrder.ts` in `@zeke/shared`), or `null` for one nobody
 * placed yet, which shows on top. Compared byte by byte in every locale.
 */
const orderKey = customType<{ data: string; driverData: string }>({
  dataType: () => 'text COLLATE "C"',
});

/**
 * One person's folder of their own docs in one workspace (`docFolders.ts`).
 * Folders are private: nobody else sees them, owners and admins included,
 * and they hold one level only. The unique `(id, workspace_id, owner_id)`
 * is what `docs` references, so a doc can only sit in its own owner's
 * folder in its own workspace.
 */
export const docFolders = pgTable(
  "doc_folders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Its place among its owner's docs and folders outside Spaces. */
    position: orderKey("position"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    unique("doc_folders_id_workspace_id_owner_id_key").on(
      table.id,
      table.workspaceId,
      table.ownerId,
    ),
    // One person's folders in one workspace, by name (`listDocs`).
    index("doc_folders_workspace_id_owner_id_name_idx").on(
      table.workspaceId,
      table.ownerId,
      table.name,
    ),
    // `docFolderNameMaxLength` in `@zeke/shared/docRules`; change both together.
    check(
      "doc_folders_name_check",
      sql`${table.name} = btrim(${table.name}) and char_length(${table.name}) between 1 and ${sql.raw(String(docFolderNameMaxLength))}`,
    ),
  ],
);

/**
 * A shared collection of documents in one workspace (`spaces.ts`).
 * `created_by` references `users.id` with `ON DELETE SET NULL`, matching
 * `channels.created_by`. The unique `(id, workspace_id)` is what
 * `space_members` and `docs` reference, so both always stay in the Space's
 * workspace.
 */
export const spaces = pgTable(
  "spaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    unique("spaces_id_workspace_id_key").on(table.id, table.workspaceId),
    index("spaces_workspace_id_idx").on(table.workspaceId),
    index("spaces_created_by_idx")
      .on(table.createdBy)
      .where(sql`${table.createdBy} is not null`),
    // `spaceNameMaxLength` in `@zeke/shared/docRules`; change both together.
    check(
      "spaces_name_check",
      sql`${table.name} = btrim(${table.name}) and char_length(${table.name}) between 1 and ${sql.raw(String(spaceNameMaxLength))}`,
    ),
    // `spaceDescriptionMaxLength` in `@zeke/shared/docRules`; change both together.
    check(
      "spaces_description_check",
      sql`${table.description} = btrim(${table.description}) and char_length(${table.description}) between 1 and ${sql.raw(String(spaceDescriptionMaxLength))}`,
    ),
  ],
);

/**
 * Members of a Space (`spaces.ts`): each row gives one active workspace member
 * a single role (`docAccessRoles`) for every document in the Space. The person
 * who creates a Space starts with an `edit` row here and is otherwise an
 * ordinary member.
 *
 * References `(workspace_id, user_id)` in `workspace_members` with `ON DELETE
 * CASCADE`, so leaving or being removed from the workspace ends Space access
 * and rejoining does not restore it.
 */
export const spaceMembers = pgTable(
  "space_members",
  {
    spaceId: uuid("space_id").notNull(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    role: text("role", { enum: docAccessRoles }).notNull(),
    /** The Space's place in this member's own list of Spaces. */
    position: orderKey("position"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    primaryKey({ name: "space_members_pkey", columns: [table.spaceId, table.userId] }),
    foreignKey({
      name: "space_members_space_fkey",
      columns: [table.spaceId, table.workspaceId],
      foreignColumns: [spaces.id, spaces.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "space_members_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    // The Spaces one person belongs to in a workspace, and the foreign key to their member row.
    index("space_members_workspace_id_user_id_idx").on(table.workspaceId, table.userId),
    // The same list as `docAccessRoles` in `@zeke/shared/docRules`.
    check("space_members_role_check", sql`${table.role} in ${valueList(docAccessRoles)}`),
  ],
);

/**
 * A folder in a Space, one level, shared by everyone in it
 * (`spaceFolders.ts`). The unique `(id, workspace_id, space_id)` is what
 * `docs` references, so a document can only sit in a folder of its own
 * Space.
 */
export const spaceFolders = pgTable(
  "space_folders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    spaceId: uuid("space_id").notNull(),
    name: text("name").notNull(),
    /** Its place among the documents and folders at the Space's top. */
    position: orderKey("position"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    unique("space_folders_id_workspace_id_space_id_key").on(
      table.id,
      table.workspaceId,
      table.spaceId,
    ),
    foreignKey({
      name: "space_folders_space_fkey",
      columns: [table.spaceId, table.workspaceId],
      foreignColumns: [spaces.id, spaces.workspaceId],
    }).onDelete("cascade"),
    // A Space's folders (`listSpaces`), and the foreign key above.
    index("space_folders_space_id_workspace_id_idx").on(table.spaceId, table.workspaceId),
    // `docFolderNameMaxLength` in `@zeke/shared/docRules`; change both together.
    check(
      "space_folders_name_check",
      sql`${table.name} = btrim(${table.name}) and char_length(${table.name}) between 1 and ${sql.raw(String(docFolderNameMaxLength))}`,
    ),
  ],
);

/**
 * A publish into a Space (`spacePublishes.ts`), keyed by the request id its
 * client made, so a retry finishes or answers the same document instead
 * of making a second one. The key is the publisher's own, in one
 * workspace: nobody else's request id can ever reach it.
 *
 * `doc_id` is the new doc's id, chosen before anything else so the doc's
 * room can be seeded before its `docs` row exists: the row is inserted,
 * with its readable copy, only once the room holds the state, so a
 * publish that stops halfway never shows in the Space. `finished_at` is
 * set in that same transaction. A pending row whose publish stopped is
 * picked up by a retry, or dropped later with its room wiped.
 *
 * References the publisher's `workspace_members` row and the Space with
 * `ON DELETE CASCADE`: a pending publish ends with either.
 */
export const spacePublishes = pgTable(
  "space_publishes",
  {
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    requestId: uuid("request_id").notNull(),
    spaceId: uuid("space_id").notNull(),
    kind: text("kind", { enum: docKinds }).notNull(),
    docId: uuid("doc_id").defaultRandom().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({
      name: "space_publishes_pkey",
      columns: [table.workspaceId, table.userId, table.requestId],
    }),
    unique("space_publishes_doc_id_key").on(table.docId),
    foreignKey({
      name: "space_publishes_space_fkey",
      columns: [table.spaceId, table.workspaceId],
      foreignColumns: [spaces.id, spaces.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "space_publishes_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    // The Space's publishes, for `space_publishes_space_fkey`.
    index("space_publishes_space_id_workspace_id_idx").on(table.spaceId, table.workspaceId),
    // Unfinished publishes by age, for `sweepAbandonedSpacePublishes`: never finished ones.
    index("space_publishes_unfinished_created_at_idx")
      .on(table.createdAt)
      .where(sql`${table.finishedAt} is null`),
    // The same list as `docKinds` in `@zeke/shared/docRules`.
    check("space_publishes_kind_check", sql`${table.kind} in ${valueList(docKinds)}`),
  ],
);

/**
 * A doc (`docs.ts`): its metadata. When `space_id` is set, access comes solely
 * from the person's Space membership (`spaces` / `space_members`), with no
 * `doc_access` rows and no public link. When `space_id` is null, who has it is
 * its owner plus its `doc_access` entries; with none it is Private.
 *
 * `folder_id` is its owner's own folder. It stays on record while the doc is
 * shared — hidden from non-owners — so the doc returns to that folder among
 * its owner's Private docs once made private. A doc in a Space has none;
 * `space_folder_id` is its folder there. The
 * foreign keys to `doc_folders`, `spaces` and `space_folders` have no
 * `ON DELETE` action: Postgres' `SET NULL` without a column list would
 * null `workspace_id` too, so `deleteDocFolder`, `deleteSpace` and
 * `deleteSpaceFolder` clear their column before deleting the parent row.
 *
 * A trigger (`docs_leave_place`, in its own migration) clears `position`
 * and `space_folder_id` when a write moves the doc to another place and
 * left them: a Worker from before the order knows neither column, and its
 * moves would keep the old place's key, or fail on the foreign key.
 *
 * `updated_at` moves with any change of the row; `edited_at` with a change
 * of the text. `edited_by_user_id` is who made the latest edit the doc's
 * room recorded, set with `edited_at` by the projection; `null` until a
 * room records one (docs edited before it did, and new docs nobody edited
 * yet), and when that person's account is deleted. Never a guess.
 */
export const docs = pgTable(
  "docs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    folderId: uuid("folder_id"),
    spaceId: uuid("space_id"),
    spaceFolderId: uuid("space_folder_id"),
    /** Its place among the docs and folders beside it (`placeOrder.ts`). */
    position: orderKey("position"),
    kind: text("kind", { enum: docKinds }).default("doc").notNull(),
    title: text("title").default("").notNull(),
    formatVersion: integer("format_version").default(docStartFormatVersion).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    editedAt: timestamp("edited_at", { withTimezone: true }).defaultNow().notNull(),
    editedByUserId: text("edited_by_user_id").references(() => users.id, { onDelete: "set null" }),
  },
  (table) => [
    foreignKey({
      name: "docs_folder_fkey",
      columns: [table.folderId, table.workspaceId, table.ownerId],
      foreignColumns: [docFolders.id, docFolders.workspaceId, docFolders.ownerId],
    }),
    foreignKey({
      name: "docs_space_fkey",
      columns: [table.spaceId, table.workspaceId],
      foreignColumns: [spaces.id, spaces.workspaceId],
    }),
    foreignKey({
      name: "docs_space_folder_fkey",
      columns: [table.spaceFolderId, table.workspaceId, table.spaceId],
      foreignColumns: [spaceFolders.id, spaceFolders.workspaceId, spaceFolders.spaceId],
    }),
    // What `doc_access` references, so an entry always shares its doc's workspace.
    unique("docs_id_workspace_id_key").on(table.id, table.workspaceId),
    // One person's own docs in one workspace, most recent first (`listDocs`).
    index("docs_workspace_id_owner_id_updated_at_idx").on(
      table.workspaceId,
      table.ownerId,
      table.updatedAt,
    ),
    // The docs in one folder (`deleteDocFolder`, and the foreign key above).
    index("docs_workspace_id_folder_id_idx")
      .on(table.workspaceId, table.folderId)
      .where(sql`${table.folderId} is not null`),
    // The docs in one Space (`listSpaceDocs`, `reachableDocIds`, `deleteSpace`, and `docs_space_fkey`).
    index("docs_workspace_id_space_id_updated_at_idx")
      .on(table.workspaceId, table.spaceId, table.updatedAt)
      .where(sql`${table.spaceId} is not null`),
    // The docs in one Space folder (`placeOrder.ts`, `deleteSpaceFolder`, and `docs_space_folder_fkey`).
    index("docs_workspace_id_space_folder_id_idx")
      .on(table.workspaceId, table.spaceFolderId)
      .where(sql`${table.spaceFolderId} is not null`),
    // The words of a doc's title, over the same expression as
    // `doc_blocks_search_idx`, for the Docs tab of search (`searchDocs.ts`).
    index("docs_title_search_idx").using("gin", searchVectorOf(table.title)),
    // `docTitleMaxLength` in `@zeke/shared/docRules`; change both together.
    check(
      "docs_title_check",
      sql`${table.title} = btrim(${table.title}) and char_length(${table.title}) <= ${sql.raw(String(docTitleMaxLength))}`,
    ),
    // The foreign key does not look at a row whose `space_id` is null.
    check(
      "docs_space_folder_check",
      sql`${table.spaceFolderId} is null or ${table.spaceId} is not null`,
    ),
    check("docs_format_version_check", sql`${table.formatVersion} >= 1`),
    // The same list as `docKinds` in `@zeke/shared/docRules`.
    check("docs_kind_check", sql`${table.kind} in ${valueList(docKinds)}`),
  ],
);

/**
 * A doc's access list (`docs.ts`): each entry gives one role to one person
 * or to everyone in one named channel, never both. A doc with no entries is
 * Private.
 *
 * A person's entry references their `workspace_members` row, as
 * `channel_members` does: removing someone from the workspace, or their
 * leaving it, cascades to their entries, so rejoining does not restore the
 * docs that were shared with them.
 * A channel's entry references the channel in the same workspace; that it
 * is a named channel, not a conversation, is checked by `shareDoc`.
 */
export const docAccess = pgTable(
  "doc_access",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    docId: uuid("doc_id").notNull(),
    userId: text("user_id"),
    channelId: uuid("channel_id"),
    role: text("role", { enum: docAccessRoles }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    foreignKey({
      name: "doc_access_doc_fkey",
      columns: [table.docId, table.workspaceId],
      foreignColumns: [docs.id, docs.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "doc_access_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "doc_access_channel_fkey",
      columns: [table.channelId, table.workspaceId],
      foreignColumns: [channels.id, channels.workspaceId],
    }).onDelete("cascade"),
    uniqueIndex("doc_access_doc_id_user_id_idx")
      .on(table.docId, table.userId)
      .where(sql`${table.userId} is not null`),
    uniqueIndex("doc_access_doc_id_channel_id_idx")
      .on(table.docId, table.channelId)
      .where(sql`${table.channelId} is not null`),
    // A doc's whole list (`getDoc`, its audience, whether it is shared).
    index("doc_access_doc_id_idx").on(table.docId),
    // The docs shared with one person, and the foreign key to their member row.
    index("doc_access_workspace_id_user_id_idx")
      .on(table.workspaceId, table.userId)
      .where(sql`${table.userId} is not null`),
    // The docs shared with one channel, and the foreign key to it.
    index("doc_access_workspace_id_channel_id_idx")
      .on(table.workspaceId, table.channelId)
      .where(sql`${table.channelId} is not null`),
    // The same list as `docAccessRoles` in `@zeke/shared/docRules`.
    check("doc_access_role_check", sql`${table.role} in ${valueList(docAccessRoles)}`),
    check(
      "doc_access_target_check",
      sql`(${table.userId} is not null and ${table.channelId} is null) or (${table.userId} is null and ${table.channelId} is not null)`,
    ),
  ],
);

/**
 * The readable copy of a doc (`docProjection.ts`): one row per block that
 * carries text, in document order, projected from the doc room's editing
 * copy by the doc projection queue (`apps/server/src/docs/`). The room's
 * Yjs updates stay the doc's authoritative copy; these rows are what
 * Postgres can read and search, and they lag the room by a few seconds.
 *
 * `block_id` is the block's permanent `blockId` from `@zeke/doc-format`,
 * or an `unassigned:<position>` stand-in while the block has none, so no
 * readable text is dropped.
 */
export const docBlocks = pgTable(
  "doc_blocks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    docId: uuid("doc_id").notNull(),
    blockId: text("block_id").notNull(),
    kind: text("kind", { enum: docBlockKinds }).notNull(),
    position: integer("position").notNull(),
    text: text("text").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: "doc_blocks_doc_fkey",
      columns: [table.docId, table.workspaceId],
      foreignColumns: [docs.id, docs.workspaceId],
    }).onDelete("cascade"),
    uniqueIndex("doc_blocks_doc_id_block_id_idx").on(table.docId, table.blockId),
    uniqueIndex("doc_blocks_doc_id_position_idx").on(table.docId, table.position),
    // One doc's blocks in order, scoped by its workspace (`listDocBlocks`).
    index("doc_blocks_workspace_id_doc_id_position_idx").on(
      table.workspaceId,
      table.docId,
      table.position,
    ),
    // The words of a doc's text, over the same expression as
    // `messages_workspace_search_idx`, for the Docs tab of search (`searchDocs.ts`).
    index("doc_blocks_search_idx").using("gin", searchVectorOf(table.text)),
    // The same list as `docBlockKinds` in `@zeke/shared/docRules`.
    check("doc_blocks_kind_check", sql`${table.kind} in ${valueList(docBlockKinds)}`),
    check("doc_blocks_position_check", sql`${table.position} >= 0`),
  ],
);

/** The most block ids one `doc_changes` row lists; its counts still say how many changed. */
export const docChangeMaxBlockIds = 200;

/**
 * Each change of a doc's readable copy (`docProjection.ts`), in order: a
 * projection that changed `doc_blocks` (`updated`), or one the shrink
 * guard refused (`shrink_blocked`, with `block_count` the blocks kept).
 * Append-only. `seq` counts up from 1 per doc, issued under the lock of
 * the doc's `docs` row.
 */
export const docChanges = pgTable(
  "doc_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    docId: uuid("doc_id").notNull(),
    seq: integer("seq").notNull(),
    kind: text("kind", { enum: docChangeKinds }).notNull(),
    blockCount: integer("block_count").notNull(),
    blocksAdded: integer("blocks_added").notNull(),
    blocksUpdated: integer("blocks_updated").notNull(),
    blocksRemoved: integer("blocks_removed").notNull(),
    changedBlockIds: text("changed_block_ids")
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: "doc_changes_doc_fkey",
      columns: [table.docId, table.workspaceId],
      foreignColumns: [docs.id, docs.workspaceId],
    }).onDelete("cascade"),
    uniqueIndex("doc_changes_doc_id_seq_idx").on(table.docId, table.seq),
    // One doc's changes in order, scoped by its workspace (`listDocChanges`).
    index("doc_changes_workspace_id_doc_id_seq_idx").on(table.workspaceId, table.docId, table.seq),
    // A workspace's changes by time, for the readers of the feed to come.
    index("doc_changes_workspace_id_created_at_idx").on(table.workspaceId, table.createdAt),
    check("doc_changes_seq_check", sql`${table.seq} >= 1`),
    check("doc_changes_kind_check", sql`${table.kind} in ${valueList(docChangeKinds)}`),
    check(
      "doc_changes_counts_check",
      sql`${table.blockCount} >= 0 and ${table.blocksAdded} >= 0 and ${table.blocksUpdated} >= 0 and ${table.blocksRemoved} >= 0`,
    ),
    check(
      "doc_changes_changed_block_ids_check",
      sql`cardinality(${table.changedBlockIds}) <= ${sql.raw(String(docChangeMaxBlockIds))}`,
    ),
  ],
);

/**
 * The versions kept of a doc (`docVersions.ts`): its whole Yjs state
 * (`Y.encodeStateAsUpdate`) as a projection read it, at most one per
 * `docVersionMinIntervalMs` and at most `docMaxVersionsPerDoc` per doc,
 * written by `projectDocBlocks` under the lock of the doc's `docs` row.
 * `version_number` counts up from 1 per doc and is never reused; the
 * oldest rows are deleted past the cap. A version is only read, or copied
 * into a new doc: it never replaces the live doc.
 *
 * The foreign key to `docs` ties a version to its doc's workspace, and
 * deleting the doc deletes its versions.
 */
export const docVersions = pgTable(
  "doc_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    docId: uuid("doc_id").notNull(),
    versionNumber: integer("version_number").notNull(),
    title: text("title").notNull(),
    formatVersion: integer("format_version").notNull(),
    snapshot: bytes("snapshot").notNull(),
    byteLength: integer("byte_length").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "doc_versions_doc_fkey",
      columns: [table.docId, table.workspaceId],
      foreignColumns: [docs.id, docs.workspaceId],
    }).onDelete("cascade"),
    uniqueIndex("doc_versions_doc_id_version_number_idx").on(table.docId, table.versionNumber),
    // One doc's versions in order, scoped by its workspace (`listDocVersions`).
    index("doc_versions_workspace_id_doc_id_version_number_idx").on(
      table.workspaceId,
      table.docId,
      table.versionNumber,
    ),
    check("doc_versions_version_number_check", sql`${table.versionNumber} >= 1`),
    check("doc_versions_format_version_check", sql`${table.formatVersion} >= 1`),
    check("doc_versions_byte_length_check", sql`${table.byteLength} >= 0`),
  ],
);

/**
 * An agent's run on a Space's doc of any kind (`docAgentRuns.ts`):
 * whose agent it was, what it changed all in all, and what an Undo made of
 * it. `run_key` is the person's app's own key of the run; their calls with
 * one key are one run, until it is undone. `summary` stays null until the
 * first call is known to be in the doc.
 *
 * What was changed is JSON kept as text, never `jsonb`: a doc may hold
 * characters `jsonb` refuses, and nothing here is asked for by its parts.
 */
export const docAgentRuns = pgTable(
  "doc_agent_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    docId: uuid("doc_id").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    runKey: text("run_key").notNull(),
    agent: text("agent").notNull(),
    summary: text("summary"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    changedAt: timestamp("changed_at", { withTimezone: true }).defaultNow().notNull(),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    undoneByUserId: text("undone_by_user_id").references(() => users.id, { onDelete: "set null" }),
    /** What was taken back and what stays, counted. */
    undone: text("undone"),
    /** Where what stays is. */
    undoneMarks: text("undone_marks"),
    /** Who had edited what stays. */
    undoneEditorIds: text("undone_editor_ids")
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
  },
  (table) => [
    foreignKey({
      name: "doc_agent_runs_doc_fkey",
      columns: [table.docId, table.workspaceId],
      foreignColumns: [docs.id, docs.workspaceId],
    }).onDelete("cascade"),
    // Referenced by `doc_agent_run_calls`, so a call cannot name another doc's run.
    unique("doc_agent_runs_id_doc_id_workspace_id_key").on(
      table.id,
      table.docId,
      table.workspaceId,
    ),
    // One doc's runs, the latest first (`listDocAgentRuns`).
    index("doc_agent_runs_doc_id_changed_at_idx").on(table.docId, table.changedAt),
    // After an Undo the same run starts anew.
    uniqueIndex("doc_agent_runs_open_run_idx")
      .on(table.docId, table.userId, table.runKey)
      .where(sql`${table.undoneAt} is null`),
    // The foreign keys to `users`, for deleting an account.
    index("doc_agent_runs_user_id_idx").on(table.userId),
    index("doc_agent_runs_undone_by_user_id_idx")
      .on(table.undoneByUserId)
      .where(sql`${table.undoneByUserId} is not null`),
    check("doc_agent_runs_run_key_check", sql`char_length(${table.runKey}) between 1 and 200`),
    check(
      "doc_agent_runs_agent_check",
      sql`char_length(${table.agent}) between 1 and ${sql.raw(String(agentNameMaxLength))}`,
    ),
    check(
      "doc_agent_runs_undone_check",
      sql`(${table.undoneAt} is null) = (${table.undone} is null) and (${table.undoneAt} is null) = (${table.undoneMarks} is null) and (${table.undoneByUserId} is null or ${table.undoneAt} is not null)`,
    ),
  ],
);

/**
 * One call of an agent's run: `changes` is the `StudioDocChanges` of
 * `@zeke/doc-format`, as the doc's room recorded it. `call_id` is the app's, so a
 * call sent again is done once. A row is written before the room is asked
 * and settled (`seq`, `changes`, `byte_length`) after, so a call whose
 * settling was lost is known and can be asked for. `seq` is the order in
 * which the room applied the doc's calls.
 */
export const docAgentRunCalls = pgTable(
  "doc_agent_run_calls",
  {
    docId: uuid("doc_id").notNull(),
    callId: uuid("call_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    runId: uuid("run_id").notNull(),
    seq: integer("seq"),
    changes: text("changes"),
    byteLength: integer("byte_length"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ name: "doc_agent_run_calls_pkey", columns: [table.docId, table.callId] }),
    foreignKey({
      name: "doc_agent_run_calls_run_fkey",
      columns: [table.runId, table.docId, table.workspaceId],
      foreignColumns: [docAgentRuns.id, docAgentRuns.docId, docAgentRuns.workspaceId],
    }).onDelete("cascade"),
    index("doc_agent_run_calls_run_id_seq_idx").on(table.runId, table.seq),
    check(
      "doc_agent_run_calls_settled_check",
      sql`(${table.seq} is null) = (${table.changes} is null) and (${table.seq} is null) = (${table.byteLength} is null) and ${table.byteLength} >= 0`,
    ),
  ],
);

/**
 * A comment on a doc (`docComments.ts`). Its text, author, mentions and
 * replies live here only: the doc's Yjs copy holds just a `comment` mark
 * with the comment's id, which the doc's room adds (`@zeke/doc-format`).
 *
 * The foreign key to `docs` ties a comment to its doc's workspace, and
 * deleting the doc deletes its comments. `resolved_by_user_id` is cleared
 * when that account is deleted; the comment stays resolved.
 * `target_block_id` is the block (an image) the comment stands on as a
 * whole, by its permanent `blockId`; null for a comment on text or on the
 * doc. Nothing ties it to a block that still exists: the doc's text may
 * lose the block, and the comment then stands on the doc.
 */
export const docComments = pgTable(
  "doc_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    docId: uuid("doc_id").notNull(),
    authorId: text("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    quote: text("quote").default("").notNull(),
    body: text("body").notNull(),
    mentionedUserIds: text("mentioned_user_ids")
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedByUserId: text("resolved_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    targetBlockId: text("target_block_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    foreignKey({
      name: "doc_comments_doc_fkey",
      columns: [table.docId, table.workspaceId],
      foreignColumns: [docs.id, docs.workspaceId],
    }).onDelete("cascade"),
    // What `doc_comment_replies` references, so a reply always shares its comment's doc and workspace.
    unique("doc_comments_id_doc_id_workspace_id_key").on(table.id, table.docId, table.workspaceId),
    // One doc's comments in order, scoped by its workspace (`listDocComments`), and the foreign key.
    index("doc_comments_workspace_id_doc_id_created_at_idx").on(
      table.workspaceId,
      table.docId,
      table.createdAt,
    ),
    // The foreign keys to `users`, for deleting an account.
    index("doc_comments_author_id_idx").on(table.authorId),
    index("doc_comments_resolved_by_user_id_idx")
      .on(table.resolvedByUserId)
      .where(sql`${table.resolvedByUserId} is not null`),
    // `docCommentBodyMaxLength` and the rest in `@zeke/shared/docRules`; change both together.
    check(
      "doc_comments_body_check",
      sql`${table.body} = btrim(${table.body}) and char_length(${table.body}) between 1 and ${sql.raw(String(docCommentBodyMaxLength))}`,
    ),
    check(
      "doc_comments_quote_check",
      sql`${table.quote} = btrim(${table.quote}) and char_length(${table.quote}) <= ${sql.raw(String(docCommentQuoteMaxLength))}`,
    ),
    check(
      "doc_comments_mentioned_user_ids_check",
      sql`cardinality(${table.mentionedUserIds}) <= ${sql.raw(String(docCommentMaxMentions))}`,
    ),
    check(
      "doc_comments_resolved_check",
      sql`${table.resolvedByUserId} is null or ${table.resolvedAt} is not null`,
    ),
    check(
      "doc_comments_target_block_id_check",
      sql`${table.targetBlockId} is null or ${table.targetBlockId} ~ ${sql.raw(`'${docBlockIdPattern.source}'`)}`,
    ),
  ],
);

/** A reply to a doc comment (`docComments.ts`), deleted with its comment. */
export const docCommentReplies = pgTable(
  "doc_comment_replies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    docId: uuid("doc_id").notNull(),
    commentId: uuid("comment_id").notNull(),
    authorId: text("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    mentionedUserIds: text("mentioned_user_ids")
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: "doc_comment_replies_comment_fkey",
      columns: [table.commentId, table.docId, table.workspaceId],
      foreignColumns: [docComments.id, docComments.docId, docComments.workspaceId],
    }).onDelete("cascade"),
    // One doc's replies in order, scoped by its workspace (`listDocComments`).
    index("doc_comment_replies_workspace_id_doc_id_created_at_idx").on(
      table.workspaceId,
      table.docId,
      table.createdAt,
    ),
    // The foreign key to the comment.
    index("doc_comment_replies_comment_id_idx").on(table.commentId),
    // The foreign key to `users`, for deleting an account.
    index("doc_comment_replies_author_id_idx").on(table.authorId),
    check(
      "doc_comment_replies_body_check",
      sql`${table.body} = btrim(${table.body}) and char_length(${table.body}) between 1 and ${sql.raw(String(docCommentBodyMaxLength))}`,
    ),
    check(
      "doc_comment_replies_mentioned_user_ids_check",
      sql`cardinality(${table.mentionedUserIds}) <= ${sql.raw(String(docCommentMaxMentions))}`,
    ),
  ],
);

/**
 * The doc comment Inbox items a person marked read one by one
 * (`inboxDocComments.ts`): the comment and its replies are read up to
 * `read_at`, Postgres' time then, so a newer reply is unread again.
 *
 * The comment's foreign key cascades, so the rows go with the comment,
 * its doc or its workspace; the person's `workspace_members` key cascades
 * too, so they go when the person leaves the workspace, as
 * `inbox_item_reads` rows go. Whether the person may still see the item
 * is never read from here: the Inbox checks their role on the doc live.
 */
export const docCommentInboxReads = pgTable(
  "doc_comment_inbox_reads",
  {
    workspaceId: uuid("workspace_id").notNull(),
    docId: uuid("doc_id").notNull(),
    commentId: uuid("comment_id").notNull(),
    userId: text("user_id").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // The Inbox joins each comment to the reader's row by this key, and it
    // serves the comment's foreign key when a comment row is deleted.
    primaryKey({ columns: [table.commentId, table.userId] }),
    foreignKey({
      name: "doc_comment_inbox_reads_comment_fkey",
      columns: [table.commentId, table.docId, table.workspaceId],
      foreignColumns: [docComments.id, docComments.docId, docComments.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "doc_comment_inbox_reads_workspace_member_fkey",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    // The foreign key to `workspace_members` when a member row is deleted.
    index("doc_comment_inbox_reads_workspace_member_idx").on(table.workspaceId, table.userId),
  ],
);

/**
 * A doc's public link (`docPublicLinks.ts`): anyone with `token` reads the
 * doc's latest text at `/p/<token>`, signed in or not. One row per doc
 * while the link is on; turning it off deletes the row, and turning it on
 * again inserts a new row with a new token, so an old address never works
 * again.
 *
 * The foreign key to `docs` ties a link to its doc's workspace, and
 * deleting the doc deletes its link. `enabled_at` is taken under the doc
 * row's lock (`clock_timestamp()`); `owner_read_at` is when the doc's owner
 * marked the Inbox item of a link someone else turned on read.
 */
export const docPublicLinks = pgTable(
  "doc_public_links",
  {
    docId: uuid("doc_id").primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    token: text("token").notNull(),
    enabledByUserId: text("enabled_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    enabledAt: timestamp("enabled_at", { withTimezone: true }).defaultNow().notNull(),
    ownerReadAt: timestamp("owner_read_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: "doc_public_links_doc_fkey",
      columns: [table.docId, table.workspaceId],
      foreignColumns: [docs.id, docs.workspaceId],
    }).onDelete("cascade"),
    // The public page's lookup (`readPublicDocByToken`).
    uniqueIndex("doc_public_links_token_uidx").on(table.token),
    // Settings' list of a workspace's links (`listWorkspacePublicDocLinks`).
    index("doc_public_links_workspace_enabled_idx").on(table.workspaceId, table.enabledAt),
    // The foreign key to `users`, for deleting an account.
    index("doc_public_links_enabled_by_user_id_idx").on(table.enabledByUserId),
  ],
);

/** Where a doc image's row stands: see {@link docImages}. */
export const docImageStatuses = ["storing", "ready", "removing"] as const;

export type DocImageStatus = (typeof docImageStatuses)[number];

/**
 * The images of docs (`docImages.ts` says the rules): one row per image,
 * its bytes in the server's file store under `r2_key`, which is made from
 * ids only (`doc-images/<workspace_id>/<id>`, `docImageStoreKey` in
 * `@zeke/shared/docImageRules`) and never from a name.
 *
 * - No foreign key to the workspace, as `custom_emoji` and an unsent
 *   upload have none: no cascade may take a row away while its bytes are
 *   stored. `deleteWorkspace` marks a workspace's images `removing` first.
 * - `doc_id` references `docs (id)` alone, with `ON DELETE SET NULL`:
 *   deleting a doc keeps its images' rows, so their bytes are swept and
 *   never orphaned. (A foreign key over `(doc_id, workspace_id)` would
 *   null `workspace_id` too.) `deleteDoc` marks them `removing` before it
 *   deletes the doc; a row left `ready` with no doc (for example by a
 *   rolled-back Worker from before images, or by a `users` row delete
 *   cascading `docs.owner_id`) is marked by the sweep
 *   (`markOrphanDocImagesRemoving`). That the doc is in `workspace_id` is
 *   the inserts' to keep: they take both from one `DocAccess`.
 * - `publish_doc_id` and `publish_slot` are set on an image staged for a
 *   Space publish that has not finished (`stageSpacePublishImage`): it has
 *   no `doc_id` yet, so no read reaches it. `publish_doc_id` references
 *   `space_publishes (doc_id)` with `ON DELETE SET NULL`; finishing the
 *   publish moves the image to the new doc and clears both, and dropping
 *   it marks the image `removing` first. `publish_slot` is the client's
 *   name for the image within the publish, so a retry finds it.
 * - `uploader_user_id` becomes null when that account is deleted.
 * - `mime_type`, `size`, `width` and `height` are read from the bytes
 *   (`docImageKindOf`, `imageSizeOf`), never taken from the app.
 * - `status`: `storing` from its insert (the row is written before its
 *   bytes, and read by nobody yet), `ready` once its bytes are stored,
 *   `removing` once its removal began (storing failed, the doc or the
 *   workspace was deleted, or the sweep found it left `storing`), with
 *   `removing_at`. A removing row is read by nobody but the sweep, which
 *   deletes the bytes, then the row.
 *
 * Its `size` counts toward the workspace's storage pool from its insert
 * until it turns `removing` or is deleted, through the triggers of the
 * custom migration `doc_images_workspace_storage`, as a message file's does.
 */
export const docImages = pgTable(
  "doc_images",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    docId: uuid("doc_id").references(() => docs.id, { onDelete: "set null" }),
    publishDocId: uuid("publish_doc_id").references(() => spacePublishes.docId, {
      onDelete: "set null",
    }),
    publishSlot: uuid("publish_slot"),
    uploaderUserId: text("uploader_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    r2Key: text("r2_key").notNull(),
    mimeType: text("mime_type", { enum: docImageContentTypes }).notNull(),
    size: integer("size").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    status: text("status", { enum: docImageStatuses }).default("storing").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    removingAt: timestamp("removing_at", { withTimezone: true }),
  },
  (table) => [
    // One doc's images (`deleteDoc`, a version's copy), and the foreign key
    // to `docs` when a doc is deleted.
    index("doc_images_doc_id_idx")
      .on(table.docId)
      .where(sql`${table.docId} is not null`),
    // The sweep's removals, oldest first.
    index("doc_images_removing_idx")
      .on(table.removingAt)
      .where(sql`${table.status} = 'removing'`),
    // The sweep's rows left `storing` (an upload or copy that never finished).
    index("doc_images_storing_idx")
      .on(table.createdAt)
      .where(sql`${table.status} = 'storing'`),
    // The sweep's rows left `ready` with no doc.
    index("doc_images_orphan_idx")
      .on(table.createdAt)
      .where(sql`${table.docId} is null and ${table.status} <> 'removing'`),
    // A pending publish's staged images, and the foreign key to `space_publishes`.
    index("doc_images_publish_doc_id_idx")
      .on(table.publishDocId)
      .where(sql`${table.publishDocId} is not null`),
    // One live staged image per slot of a publish, so a retry of a slot finds it.
    uniqueIndex("doc_images_publish_slot_uidx")
      .on(table.publishDocId, table.publishSlot)
      .where(sql`${table.publishDocId} is not null and ${table.status} <> 'removing'`),
    // The foreign key to `users` when an account is deleted.
    index("doc_images_uploader_user_id_idx")
      .on(table.uploaderUserId)
      .where(sql`${table.uploaderUserId} is not null`),
    check(
      "doc_images_r2_key_check",
      sql`${table.r2Key} = 'doc-images/' || ${table.workspaceId}::text || '/' || ${table.id}::text`,
    ),
    // The same list as `docImageContentTypes` in `@zeke/shared/docImageRules`.
    check(
      "doc_images_mime_type_check",
      sql`${table.mimeType} in ${valueList(docImageContentTypes)}`,
    ),
    check(
      "doc_images_size_check",
      sql`${table.size} between 1 and ${sql.raw(String(docImageMaxBytes))}`,
    ),
    check(
      "doc_images_sides_check",
      sql`${table.width} between 1 and ${sql.raw(String(docImageMaxSide))} and ${table.height} between 1 and ${sql.raw(String(docImageMaxSide))} and ${table.width}::bigint * ${table.height} <= ${sql.raw(String(docImageMaxPixels))}`,
    ),
    check("doc_images_status_check", sql`${table.status} in ${valueList(docImageStatuses)}`),
    check(
      "doc_images_removing_check",
      sql`(${table.status} = 'removing') = (${table.removingAt} is not null)`,
    ),
  ],
);

/**
 * The link preview pages a doc lists (`docLinkPreviews.ts`): the pages its
 * preview blocks name, which someone who may open the doc, or anyone with
 * its public link, may read. A row is added when an editor resolves a
 * link in the doc and stays when the block is removed (an undo brings it
 * back), at most `docMaxLinkPreviewsPerDoc` per doc.
 *
 * Both foreign keys carry the workspace, so a doc lists only its own
 * workspace's pages, and both cascade: deleting the doc or its workspace
 * deletes its rows. The sweep of `link_preview_pages` never deletes a page
 * a doc lists (`sweepLinkPreviewPages`), so the page's cascade only runs
 * with its workspace.
 */
export const docLinkPreviews = pgTable(
  "doc_link_previews",
  {
    workspaceId: uuid("workspace_id").notNull(),
    docId: uuid("doc_id").notNull(),
    pageId: uuid("page_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.docId, table.pageId] }),
    foreignKey({
      name: "doc_link_previews_doc_fkey",
      columns: [table.docId, table.workspaceId],
      foreignColumns: [docs.id, docs.workspaceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "doc_link_previews_page_fkey",
      columns: [table.pageId, table.workspaceId],
      foreignColumns: [linkPreviewPages.id, linkPreviewPages.workspaceId],
    }).onDelete("cascade"),
    // Whether any doc lists a page (`sweepLinkPreviewPages`), and the
    // foreign key to `link_preview_pages`.
    // (The primary key serves a doc's list and the foreign key to `docs`.)
    index("doc_link_previews_page_id_idx").on(table.pageId, table.workspaceId),
  ],
);
