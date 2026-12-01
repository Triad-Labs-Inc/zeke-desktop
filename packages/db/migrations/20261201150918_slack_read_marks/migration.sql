CREATE TABLE "slack_read_marks" (
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid,
	"user_id" text,
	"slack_user_id" text,
	"marked_ts" text,
	"marked_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"hold_until" timestamp with time zone,
	CONSTRAINT "slack_read_marks_pkey" PRIMARY KEY("channel_id","user_id"),
	CONSTRAINT "slack_read_marks_ts_check" CHECK ("marked_ts" is null or "marked_ts" ~ '^[0-9]{1,12}\.[0-9]{1,9}$')
);
--> statement-breakpoint
ALTER TABLE "slack_accounts" ADD COLUMN "read_marks_refused_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "slack_read_marks_due_idx" ON "slack_read_marks" ("due_at") WHERE "due_at" is not null;--> statement-breakpoint
ALTER TABLE "slack_read_marks" ADD CONSTRAINT "slack_read_marks_channel_member_fkey" FOREIGN KEY ("channel_id","user_id") REFERENCES "channel_members"("channel_id","user_id") ON DELETE CASCADE;