CREATE TABLE "slack_outbound" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"slack_user_id" text NOT NULL,
	"kind" text NOT NULL,
	"emoji" text,
	"reaction_on" boolean,
	"author_retried" boolean DEFAULT false NOT NULL,
	"retried_at" timestamp with time zone,
	"state" text DEFAULT 'queued' NOT NULL,
	"failure" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_try_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"posting_at" timestamp with time zone,
	"sent_text" text,
	"thread_ts" text,
	"slack_ts" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone,
	CONSTRAINT "slack_outbound_kind_check" CHECK ("kind" in ('post', 'edit', 'delete', 'reaction')),
	CONSTRAINT "slack_outbound_state_check" CHECK ("state" in ('queued', 'posting', 'unknown', 'done', 'skipped', 'failed')),
	CONSTRAINT "slack_outbound_failure_check" CHECK (("state" = 'failed') = ("failure" is not null)
        and ("failure" is null or "failure" in ('account', 'not-in-channel', 'channel-closed', 'too-long', 'not-allowed', 'restricted', 'refused', 'unavailable', 'link-off', 'no-thread', 'files-only', 'other-account'))),
	CONSTRAINT "slack_outbound_emoji_check" CHECK (("kind" = 'reaction') = ("emoji" is not null)
        and octet_length(coalesce("emoji", 'x')) between 1 and 128),
	CONSTRAINT "slack_outbound_attempts_check" CHECK ("attempts" >= 0),
	CONSTRAINT "slack_outbound_ts_check" CHECK (("slack_ts" is null or "slack_ts" ~ '^[0-9]{1,12}\.[0-9]{1,9}$')
        and ("thread_ts" is null or "thread_ts" ~ '^[0-9]{1,12}\.[0-9]{1,9}$')),
	CONSTRAINT "slack_outbound_user_check" CHECK ("slack_user_id" ~ '^[A-Z0-9]{2,32}$')
);
--> statement-breakpoint
CREATE INDEX "slack_outbound_message_idx" ON "slack_outbound" ("message_id","created_at");--> statement-breakpoint
CREATE INDEX "slack_outbound_echo_idx" ON "slack_outbound" ("link_id","slack_user_id") WHERE "kind" = 'post' and "sent_text" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_outbound_open_post_idx" ON "slack_outbound" ("message_id") WHERE "kind" = 'post' and "state" in ('queued', 'posting', 'unknown');--> statement-breakpoint
CREATE INDEX "slack_outbound_author_posts_idx" ON "slack_outbound" ("link_id","user_id","created_at") WHERE "kind" = 'post' and "state" in ('queued', 'posting', 'unknown');--> statement-breakpoint
CREATE INDEX "slack_outbound_due_idx" ON "slack_outbound" ("next_try_at") WHERE "state" in ('queued', 'posting', 'unknown');--> statement-breakpoint
CREATE INDEX "slack_outbound_done_idx" ON "slack_outbound" ("done_at") WHERE "state" in ('done', 'skipped');--> statement-breakpoint
ALTER TABLE "slack_outbound" ADD CONSTRAINT "slack_outbound_link_id_slack_links_id_fkey" FOREIGN KEY ("link_id") REFERENCES "slack_links"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_outbound" ADD CONSTRAINT "slack_outbound_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_outbound" ADD CONSTRAINT "slack_outbound_message_fkey" FOREIGN KEY ("message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE CASCADE;