ALTER TABLE "messages" ADD COLUMN "parent_message_id" uuid;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "also_in_channel" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "reply_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "last_reply_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "last_reply_sequence" bigint;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_id_channel_id_key" UNIQUE("id","channel_id");--> statement-breakpoint
CREATE INDEX "messages_main_list_idx" ON "messages" ("channel_id","sequence") WHERE ("parent_message_id" is null or "also_in_channel");--> statement-breakpoint
CREATE INDEX "messages_thread_idx" ON "messages" ("parent_message_id","sequence") WHERE "parent_message_id" is not null;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_parent_fkey" FOREIGN KEY ("parent_message_id","channel_id") REFERENCES "messages"("id","channel_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_also_in_channel_check" CHECK (not "also_in_channel" or "parent_message_id" is not null);--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_reply_shape_check" CHECK ("parent_message_id" is null or ("parent_message_id" <> "id" and "kind" = 'text' and "reply_count" = 0));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_reply_count_check" CHECK ("reply_count" >= 0);--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_thread_summary_check" CHECK (("reply_count" = 0) = ("last_reply_at" is null) and ("reply_count" = 0) = ("last_reply_sequence" is null));