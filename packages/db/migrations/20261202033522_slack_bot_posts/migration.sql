ALTER TABLE "slack_inbox" ADD COLUMN "dedupe_key" text;--> statement-breakpoint
ALTER TABLE "slack_messages" ADD COLUMN "posted_by" text;--> statement-breakpoint
ALTER TABLE "slack_outbound" ADD COLUMN "poster" text DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_outbound" ADD COLUMN "sent_username" text;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_inbox_dedupe_idx" ON "slack_inbox" ("dedupe_key","workspace_id") WHERE "dedupe_key" is not null;--> statement-breakpoint
ALTER TABLE "slack_inbox" ADD CONSTRAINT "slack_inbox_dedupe_check" CHECK (char_length(coalesce("dedupe_key", 'x')) between 1 and 512);--> statement-breakpoint
ALTER TABLE "slack_messages" ADD CONSTRAINT "slack_messages_posted_by_check" CHECK ("posted_by" is null or "posted_by" in ('person', 'bot'));--> statement-breakpoint
ALTER TABLE "slack_outbound" ADD CONSTRAINT "slack_outbound_poster_check" CHECK ("poster" in ('person', 'bot')
        and char_length(coalesce("sent_username", 'x')) between 1 and 400);--> statement-breakpoint
ALTER TABLE "slack_outbound" DROP CONSTRAINT "slack_outbound_failure_check", ADD CONSTRAINT "slack_outbound_failure_check" CHECK (("state" = 'failed') = ("failure" is not null)
        and ("failure" is null or "failure" in ('account', 'not-in-channel', 'channel-closed', 'too-long', 'not-allowed', 'restricted', 'refused', 'unavailable', 'link-off', 'no-thread', 'files-only', 'other-account', 'file-refused', 'bot')));