ALTER TABLE "slack_channels" ADD COLUMN "bot_member" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_channels" ADD COLUMN "bot_member_event_time" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_channels" ADD COLUMN "bot_member_marked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_channels" ADD COLUMN "bot_removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_links" ADD COLUMN "bot_join_tried_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_links" ADD COLUMN "bot_join_failure" text;--> statement-breakpoint
ALTER TABLE "slack_links" ADD CONSTRAINT "slack_links_bot_join_check" CHECK ("bot_join_failure" is null or ("bot_join_failure" in ('no-inviter', 'refused', 'rate-limited') and "bot_join_tried_at" is not null));