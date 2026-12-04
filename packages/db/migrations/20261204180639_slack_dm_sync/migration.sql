CREATE TABLE "conversation_slack_people" (
	"channel_id" uuid,
	"workspace_id" uuid NOT NULL,
	"slack_person_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_slack_people_pkey" PRIMARY KEY("channel_id","slack_person_id")
);
--> statement-breakpoint
CREATE TABLE "slack_dm_sync_links" (
	"workspace_id" uuid,
	"user_id" text,
	"link_id" uuid,
	"slack_channel_id" text NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_dm_sync_links_pkey" PRIMARY KEY("workspace_id","user_id","link_id"),
	CONSTRAINT "slack_dm_sync_links_state_check" CHECK ("state" in ('active', 'removing')),
	CONSTRAINT "slack_dm_sync_links_channel_check" CHECK (char_length("slack_channel_id") <= 64)
);
--> statement-breakpoint
CREATE TABLE "slack_dm_syncs" (
	"workspace_id" uuid,
	"user_id" text,
	"state" text DEFAULT 'off' NOT NULL,
	"revoked_reason" text,
	"discovery_due" boolean DEFAULT false NOT NULL,
	"discovery_done" boolean DEFAULT false NOT NULL,
	"cursor" text,
	"lease_id" uuid,
	"lease_until" timestamp with time zone,
	"paused_until" timestamp with time zone,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_dm_syncs_pkey" PRIMARY KEY("workspace_id","user_id"),
	CONSTRAINT "slack_dm_syncs_state_check" CHECK ("state" in ('off', 'active', 'revoked', 'removing')),
	CONSTRAINT "slack_dm_syncs_revoked_check" CHECK (("state" = 'revoked') = ("revoked_reason" is not null) and ("revoked_reason" is null or "revoked_reason" in ('account', 'permission'))),
	CONSTRAINT "slack_dm_syncs_lease_check" CHECK (("lease_id" is null) = ("lease_until" is null))
);
--> statement-breakpoint
ALTER TABLE "conversation_people" ADD COLUMN "pending_slack_dm" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_accounts" ADD COLUMN "dm_read_marks_refused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_channels" ADD COLUMN "kind" text DEFAULT 'channel' NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_links" ADD COLUMN "created_conversation" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_oauth_attempts" ADD COLUMN "request_dms" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "allow_dm_sync" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE INDEX "conversation_slack_people_workspace_person_idx" ON "conversation_slack_people" ("workspace_id","slack_person_id");--> statement-breakpoint
CREATE INDEX "slack_dm_sync_links_link_idx" ON "slack_dm_sync_links" ("link_id","state");--> statement-breakpoint
CREATE INDEX "slack_dm_sync_links_slack_channel_idx" ON "slack_dm_sync_links" ("workspace_id","slack_channel_id") WHERE "state" = 'active';--> statement-breakpoint
CREATE INDEX "slack_dm_sync_links_removing_idx" ON "slack_dm_sync_links" ("updated_at") WHERE "state" = 'removing';--> statement-breakpoint
CREATE INDEX "slack_dm_syncs_discovery_due_idx" ON "slack_dm_syncs" ("lease_until") WHERE "state" = 'active' and "discovery_due";--> statement-breakpoint
CREATE INDEX "slack_dm_syncs_removing_idx" ON "slack_dm_syncs" ("updated_at") WHERE "state" = 'removing';--> statement-breakpoint
ALTER TABLE "conversation_slack_people" ADD CONSTRAINT "conversation_slack_people_slack_person_id_slack_people_id_fkey" FOREIGN KEY ("slack_person_id") REFERENCES "slack_people"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "conversation_slack_people" ADD CONSTRAINT "conversation_slack_people_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_dm_sync_links" ADD CONSTRAINT "slack_dm_sync_links_link_id_slack_links_id_fkey" FOREIGN KEY ("link_id") REFERENCES "slack_links"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_dm_sync_links" ADD CONSTRAINT "slack_dm_sync_links_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_dm_syncs" ADD CONSTRAINT "slack_dm_syncs_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_channels" ADD CONSTRAINT "slack_channels_kind_check" CHECK ("kind" in ('channel', 'im', 'mpim') and ("kind" = 'channel' or "is_private"));