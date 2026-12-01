CREATE TABLE "slack_history_copies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"top" bigint NOT NULL,
	"boundary_ts" text,
	"from_ts" text,
	"oldest_ts" text,
	"walk_ts" text,
	"walk_done" boolean DEFAULT false NOT NULL,
	"threads" jsonb DEFAULT '[]' NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"failure" text,
	"copied_count" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"moved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"told_at" timestamp with time zone,
	"untold_lowest" bigint,
	"replies_until" text NOT NULL,
	"waiting" text,
	"done_at" timestamp with time zone,
	CONSTRAINT "slack_history_copies_waiting_check" CHECK ("waiting" is null or "waiting" in ('rate-limited', 'no-reader', 'archived', 'starting')),
	CONSTRAINT "slack_history_copies_state_check" CHECK ("state" in ('queued', 'copying', 'done', 'failed')),
	CONSTRAINT "slack_history_copies_failure_check" CHECK (("state" = 'failed') = ("failure" is not null)),
	CONSTRAINT "slack_history_copies_top_check" CHECK ("top" >= 1),
	CONSTRAINT "slack_history_copies_boundary_check" CHECK (("boundary_ts" is null) = ("oldest_ts" is null))
);
--> statement-breakpoint
CREATE TABLE "slack_history_holds" (
	"inbox_id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"slack_channel_id" text NOT NULL,
	"held_ts" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_history_holds_ts_check" CHECK ("held_ts" ~ '^[0-9]{1,12}\.[0-9]{1,9}$'),
	CONSTRAINT "slack_history_holds_kind_check" CHECK ("kind" in ('message', 'thread'))
);
--> statement-breakpoint
CREATE TABLE "slack_live_reads_waiting" (
	"workspace_id" uuid,
	"method" text,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_live_reads_waiting_pkey" PRIMARY KEY("workspace_id","method"),
	CONSTRAINT "slack_live_reads_waiting_method_check" CHECK ("method" ~ '^[a-z]+\.[A-Za-z.]+$')
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "slack_history" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "copied_from_slack" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "messages_unread_idx" ON "messages" ("channel_id","sequence") WHERE ("parent_message_id" is null or "also_in_channel") and not "copied_from_slack";--> statement-breakpoint
CREATE INDEX "slack_history_copies_link_idx" ON "slack_history_copies" ("link_id","created_at");--> statement-breakpoint
CREATE INDEX "slack_history_copies_channel_idx" ON "slack_history_copies" ("channel_id","workspace_id");--> statement-breakpoint
CREATE INDEX "slack_history_copies_due_idx" ON "slack_history_copies" ("moved_at") WHERE "state" in ('queued', 'copying');--> statement-breakpoint
CREATE INDEX "slack_history_holds_held_idx" ON "slack_history_holds" ("workspace_id","slack_channel_id","held_ts");--> statement-breakpoint
ALTER TABLE "slack_history_copies" ADD CONSTRAINT "slack_history_copies_link_id_slack_links_id_fkey" FOREIGN KEY ("link_id") REFERENCES "slack_links"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_history_copies" ADD CONSTRAINT "slack_history_copies_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_history_holds" ADD CONSTRAINT "slack_history_holds_inbox_id_slack_inbox_id_fkey" FOREIGN KEY ("inbox_id") REFERENCES "slack_inbox"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_history_holds" ADD CONSTRAINT "slack_history_holds_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_live_reads_waiting" ADD CONSTRAINT "slack_live_reads_waiting_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;