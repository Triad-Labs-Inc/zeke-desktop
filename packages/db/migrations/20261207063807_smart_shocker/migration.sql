CREATE TABLE "inbox_item_reads" (
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"message_id" uuid,
	"user_id" text,
	"kind" text,
	"read_at" timestamp with time zone NOT NULL,
	CONSTRAINT "inbox_item_reads_pkey" PRIMARY KEY("message_id","user_id","kind"),
	CONSTRAINT "inbox_item_reads_kind_check" CHECK ("kind" in ('mention', 'reaction'))
);
--> statement-breakpoint
CREATE TABLE "inbox_reads" (
	"workspace_id" uuid,
	"user_id" text,
	"marked_all_read_at" timestamp with time zone NOT NULL,
	CONSTRAINT "inbox_reads_pkey" PRIMARY KEY("workspace_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "notification_settings" ADD COLUMN "paused_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "inbox_item_reads_workspace_member_idx" ON "inbox_item_reads" ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "messages_author_changed_idx" ON "messages" ("workspace_id","author_user_id") WHERE "deleted_at" is null and "kind" = 'text' and "change" is not null;--> statement-breakpoint
ALTER TABLE "inbox_item_reads" ADD CONSTRAINT "inbox_item_reads_message_fkey" FOREIGN KEY ("message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbox_item_reads" ADD CONSTRAINT "inbox_item_reads_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbox_reads" ADD CONSTRAINT "inbox_reads_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;