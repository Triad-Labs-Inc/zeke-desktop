CREATE TABLE "slack_channel_departures" (
	"workspace_id" uuid,
	"slack_channel_id" text,
	"slack_user_id" text,
	"left_at" timestamp with time zone DEFAULT now() NOT NULL,
	"left_event_time" timestamp with time zone,
	CONSTRAINT "slack_channel_departures_pkey" PRIMARY KEY("workspace_id","slack_channel_id","slack_user_id")
);
--> statement-breakpoint
CREATE TABLE "slack_channel_members" (
	"workspace_id" uuid,
	"slack_channel_id" text,
	"slack_user_id" text,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"joined_event_time" timestamp with time zone,
	CONSTRAINT "slack_channel_members_pkey" PRIMARY KEY("workspace_id","slack_channel_id","slack_user_id")
);
--> statement-breakpoint
CREATE TABLE "slack_channel_person_reads" (
	"workspace_id" uuid,
	"slack_user_id" text,
	"cursor" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"due_again" boolean DEFAULT false NOT NULL,
	CONSTRAINT "slack_channel_person_reads_pkey" PRIMARY KEY("workspace_id","slack_user_id")
);
--> statement-breakpoint
CREATE TABLE "slack_channel_reads" (
	"workspace_id" uuid PRIMARY KEY,
	"due" boolean NOT NULL,
	"read_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"phase" text NOT NULL,
	"cursor" text,
	"member_slack_user_id" text,
	"skipped" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"lease_id" uuid,
	"lease_until" timestamp with time zone,
	"paused_until" timestamp with time zone,
	"boundary_paused_until" timestamp with time zone,
	CONSTRAINT "slack_channel_reads_phase_check" CHECK ("phase" in ('list', 'members')),
	CONSTRAINT "slack_channel_reads_lease_check" CHECK (("lease_id" is null) = ("lease_until" is null))
);
--> statement-breakpoint
CREATE TABLE "slack_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"slack_team_id" text NOT NULL,
	"slack_channel_id" text NOT NULL,
	"name" text NOT NULL,
	"is_private" boolean NOT NULL,
	"is_shared" boolean NOT NULL,
	"is_archived" boolean NOT NULL,
	"is_deleted" boolean DEFAULT false NOT NULL,
	"member_count" integer,
	"read_id" uuid,
	"gone" boolean DEFAULT false NOT NULL,
	"marked_private_at" timestamp with time zone,
	"deleted_marked_at" timestamp with time zone,
	"archive_marked_at" timestamp with time zone,
	"renamed_marked_at" timestamp with time zone,
	"shared_marked_at" timestamp with time zone,
	"public_event_time" timestamp with time zone,
	"unarchive_event_time" timestamp with time zone,
	"renamed_event_time" timestamp with time zone,
	"shared_event_time" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_channels_workspace_slack_channel_key" UNIQUE("workspace_id","slack_channel_id"),
	CONSTRAINT "slack_channels_lengths_check" CHECK (char_length("name") between 1 and 100 and char_length("slack_channel_id") <= 64)
);
--> statement-breakpoint
CREATE TABLE "slack_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"slack_channel_id" text NOT NULL,
	"status" text NOT NULL,
	"linked_by" text,
	"linked_at" timestamp with time zone NOT NULL,
	"unlinked_at" timestamp with time zone,
	"unlinked_reason" text,
	"activation" uuid DEFAULT gen_random_uuid() NOT NULL,
	"boundary_ts" text,
	"boundary_failed_at" timestamp with time zone,
	"last_seen_ts" text,
	CONSTRAINT "slack_links_pair_key" UNIQUE("channel_id","slack_channel_id"),
	CONSTRAINT "slack_links_status_check" CHECK ("status" in ('active', 'unlinked')),
	CONSTRAINT "slack_links_unlinked_reason_check" CHECK ("unlinked_reason" is null or ("status" = 'unlinked' and "unlinked_reason" in ('now-private'))),
	CONSTRAINT "slack_links_unlinked_check" CHECK (("status" = 'unlinked') = ("unlinked_at" is not null))
);
--> statement-breakpoint
CREATE INDEX "slack_channel_members_person_idx" ON "slack_channel_members" ("workspace_id","slack_user_id");--> statement-breakpoint
CREATE INDEX "slack_channel_reads_due_idx" ON "slack_channel_reads" ("lease_until") WHERE "due";--> statement-breakpoint
CREATE INDEX "slack_channels_listed_idx" ON "slack_channels" ("workspace_id","slack_team_id","name","id");--> statement-breakpoint
CREATE INDEX "slack_channels_listed_public_idx" ON "slack_channels" ("workspace_id","slack_team_id") WHERE not "is_private" and not "gone" and not "is_deleted" and not "is_archived";--> statement-breakpoint
CREATE UNIQUE INDEX "slack_links_active_channel_idx" ON "slack_links" ("channel_id") WHERE "status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "slack_links_active_slack_channel_idx" ON "slack_links" ("workspace_id","slack_channel_id") WHERE "status" = 'active';--> statement-breakpoint
CREATE INDEX "slack_links_boundary_due_idx" ON "slack_links" ("linked_at") WHERE "status" = 'active' and "boundary_ts" is null;--> statement-breakpoint
CREATE INDEX "slack_links_unlinked_reason_idx" ON "slack_links" ("workspace_id","slack_channel_id") WHERE "unlinked_reason" is not null;--> statement-breakpoint
ALTER TABLE "slack_channel_departures" ADD CONSTRAINT "slack_channel_departures_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_channel_members" ADD CONSTRAINT "slack_channel_members_channel_fkey" FOREIGN KEY ("workspace_id","slack_channel_id") REFERENCES "slack_channels"("workspace_id","slack_channel_id") ON DELETE CASCADE ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_channel_person_reads" ADD CONSTRAINT "slack_channel_person_reads_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_channel_reads" ADD CONSTRAINT "slack_channel_reads_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_channels" ADD CONSTRAINT "slack_channels_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_links" ADD CONSTRAINT "slack_links_linked_by_users_id_fkey" FOREIGN KEY ("linked_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_links" ADD CONSTRAINT "slack_links_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_links" ADD CONSTRAINT "slack_links_slack_channel_fkey" FOREIGN KEY ("workspace_id","slack_channel_id") REFERENCES "slack_channels"("workspace_id","slack_channel_id") ON DELETE CASCADE ON UPDATE CASCADE;