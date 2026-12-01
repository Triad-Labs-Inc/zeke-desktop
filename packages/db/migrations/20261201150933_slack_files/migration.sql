CREATE TABLE "slack_files" (
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"message_id" uuid,
	"position" smallint,
	"link_id" uuid NOT NULL,
	"slack_file_id" text NOT NULL,
	"name" text NOT NULL,
	"size" bigint,
	"link" text,
	"state" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"file_id" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_try_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"claim_seq" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_files_pkey" PRIMARY KEY("message_id","position"),
	CONSTRAINT "slack_files_position_check" CHECK ("position" between 0 and 9),
	CONSTRAINT "slack_files_state_check" CHECK ("state" in ('queued', 'copied', 'in-slack')),
	CONSTRAINT "slack_files_reason_check" CHECK (("state" = 'in-slack') = ("reason" is not null)
        and ("reason" is null or "reason" in ('too-large', 'not-hosted', 'unreadable', 'unlinked'))),
	CONSTRAINT "slack_files_copied_check" CHECK (("state" = 'copied') = ("file_id" is not null)),
	CONSTRAINT "slack_files_size_check" CHECK ("size" is null or "size" >= 0),
	CONSTRAINT "slack_files_id_check" CHECK ("slack_file_id" ~ '^[A-Z0-9]{2,32}$'),
	CONSTRAINT "slack_files_name_check" CHECK (char_length("name") between 1 and 255),
	CONSTRAINT "slack_files_link_check" CHECK (char_length(coalesce("link", '')) <= 2000),
	CONSTRAINT "slack_files_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "slack_messages" ADD COLUMN "skip_reason" text;--> statement-breakpoint
ALTER TABLE "slack_outbound" ADD COLUMN "slack_file_ids" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_outbound" ADD COLUMN "files_shared_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_outbound" ADD COLUMN "share_may_have_gone" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_outbound" ADD COLUMN "claim_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "messages_slack_deleted_idx" ON "messages" ("deleted_at") WHERE "deleted_at" is not null and "file_count" = 0 and "slack_author_id" is not null;--> statement-breakpoint
CREATE INDEX "slack_files_slack_file_idx" ON "slack_files" ("workspace_id","slack_file_id");--> statement-breakpoint
CREATE INDEX "slack_files_due_idx" ON "slack_files" ("next_try_at") WHERE "state" = 'queued';--> statement-breakpoint
CREATE INDEX "slack_files_link_idx" ON "slack_files" ("link_id");--> statement-breakpoint
CREATE INDEX "slack_messages_pickup_idx" ON "slack_messages" ("skipped_at") WHERE "skipped_at" is not null and "skip_reason" is null;--> statement-breakpoint
CREATE INDEX "slack_outbound_files_echo_idx" ON "slack_outbound" ("link_id","slack_user_id") WHERE "kind" = 'post' and "files_shared_at" is not null and "slack_ts" is null;--> statement-breakpoint
ALTER TABLE "slack_files" ADD CONSTRAINT "slack_files_link_id_slack_links_id_fkey" FOREIGN KEY ("link_id") REFERENCES "slack_links"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_files" ADD CONSTRAINT "slack_files_message_fkey" FOREIGN KEY ("message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_messages" ADD CONSTRAINT "slack_messages_skip_reason_check" CHECK ("skip_reason" is null or "skip_reason" in ('empty'));--> statement-breakpoint
ALTER TABLE "slack_outbound" ADD CONSTRAINT "slack_outbound_files_check" CHECK (cardinality("slack_file_ids") <= 10
        and ("files_shared_at" is null or cardinality("slack_file_ids") > 0));--> statement-breakpoint
ALTER TABLE "slack_outbound" DROP CONSTRAINT "slack_outbound_failure_check", ADD CONSTRAINT "slack_outbound_failure_check" CHECK (("state" = 'failed') = ("failure" is not null)
        and ("failure" is null or "failure" in ('account', 'not-in-channel', 'channel-closed', 'too-long', 'not-allowed', 'restricted', 'refused', 'unavailable', 'link-off', 'no-thread', 'files-only', 'other-account', 'file-refused')));