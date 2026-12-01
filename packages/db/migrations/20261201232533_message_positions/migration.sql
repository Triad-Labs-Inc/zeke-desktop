CREATE TABLE "message_position_backfills" (
	"channel_id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"phase" text DEFAULT 'outside-band' NOT NULL,
	"through_sequence" bigint DEFAULT 0 NOT NULL,
	"rank" bigint DEFAULT 0 NOT NULL,
	"running_max" bigint DEFAULT 1 NOT NULL,
	"lease_token" uuid NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"moved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_position_backfills_phase_check" CHECK ("phase" in ('outside-band', 'band')),
	CONSTRAINT "message_position_backfills_running_max_check" CHECK ("running_max" >= 1)
);
--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "positions_ready" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "position" bigint;--> statement-breakpoint
ALTER TABLE "slack_history_copies" ADD COLUMN "top_position" bigint;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_channel_id_position_key" UNIQUE("channel_id","position");--> statement-breakpoint
CREATE INDEX "messages_position_missing_idx" ON "messages" ("channel_id","sequence") WHERE "position" is null;--> statement-breakpoint
ALTER TABLE "message_position_backfills" ADD CONSTRAINT "message_position_backfills_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_kind_check", ADD CONSTRAINT "messages_kind_check" CHECK ("kind" in ('text', 'people-added', 'slack-linked'));