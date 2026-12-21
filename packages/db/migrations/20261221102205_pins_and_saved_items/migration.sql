CREATE TABLE "pinned_messages" (
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid,
	"message_id" uuid,
	"pinned_by_user_id" text,
	"pinned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pinned_messages_pkey" PRIMARY KEY("channel_id","message_id")
);
--> statement-breakpoint
CREATE TABLE "saved_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"channel_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"status" text DEFAULT 'in_progress' NOT NULL,
	"remind_at" timestamp with time zone,
	"reminded_at" timestamp with time zone,
	"saved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_items_status_check" CHECK ("status" in ('in_progress', 'archived', 'completed'))
);
--> statement-breakpoint
CREATE INDEX "pinned_messages_channel_pinned_at_idx" ON "pinned_messages" ("channel_id","pinned_at");--> statement-breakpoint
CREATE INDEX "pinned_messages_workspace_id_idx" ON "pinned_messages" ("workspace_id");--> statement-breakpoint
CREATE INDEX "pinned_messages_pinned_by_user_id_idx" ON "pinned_messages" ("pinned_by_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "saved_items_workspace_id_user_id_message_id_idx" ON "saved_items" ("workspace_id","user_id","message_id");--> statement-breakpoint
CREATE INDEX "saved_items_list_idx" ON "saved_items" ("workspace_id","user_id","status","updated_at");--> statement-breakpoint
CREATE INDEX "saved_items_due_idx" ON "saved_items" ("remind_at") WHERE "status" = 'in_progress' and "remind_at" is not null and "reminded_at" is null;--> statement-breakpoint
CREATE INDEX "saved_items_channel_id_idx" ON "saved_items" ("channel_id");--> statement-breakpoint
CREATE INDEX "saved_items_message_id_idx" ON "saved_items" ("message_id");--> statement-breakpoint
ALTER TABLE "pinned_messages" ADD CONSTRAINT "pinned_messages_pinned_by_user_id_users_id_fkey" FOREIGN KEY ("pinned_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "pinned_messages" ADD CONSTRAINT "pinned_messages_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pinned_messages" ADD CONSTRAINT "pinned_messages_message_fkey" FOREIGN KEY ("message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "saved_items" ADD CONSTRAINT "saved_items_workspace_member_fkey" FOREIGN KEY ("workspace_id","user_id") REFERENCES "workspace_members"("workspace_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "saved_items" ADD CONSTRAINT "saved_items_channel_fkey" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "channels"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "saved_items" ADD CONSTRAINT "saved_items_message_fkey" FOREIGN KEY ("message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE CASCADE;