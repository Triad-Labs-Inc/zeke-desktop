CREATE TABLE "slack_inbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"event_time" bigint NOT NULL,
	"payload" jsonb NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_try_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone,
	CONSTRAINT "slack_inbox_state_check" CHECK ("state" in ('queued', 'done', 'failed')),
	CONSTRAINT "slack_inbox_attempts_check" CHECK ("attempts" >= 0),
	CONSTRAINT "slack_inbox_done_check" CHECK (("state" = 'queued') = ("done_at" is null))
);
--> statement-breakpoint
CREATE TABLE "slack_messages" (
	"workspace_id" uuid,
	"slack_channel_id" text,
	"channel_id" uuid,
	"slack_ts" text,
	"message_id" uuid,
	"origin" text NOT NULL,
	"open_in_slack_url" text,
	"deleted_at" timestamp with time zone,
	"skipped_at" timestamp with time zone,
	"version_ts" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_messages_pkey" PRIMARY KEY("workspace_id","slack_channel_id","channel_id","slack_ts"),
	CONSTRAINT "slack_messages_origin_check" CHECK ("origin" in ('slack', 'zeke')),
	CONSTRAINT "slack_messages_shape_check" CHECK ("message_id" is not null or "deleted_at" is not null or "skipped_at" is not null),
	CONSTRAINT "slack_messages_ts_check" CHECK ("slack_ts" ~ '^[0-9]{1,12}\.[0-9]{1,9}$'),
	CONSTRAINT "slack_messages_version_check" CHECK ("version_ts" is null or "version_ts" ~ '^[0-9]{1,12}\.[0-9]{1,9}$'),
	CONSTRAINT "slack_messages_url_check" CHECK (char_length(coalesce("open_in_slack_url", '')) <= 2000)
);
--> statement-breakpoint
CREATE TABLE "slack_pauses" (
	"workspace_id" uuid,
	"method" text,
	"paused_until" timestamp with time zone NOT NULL,
	CONSTRAINT "slack_pauses_pkey" PRIMARY KEY("workspace_id","method"),
	CONSTRAINT "slack_pauses_method_check" CHECK ("method" ~ '^[a-z]+\.[A-Za-z.]+$')
);
--> statement-breakpoint
CREATE TABLE "slack_reactions" (
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"message_id" uuid,
	"emoji" text,
	"slack_person_id" uuid,
	"user_id" text,
	"removed" boolean DEFAULT false NOT NULL,
	"event_ts" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_reactions_pkey" PRIMARY KEY("message_id","emoji","slack_person_id"),
	CONSTRAINT "slack_reactions_emoji_check" CHECK (octet_length("emoji") between 1 and 128),
	CONSTRAINT "slack_reactions_event_ts_check" CHECK ("event_ts" is null or "event_ts" ~ '^[0-9]{1,12}\.[0-9]{1,9}$')
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "slack_author_id" uuid;--> statement-breakpoint
ALTER TABLE "slack_people" ADD COLUMN "authors_due" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_people" ADD COLUMN "names_due" uuid;--> statement-breakpoint
ALTER TABLE "slack_people" ADD COLUMN "names_stamped_through" uuid;--> statement-breakpoint
ALTER TABLE "slack_people" ADD COLUMN "forgotten_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "messages_slack_author_idx" ON "messages" ("slack_author_id","author_user_id","id") WHERE "slack_author_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_inbox_event_id_idx" ON "slack_inbox" ("event_id");--> statement-breakpoint
CREATE INDEX "slack_inbox_due_idx" ON "slack_inbox" ("next_try_at") WHERE "state" = 'queued';--> statement-breakpoint
CREATE INDEX "slack_inbox_done_idx" ON "slack_inbox" ("done_at") WHERE "state" <> 'queued';--> statement-breakpoint
CREATE INDEX "slack_inbox_workspace_id_idx" ON "slack_inbox" ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_messages_message_id_idx" ON "slack_messages" ("message_id") WHERE "message_id" is not null;--> statement-breakpoint
CREATE INDEX "slack_messages_skipped_idx" ON "slack_messages" ("workspace_id","slack_channel_id","channel_id") WHERE "skipped_at" is not null;--> statement-breakpoint
CREATE INDEX "slack_people_authors_due_idx" ON "slack_people" ("workspace_id") WHERE "authors_due";--> statement-breakpoint
CREATE INDEX "slack_reactions_slack_person_idx" ON "slack_reactions" ("slack_person_id","user_id");--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_slack_author_id_slack_people_id_fkey" FOREIGN KEY ("slack_author_id") REFERENCES "slack_people"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_inbox" ADD CONSTRAINT "slack_inbox_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_messages" ADD CONSTRAINT "slack_messages_message_id_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_messages" ADD CONSTRAINT "slack_messages_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_messages" ADD CONSTRAINT "slack_messages_slack_channel_fkey" FOREIGN KEY ("workspace_id","slack_channel_id") REFERENCES "slack_channels"("workspace_id","slack_channel_id") ON DELETE CASCADE ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_pauses" ADD CONSTRAINT "slack_pauses_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_reactions" ADD CONSTRAINT "slack_reactions_slack_person_id_slack_people_id_fkey" FOREIGN KEY ("slack_person_id") REFERENCES "slack_people"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_reactions" ADD CONSTRAINT "slack_reactions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "slack_reactions" ADD CONSTRAINT "slack_reactions_message_fkey" FOREIGN KEY ("message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE CASCADE;