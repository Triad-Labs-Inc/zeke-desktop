-- Backfills `slack_dm_sync_links` (`active`) for active workspace members who
-- are already revealed participants of an active synced Slack DM and hold
-- active personal DM sync with connected DM read scopes.
--
-- Before per-DM sync control, in-place promotion (`slackDmPromotion.ts`) moved
-- matched Slack participants into `conversation_people` and `channel_members`
-- without writing a `slack_dm_sync_links` row. Because outbound DM mirroring
-- (`dmOutboundAllowedSql`) now requires every revealed active participant in an
-- all-Zeke DM to hold an active `slack_dm_sync_links` row, already-promoted
-- active syncers would otherwise turn existing two-way DMs inbound-only after
-- upgrading.
--
-- Safe to run twice and preserves explicit per-DM stops (on this link or any
-- earlier link row for the same Slack DM) as well as `removing` rows.
INSERT INTO "slack_dm_sync_links" ("workspace_id", "user_id", "link_id", "slack_channel_id", "state")
SELECT
	"sl"."workspace_id",
	"cp"."user_id",
	"sl"."id",
	"sl"."slack_channel_id",
	'active'
FROM "slack_links" AS "sl"
INNER JOIN "slack_workspaces" AS "sw"
	ON "sw"."workspace_id" = "sl"."workspace_id"
		AND "sw"."status" = 'connected'
		AND "sw"."allow_dm_sync" = true
INNER JOIN "slack_channels" AS "sc"
	ON "sc"."workspace_id" = "sl"."workspace_id"
		AND "sc"."slack_channel_id" = "sl"."slack_channel_id"
		AND "sc"."kind" IN ('im', 'mpim')
INNER JOIN "conversation_people" AS "cp"
	ON "cp"."workspace_id" = "sl"."workspace_id"
		AND "cp"."channel_id" = "sl"."channel_id"
		AND NOT "cp"."pending_slack_dm"
INNER JOIN "channel_members" AS "cm"
	ON "cm"."workspace_id" = "cp"."workspace_id"
		AND "cm"."channel_id" = "cp"."channel_id"
		AND "cm"."user_id" = "cp"."user_id"
INNER JOIN "workspace_members" AS "wm"
	ON "wm"."workspace_id" = "cp"."workspace_id"
		AND "wm"."user_id" = "cp"."user_id"
		AND ("wm"."access_ends_at" IS NULL OR "wm"."access_ends_at" > now())
INNER JOIN "slack_dm_syncs" AS "sds"
	ON "sds"."workspace_id" = "cp"."workspace_id"
		AND "sds"."user_id" = "cp"."user_id"
		AND "sds"."state" = 'active'
INNER JOIN "slack_accounts" AS "sa"
	ON "sa"."workspace_id" = "cp"."workspace_id"
		AND "sa"."user_id" = "cp"."user_id"
		AND "sa"."slack_team_id" = "sw"."slack_team_id"
		AND "sa"."status" = 'connected'
		AND "sa"."token_ciphertext" IS NOT NULL
		AND string_to_array(replace("sa"."scopes", ' ', ''), ',') @> ARRAY['im:read', 'mpim:read', 'im:history', 'mpim:history']::text[]
WHERE "sl"."status" = 'active'
	AND NOT EXISTS (
		SELECT 1
		FROM "slack_dm_sync_links" AS "stopped"
		WHERE "stopped"."workspace_id" = "sl"."workspace_id"
			AND "stopped"."user_id" = "cp"."user_id"
			AND "stopped"."slack_channel_id" = "sl"."slack_channel_id"
			AND "stopped"."state" = 'stopped'
	)
ON CONFLICT ("workspace_id", "user_id", "link_id") DO NOTHING;
