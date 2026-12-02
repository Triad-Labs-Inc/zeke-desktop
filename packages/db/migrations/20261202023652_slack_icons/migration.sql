CREATE TABLE "slack_icons" (
	"token" text PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"source_digest" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "slack_icons_token_check" CHECK ("token" ~ '^[A-Za-z0-9_-]{22}$'),
	CONSTRAINT "slack_icons_digest_check" CHECK ("source_digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "slack_icons_current_idx" ON "slack_icons" ("workspace_id","user_id") WHERE "retired_at" is null;--> statement-breakpoint
CREATE INDEX "slack_icons_member_idx" ON "slack_icons" ("workspace_id","user_id");--> statement-breakpoint
ALTER TABLE "slack_icons" ADD CONSTRAINT "slack_icons_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;