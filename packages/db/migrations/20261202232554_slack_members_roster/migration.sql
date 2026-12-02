ALTER TABLE "slack_people" ADD COLUMN "full_member" boolean;--> statement-breakpoint
ALTER TABLE "workspace_invites" ADD COLUMN "slack_person_id" uuid;--> statement-breakpoint
CREATE INDEX "slack_people_roster_idx" ON "slack_people" ("workspace_id","sort_key","id") WHERE ("kind" = 'person' and not "is_external" and not "deleted" and "full_member");--> statement-breakpoint
CREATE INDEX "slack_people_apps_idx" ON "slack_people" ("workspace_id","sort_key","id") WHERE ("kind" = 'app' and not "deleted");--> statement-breakpoint
CREATE INDEX "workspace_invites_slack_person_idx" ON "workspace_invites" ("slack_person_id") WHERE "slack_person_id" is not null;--> statement-breakpoint
ALTER TABLE "workspace_invites" DROP CONSTRAINT "workspace_invites_used_at_check", ADD CONSTRAINT "workspace_invites_used_at_check" CHECK ("used_at" is null or "role" in ('admin', 'guest') or "slack_person_id" is not null);