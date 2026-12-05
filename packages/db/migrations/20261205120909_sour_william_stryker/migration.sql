ALTER TABLE "slack_people" ADD COLUMN "is_guest" boolean;--> statement-breakpoint
DROP INDEX "slack_people_roster_idx";--> statement-breakpoint
CREATE INDEX "slack_people_roster_idx" ON "slack_people" ("workspace_id","sort_key","id") WHERE ("kind" = 'person' and not "is_external" and not "deleted" and ("full_member" or "is_guest"));