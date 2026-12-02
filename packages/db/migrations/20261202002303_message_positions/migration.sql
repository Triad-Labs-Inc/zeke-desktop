ALTER TABLE "messages" ADD COLUMN "position" bigint;--> statement-breakpoint
ALTER TABLE "slack_history_copies" ADD COLUMN "top_position" bigint;--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_kind_check", ADD CONSTRAINT "messages_kind_check" CHECK ("kind" in ('text', 'people-added', 'slack-linked'));