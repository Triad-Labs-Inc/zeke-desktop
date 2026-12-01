CREATE TABLE "slack_people" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"slack_user_id" text,
	"slack_team_id" text,
	"name" text NOT NULL,
	"display_name" text,
	"sort_key" text NOT NULL,
	"image_url" text,
	"email" text,
	"kind" text NOT NULL,
	"bot_id" text,
	"app_id" text,
	"is_external" boolean NOT NULL,
	"company_name" text,
	"deleted" boolean NOT NULL,
	"matched_user_id" text,
	"match" text NOT NULL,
	"admin_unmatched" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_people_kind_check" CHECK ("kind" in ('person', 'app')),
	CONSTRAINT "slack_people_match_check" CHECK ("match" in ('email', 'account', 'admin', 'none')),
	CONSTRAINT "slack_people_id_check" CHECK ("slack_user_id" is not null or "bot_id" is not null),
	CONSTRAINT "slack_people_matchable_check" CHECK (("kind" = 'person' and not "is_external") or ("matched_user_id" is null and "email" is null)),
	CONSTRAINT "slack_people_lengths_check" CHECK (char_length("name") <= 100 and char_length(coalesce("display_name", '')) <= 100 and char_length("sort_key") <= 100)
);
--> statement-breakpoint
CREATE TABLE "slack_people_reads" (
	"workspace_id" uuid PRIMARY KEY,
	"due" boolean NOT NULL,
	"cursor" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"lease_id" uuid,
	"lease_until" timestamp with time zone,
	"paused_until" timestamp with time zone,
	CONSTRAINT "slack_people_reads_lease_check" CHECK (("lease_id" is null) = ("lease_until" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "slack_people_slack_user_idx" ON "slack_people" ("workspace_id","slack_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_people_bot_idx" ON "slack_people" ("workspace_id","bot_id") WHERE "bot_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_people_matched_user_idx" ON "slack_people" ("matched_user_id","workspace_id") WHERE "matched_user_id" is not null;--> statement-breakpoint
CREATE INDEX "slack_people_listed_idx" ON "slack_people" ("workspace_id","sort_key","id") WHERE not "deleted";--> statement-breakpoint
CREATE INDEX "slack_people_email_idx" ON "slack_people" ("workspace_id","email") WHERE "email" is not null;--> statement-breakpoint
CREATE INDEX "slack_people_reads_due_idx" ON "slack_people_reads" ("lease_until") WHERE "due";--> statement-breakpoint
ALTER TABLE "slack_people" ADD CONSTRAINT "slack_people_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_people" ADD CONSTRAINT "slack_people_matched_user_id_users_id_fkey" FOREIGN KEY ("matched_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_people_reads" ADD CONSTRAINT "slack_people_reads_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;