CREATE TABLE "slack_dm_merges" (
	"channel_id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"copy_id" uuid,
	"retired_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "slack_dm_merges_copy_idx" ON "slack_dm_merges" ("copy_id");--> statement-breakpoint
CREATE INDEX "slack_dm_merges_updated_idx" ON "slack_dm_merges" ("updated_at");--> statement-breakpoint
ALTER TABLE "slack_dm_merges" ADD CONSTRAINT "slack_dm_merges_copy_id_slack_history_copies_id_fkey" FOREIGN KEY ("copy_id") REFERENCES "slack_history_copies"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_dm_merges" ADD CONSTRAINT "slack_dm_merges_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;