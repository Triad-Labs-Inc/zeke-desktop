DROP INDEX "messages_thread_idx";--> statement-breakpoint
CREATE INDEX "messages_thread_idx" ON "messages" ("parent_message_id","channel_id","sequence") WHERE "parent_message_id" is not null;