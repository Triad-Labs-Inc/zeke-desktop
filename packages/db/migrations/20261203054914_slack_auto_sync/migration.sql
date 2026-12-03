CREATE TABLE "slack_auto_syncs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"slack_channel_id" text NOT NULL,
	"state" text NOT NULL,
	"reason" text NOT NULL,
	"held_reason" text,
	"joined_event_time" timestamp with time zone,
	"link_id" uuid,
	"channel_id" uuid,
	"decided_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_auto_syncs_slack_channel_key" UNIQUE("workspace_id","slack_channel_id"),
	CONSTRAINT "slack_auto_syncs_state_check" CHECK ("state" in ('joined', 'synced', 'held', 'linked', 'skipped', 'removing', 'removed') and "reason" in ('new-public', 'connector')),
	CONSTRAINT "slack_auto_syncs_held_check" CHECK (("state" = 'held') = ("held_reason" is not null) and ("held_reason" is null or "held_reason" in ('name-taken'))),
	CONSTRAINT "slack_auto_syncs_lengths_check" CHECK (char_length("slack_channel_id") <= 64)
);
--> statement-breakpoint
ALTER TABLE "slack_channels" ADD COLUMN "slack_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_channels" ADD COLUMN "creator_slack_user_id" text;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "auto_sync" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "auto_sync_since" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "slack_auto_syncs_state_idx" ON "slack_auto_syncs" ("workspace_id","state","updated_at");--> statement-breakpoint
CREATE INDEX "slack_auto_syncs_channel_idx" ON "slack_auto_syncs" ("channel_id") WHERE "channel_id" is not null;--> statement-breakpoint
CREATE INDEX "slack_auto_syncs_link_idx" ON "slack_auto_syncs" ("link_id") WHERE "link_id" is not null;--> statement-breakpoint
CREATE INDEX "slack_auto_syncs_decided_by_idx" ON "slack_auto_syncs" ("decided_by") WHERE "decided_by" is not null;--> statement-breakpoint
CREATE INDEX "slack_auto_syncs_removing_idx" ON "slack_auto_syncs" ("updated_at") WHERE "state" = 'removing';--> statement-breakpoint
CREATE INDEX "slack_channels_created_idx" ON "slack_channels" ("workspace_id","slack_created_at") WHERE "slack_created_at" is not null;--> statement-breakpoint
ALTER TABLE "slack_auto_syncs" ADD CONSTRAINT "slack_auto_syncs_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_auto_syncs" ADD CONSTRAINT "slack_auto_syncs_link_id_slack_links_id_fkey" FOREIGN KEY ("link_id") REFERENCES "slack_links"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_auto_syncs" ADD CONSTRAINT "slack_auto_syncs_channel_id_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_auto_syncs" ADD CONSTRAINT "slack_auto_syncs_decided_by_users_id_fkey" FOREIGN KEY ("decided_by") REFERENCES "users"("id") ON DELETE SET NULL;