CREATE TABLE "slack_shared_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"slack_invite_id" text NOT NULL,
	"recipient_email" text NOT NULL,
	"status" text NOT NULL,
	"invited_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_shared_invites_status_check" CHECK ("status" in ('pending', 'accepted', 'declined')),
	CONSTRAINT "slack_shared_invites_resolved_check" CHECK (("status" = 'pending') = ("resolved_at" is null)),
	CONSTRAINT "slack_shared_invites_lengths_check" CHECK (char_length("slack_invite_id") between 1 and 64 and char_length("recipient_email") between 3 and 254)
);
--> statement-breakpoint
ALTER TABLE "slack_oauth_attempts" ADD COLUMN "request_shared_channels" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_workspaces" ADD COLUMN "allow_shared_channels" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_shared_invites_workspace_invite_idx" ON "slack_shared_invites" ("workspace_id","slack_invite_id");--> statement-breakpoint
CREATE INDEX "slack_shared_invites_link_idx" ON "slack_shared_invites" ("link_id","created_at","id");--> statement-breakpoint
ALTER TABLE "slack_shared_invites" ADD CONSTRAINT "slack_shared_invites_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_shared_invites" ADD CONSTRAINT "slack_shared_invites_link_id_slack_links_id_fkey" FOREIGN KEY ("link_id") REFERENCES "slack_links"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_shared_invites" ADD CONSTRAINT "slack_shared_invites_invited_by_users_id_fkey" FOREIGN KEY ("invited_by") REFERENCES "users"("id") ON DELETE SET NULL;